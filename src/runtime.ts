import { createCommandRunner, poolEnvironment } from "./command.ts";
import { createIssueTracker } from "./github.ts";
import { type GitHubActor, resolveAmbientActor, resolveGitHubAuth, withGitHubAuth } from "./github-auth.ts";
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

/** App installation tokens are refreshed this long before they expire. */
const refreshMarginMs = 10 * 60_000;
/** Ambient (`gh` login) services are rebuilt after this long so env file edits apply. */
const ambientTtlMs = 15 * 60_000;

/**
 * Builds services from the pool's env file and `extraPath`, resolving GitHub
 * App auth when its variables are set (else the ambient `gh` login). Results
 * are cached per config until shortly before the installation token expires,
 * so steps in one pass share a token. Failures are not cached.
 */
export function createServicesFactory(now: () => number = Date.now): ServicesFactory {
  const cache = new WeakMap<PoolConfig, { services: Promise<PoolServices>; until: number }>();
  const factory = (config: PoolConfig): Promise<PoolServices> => {
    const cached = cache.get(config);
    if (cached !== undefined && now() < cached.until) return cached.services;
    const entry = { services: Promise.resolve(null as unknown as PoolServices), until: now() + ambientTtlMs };
    entry.services = (async (): Promise<PoolServices> => {
      const env = await poolEnvironment(config);
      const base = createCommandRunner(env);
      const auth = await resolveGitHubAuth({
        env,
        run: base,
        repo: config.repo,
        resolveActor: config.worker.autoRecover === true || config.reporterId !== undefined || (config.trustedAuthors?.length ?? 0) > 0,
      });
      // Some ambient installations cannot read /user. Keep their existing
      // dispatch path, but never offer automatic continuation without proof.
      const actor = auth.actor ?? await resolveAmbientActor(base).catch(() => null);
      const run = withGitHubAuth(base, auth.env);
      const expires = auth.expiresAt === undefined ? Number.NaN : Date.parse(auth.expiresAt);
      if (Number.isFinite(expires)) entry.until = expires - refreshMarginMs;
      const tracker = createIssueTracker({ config, run, actor });
      if (actor) return { run, actor, tracker };
      // A transient /user failure must not disable verification for the TTL.
      if (cache.get(config) === entry) cache.delete(config);
      const { workerClaimBoundary, workerClaimEvent, ...unverified } = tracker;
      return { run, actor, tracker: unverified };
    })();
    cache.set(config, entry);
    entry.services.catch(() => {
      if (cache.get(config) === entry) cache.delete(config);
    });
    return entry.services;
  };
  return Object.assign(factory, { invalidate: (config: PoolConfig) => void cache.delete(config) });
}

export const defaultServices: ServicesFactory = createServicesFactory();
