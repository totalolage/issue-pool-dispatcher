import { createCommandRunner, poolEnvironment } from "./command.js";
import { createIssueTracker } from "./github.js";
import { resolveGitHubAuth, withGitHubAuth } from "./github-auth.js";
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
export function createServicesFactory(now = Date.now) {
    const cache = new WeakMap();
    const factory = (config) => {
        const cached = cache.get(config);
        if (cached !== undefined && now() < cached.until)
            return cached.services;
        const entry = { services: Promise.resolve(null), until: now() + ambientTtlMs };
        entry.services = (async () => {
            const env = await poolEnvironment(config);
            const base = createCommandRunner(env);
            const auth = await resolveGitHubAuth({
                env,
                run: base,
                repo: config.repo,
                // A human answer can continue a worker even when technical retries
                // are off. Pin its claim to the authenticated actor in either case.
                resolveActor: true,
            });
            const run = withGitHubAuth(base, auth.env);
            const expires = auth.expiresAt === undefined ? Number.NaN : Date.parse(auth.expiresAt);
            if (Number.isFinite(expires))
                entry.until = expires - refreshMarginMs;
            return { run, actor: auth.actor, tracker: createIssueTracker({ config, run, actor: auth.actor }) };
        })();
        cache.set(config, entry);
        entry.services.catch(() => {
            if (cache.get(config) === entry)
                cache.delete(config);
        });
        return entry.services;
    };
    return Object.assign(factory, { invalidate: (config) => void cache.delete(config) });
}
export const defaultServices = createServicesFactory();
