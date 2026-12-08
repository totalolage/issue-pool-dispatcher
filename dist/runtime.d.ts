import { type GitHubActor } from "./github-auth.ts";
import type { IssueTracker } from "./tracker.ts";
import type { Command, PoolConfig } from "./types.ts";
/** What workflow steps use to reach GitHub and run collectors. */
export interface PoolServices {
    /** Command runner over the pool environment; `gh` receives the GitHub auth token. */
    readonly run: Command;
    readonly tracker: IssueTracker;
    /** The dispatcher's own GitHub identity, when known. */
    readonly actor: GitHubActor | null;
}
export interface ServicesFactory {
    (config: PoolConfig): Promise<PoolServices>;
    /** Drops cached services (and their token) after a failure, so the next step rebuilds them. */
    readonly invalidate?: ((config: PoolConfig) => void) | undefined;
}
/**
 * Builds services from the pool's env file and `extraPath`, resolving GitHub
 * App auth when its variables are set (else the ambient `gh` login). Results
 * are cached per config until shortly before the installation token expires,
 * so steps in one pass share a token. Failures are not cached.
 */
export declare function createServicesFactory(now?: () => number): ServicesFactory;
export declare const defaultServices: ServicesFactory;
