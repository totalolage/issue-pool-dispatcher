import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { childEnvironment, runCommand } from "../src/command";
import { resolveRepository } from "../src/github";
import {
  type GitHubFetch,
  githubAppEnv,
  resolveGitHubAuth,
  signGitHubAppJwt,
  withGitHubAuth,
  withoutGitHubTokens,
} from "../src/github-auth";
import { approveEvent, runPool } from "../src/runner";
import { IssueTracker, type IssueTrackerShape, WorkerRunner, type WorkerRunnerShape } from "../src/services";
import { renderSystemdUnits } from "../src/systemd";
import { type Command, type CommandOptions, definePool, type PoolConfig } from "../src/types";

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

const noCommands: Command = ({ executable, args }) =>
  Effect.die(new Error(`Unexpected command ${executable} ${args.join(" ")}`));

const failureMessage = async <A>(effect: Effect.Effect<A, unknown>) => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) throw new Error("expected failure");
  return JSON.stringify(exit.cause);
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
    const auth = await Effect.runPromise(
      resolveGitHubAuth({ env: appEnv(), run: noCommands, fetch: github.fetch, now: () => now }),
    );
    expect(auth).toEqual({ mode: "app", env: { GH_TOKEN: installationToken }, actor: bot });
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
    const auth = await Effect.runPromise(
      resolveGitHubAuth({
        env: appEnv({ [githubAppEnv.installationId]: undefined }),
        run: noCommands,
        repo: "Acme/App",
        fetch: github.fetch,
        now: () => now,
      }),
    );
    expect(auth).toEqual({ mode: "app", env: { GH_TOKEN: installationToken }, actor: bot });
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
    const auth = await Effect.runPromise(
      resolveGitHubAuth({ env: appEnv(), run: noCommands, repo: "Acme/App", fetch: github.fetch }),
    );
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
    const auth = await Effect.runPromise(
      resolveGitHubAuth({
        env: appEnv({ [githubAppEnv.privateKey]: pem.replaceAll("\n", "\\n") }),
        run: noCommands,
        fetch: github.fetch,
      }),
    );
    expect(auth.actor).toEqual(bot);
  });

  test("reads a 0600 key file and refuses one readable by group or others", async () => {
    const dir = makeTempDir();
    const keyPath = join(dir, "app.pem");
    writeFileSync(keyPath, pem);
    chmodSync(keyPath, 0o600);
    const env = appEnv({ [githubAppEnv.privateKey]: undefined, [githubAppEnv.privateKeyFile]: keyPath });
    const ok = await Effect.runPromise(
      resolveGitHubAuth({ env, run: noCommands, fetch: fakeGitHub().fetch }),
    );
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
    const run: Command = (options) =>
      Effect.sync(() => {
        calls.push(options);
        return JSON.stringify({ id: 7, login: "filip", type: "User", name: "ignored" });
      });
    const github = fakeGitHub();
    const lazy = await Effect.runPromise(
      resolveGitHubAuth({ env: { GH_TOKEN: "gho_x", [githubAppEnv.appId]: "" }, run, fetch: github.fetch }),
    );
    expect(lazy).toEqual({ mode: "ambient", env: {}, actor: null });
    expect(calls).toEqual([]);

    const eager = await Effect.runPromise(
      resolveGitHubAuth({ env: {}, run, fetch: github.fetch, resolveActor: true }),
    );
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
    const run: Command = (options) => Effect.sync(() => (calls.push(options), ""));
    const wrapped = withGitHubAuth(run, { GH_TOKEN: installationToken });
    await Effect.runPromise(wrapped({ executable: "gh", args: ["api", "x"], env: { GH_TOKEN: "other", A: "1" } }));
    await Effect.runPromise(wrapped({ executable: "/usr/bin/gh", args: ["api", "y"] }));
    await Effect.runPromise(wrapped({ executable: "git", args: ["status"] }));
    await Effect.runPromise(wrapped({ executable: "t3", args: ["thread"], env: { B: "2" } }));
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
    const run: Command = (options) => Effect.sync(() => (calls.push(options), ""));
    await Effect.runPromise(withoutGitHubTokens(run)({ executable: "t3", args: [], env: { A: "1" } }));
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

  test("runCommand never hands App credentials to a spawned child", async () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, appEnv(), { [githubAppEnv.privateKeyFile]: "/k.pem", GH_TOKEN: "gho_ambient" });
      const out = await Effect.runPromise(
        runCommand({ executable: "env", args: [], env: { GH_TOKEN: undefined, EXTRA: "1" } }),
      );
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

describe("resolveRepository reporterId", () => {
  const run: Command = ({ executable, args }) =>
    Effect.sync(() => {
      if (executable === "gh" && args.includes("repos/Acme/App")) {
        return JSON.stringify({ id: 1, full_name: "Acme/App", owner: { id: 2, type: "Organization" } });
      }
      throw new Error(`Unexpected command ${executable} ${args.join(" ")}`);
    });

  test("matches the resolved actor ID", async () => {
    const repo = await Effect.runPromise(
      resolveRepository({ run, slug: "Acme/App", reporterId: bot.id, authenticatedActorId: bot.id }),
    );
    expect(repo.id).toBe(1);
  });

  test("rejects a different actor", async () => {
    const message = await failureMessage(
      resolveRepository({ run, slug: "Acme/App", reporterId: bot.id, authenticatedActorId: 7 }),
    );
    expect(message).toContain("does not match the configured reporterId");
  });

  test("fails closed when no actor was resolved", async () => {
    const message = await failureMessage(resolveRepository({ run, slug: "Acme/App", reporterId: bot.id }));
    expect(message).toContain("authenticated GitHub actor was not resolved");
  });

  test("ignores the actor when reporterId is unset", async () => {
    const repo = await Effect.runPromise(resolveRepository({ run, slug: "Acme/App" }));
    expect(repo.full_name).toBe("Acme/App");
  });
});

describe("runner GitHub authentication", () => {
  const makeProject = () => {
    const root = makeTempDir();
    mkdirSync(join(root, "userdata"));
    const db = new Database(join(root, "userdata", "statev2.sqlite"));
    db.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT)");
    db.query("INSERT INTO projection_projects VALUES ('project', ?, NULL, NULL)").run(root);
    db.close();
    return root;
  };
  const recordingRun = (calls: CommandOptions[]): Command => (options) =>
    Effect.sync(() => {
      calls.push(options);
      const { executable, args } = options;
      if (executable === "gh" && args.includes("repos/Acme/App")) {
        return JSON.stringify({ id: 1, full_name: "Acme/App", owner: { id: 2, type: "Organization" } });
      }
      if (executable === "git" && args.includes("get-url")) return "git@github.com:Acme/App.git";
      if (executable === "git" && args.includes("fetch")) return "";
      if (executable === "t3") return "";
      throw new Error(`Unexpected command ${executable} ${args.join(" ")}`);
    });
  const config = (extra: Partial<PoolConfig> = {}) =>
    definePool({
      repo: "Acme/App",
      labels: ["planned"],
      worker: { title: ({ issue }) => `#${issue}`, brief: () => "go" },
      ...extra,
    });
  const provideHome = (root: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_HOME: root }))),
        Effect.provide(BunServices.layer),
        Effect.scoped,
      );
  const unused = <T extends object>(name: string, members: Partial<T>) =>
    new Proxy(members, {
      get: (target, key) =>
        key in target ? target[key as keyof T] : () => Effect.die(new Error(`${name}.${String(key)} called`)),
    }) as T;

  test("runPool gives the installation token to GitHub commands and collectors, not to git or T3", async () => {
    const root = makeProject();
    const calls: CommandOptions[] = [];
    const github = fakeGitHub();
    const result = await Effect.runPromise(
      runPool({
        apply: false,
        projectPath: root,
        config: config({
          reporterId: bot.id,
          intake: {
            collectors: [
              {
                name: "probe",
                collect: ({ run }) =>
                  Effect.gen(function* () {
                    yield* run({ executable: "gh", args: ["api", "--hostname", "github.com", "repos/Acme/App"] });
                    yield* run({ executable: "t3", args: ["noop"] });
                    return [];
                  }),
              },
            ],
          },
        }),
        env: appEnv({ GH_TOKEN: "gho_ambient" }),
        fetch: github.fetch,
        run: recordingRun(calls),
      }).pipe(
        Effect.provideService(IssueTracker, unused<IssueTrackerShape>("tracker", { list: Effect.succeed([]), ensureClaimLabel: Effect.void })),
        Effect.provideService(WorkerRunner, unused<WorkerRunnerShape>("runner", {})),
        provideHome(root),
      ),
    );
    expect(result.repo).toBe("Acme/App");
    expect(github.calls).toHaveLength(3);
    const gh = calls.filter((c) => c.executable === "gh");
    expect(gh.length).toBeGreaterThanOrEqual(2);
    for (const call of gh) expect(call.env).toEqual({ GH_TOKEN: installationToken });
    for (const call of calls.filter((c) => c.executable !== "gh")) expect(call.env).toBeUndefined();
    expect(calls.some((c) => c.executable === "t3")).toBe(true);
  });

  test("approveEvent checks reporterId against the App bot", async () => {
    const root = makeProject();
    const statePath = join(root, "state", "pool.sqlite");
    const approve = (reporterId: number) =>
      approveEvent({
        config: config({ reporterId }),
        projectPath: root,
        statePath,
        eventId: 5,
        env: appEnv(),
        fetch: fakeGitHub().fetch,
        run: recordingRun([]),
      }).pipe(provideHome(root));
    expect(await failureMessage(approve(bot.id + 1))).toContain("does not match the configured reporterId");
    expect(await failureMessage(approve(bot.id))).toContain("not parked in this pool");
  });

  test("approveEvent resolves the App installation for the configured repository", async () => {
    const root = makeProject();
    const github = fakeGitHub();
    const message = await failureMessage(
      approveEvent({
        config: config({ reporterId: bot.id }),
        projectPath: root,
        statePath: join(root, "state", "pool.sqlite"),
        eventId: 5,
        env: appEnv({ [githubAppEnv.installationId]: undefined }),
        fetch: github.fetch,
        run: recordingRun([]),
      }).pipe(provideHome(root)),
    );
    expect(message).toContain("not parked in this pool");
    expect(github.calls[0]?.url).toBe("https://api.github.com/repos/Acme/App/installation");
  });

  test("verifies a stale pre-rename origin through gh with the installation token", async () => {
    const root = makeProject();
    const calls: CommandOptions[] = [];
    const base = recordingRun(calls);
    const run: Command = (options) => {
      const { executable, args } = options;
      if (executable === "git" && args.includes("get-url")) {
        return Effect.sync(() => (calls.push(options), "git@github.com:Acme/OldApp.git"));
      }
      if (executable === "gh" && args.includes("repos/Acme/OldApp")) {
        return Effect.sync(() => {
          calls.push(options);
          if (options.env?.["GH_TOKEN"] !== installationToken) throw new Error("no credential");
          return JSON.stringify({ id: 1, full_name: "Acme/App", owner: { id: 2, type: "Organization" } });
        });
      }
      return base(options);
    };
    const message = await failureMessage(
      approveEvent({
        config: config(),
        projectPath: root,
        statePath: join(root, "state", "pool.sqlite"),
        eventId: 5,
        env: appEnv(),
        fetch: fakeGitHub().fetch,
        run,
      }).pipe(provideHome(root)),
    );
    expect(message).toContain("not parked in this pool");
    expect(calls.some((c) => c.args.includes("repos/Acme/OldApp"))).toBe(true);
    expect(calls.filter((c) => c.executable === "git").every((c) => c.env === undefined)).toBe(true);
  });

  test("ambient mode resolves the actor when only trustedHumanActorIds is set", async () => {
    const root = makeProject();
    const calls: CommandOptions[] = [];
    const base = recordingRun(calls);
    const run: Command = (options) =>
      options.executable === "gh" && options.args.at(-1) === "user"
        ? Effect.sync(() => (calls.push(options), JSON.stringify({ id: 7, login: "filip", type: "User" })))
        : base(options);
    await Effect.runPromise(
      runPool({
        apply: false,
        projectPath: root,
        config: config({
          approval: { humanName: "Filip", trustedHumanActorIds: [9], brief: () => "approve" },
        }),
        env: {},
        run,
      }).pipe(
        Effect.provideService(IssueTracker, unused<IssueTrackerShape>("tracker", { list: Effect.succeed([]), ensureClaimLabel: Effect.void })),
        Effect.provideService(WorkerRunner, unused<WorkerRunnerShape>("runner", {})),
        provideHome(root),
      ),
    );
    expect(calls.filter((c) => c.args.at(-1) === "user")).toHaveLength(1);
  });

  test("ambient mode resolves the actor with gh api user when reporterId is set", async () => {
    const root = makeProject();
    const calls: CommandOptions[] = [];
    const base = recordingRun(calls);
    const run: Command = (options) =>
      options.executable === "gh" && options.args.at(-1) === "user"
        ? Effect.sync(() => (calls.push(options), JSON.stringify({ id: 7, login: "filip", type: "User" })))
        : base(options);
    const message = await failureMessage(
      approveEvent({
        config: config({ reporterId: 8 }),
        projectPath: root,
        statePath: join(root, "state", "pool.sqlite"),
        eventId: 5,
        env: {},
        run,
      }).pipe(provideHome(root)),
    );
    expect(message).toContain("does not match the configured reporterId");
    expect(calls[0]?.args).toEqual(["api", "--hostname", "github.com", "user"]);
    expect(calls.every((c) => c.env === undefined)).toBe(true);
  });
});

describe("systemd EnvironmentFile", () => {
  const config = (environmentFile?: string) =>
    definePool({
      repo: "Acme/App",
      labels: ["planned"],
      worker: { title: ({ issue }) => `#${issue}`, brief: () => "go" },
      systemd: { serviceName: "acme-issue-pool", ...(environmentFile === undefined ? {} : { environmentFile }) },
    });

  test("renders EnvironmentFile from config", () => {
    const units = renderSystemdUnits(config("/etc/issue-pool/acme 100%.env"), { projectRoot: "/srv/acme" });
    expect(units.serviceContent).toContain("\nEnvironmentFile=/etc/issue-pool/acme 100%%.env\n");
    expect(units.serviceContent).not.toContain("EnvironmentFile=-");
  });

  test("the option overrides the config path", () => {
    const units = renderSystemdUnits(config("/etc/issue-pool/config.env"), {
      projectRoot: "/srv/acme",
      environmentFile: "/run/secrets/acme.env",
    });
    expect(units.serviceContent).toContain("\nEnvironmentFile=/run/secrets/acme.env\n");
    expect(units.serviceContent).not.toContain("config.env");
  });

  test("omits EnvironmentFile when unset", () => {
    const units = renderSystemdUnits(config(), { projectRoot: "/srv/acme" });
    expect(units.serviceContent).not.toContain("EnvironmentFile");
  });

  test.each(["relative.env", "-/etc/acme.env", "/etc/acme.env\nExecStartPre=/bin/sh", "/etc/acme.env ", "/etc/acme.env\\"])(
    "rejects unsafe path %j",
    (path) => {
      expect(() => renderSystemdUnits(config(), { projectRoot: "/srv/acme", environmentFile: path })).toThrow(
        "systemd environment file must be an absolute path",
      );
    },
  );
});
