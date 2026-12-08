import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { PoolError } from "./errors.ts";
import type { Command } from "./types.ts";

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
  /** Installation token expiry (ISO 8601) in App mode, as returned by GitHub. */
  readonly expiresAt?: string | undefined;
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
const fail = (message: string) => new PoolError(message);
const repoSlugPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/;

/** True for a GitHub `owner/name` slug without surrounding whitespace. */
export function isGitHubRepositorySlug(value: string): boolean {
  return repoSlugPattern.test(value) && value.trim() === value;
}

const present = (env: GitHubAuthEnv, name: string): string | undefined => {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
};

const readId = (name: string, value: string): number => {
  const trimmed = value.trim();
  const id = Number(trimmed);
  if (positiveInteger.test(trimmed) && Number.isSafeInteger(id)) return id;
  throw fail(`${name} must be a positive integer`);
};

/**
 * Reads GitHub App settings from the environment. Returns `null` when none of
 * the App variables is set (ambient `gh` authentication). The installation ID
 * is optional; the App ID and one private key source are required once any
 * App variable is set. A partial or conflicting set fails closed; errors name
 * variables, never their values.
 */
export function readGitHubAppSettings(env: GitHubAuthEnv): GitHubAppSettings | null {
  const appId = present(env, githubAppEnv.appId);
  const installationId = present(env, githubAppEnv.installationId);
  const keyFile = present(env, githubAppEnv.privateKeyFile);
  const inlineKey = present(env, githubAppEnv.privateKey);
  if ([appId, installationId, keyFile, inlineKey].every((value) => value === undefined)) {
    return null;
  }
  if (keyFile !== undefined && inlineKey !== undefined) {
    throw fail(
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
    throw fail(`GitHub App configuration is incomplete: missing ${missing.join(", ")}`);
  }
  return {
    appId: readId(githubAppEnv.appId, appId),
    installationId:
      installationId === undefined ? undefined : readId(githubAppEnv.installationId, installationId),
    privateKey:
      keyFile !== undefined
        ? { kind: "file" as const, path: keyFile }
        : { kind: "inline" as const, pem: inlineKey ?? "" },
  } satisfies GitHubAppSettings;
}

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

function loadPrivateKey(source: GitHubPrivateKeySource, readKey: ReadPrivateKeyFile): KeyObject {
  let pem: string;
  let variable: string;
  if (source.kind === "file") {
    variable = githubAppEnv.privateKeyFile;
    let file: ReturnType<ReadPrivateKeyFile>;
    try {
      file = readKey(source.path);
    } catch {
      throw fail(`Unable to read the GitHub App private key file named by ${variable}`);
    }
    if ((file.mode & 0o077) !== 0) {
      const mode = (file.mode & 0o777).toString(8).padStart(4, "0");
      throw fail(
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
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    throw fail(`The GitHub App private key from ${variable} is not a valid PEM private key`);
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw fail(`The GitHub App private key from ${variable} must be an RSA key`);
  }
  return key;
}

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

/** Decodes a JSON object, returning `undefined` when it is not an object or `decode` rejects it. */
type Decoder<A> = (value: Record<string, unknown>) => A | undefined;

function decodeJson<A>(body: string, decode: Decoder<A>): A | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return decode(value as Record<string, unknown>);
}

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

const decodeActor: Decoder<GitHubActor> = (value) => {
  const { id, login, type } = value;
  return isInt(id) && typeof login === "string" && typeof type === "string"
    ? { id, login, type }
    : undefined;
};

const decodeToken: Decoder<{ token: string; expiresAt: string | undefined }> = (value) => {
  const { token, expires_at: expiresAt } = value;
  return typeof token === "string"
    ? { token, expiresAt: typeof expiresAt === "string" ? expiresAt : undefined }
    : undefined;
};

const decodeInstallation: Decoder<{ id: number }> = (value) =>
  isInt(value["id"]) ? { id: value["id"] } : undefined;

const decodeApp: Decoder<{ id: number; slug: string }> = (value) => {
  const { id, slug } = value;
  return isInt(id) && typeof slug === "string" ? { id, slug } : undefined;
};

async function requestGitHub<A>(
  fetchFn: GitHubFetch,
  method: "GET" | "POST",
  path: string,
  credential: string,
  decode: Decoder<A>,
): Promise<A> {
  let response: { status: number; body: string };
  try {
    const res = await fetchFn(`${githubApi}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${credential}`,
        "User-Agent": "issue-pool-dispatcher",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    response = { status: res.status, body: await res.text() };
  } catch {
    throw fail(`GitHub API ${method} ${path} failed to respond`);
  }
  if (response.status < 200 || response.status > 299) {
    throw fail(`GitHub API ${method} ${path} returned ${response.status}`);
  }
  const decoded = decodeJson(response.body, decode);
  if (decoded === undefined) {
    throw fail(`GitHub API ${method} ${path} returned an unexpected response`);
  }
  return decoded;
}

const appSlug = /^[a-z0-9][a-z0-9-]*$/i;

function validActor(actor: GitHubActor): GitHubActor {
  if (actor.id > 0 && actor.login !== "") {
    return { id: actor.id, login: actor.login, type: actor.type };
  }
  throw fail("Unexpected GitHub actor identity");
}

/** Resolves the account behind the ambient `gh` login (or GH_TOKEN) with `gh api user`. */
export async function resolveAmbientActor(run: Command): Promise<GitHubActor> {
  const body = await run({ executable: "gh", args: ["api", "--hostname", "github.com", "user"] });
  const actor = decodeJson(body, decodeActor);
  if (actor === undefined) throw fail("Unexpected GitHub user response");
  return validActor(actor);
}

/** Finds the App's installation on `repo` with the App JWT; fails closed if there is none. */
async function resolveInstallationId(
  fetchFn: GitHubFetch,
  jwt: string,
  repo: string | undefined,
): Promise<number> {
  if (repo === undefined || !isGitHubRepositorySlug(repo)) {
    throw fail(
      `${githubAppEnv.installationId} is not set and no valid owner/name repository was given to resolve the GitHub App installation`,
    );
  }
  const [owner = "", name = ""] = repo.split("/");
  const notInstalled = `Unable to resolve the GitHub App installation for ${repo}; install the App on the repository or set ${githubAppEnv.installationId}`;
  let id: number;
  try {
    ({ id } = await requestGitHub(
      fetchFn,
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
      jwt,
      decodeInstallation,
    ));
  } catch (error) {
    throw fail(`${notInstalled}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (id < 1) throw fail(`${notInstalled}: GitHub returned an invalid installation ID`);
  return id;
}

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
export async function resolveGitHubAuth({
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
}): Promise<GitHubAuth> {
  const settings = readGitHubAppSettings(env);
  if (settings === null) {
    const actor = resolveActor ? await resolveAmbientActor(run) : null;
    return { mode: "ambient", env: {}, actor } satisfies GitHubAuth;
  }
  const privateKey = loadPrivateKey(settings.privateKey, readKey);
  let jwt: string;
  try {
    jwt = signGitHubAppJwt({ appId: settings.appId, privateKey, now: now() });
  } catch {
    throw fail("Unable to sign the GitHub App JWT");
  }
  const installationId =
    settings.installationId ?? (await resolveInstallationId(fetchFn, jwt, repo));
  const { token, expiresAt } = await requestGitHub(
    fetchFn,
    "POST",
    `/app/installations/${installationId}/access_tokens`,
    jwt,
    decodeToken,
  );
  if (token === "") throw fail("GitHub returned an empty installation token");
  const app = await requestGitHub(fetchFn, "GET", "/app", jwt, decodeApp);
  if (app.id !== settings.appId || !appSlug.test(app.slug)) {
    throw fail("Unexpected GitHub App identity");
  }
  const actor = validActor(
    await requestGitHub(
      fetchFn,
      "GET",
      `/users/${encodeURIComponent(`${app.slug}[bot]`)}`,
      token,
      decodeActor,
    ),
  );
  if (actor.type !== "Bot" || actor.login.toLowerCase() !== `${app.slug}[bot]`.toLowerCase()) {
    throw fail("Unexpected GitHub App bot identity");
  }
  return {
    mode: "app",
    env: { GH_TOKEN: token },
    actor,
    ...(expiresAt === undefined ? {} : { expiresAt }),
  } satisfies GitHubAuth;
}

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
