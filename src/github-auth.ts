import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PoolError } from "./errors";
import { isGitHubRepositorySlug } from "./github";
import type { Command } from "./types";

/** Environment variable names that switch the dispatcher to GitHub App authentication. */
export const githubAppEnv = {
  appId: "ISSUE_POOL_GITHUB_APP_ID",
  installationId: "ISSUE_POOL_GITHUB_INSTALLATION_ID",
  privateKeyFile: "ISSUE_POOL_GITHUB_APP_PRIVATE_KEY_FILE",
  privateKey: "ISSUE_POOL_GITHUB_APP_PRIVATE_KEY",
} as const;

export interface GitHubActor {
  readonly id: number;
  readonly login: string;
  readonly type: string;
}

export interface GitHubAuth {
  readonly mode: "app" | "ambient";
  /** Extra environment for `gh`: `{ GH_TOKEN }` in App mode, empty in ambient mode. */
  readonly env: Readonly<Record<string, string>>;
  readonly actor: GitHubActor | null;
}

export type GitHubPrivateKeySource =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "inline"; readonly pem: string };

export interface GitHubAppSettings {
  readonly appId: number;
  /** Explicit installation ID; when absent it is resolved per repository. */
  readonly installationId?: number | undefined;
  readonly privateKey: GitHubPrivateKeySource;
}

export type GitHubFetch = (url: string, init: RequestInit) => Promise<Response>;

export type ReadPrivateKeyFile = (path: string) => {
  readonly mode: number;
  readonly contents: string;
};

export type GitHubAuthEnv = Readonly<Record<string, string | undefined>>;

const githubApi = "https://api.github.com";
const requestTimeoutMs = 30_000;
const positiveInteger = /^[1-9][0-9]*$/;
const fail = (message: string) => PoolError.make({ message });

const present = (env: GitHubAuthEnv, name: string): string | undefined => {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
};

const readId = (name: string, value: string) => {
  const trimmed = value.trim();
  const id = Number(trimmed);
  return positiveInteger.test(trimmed) && Number.isSafeInteger(id)
    ? Effect.succeed(id)
    : Effect.fail(fail(`${name} must be a positive integer`));
};

/**
 * Reads GitHub App settings from the environment. Returns `null` when none of
 * the App variables is set (ambient `gh` authentication). The installation ID
 * is optional; the App ID and one private key source are required once any
 * App variable is set. A partial or conflicting set fails closed; errors name
 * variables, never their values.
 */
export const readGitHubAppSettings = (
  env: GitHubAuthEnv,
): Effect.Effect<GitHubAppSettings | null, PoolError> =>
  Effect.gen(function* () {
    const appId = present(env, githubAppEnv.appId);
    const installationId = present(env, githubAppEnv.installationId);
    const keyFile = present(env, githubAppEnv.privateKeyFile);
    const inlineKey = present(env, githubAppEnv.privateKey);
    if ([appId, installationId, keyFile, inlineKey].every((value) => value === undefined)) {
      return null;
    }
    if (keyFile !== undefined && inlineKey !== undefined) {
      return yield* fail(
        `GitHub App configuration is conflicting: set only one of ${githubAppEnv.privateKeyFile} or ${githubAppEnv.privateKey}`,
      );
    }
    const missing = [
      ...(appId === undefined ? [githubAppEnv.appId] : []),
      ...(keyFile === undefined && inlineKey === undefined
        ? [`${githubAppEnv.privateKeyFile} or ${githubAppEnv.privateKey}`]
        : []),
    ];
    if (missing.length > 0 || appId === undefined) {
      return yield* fail(`GitHub App configuration is incomplete: missing ${missing.join(", ")}`);
    }
    return {
      appId: yield* readId(githubAppEnv.appId, appId),
      installationId:
        installationId === undefined ? undefined : yield* readId(githubAppEnv.installationId, installationId),
      privateKey:
        keyFile !== undefined
          ? { kind: "file" as const, path: keyFile }
          : { kind: "inline" as const, pem: inlineKey ?? "" },
    } satisfies GitHubAppSettings;
  });

/** Reads a key file through one descriptor so the mode check and the read see the same file. */
export const readPrivateKeyFile: ReadPrivateKeyFile = (path) => {
  // O_NONBLOCK keeps a FIFO from hanging the open; fstat then rejects it.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if ((stat.mode & 0o077) !== 0) return { mode: stat.mode, contents: "" };
    return { mode: stat.mode, contents: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
};

const loadPrivateKey = (
  source: GitHubPrivateKeySource,
  readKey: ReadPrivateKeyFile,
): Effect.Effect<KeyObject, PoolError> =>
  Effect.gen(function* () {
    let pem: string;
    let variable: string;
    if (source.kind === "file") {
      variable = githubAppEnv.privateKeyFile;
      const file = yield* Effect.try({
        try: () => readKey(source.path),
        catch: () => fail(`Unable to read the GitHub App private key file named by ${variable}`),
      });
      if ((file.mode & 0o077) !== 0) {
        const mode = (file.mode & 0o777).toString(8).padStart(4, "0");
        return yield* fail(
          `GitHub App private key file named by ${variable} is accessible by group or others (mode ${mode}); restrict it to 0600`,
        );
      }
      pem = file.contents;
    } else {
      variable = githubAppEnv.privateKey;
      // An EnvironmentFile value may carry the PEM with literal "\n" escapes;
      // PEM text never contains a backslash, so unescaping is always safe.
      pem = source.pem.replaceAll("\\n", "\n");
    }
    const key = yield* Effect.try({
      try: () => createPrivateKey({ key: pem, format: "pem" }),
      catch: () => fail(`The GitHub App private key from ${variable} is not a valid PEM private key`),
    });
    if (key.asymmetricKeyType !== "rsa") {
      return yield* fail(`The GitHub App private key from ${variable} must be an RSA key`);
    }
    return key;
  });

const base64url = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");

/** Signs a GitHub App JWT (RS256): issued 60s in the past, valid for 9 minutes. */
export function signGitHubAppJwt({
  appId,
  privateKey,
  now,
}: {
  readonly appId: number;
  readonly privateKey: KeyObject;
  readonly now: number;
}): string {
  const issuedAt = Math.floor(now / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({ iat: issuedAt - 60, exp: issuedAt + 9 * 60, iss: appId }),
  );
  const signingInput = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(signingInput), privateKey);
  return `${signingInput}.${base64url(signature)}`;
}

const requestGitHub = <A>(
  fetchFn: GitHubFetch,
  method: "GET" | "POST",
  path: string,
  credential: string,
  schema: Schema.Codec<A, unknown, never, never>,
): Effect.Effect<A, PoolError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await fetchFn(`${githubApi}${path}`, {
          method,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${credential}`,
            "User-Agent": "issue-pool-dispatcher",
            "X-GitHub-Api-Version": "2022-11-28",
          },
        });
        return { status: res.status, body: await res.text() };
      },
      catch: () => fail(`GitHub API ${method} ${path} failed to respond`),
    });
    if (response.status < 200 || response.status > 299) {
      return yield* fail(`GitHub API ${method} ${path} returned ${response.status}`);
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(response.body).pipe(
      Effect.mapError(() => fail(`GitHub API ${method} ${path} returned an unexpected response`)),
    );
  });

const ActorSchema = Schema.Struct({ id: Schema.Int, login: Schema.String, type: Schema.String });
const TokenSchema = Schema.Struct({ token: Schema.String });
const InstallationSchema = Schema.Struct({ id: Schema.Int });
const AppSchema = Schema.Struct({ id: Schema.Int, slug: Schema.String });
const appSlug = /^[a-z0-9][a-z0-9-]*$/i;

const validActor = (actor: GitHubActor) =>
  actor.id > 0 && actor.login !== ""
    ? Effect.succeed({ id: actor.id, login: actor.login, type: actor.type } satisfies GitHubActor)
    : Effect.fail(fail("Unexpected GitHub actor identity"));

/** Resolves the account behind the ambient `gh` login (or GH_TOKEN) with `gh api user`. */
export const resolveAmbientActor = (run: Command): Effect.Effect<GitHubActor, PoolError> =>
  run({ executable: "gh", args: ["api", "--hostname", "github.com", "user"] }).pipe(
    Effect.flatMap((body) =>
      Schema.decodeEffect(Schema.fromJsonString(ActorSchema))(body).pipe(
        Effect.mapError(() => fail("Unexpected GitHub user response")),
      ),
    ),
    Effect.flatMap(validActor),
  );

/** Finds the App's installation on `repo` with the App JWT; fails closed if there is none. */
const resolveInstallationId = (
  fetchFn: GitHubFetch,
  jwt: string,
  repo: string | undefined,
): Effect.Effect<number, PoolError> =>
  Effect.gen(function* () {
    if (repo === undefined || !isGitHubRepositorySlug(repo)) {
      return yield* fail(
        `${githubAppEnv.installationId} is not set and no valid owner/name repository was given to resolve the GitHub App installation`,
      );
    }
    const [owner = "", name = ""] = repo.split("/");
    const notInstalled = `Unable to resolve the GitHub App installation for ${repo}; install the App on the repository or set ${githubAppEnv.installationId}`;
    const { id } = yield* requestGitHub(
      fetchFn,
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
      jwt,
      InstallationSchema,
    ).pipe(Effect.mapError((error) => fail(`${notInstalled}: ${error.message}`)));
    if (id < 1) return yield* fail(`${notInstalled}: GitHub returned an invalid installation ID`);
    return id;
  });

/**
 * Resolves how the dispatcher authenticates to GitHub and who it acts as.
 *
 * App mode (App ID and private key set): mints an installation token with an
 * App JWT and resolves the App's bot user with that token. The installation is
 * ISSUE_POOL_GITHUB_INSTALLATION_ID when set, else the App's installation on
 * `repo` (`GET /repos/{owner}/{repo}/installation`), so one App and one
 * EnvironmentFile serve every repository the App is installed on. Ambient mode
 * (no App variables): relies
 * on the caller's `gh` login or GH_TOKEN and resolves the actor only when
 * `resolveActor` is set, because some tokens cannot read `/user`.
 */
export const resolveGitHubAuth = ({
  env,
  run,
  repo,
  fetch: fetchFn = globalThis.fetch,
  now = Date.now,
  readKey = readPrivateKeyFile,
  resolveActor = false,
}: {
  readonly env: GitHubAuthEnv;
  readonly run: Command;
  /** `owner/name` whose App installation is used when no installation ID is set. */
  readonly repo?: string | undefined;
  readonly fetch?: GitHubFetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly readKey?: ReadPrivateKeyFile | undefined;
  readonly resolveActor?: boolean | undefined;
}): Effect.Effect<GitHubAuth, PoolError> =>
  Effect.gen(function* () {
    const settings = yield* readGitHubAppSettings(env);
    if (settings === null) {
      const actor = resolveActor ? yield* resolveAmbientActor(run) : null;
      return { mode: "ambient", env: {}, actor } satisfies GitHubAuth;
    }
    const privateKey = yield* loadPrivateKey(settings.privateKey, readKey);
    const jwt = yield* Effect.try({
      try: () => signGitHubAppJwt({ appId: settings.appId, privateKey, now: now() }),
      catch: () => fail("Unable to sign the GitHub App JWT"),
    });
    const installationId =
      settings.installationId ?? (yield* resolveInstallationId(fetchFn, jwt, repo));
    const { token } = yield* requestGitHub(
      fetchFn,
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      jwt,
      TokenSchema,
    );
    if (token === "") return yield* fail("GitHub returned an empty installation token");
    const app = yield* requestGitHub(fetchFn, "GET", "/app", jwt, AppSchema);
    if (app.id !== settings.appId || !appSlug.test(app.slug)) {
      return yield* fail("Unexpected GitHub App identity");
    }
    const actor = yield* requestGitHub(
      fetchFn,
      "GET",
      `/users/${encodeURIComponent(`${app.slug}[bot]`)}`,
      token,
      ActorSchema,
    ).pipe(Effect.flatMap(validActor));
    if (actor.type !== "Bot" || actor.login.toLowerCase() !== `${app.slug}[bot]`.toLowerCase()) {
      return yield* fail("Unexpected GitHub App bot identity");
    }
    return { mode: "app", env: { GH_TOKEN: token }, actor } satisfies GitHubAuth;
  });

/**
 * Wraps a command runner so its commands never see an ambient GitHub token.
 * Used for T3 commands in App mode, where only `gh` may hold a token.
 */
export const withoutGitHubTokens = (run: Command): Command => (options) =>
  run({ ...options, env: { ...options.env, GH_TOKEN: undefined, GITHUB_TOKEN: undefined } });

/**
 * Wraps a command runner so `gh` invocations receive the auth environment.
 * Other executables pass through unchanged and never see the token.
 */
export const withGitHubAuth = (run: Command, authEnv: Readonly<Record<string, string>>): Command => {
  if (Object.keys(authEnv).length === 0) return run;
  return (options) =>
    basename(options.executable) === "gh"
      ? run({ ...options, env: { ...options.env, ...authEnv } })
      : run(options);
};
