import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCommandRunner, expandHome, parseEnvFile, poolEnvironment } from "../src/command.ts";
import { isPoolError } from "../src/errors.ts";

describe("env files", () => {
  test("parses KEY=VALUE lines, comments, export and outer quotes", () => {
    expect(parseEnvFile(`# comment
; also comment

A=1
export B = two words
C="quoted # kept"
D='single'
E=a=b
not a line
`)).toEqual({ A: "1", B: "two words", C: "quoted # kept", D: "single", E: "a=b" });
  });

  test("expands ~/ and %h/", () => {
    expect(expandHome("~/x", "/home/u")).toBe("/home/u/x");
    expect(expandHome("%h/.npm-global/bin", "/home/u")).toBe("/home/u/.npm-global/bin");
    expect(expandHome("/abs", "/home/u")).toBe("/abs");
  });

  test("poolEnvironment layers the env file and prepends extraPath", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pool-env-"));
    const file = join(dir, "pool.env");
    await writeFile(file, "ISSUE_POOL_GITHUB_APP_ID=12\nSHARED=file\n");
    const env = await poolEnvironment(
      { envFile: file, extraPath: ["%h/.npm-global/bin", "/opt/bin"] },
      { PATH: "/usr/bin:/bin", SHARED: "base", KEEP: "1" },
      "/home/u",
    );
    expect(env).toEqual({
      PATH: "/home/u/.npm-global/bin:/opt/bin:/usr/bin:/bin",
      SHARED: "file",
      KEEP: "1",
      ISSUE_POOL_GITHUB_APP_ID: "12",
    });
    await expect(poolEnvironment({ envFile: join(dir, "missing.env") }, {})).rejects.toThrow(
      `Unable to read envFile ${join(dir, "missing.env")}`,
    );
    await expect(poolEnvironment({ envFile: "relative.env" }, {})).rejects.toThrow("absolute");
  });
});

describe("createCommandRunner", () => {
  test("returns stdout, feeds stdin and runs in cwd", async () => {
    const run = createCommandRunner({ PATH: process.env["PATH"] });
    expect(await run({ executable: "cat", args: [], input: "hello" })).toBe("hello");
    expect((await run({ executable: "pwd", args: [], cwd: "/" })).trim()).toBe("/");
  });

  test("hides GitHub App credentials and applies overrides", async () => {
    const run = createCommandRunner({
      PATH: process.env["PATH"],
      ISSUE_POOL_GITHUB_APP_PRIVATE_KEY: "secret",
      DROP: "x",
      KEEP: "y",
    });
    const output = await run({ executable: "env", args: [], env: { DROP: undefined, ADDED: "z" } });
    const lines = output.trim().split("\n");
    expect(lines).toContain("KEEP=y");
    expect(lines).toContain("ADDED=z");
    expect(lines).toContain("GH_PROMPT_DISABLED=1");
    expect(lines).toContain("GIT_TERMINAL_PROMPT=0");
    expect(output).not.toContain("secret");
    expect(output).not.toContain("DROP=");
  });

  test("fails with PoolError on exit status, missing binary and timeout", async () => {
    const run = createCommandRunner({ PATH: process.env["PATH"] });
    const failed = await run({ executable: "false", args: [] }).catch((e: unknown) => e);
    expect(isPoolError(failed) && failed.message).toBe("false failed with exit status 1");
    expect(isPoolError(failed) && failed.outcomeUnknown).toBe(true);
    const missing = await run({ executable: "no-such-binary-xyz", args: [] }).catch((e: unknown) => e);
    expect(isPoolError(missing) && missing.message).toBe("no-such-binary-xyz failed to run");
    expect(isPoolError(missing) && missing.outcomeUnknown).toBe(false);
    const slow = await run({ executable: "sleep", args: ["5"], timeoutMs: 100 }).catch((e: unknown) => e);
    expect(isPoolError(slow) && slow.message).toBe("sleep was stopped by SIGKILL");
  });
});
