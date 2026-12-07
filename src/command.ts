import * as Effect from "effect/Effect";
import { PoolError } from "./errors";
import { githubAppEnv } from "./github-auth";
import type { Command, CommandOptions } from "./types";

export const defaultCommandTimeoutMs = 90_000;

const childOnlyHidden = new Set<string>(Object.values(githubAppEnv));

/**
 * Builds a child environment: the parent environment without GitHub App
 * credentials, prompt-disabling defaults, then `overrides`, where an
 * `undefined` override removes the variable.
 */
export function childEnvironment(
  base: Readonly<Record<string, string | undefined>>,
  overrides: CommandOptions["env"],
): Record<string, string> {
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

export const runCommand: Command = Effect.fn("IssuePool.runCommand")(function* ({
  executable,
  args,
  input,
  env,
  timeoutMs = defaultCommandTimeoutMs,
}) {
  const failed = () => PoolError.make({ message: `${executable} failed to run` });
  const child = yield* Effect.try({
    try: () =>
      Bun.spawn([executable, ...args], {
        stdin: input === undefined ? "ignore" : new Blob([input]),
        stdout: "pipe",
        stderr: "ignore",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        env: childEnvironment(Bun.env, env),
      }),
    catch: failed,
  });
  const unconfirmed = () => PoolError.make({
    message: `${executable} failed while awaiting its result`,
    outcomeUnknown: true,
  });
  return yield* Effect.gen(function* () {
    const [output, status] = yield* Effect.all(
      [
        Effect.tryPromise({ try: () => new Response(child.stdout).text(), catch: unconfirmed }),
        Effect.tryPromise({ try: () => child.exited, catch: unconfirmed }),
      ],
      { concurrency: 2 },
    );
    if (status !== 0) {
      return yield* PoolError.make({
        message: `${executable} failed with exit status ${status}`,
        outcomeUnknown: true,
      });
    }
    return output;
  }).pipe(Effect.onInterrupt(() => Effect.sync(() => child.kill())));
});
