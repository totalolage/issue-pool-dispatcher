import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { closeSync, fchmodSync, openSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { alwaysAdmit, createAdmissionControl } from "./admission";
import { runCommand } from "./command";
import { runPass } from "./engine";
import { PoolError } from "./errors";
import { createGitHubTracker, resolveRepository, verifyProjectOrigin } from "./github";
import {
  type GitHubAuthEnv,
  type GitHubFetch,
  resolveGitHubAuth,
  withGitHubAuth,
  withoutGitHubTokens,
} from "./github-auth";
import { acquireStateLock } from "./lock";
import { AdmissionControl, CommandRunner, IssueTracker, WorkerRunner } from "./services";
import { PoolStore, type StoreStatus } from "./store";
import { activePoolWorkers, createT3Runner, resolveT3Project } from "./t3";
import type {
  AdmissionConfig,
  Command,
  PassResult,
  PoolConfig,
  Signal,
} from "./types";
import { resolveAdmissionLimits } from "./types";

/** Environment and HTTP overrides for GitHub authentication (tests inject these). */
export interface GitHubAuthOptions {
  /** Defaults to `process.env`. */
  readonly env?: GitHubAuthEnv | undefined;
  /** Defaults to the global `fetch`. */
  readonly fetch?: GitHubFetch | undefined;
}

const needsActor = (config: PoolConfig) =>
  config.reporterId !== undefined || (config.approval?.trustedHumanActorIds?.length ?? 0) > 0;

export interface RunPoolOptions extends GitHubAuthOptions {
  readonly config: PoolConfig;
  readonly projectPath: string;
  readonly apply: boolean;
  readonly statePath?: string | undefined;
  readonly repoOverride?: string | undefined;
  readonly maxWorkersOverride?: number | undefined;
  readonly maxIssuesOverride?: number | undefined;
  readonly admissionOverrides?: Partial<AdmissionConfig> | undefined;
  readonly run?: Command | undefined;
  readonly t3Executable?: string | undefined;
}

export interface RunPoolOutput extends PassResult {
  readonly apply: boolean;
  readonly repo: string;
}

export const runPool = Effect.fn("IssuePool.runPool")(function* ({
  config,
  projectPath,
  apply,
  statePath,
  repoOverride,
  maxWorkersOverride,
  maxIssuesOverride,
  admissionOverrides,
  run: runOverride,
  t3Executable = "t3",
  env,
  fetch,
}: RunPoolOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const command = yield* Effect.serviceOption(CommandRunner);
  const run = runOverride ?? Option.getOrUndefined(command)?.run ?? runCommand;

  if (apply && (statePath === undefined || statePath === "")) {
    return yield* PoolError.make({ message: "--apply requires --state" });
  }

  const project = yield* resolveT3Project(projectPath);
  const auth = yield* resolveGitHubAuth({
    env: env ?? process.env,
    run,
    repo: repoOverride ?? config.repo,
    fetch,
    resolveActor: needsActor(config),
  });
  // Only gh gets the auth environment (withGitHubAuth leaves git and others untouched).
  const github = withGitHubAuth(run, auth.env);
  const repository = yield* resolveRepository({
    run: github,
    slug: repoOverride ?? config.repo,
    expectedRepoId: config.expectedRepoId,
    expectedOwnerId: config.expectedOwnerId,
    expectedOwnerType: config.expectedOwnerType,
    reporterId: config.reporterId,
    authenticatedActorId: auth.actor?.id,
  });
  yield* verifyProjectOrigin({ run: github, project: project.root, repository });

  if (apply && statePath !== undefined) {
    const stateDirectory = path.dirname(statePath);
    yield* fs.makeDirectory(stateDirectory, { recursive: true, mode: 0o700 });
    const realDirectory = yield* fs.realPath(stateDirectory);
    const sharedDirectories = [path.parse(realDirectory).root, "/tmp", "/var/tmp", tmpdir(), homedir(), project.root];
    const sharedPaths = yield* Effect.forEach(sharedDirectories, (directory) =>
      fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory)),
    );
    if (!sharedPaths.includes(realDirectory)) {
      const stateName = path.basename(statePath);
      const artifacts = new Set([
        stateName, `${stateName}-wal`, `${stateName}-shm`, `${stateName}-journal`,
        `${stateName}.lock`, "pass.lock",
      ]);
      const entries = yield* Effect.try({
        try: () => readdirSync(realDirectory, { withFileTypes: true }),
        catch: () => PoolError.make({ message: "Unable to inspect issue pool state directory" }),
      });
      if (entries.every((entry) => entry.isFile() && artifacts.has(entry.name))) {
        yield* fs.chmod(realDirectory, 0o700);
      }
    }
    yield* acquireStateLock(`${statePath}.lock`);
    yield* Effect.try({
      try: () => {
        const fd = openSync(statePath, "a", 0o600);
        try {
          fchmodSync(fd, 0o600);
        } finally {
          closeSync(fd);
        }
      },
      catch: () => PoolError.make({ message: "Unable to secure issue pool state" }),
    });
  }

  const useState =
    statePath !== undefined && statePath !== "" && (apply || (yield* fs.exists(statePath)));

  const store = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new PoolStore(useState ? statePath : ":memory:", repository.id, useState && !apply),
      catch: () => PoolError.make({ message: "Unable to open issue pool state" }),
    }),
    (s) => Effect.sync(() => s.close()),
  );

  // Collect signals in parallel if intake collectors are configured
  const failedSources: string[] = [];
  const signals: Signal[] = [];
  const collectors = config.intake?.collectors ?? [];
  if (collectors.length > 0) {
    const outcomes = yield* Effect.all(
      collectors.map((collector) =>
        collector
          .collect({ repo: repository, projectRoot: project.root, run: github })
          .pipe(
            Effect.map((items) => ({ ok: true as const, name: collector.name, items })),
            Effect.catch(() =>
              Effect.succeed({ ok: false as const, name: collector.name, items: [] as Signal[] }),
            ),
          ),
      ),
      { concurrency: "unbounded" },
    );
    for (const outcome of outcomes) {
      if (outcome.ok) {
        signals.push(...outcome.items);
      } else {
        failedSources.push(outcome.name);
      }
    }
  }

  const providedTracker = yield* Effect.serviceOption(IssueTracker);
  const tracker = Option.isSome(providedTracker)
    ? providedTracker.value
    : yield* createGitHubTracker({ repository, config, run: github, actorId: auth.actor?.id });
  const providedRunner = yield* Effect.serviceOption(WorkerRunner);
  const runner = Option.isSome(providedRunner)
    ? providedRunner.value
    : yield* createT3Runner({
        repo: repository,
        project,
        config,
        run: auth.mode === "app" ? withoutGitHubTokens(run) : run,
        executable: t3Executable,
        hasWorkerBinding: (issue, threadId) => store.hasWorkerBinding(issue, threadId),
      });

  const limits = resolveAdmissionLimits(config, {
    ...admissionOverrides,
    maxWorkers: maxWorkersOverride ?? admissionOverrides?.maxWorkers,
  });
  const providedAdmission = yield* Effect.serviceOption(AdmissionControl);
  let admission = Option.getOrElse(providedAdmission, () => alwaysAdmit);
  if (Option.isNone(providedAdmission) && limits !== null && apply && statePath !== undefined) {
    const registry = yield* fs.realPath(project.registry);
    const assignmentState = yield* fs.realPath(statePath);
    admission = createAdmissionControl({
      worktrees: project.worktrees,
      pool: JSON.stringify([registry, project.id, config.branchPrefix ?? "issue-pool"]),
      assignmentState,
      limits,
      existingWorkers: activePoolWorkers(project, config.branchPrefix ?? "issue-pool"),
      run,
      fs,
    });
  }

  const baseBranch = config.baseBranch ?? "main";
  const result = yield* runPass({
    apply,
    config,
    maxWorkers: limits?.maxWorkers ?? maxWorkersOverride ?? admissionOverrides?.maxWorkers,
    maxIssuesPerPass: maxIssuesOverride,
    store,
    tracker,
    runner,
    admission,
    signals,
    failedSources,
    dispatcherActorId: auth.actor?.id,
    fetchMain: () =>
      run({ executable: "git", args: ["-C", project.root, "fetch", "origin", baseBranch] }).pipe(
        Effect.asVoid,
      ),
  });

  return {
    apply,
    repo: repository.full_name,
    ...result,
  } satisfies RunPoolOutput;
});

export const approveEvent = Effect.fn("IssuePool.approveEvent")(function* ({
  config,
  projectPath,
  statePath,
  eventId,
  repoOverride,
  run = runCommand,
  env,
  fetch,
}: GitHubAuthOptions & {
  readonly config: PoolConfig;
  readonly projectPath: string;
  readonly statePath: string;
  readonly eventId: number;
  readonly repoOverride?: string | undefined;
  readonly run?: Command | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const project = yield* resolveT3Project(projectPath);
  const auth = yield* resolveGitHubAuth({
    env: env ?? process.env,
    run,
    repo: repoOverride ?? config.repo,
    fetch,
    resolveActor: config.reporterId !== undefined,
  });
  // Only gh gets the auth environment (withGitHubAuth leaves git and others untouched).
  const github = withGitHubAuth(run, auth.env);
  const repository = yield* resolveRepository({
    run: github,
    slug: repoOverride ?? config.repo,
    expectedRepoId: config.expectedRepoId,
    expectedOwnerId: config.expectedOwnerId,
    expectedOwnerType: config.expectedOwnerType,
    reporterId: config.reporterId,
    authenticatedActorId: auth.actor?.id,
  });
  yield* verifyProjectOrigin({ run: github, project: project.root, repository });
  yield* fs.makeDirectory(path.dirname(statePath), { recursive: true, mode: 0o700 });
  yield* acquireStateLock(`${statePath}.lock`);

  const store = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new PoolStore(statePath, repository.id, false),
      catch: () => PoolError.make({ message: "Unable to open issue pool state" }),
    }),
    (s) => Effect.sync(() => s.close()),
  );

  if (!store.authorizeParking(eventId)) {
    return yield* PoolError.make({
      message: "The supplied approval event is not parked in this pool",
    });
  }
  return { repo: repository.full_name, eventId };
});

export interface PoolStatusReport extends StoreStatus {
  readonly repo: string;
  readonly projectId: string;
  readonly activeWorkerIds: ReadonlyArray<string>;
}

export const readPoolStatus = Effect.fn("IssuePool.readPoolStatus")(function* ({
  config,
  projectPath,
  statePath,
  repoOverride,
  run = runCommand,
  env,
  fetch,
}: GitHubAuthOptions & {
  readonly config: PoolConfig;
  readonly projectPath: string;
  readonly statePath?: string | undefined;
  readonly repoOverride?: string | undefined;
  readonly run?: Command | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const project = yield* resolveT3Project(projectPath);
  const auth = yield* resolveGitHubAuth({
    env: env ?? process.env,
    run,
    repo: repoOverride ?? config.repo,
    fetch,
  });
  const repository = yield* resolveRepository({
    run: withGitHubAuth(run, auth.env),
    slug: repoOverride ?? config.repo,
    expectedRepoId: config.expectedRepoId,
    expectedOwnerId: config.expectedOwnerId,
    expectedOwnerType: config.expectedOwnerType,
  });
  const active = yield* activePoolWorkers(project, config.branchPrefix ?? "issue-pool");

  const useState = statePath !== undefined && statePath !== "" && (yield* fs.exists(statePath));
  const store = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new PoolStore(useState ? statePath : ":memory:", repository.id, useState),
      catch: () => PoolError.make({ message: "Unable to open issue pool state" }),
    }),
    (s) => Effect.sync(() => s.close()),
  );

  return {
    repo: repository.full_name,
    projectId: project.id,
    activeWorkerIds: active.map((w) => w.id),
    ...store.status(),
  } satisfies PoolStatusReport;
});
