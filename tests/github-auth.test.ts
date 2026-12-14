import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnvironment, createCommandRunner } from "../src/command.ts";
import { isPoolError, PoolError } from "../src/errors.ts";
import {
  type GitHubFetch,
  githubAppEnv,
  isGitHubRepositorySlug,
  readGitHubAppSettings,
  resolveGitHubAuth,
  signGitHubAppJwt,
  withGitHubAuth,
  withoutGitHubTokens,
} from "../src/github-auth.ts";
import type { Command, CommandOptions } from "../src/types.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const installationToken = "ghs_installationTokenSecret123";
const bot = { id: 424242, login: "acme-pool[bot]", type: "Bot" };
const now = Date.UTC(2026, 0, 1, 12, 0, 0);

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "issue-pool-auth-")));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const decodeSegment = (segment: string) =>
  JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<string, unknown>;

interface FetchCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
}

const fakeGitHub = (
  overrides: { readonly status?: Record<string, number>; readonly body?: Record<string, string> } = {},
) => {
  const calls: FetchCall[] = [];
  const fetch: GitHubFetch = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, headers: { ...(init.headers as Record<string, string>) } });
    const status = overrides.status?.[`${method} ${url}`];
    if (status !== undefined) return new Response("{}", { status });
    const body = overrides.body?.[`${method} ${url}`];
    if (body !== undefined) return new Response(body);
    if (method === "GET" && url === "https://api.github.com/repos/Acme/App/installation") {
      return new Response(JSON.stringify({ id: 77, account: { login: "Acme" } }));
    }
    if (method === "POST" && url === "https://api.github.com/app/installations/77/access_tokens") {
      return new Response(JSON.stringify({ token: installationToken, expires_at: "2026-01-01T13:00:00Z" }), {
        status: 201,
      });
    }
    if (method === "GET" && url === "https://api.github.com/app") {
      return new Response(JSON.stringify({ id: 12, slug: "acme-pool", name: "Acme Pool" }));
    }
    if (method === "GET" && url === "https://api.github.com/users/acme-pool%5Bbot%5D") {
      return new Response(JSON.stringify(bot));
    }
    return new Response("{}", { status: 404 });
  };
  return { calls, fetch };
};

const appEnv = (extra: Record<string, string | undefined> = {}) => ({
  [githubAppEnv.appId]: "12",
  [githubAppEnv.installationId]: "77",
  [githubAppEnv.privateKey]: pem,
  ...extra,
});

const noCommands: Command = async ({ executable, args }) => {
  throw new Error(`Unexpected command ${executable} ${args.join(" ")}`);
};

/** Awaits an expected failure, requires a PoolError, and serializes everything it would expose. */
const failureMessage = async (promise: Promise<unknown>) => {
  let error: unknown;
  try {
    await promise;
  } catch (cause) {
    error = cause;
  }
  if (error === undefined) throw new Error("expected failure");
  expect(isPoolError(error)).toBe(true);
  const failure = error as PoolError;
  return JSON.stringify({ message: failure.message, cause: String(failure.cause), stack: failure.stack });
};

describe("GitHub App JWT", () => {
  test("signs RS256 with iat 60s in the past, exp 9 minutes ahead and iss = app id", () => {
    const jwt = signGitHubAppJwt({ appId: 12, privateKey, now });
    const [header, claims, signature] = jwt.split(".");
    expect(decodeSegment(header!)).toEqual({ alg: "RS256", typ: "JWT" });
    const seconds = now / 1000;
    expect(decodeSegment(claims!)).toEqual({ iat: seconds - 60, exp: seconds + 540, iss: 12 });
    expect(
      verify("sha256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature!, "base64url")),
    ).toBe(true);
  });
});

describe("resolveGitHubAuth in App mode", () => {
  test("mints an installation token and resolves the bot actor", async () => {
    const github = fakeGitHub();
    const auth = await resolveGitHubAuth({ env: appEnv(), run: noCommands, fetch: github.fetch, now: () => now });
    expect(auth).toEqual({ mode: "app", env: { GH_TOKEN: installationToken }, actor: bot, expiresAt: "2026-01-01T13:00:00Z" });
    expect(github.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://api.github.com/app/installations/77/access_tokens",
      "GET https://api.github.com/app",
      "GET https://api.github.com/users/acme-pool%5Bbot%5D",
    ]);
    const [mint, app, user] = github.calls;
    const jwt = mint!.headers["Authorization"]!.replace(/^Bearer /, "");
    expect(decodeSegment(jwt.split(".")[1]!)["iss"]).toBe(12);
    expect(app!.headers["Authorization"]).toBe(`Bearer ${jwt}`);
    expect(user!.headers["Authorization"]).toBe(`Bearer ${installationToken}`);
    for (const call of github.calls) {
      expect(call.headers["Accept"]).toBe("application/vnd.github+json");
      expect(call.headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
    }
  });

  test("resolves the installation for the repository when no installation ID is set", async () => {
    const github = fakeGitHub();
    const auth = await resolveGitHubAuth({
      env: appEnv({ [githubAppEnv.installationId]: undefined }),
      run: noCommands,
      repo: "Acme/App",
      fetch: github.fetch,
      now: () => now,
    });
    expect(auth).toEqual({ mode: "app", env: { GH_TOKEN: installationToken }, actor: bot, expiresAt: "2026-01-01T13:00:00Z" });
    expect(github.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET https://api.github.com/repos/Acme/App/installation",
      "POST https://api.github.com/app/installations/77/access_tokens",
      "GET https://api.github.com/app",
      "GET https://api.github.com/users/acme-pool%5Bbot%5D",
    ]);
    const [lookup, mint, app, user] = github.calls;
    const jwt = lookup!.headers["Authorization"]!.replace(/^Bearer /, "");
    expect(decodeSegment(jwt.split(".")[1]!)["iss"]).toBe(12);
    expect(mint!.headers["Authorization"]).toBe(`Bearer ${jwt}`);
    expect(app!.headers["Authorization"]).toBe(`Bearer ${jwt}`);
    expect(user!.headers["Authorization"]).toBe(`Bearer ${installationToken}`);
  });

  test("an explicit installation ID skips the repository lookup", async () => {
    const github = fakeGitHub({
      status: { "GET https://api.github.com/repos/Acme/App/installation": 500 },
    });
    const auth = await resolveGitHubAuth({ env: appEnv(), run: noCommands, repo: "Acme/App", fetch: github.fetch });
    expect(auth.actor).toEqual(bot);
    expect(github.calls.map((call) => call.url)).not.toContain(
      "https://api.github.com/repos/Acme/App/installation",
    );
  });

  test.each([
    ["App not installed", { status: { "GET https://api.github.com/repos/Acme/App/installation": 404 } }, "returned 404"],
    ["malformed payload", { body: { "GET https://api.github.com/repos/Acme/App/installation": '{"id":"77"}' } }, "unexpected response"],
    ["non-JSON payload", { body: { "GET https://api.github.com/repos/Acme/App/installation": "<html>" } }, "unexpected response"],
    ["non-positive ID", { body: { "GET https://api.github.com/repos/Acme/App/installation": '{"id":0}' } }, "invalid installation ID"],
  ] as const)("fails closed when the installation lookup fails: %s", async (_name, overrides, detail) => {
    const github = fakeGitHub(overrides);
    const message = await failureMessage(
      resolveGitHubAuth({
        env: appEnv({ [githubAppEnv.installationId]: undefined }),
        run: noCommands,
        repo: "Acme/App",
        fetch: github.fetch,
      }),
    );
    expect(message).toContain("Unable to resolve the GitHub App installation for Acme/App");
    expect(message).toContain(githubAppEnv.installationId);
    expect(message).toContain(detail);
    expect(message).not.toContain("eyJ");
    expect(github.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET https://api.github.com/repos/Acme/App/installation",
    ]);
  });

  test.each([[undefined], ["not-a-slug"], ["Acme/App/extra"]])(
    "fails closed without a valid repository to resolve the installation (%p)",
    async (repo) => {
      const github = fakeGitHub();
      const message = await failureMessage(
        resolveGitHubAuth({
          env: appEnv({ [githubAppEnv.installationId]: undefined }),
          run: noCommands,
          repo,
          fetch: github.fetch,
        }),
      );
      expect(message).toContain(githubAppEnv.installationId);
      expect(message).toContain("no valid owner/name repository");
      expect(github.calls).toEqual([]);
    },
  );

  test("accepts an inline key with literal \\n escapes", async () => {
    const github = fakeGitHub();
    const auth = await resolveGitHubAuth({
      env: appEnv({ [githubAppEnv.privateKey]: pem.replaceAll("\n", "\\n") }),
      run: noCommands,
      fetch: github.fetch,
    });
    expect(auth.actor).toEqual(bot);
  });

  test("reads a 0600 key file and refuses one readable by group or others", async () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "app.pem");
    writeFileSync(keyPath, pem);
    chmodSync(keyPath, 0o600);
    const env = appEnv({ [githubAppEnv.privateKey]: undefined, [githubAppEnv.privateKeyFile]: keyPath });
    const ok = await resolveGitHubAuth({ env, run: noCommands, fetch: fakeGitHub().fetch });
    expect(ok.mode).toBe("app");

    chmodSync(keyPath, 0o640);
    const github = fakeGitHub();
    const message = await failureMessage(resolveGitHubAuth({ env, run: noCommands, fetch: github.fetch }));
    expect(message).toContain("accessible by group or others (mode 0640)");
    expect(message).toContain(githubAppEnv.privateKeyFile);
    expect(message).not.toContain("PRIVATE KEY");
    expect(github.calls).toEqual([]);
  });

  test("reports HTTP failures by method, path and status only", async () => {
    const github = fakeGitHub({
      status: { "GET https://api.github.com/users/acme-pool%5Bbot%5D": 403 },
    });
    const message = await failureMessage(
      resolveGitHubAuth({ env: appEnv(), run: noCommands, fetch: github.fetch }),
    );
    expect(message).toContain("GitHub API GET /users/acme-pool%5Bbot%5D returned 403");
    expect(message).not.toContain(installationToken);
    expect(message).not.toContain("eyJ");
  });

  test("rejects an App identity that does not match the configured App ID", async () => {
    const message = await failureMessage(
      resolveGitHubAuth({
        env: appEnv({ [githubAppEnv.appId]: "13" }),
        run: noCommands,
        fetch: fakeGitHub().fetch,
      }),
    );
    expect(message).toContain("Unexpected GitHub App identity");
  });
});

describe("resolveGitHubAuth configuration", () => {
  const secret = "-----BEGIN PRIVATE KEY-----\nsupersecretvalue\n-----END PRIVATE KEY-----";
  test.each([
    [{ [githubAppEnv.appId]: "12" }, [githubAppEnv.privateKeyFile, githubAppEnv.privateKey]],
    [{ [githubAppEnv.privateKey]: secret }, [githubAppEnv.appId]],
    [{ [githubAppEnv.installationId]: "77" }, [githubAppEnv.appId, githubAppEnv.privateKeyFile, githubAppEnv.privateKey]],
    [{ [githubAppEnv.appId]: "12", [githubAppEnv.installationId]: "77" }, [githubAppEnv.privateKeyFile]],
    [
      { [githubAppEnv.appId]: "12", [githubAppEnv.installationId]: "77", [githubAppEnv.privateKey]: secret, [githubAppEnv.privateKeyFile]: "/secret/path.pem" },
      [githubAppEnv.privateKeyFile, githubAppEnv.privateKey],
    ],
    [{ [githubAppEnv.appId]: "0x1", [githubAppEnv.installationId]: "77", [githubAppEnv.privateKey]: secret }, [githubAppEnv.appId]],
    [{ [githubAppEnv.appId]: "12", [githubAppEnv.installationId]: "-7", [githubAppEnv.privateKey]: secret }, [githubAppEnv.installationId]],
  ])("partial or conflicting App variables fail closed (%#)", async (env, names) => {
    const github = fakeGitHub();
    const message = await failureMessage(
      resolveGitHubAuth({ env: { GH_TOKEN: "gho_ambient", ...env }, run: noCommands, fetch: github.fetch }),
    );
    for (const name of names) expect(message).toContain(name);
    expect(message).not.toContain("supersecretvalue");
    expect(message).not.toContain("/secret/path.pem");
    expect(message).not.toContain("gho_ambient");
    expect(github.calls).toEqual([]);
  });

  test("rejects an inline value that is not a PEM key without echoing it", async () => {
    const message = await failureMessage(
      resolveGitHubAuth({
        env: appEnv({ [githubAppEnv.privateKey]: "not-a-key-supersecretvalue" }),
        run: noCommands,
        fetch: fakeGitHub().fetch,
      }),
    );
    expect(message).toContain("not a valid PEM private key");
    expect(message).not.toContain("supersecretvalue");
  });
});

describe("resolveGitHubAuth in ambient mode", () => {
  test("uses gh api user only when the actor is requested", async () => {
    const calls: CommandOptions[] = [];
    const run: Command = async (options) => {
      calls.push(options);
      return JSON.stringify({ id: 7, login: "filip", type: "User", name: "ignored" });
    };
    const github = fakeGitHub();
    const lazy = await resolveGitHubAuth({ env: { GH_TOKEN: "gho_x", [githubAppEnv.appId]: "" }, run, fetch: github.fetch });
    expect(lazy).toEqual({ mode: "ambient", env: {}, actor: null });
    expect(calls).toEqual([]);

    const eager = await resolveGitHubAuth({ env: {}, run, fetch: github.fetch, resolveActor: true });
    expect(eager).toEqual({ mode: "ambient", env: {}, actor: { id: 7, login: "filip", type: "User" } });
    expect(calls.map((c) => [c.executable, ...c.args])).toEqual([
      ["gh", "api", "--hostname", "github.com", "user"],
    ]);
    expect(github.calls).toEqual([]);
  });
});

describe("withGitHubAuth", () => {
  test("adds the auth environment to gh only", async () => {
    const calls: CommandOptions[] = [];
    const run: Command = async (options) => (calls.push(options), "");
    const wrapped = withGitHubAuth(run, { GH_TOKEN: installationToken });
    await wrapped({ executable: "gh", args: ["api", "x"], env: { GH_TOKEN: "other", A: "1" } });
    await wrapped({ executable: "/usr/bin/gh", args: ["api", "y"] });
    await wrapped({ executable: "git", args: ["status"] });
    await wrapped({ executable: "t3", args: ["thread"], env: { B: "2" } });
    expect(calls.map((c) => c.env)).toEqual([
      { GH_TOKEN: installationToken, A: "1" },
      { GH_TOKEN: installationToken },
      undefined,
      { B: "2" },
    ]);
    expect(withGitHubAuth(run, {})).toBe(run);
  });

  test("withoutGitHubTokens removes ambient tokens from every command", async () => {
    const calls: CommandOptions[] = [];
    const run: Command = async (options) => (calls.push(options), "");
    await withoutGitHubTokens(run)({ executable: "t3", args: [], env: { A: "1" } });
    expect(calls[0]?.env).toEqual({ A: "1", GH_TOKEN: undefined, GITHUB_TOKEN: undefined });
  });
});

describe("child process environment", () => {
  test("drops GitHub App variables and undefined overrides", () => {
    const env = childEnvironment(
      { PATH: "/bin", GH_TOKEN: "gho_x", GITHUB_TOKEN: "ghp_y", ...appEnv(), [githubAppEnv.privateKeyFile]: "/k.pem" },
      { GITHUB_TOKEN: undefined, B: "2" },
    );
    expect(env).toEqual({ PATH: "/bin", GH_TOKEN: "gho_x", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", B: "2" });
  });

  test("the command runner never hands App credentials to a spawned child", async () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, appEnv(), { [githubAppEnv.privateKeyFile]: "/k.pem", GH_TOKEN: "gho_ambient" });
      const out = await createCommandRunner()({
        executable: "env",
        args: [],
        env: { GH_TOKEN: undefined, EXTRA: "1" },
      });
      expect(out).toContain("EXTRA=1");
      expect(out).not.toContain("ISSUE_POOL_GITHUB");
      expect(out).not.toContain("PRIVATE KEY");
      expect(out).not.toContain("gho_ambient");
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });
});

describe("GitHub App settings and helpers", () => {
  test("readGitHubAppSettings returns settings synchronously, null when unset, and throws PoolError", () => {
    expect(readGitHubAppSettings({ GH_TOKEN: "gho_x" })).toBeNull();
    expect(readGitHubAppSettings(appEnv({ [githubAppEnv.installationId]: " 77 " }))).toEqual({
      appId: 12,
      installationId: 77,
      privateKey: { kind: "inline", pem },
    });
    expect(
      readGitHubAppSettings({ [githubAppEnv.appId]: "12", [githubAppEnv.privateKeyFile]: "/k.pem" }),
    ).toEqual({ appId: 12, installationId: undefined, privateKey: { kind: "file", path: "/k.pem" } });
    expect(() => readGitHubAppSettings({ [githubAppEnv.appId]: "12" })).toThrow(PoolError);
  });

  test("isGitHubRepositorySlug accepts owner/name only", () => {
    expect(isGitHubRepositorySlug("Acme/App")).toBe(true);
    expect(isGitHubRepositorySlug("acme-co/my.repo_1")).toBe(true);
    for (const slug of ["Acme", "Acme/App/x", "-acme/App", "Acme/..", "Acme/.", " Acme/App", "Acme/App\n"]) {
      expect(isGitHubRepositorySlug(slug)).toBe(false);
    }
  });

  test("omits expiresAt when the token response has none and reports fetch failures", async () => {
    const github = fakeGitHub({
      body: { "POST https://api.github.com/app/installations/77/access_tokens": JSON.stringify({ token: installationToken }) },
    });
    const auth = await resolveGitHubAuth({ env: appEnv(), run: noCommands, fetch: github.fetch });
    expect(auth).toEqual({ mode: "app", env: { GH_TOKEN: installationToken }, actor: bot });
    expect("expiresAt" in auth).toBe(false);

    const broken: GitHubFetch = async () => {
      throw new Error("socket hang up with secret detail");
    };
    const message = await failureMessage(resolveGitHubAuth({ env: appEnv(), run: noCommands, fetch: broken }));
    expect(message).toContain("GitHub API POST /app/installations/77/access_tokens failed to respond");
    expect(message).not.toContain("secret detail");

    const malformed = fakeGitHub({ body: { "GET https://api.github.com/app": JSON.stringify({ id: "12", slug: "acme-pool" }) } });
    expect(
      await failureMessage(resolveGitHubAuth({ env: appEnv(), run: noCommands, fetch: malformed.fetch })),
    ).toContain("GitHub API GET /app returned an unexpected response");
  });

  test("github-auth imports neither effect nor Bun runtime APIs", () => {
    const source = readFileSync(new URL("../src/github-auth.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+["']effect/);
    expect(source).not.toContain("bun:");
    expect(source).not.toContain("Bun.spawn");
  });
});

test("ambient tokens without /user can still dispatch unless identity is required", async () => {
  const { createServicesFactory } = await import("../src/runtime.ts");
  const dir = makeTempDir();
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  *" user") exit 1 ;;
  *"repos/acme/app") echo '{"id":7,"full_name":"acme/app","owner":{"id":3}}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const config = {
    repo: "acme/app", labels: ["planned"], extraPath: [dir], workflow: { name: "test" },
    worker: { title: () => "worker", brief: () => "work" },
  };
  const services = createServicesFactory();
  const { tracker, actor } = await services(config);
  expect(actor).toBeNull();
  expect(tracker.workerClaimBoundary).toBeUndefined();
  expect(tracker.workerClaimEvent).toBeUndefined();
  expect((await tracker.resolveRepository()).id).toBe(7);
  for (const strict of [{ trustedAuthors: [7] }, { reporterId: 7 }, { worker: { ...config.worker, autoRecover: true } }]) {
    await expect(services({ ...config, ...strict })).rejects.toThrow();
  }
});

test("a failed optional identity lookup is retried and only verified services are cached", async () => {
  const { createServicesFactory } = await import("../src/runtime.ts");
  const dir = makeTempDir();
  const marker = join(dir, "attempted");
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$*" in
  *" user")
    if [ ! -f "${marker}" ]; then touch "${marker}"; exit 1; fi
    echo '{"id":9,"login":"bot","type":"User"}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const config = {
    repo: "acme/app", labels: ["planned"], extraPath: [dir], workflow: { name: "test" },
    worker: { title: () => "worker", brief: () => "work" },
  };
  const services = createServicesFactory(() => 0);
  expect((await services(config)).actor).toBeNull();
  const verified = await services(config);
  expect(verified.actor?.id).toBe(9);
  expect(verified.tracker.workerClaimBoundary).toBeFunction();
  expect(verified.tracker.workerClaimEvent).toBeFunction();
  expect(await services(config)).toBe(verified);
});
