import { type KeyObject } from "node:crypto";
import type { Command } from "./types.ts";
/** Environment variable names that switch the dispatcher to GitHub App authentication. */
export declare const githubAppEnv: {
    readonly appId: "ISSUE_POOL_GITHUB_APP_ID";
    readonly installationId: "ISSUE_POOL_GITHUB_INSTALLATION_ID";
    readonly privateKeyFile: "ISSUE_POOL_GITHUB_APP_PRIVATE_KEY_FILE";
    readonly privateKey: "ISSUE_POOL_GITHUB_APP_PRIVATE_KEY";
};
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
export type GitHubPrivateKeySource = {
    readonly kind: "file";
    readonly path: string;
} | {
    readonly kind: "inline";
    readonly pem: string;
};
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
/** True for a GitHub `owner/name` slug without surrounding whitespace. */
export declare function isGitHubRepositorySlug(value: string): boolean;
/**
 * Reads GitHub App settings from the environment. Returns `null` when none of
 * the App variables is set (ambient `gh` authentication). The installation ID
 * is optional; the App ID and one private key source are required once any
 * App variable is set. A partial or conflicting set fails closed; errors name
 * variables, never their values.
 */
export declare function readGitHubAppSettings(env: GitHubAuthEnv): GitHubAppSettings | null;
/** Reads a key file through one descriptor so the mode check and the read see the same file. */
export declare const readPrivateKeyFile: ReadPrivateKeyFile;
/** Signs a GitHub App JWT (RS256): issued 60s in the past, valid for 9 minutes. */
export declare function signGitHubAppJwt({ appId, privateKey, now, }: {
    readonly appId: number;
    readonly privateKey: KeyObject;
    readonly now: number;
}): string;
/** Resolves the account behind the ambient `gh` login (or GH_TOKEN) with `gh api user`. */
export declare function resolveAmbientActor(run: Command): Promise<GitHubActor>;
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
export declare function resolveGitHubAuth({ env, run, repo, fetch: fetchFn, now, readKey, resolveActor, }: {
    readonly env: GitHubAuthEnv;
    readonly run: Command;
    /** `owner/name` whose App installation is used when no installation ID is set. */
    readonly repo?: string | undefined;
    readonly fetch?: GitHubFetch | undefined;
    readonly now?: (() => number) | undefined;
    readonly readKey?: ReadPrivateKeyFile | undefined;
    readonly resolveActor?: boolean | undefined;
}): Promise<GitHubAuth>;
/**
 * Wraps a command runner so its commands never see an ambient GitHub token.
 * Used for T3 commands in App mode, where only `gh` may hold a token.
 */
export declare const withoutGitHubTokens: (run: Command) => Command;
/**
 * Wraps a command runner so `gh` invocations receive the auth environment.
 * Other executables pass through unchanged and never see the token.
 */
export declare const withGitHubAuth: (run: Command, authEnv: Readonly<Record<string, string>>) => Command;
