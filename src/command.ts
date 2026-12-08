import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { PoolError } from "./errors.ts";
import { githubAppEnv } from "./github-auth.ts";
import type { Command, CommandOptions, PoolConfig } from "./types.ts";

export const defaultCommandTimeoutMs = 90_000;

export type Environment = Readonly<Record<string, string | undefined>>;

const childOnlyHidden = new Set<string>(Object.values(githubAppEnv));

/**
 * Builds a child environment: `base` without GitHub App credentials,
 * prompt-disabling defaults, then `overrides`, where an `undefined` override
 * removes the variable.
 */
export function childEnvironment(base: Environment, overrides: CommandOptions["env"]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({
    ...base,
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...overrides,
  })) {
    if (value !== undefined && !childOnlyHidden.has(name)) env[name] = value;
  }
  return env;
}

/**
 * Creates a command runner over `node:child_process`. Commands inherit
 * `baseEnv` (default `process.env`) minus GitHub App credentials; stderr is
 * discarded so secrets in tool diagnostics never reach journals.
 */
export function createCommandRunner(baseEnv: Environment = process.env): Command {
  return ({ executable, args, input, env, timeoutMs = defaultCommandTimeoutMs, cwd }) =>
    new Promise<string>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(executable, [...args], {
          cwd,
          env: childEnvironment(baseEnv, env),
          stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
          timeout: timeoutMs,
          killSignal: "SIGKILL",
        });
      } catch {
        reject(new PoolError(`${executable} failed to run`));
        return;
      }
      const chunks: Buffer[] = [];
      let started = false;
      child.on("spawn", () => {
        started = true;
      });
      child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", () => {
        reject(
          started
            ? new PoolError(`${executable} failed while awaiting its result`, { outcomeUnknown: true })
            : new PoolError(`${executable} failed to run`),
        );
      });
      child.on("close", (status, signal) => {
        if (status === 0) {
          resolve(Buffer.concat(chunks).toString("utf8"));
          return;
        }
        reject(
          new PoolError(
            signal === null
              ? `${executable} failed with exit status ${status}`
              : `${executable} was stopped by ${signal}`,
            { outcomeUnknown: true },
          ),
        );
      });
      if (input !== undefined) {
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(input);
      }
    });
}

/** Expands a leading `~/` or `%h/` (systemd style) to the home directory. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~" || path === "%h") return home;
  if (path.startsWith("~/") || path.startsWith("%h/")) return join(home, path.slice(2));
  return path;
}

const envLine = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/**
 * Parses simple `KEY=VALUE` lines (systemd `EnvironmentFile=` subset): blank
 * lines and `#` or `;` comments are skipped, and one pair of matching outer
 * quotes is removed. No interpolation.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const match = envLine.exec(line);
    if (match === null) continue;
    const name = match[1] as string;
    let value = (match[2] as string).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    env[name] = value;
  }
  return env;
}

/**
 * The environment for `gh` and collectors: `base`, then the pool's
 * `envFile`, with `extraPath` prepended to `PATH`. A missing or unreadable
 * env file fails closed with its path, never its contents.
 */
export async function poolEnvironment(
  config: Pick<PoolConfig, "envFile" | "extraPath">,
  base: Environment = process.env,
  home: string = homedir(),
): Promise<Record<string, string | undefined>> {
  const env: Record<string, string | undefined> = { ...base };
  if (config.envFile !== undefined) {
    const path = expandHome(config.envFile, home);
    if (!isAbsolute(path)) throw new PoolError(`envFile must be an absolute path: ${config.envFile}`);
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch {
      throw new PoolError(`Unable to read envFile ${path}`);
    }
    Object.assign(env, parseEnvFile(text));
  }
  if (config.extraPath !== undefined && config.extraPath.length > 0) {
    const extra = config.extraPath.map((entry) => expandHome(entry, home));
    env["PATH"] = [...extra, ...(env["PATH"] ?? "").split(delimiter).filter((entry) => entry !== "")].join(
      delimiter,
    );
  }
  return env;
}
