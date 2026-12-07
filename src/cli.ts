import { resolve } from "node:path";
import { parseArgs } from "node:util";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { readThreshold } from "./admission";
import { PoolError } from "./errors";
import { approveEvent, readPoolStatus, runPool } from "./runner";
import { renderSystemdUnits } from "./systemd";
import type { PoolConfig } from "./types";

const positiveInteger = /^[1-9][0-9]*$/;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const loadConfig = Effect.fn("IssuePool.loadConfig")(function* (
  projectPath: string,
  configOption?: string,
) {
  const configPath = resolve(projectPath, configOption ?? "issue-pool.config.ts");
  const mod = yield* Effect.tryPromise({
    try: () => import(configPath) as Promise<{ default?: unknown }>,
    catch: () => PoolError.make({ message: `Unable to load pool config at ${configPath}` }),
  });
  const config = mod.default;
  if (
    typeof config !== "object" ||
    config === null ||
    typeof (config as PoolConfig).repo !== "string" ||
    !Array.isArray((config as PoolConfig).labels) ||
    typeof (config as PoolConfig).worker?.brief !== "function" ||
    typeof (config as PoolConfig).worker?.title !== "function"
  ) {
    return yield* PoolError.make({
      message: `Invalid pool config at ${configPath}: default export must come from definePool(...)`,
    });
  }
  return config as PoolConfig;
});

const usage = `Usage:
  issue-pool run [--apply] [--config <path>] [--state <path>] [--project <path>]
                 [--repo <owner/name>] [--max-workers <n>] [--max-issues <n>]
                 [--min-memory-mib <n>] [--max-load-per-cpu-percent <n>] [--min-disk-mib <n>]
                 [--reservation-memory-mib <n>] [--reservation-load-percent <n>]
                 [--reservation-ttl-seconds <n>] [--reservation-path <absolute-path>]
  issue-pool approve <eventId> --apply --state <path> [--config <path>] [--project <path>]
  issue-pool status [--config <path>] [--state <path>] [--project <path>]
  issue-pool systemd [--config <path>] [--project <path>] [--write <dir>] [--exec-bin <cmd>]
                     [--environment-file <absolute-path>]

GitHub authentication: set ISSUE_POOL_GITHUB_APP_ID and one of
ISSUE_POOL_GITHUB_APP_PRIVATE_KEY_FILE or ISSUE_POOL_GITHUB_APP_PRIVATE_KEY to act as a GitHub
App. The installation is looked up for the configured repository unless
ISSUE_POOL_GITHUB_INSTALLATION_ID is set. Without them, gh uses GH_TOKEN or its own login.
`;

export const runCli = Effect.fn("IssuePool.cli")(function* (argv: ReadonlyArray<string>) {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(usage);
    return;
  }

  if (command === "run") {
    const parsed = yield* Effect.try({
      try: () =>
        parseArgs({
          args: [...rest],
          options: {
            apply: { type: "boolean", default: false },
            config: { type: "string" },
            state: { type: "string" },
            project: { type: "string", default: process.cwd() },
            repo: { type: "string" },
            "max-workers": { type: "string" },
            "max-issues": { type: "string" },
            "min-memory-mib": { type: "string" },
            "max-load-per-cpu-percent": { type: "string" },
            "min-disk-mib": { type: "string" },
            "reservation-memory-mib": { type: "string" },
            "reservation-load-percent": { type: "string" },
            "reservation-ttl-seconds": { type: "string" },
            "reservation-path": { type: "string" },
            t3: { type: "string", default: "t3" },
          },
        }).values,
      catch: (e) =>
        PoolError.make({ message: e instanceof TypeError ? e.message : "Invalid arguments" }),
    });

    const config = yield* loadConfig(parsed.project, parsed.config);
    const maxWorkersOverride =
      parsed["max-workers"] !== undefined
        ? yield* readThreshold("max-workers", parsed["max-workers"])
        : undefined;
    const maxIssuesOverride =
      parsed["max-issues"] !== undefined
        ? yield* readThreshold("max-issues", parsed["max-issues"])
        : undefined;
    const threshold = (flag: keyof typeof parsed) => {
      const value = parsed[flag];
      return typeof value === "string" ? readThreshold(flag, value) : Effect.succeed(undefined);
    };
    const admissionOverrides = {
      minMemoryMiB: yield* threshold("min-memory-mib"),
      maxLoadPercent: yield* threshold("max-load-per-cpu-percent"),
      minDiskMiB: yield* threshold("min-disk-mib"),
      reservationMemoryMiB: yield* threshold("reservation-memory-mib"),
      reservationLoadPercent: yield* threshold("reservation-load-percent"),
      reservationTtlSeconds: yield* threshold("reservation-ttl-seconds"),
      reservationPath: parsed["reservation-path"],
    };

    const result = yield* runPool({
      config,
      projectPath: parsed.project,
      apply: parsed.apply,
      statePath: parsed.state,
      repoOverride: parsed.repo,
      maxWorkersOverride,
      maxIssuesOverride,
      admissionOverrides,
      t3Executable: parsed.t3,
    });

    const output = yield* encodeJson(result);
    process.stdout.write(`${output}\n`);
    if (
      result.failures.length > 0 ||
      result.failedSources.length > 0 ||
      result.pendingIntake.length > 0
    ) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === "approve") {
    const parsed = yield* Effect.try({
      try: () =>
        parseArgs({
          args: [...rest],
          allowPositionals: true,
          options: {
            apply: { type: "boolean", default: false },
            config: { type: "string" },
            state: { type: "string" },
            project: { type: "string", default: process.cwd() },
            repo: { type: "string" },
          },
        }),
      catch: (e) =>
        PoolError.make({ message: e instanceof TypeError ? e.message : "Invalid arguments" }),
    });

    const rawEvent = parsed.positionals[0];
    const eventId = Number(rawEvent);
    if (
      !parsed.values.apply ||
      parsed.values.state === undefined ||
      parsed.values.state === "" ||
      rawEvent === undefined ||
      !positiveInteger.test(rawEvent) ||
      !Number.isSafeInteger(eventId)
    ) {
      return yield* PoolError.make({
        message: "approve requires <eventId>, --apply, and --state",
      });
    }
    const config = yield* loadConfig(parsed.values.project, parsed.values.config);
    yield* approveEvent({
      config,
      projectPath: parsed.values.project,
      statePath: parsed.values.state,
      eventId,
      repoOverride: parsed.values.repo,
    });
    process.stdout.write(`Authorized approval event ${eventId}\n`);
    return;
  }

  if (command === "status") {
    const parsed = yield* Effect.try({
      try: () =>
        parseArgs({
          args: [...rest],
          options: {
            config: { type: "string" },
            state: { type: "string" },
            project: { type: "string", default: process.cwd() },
            repo: { type: "string" },
          },
        }).values,
      catch: (e) =>
        PoolError.make({ message: e instanceof TypeError ? e.message : "Invalid arguments" }),
    });
    const config = yield* loadConfig(parsed.project, parsed.config);
    const status = yield* readPoolStatus({
      config,
      projectPath: parsed.project,
      statePath: parsed.state,
      repoOverride: parsed.repo,
    });
    const output = yield* encodeJson(status);
    process.stdout.write(`${output}\n`);
    return;
  }

  if (command === "systemd") {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parsed = yield* Effect.try({
      try: () =>
        parseArgs({
          args: [...rest],
          options: {
            config: { type: "string" },
            project: { type: "string", default: process.cwd() },
            write: { type: "string" },
            "exec-bin": { type: "string" },
            "environment-file": { type: "string" },
          },
        }).values,
      catch: (e) =>
        PoolError.make({ message: e instanceof TypeError ? e.message : "Invalid arguments" }),
    });
    const projectRoot = yield* fs.realPath(parsed.project);
    const config = yield* loadConfig(projectRoot, parsed.config);
    const units = yield* Effect.try({
      try: () =>
        renderSystemdUnits(config, {
          projectRoot,
          configPath: parsed.config,
          execBin: parsed["exec-bin"],
          environmentFile: parsed["environment-file"],
        }),
      catch: (e) =>
        Schema.is(PoolError)(e) ? e : PoolError.make({ message: "Unable to render systemd units" }),
    });
    if (parsed.write !== undefined && parsed.write !== "") {
      yield* fs.makeDirectory(parsed.write, { recursive: true });
      const servicePath = path.join(parsed.write, units.serviceFileName);
      const timerPath = path.join(parsed.write, units.timerFileName);
      yield* fs.writeFileString(servicePath, units.serviceContent);
      yield* fs.writeFileString(timerPath, units.timerContent);
      process.stdout.write(`Wrote ${servicePath}\nWrote ${timerPath}\n`);
    } else {
      process.stdout.write(
        `# ${units.serviceFileName}\n${units.serviceContent}\n# ${units.timerFileName}\n${units.timerContent}`,
      );
    }
    return;
  }

  return yield* PoolError.make({ message: `Unknown command: ${command}\n\n${usage}` });
});

export async function main(argv: ReadonlyArray<string> = process.argv.slice(2)): Promise<void> {
  const reportFailure = (message: string) =>
    Effect.sync(() => {
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    });

  await runCli(argv).pipe(
    Effect.scoped,
    Effect.catch((error) =>
      reportFailure(Schema.is(PoolError)(error) ? error.message : "Issue pool pass failed"),
    ),
    Effect.catchDefect((defect) =>
      reportFailure(Schema.is(PoolError)(defect) ? defect.message : "Issue pool pass failed"),
    ),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  );
}
