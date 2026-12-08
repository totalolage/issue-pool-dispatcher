import type { Command, CommandOptions, PoolConfig } from "./types.ts";
export declare const defaultCommandTimeoutMs = 90000;
export type Environment = Readonly<Record<string, string | undefined>>;
/**
 * Builds a child environment: `base` without GitHub App credentials,
 * prompt-disabling defaults, then `overrides`, where an `undefined` override
 * removes the variable.
 */
export declare function childEnvironment(base: Environment, overrides: CommandOptions["env"]): Record<string, string>;
/**
 * Creates a command runner over `node:child_process`. Commands inherit
 * `baseEnv` (default `process.env`) minus GitHub App credentials; stderr is
 * discarded so secrets in tool diagnostics never reach journals.
 */
export declare function createCommandRunner(baseEnv?: Environment): Command;
/** Expands a leading `~/` or `%h/` (systemd style) to the home directory. */
export declare function expandHome(path: string, home?: string): string;
/**
 * Parses simple `KEY=VALUE` lines (systemd `EnvironmentFile=` subset): blank
 * lines and `#` or `;` comments are skipped, and one pair of matching outer
 * quotes is removed. No interpolation.
 */
export declare function parseEnvFile(text: string): Record<string, string>;
/**
 * The environment for `gh` and collectors: `base`, then the pool's
 * `envFile`, with `extraPath` prepended to `PATH`. A missing or unreadable
 * env file fails closed with its path, never its contents.
 */
export declare function poolEnvironment(config: Pick<PoolConfig, "envFile" | "extraPath">, base?: Environment, home?: string): Promise<Record<string, string | undefined>>;
