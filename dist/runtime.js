import { createCommandRunner, poolEnvironment } from "./command.js";
import { createIssueTracker } from "./github.js";
import { resolveAmbientActor, resolveGitHubAuth, withGitHubAuth } from "./github-auth.js";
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
                resolveActor: config.worker.autoRecover === true || config.reporterId !== undefined || (config.trustedAuthors?.length ?? 0) > 0,
            });
            // Some ambient installations cannot read /user. Keep their existing
            // dispatch path, but never offer automatic continuation without proof.
            const actor = auth.actor ?? await resolveAmbientActor(base).catch(() => null);
            const run = withGitHubAuth(base, auth.env);
            const expires = auth.expiresAt === undefined ? Number.NaN : Date.parse(auth.expiresAt);
            if (Number.isFinite(expires))
                entry.until = expires - refreshMarginMs;
            const tracker = createIssueTracker({ config, run, actor });
            if (actor)
                return { run, actor, tracker };
            // A transient /user failure must not disable verification for the TTL.
            if (cache.get(config) === entry)
                cache.delete(config);
            const { workerClaimBoundary, workerClaimEvent, ...unverified } = tracker;
            return { run, actor, tracker: unverified };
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
