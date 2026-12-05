import { resolve } from "node:path";
import * as Effect from "effect/Effect";
import { PoolError } from "../errors";
import type { Signal, SignalCollector } from "../types";

export interface VercelCollectorOptions {
  readonly name?: string;
  readonly fetchScript: string;
  readonly directory: string;
  readonly titlePrefix?: string;
}

const commentIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const commentLinkPattern =
  /^https:\/\/vercel\.com(?:\/[A-Za-z0-9_-]{1,128}){1,4}\/c\/[A-Za-z0-9_-]{1,128}$/;
const timestampPattern =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function record(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw PoolError.make({ message: `${context} returned a malformed object` });
  }
  return value as Record<string, unknown>;
}

function observedAt(value: unknown, context: string): string {
  if (typeof value === "string" && timestampPattern.test(value)) {
    const day = value.slice(0, 10);
    const midnight = new Date(`${day}T00:00:00Z`);
    if (
      Number.isFinite(midnight.getTime()) &&
      midnight.toISOString().startsWith(day) &&
      Number.isFinite(Date.parse(value))
    ) {
      return new Date(value).toISOString();
    }
  }
  throw PoolError.make({ message: `${context} returned an invalid timestamp` });
}

export function vercelCollector(options: VercelCollectorOptions): SignalCollector {
  const titlePrefix = options.titlePrefix ?? "[Vercel]";

  return {
    name: options.name ?? "vercel",
    collect: ({ projectRoot, run }) =>
      Effect.gen(function* () {
        const context = "Vercel feedback";
        const targetDir = resolve(projectRoot, options.directory);
        const output = yield* run({
          executable: "bash",
          args: [options.fetchScript, targetDir],
        });

        return yield* Effect.try({
          try: () => {
            const page = record(JSON.parse(output), context);
            const rawThreads = page["threads"];
            if (!Array.isArray(rawThreads)) {
              throw PoolError.make({ message: `${context} returned a malformed thread list` });
            }
            const rawCount = page["count"];
            if (
              typeof rawCount !== "number" ||
              !Number.isSafeInteger(rawCount) ||
              rawCount !== rawThreads.length
            ) {
              throw PoolError.make({ message: `${context} returned an incomplete thread list` });
            }

            const signals = new Map<string, Signal>();
            for (const value of rawThreads) {
              const thread = record(value, context);
              const rawId = thread["id"];
              if (typeof rawId !== "string" || !commentIdPattern.test(rawId)) {
                throw PoolError.make({ message: `${context} returned an invalid thread ID` });
              }
              const id = rawId;
              const timestamp = observedAt(thread["createdAt"], context);
              const rawLink = thread["link"];
              const link =
                rawLink == null
                  ? undefined
                  : typeof rawLink === "string" && commentLinkPattern.test(rawLink)
                    ? rawLink
                    : (() => {
                        throw PoolError.make({ message: "Vercel feedback link is invalid" });
                      })();
              const previous = signals.get(id);
              const previousLink = previous?.legacyMarkers?.[0];
              if (
                previous &&
                (previous.observedAt !== timestamp ||
                  (link !== undefined && previousLink !== undefined && link !== previousLink))
              ) {
                throw PoolError.make({
                  message: `${context} returned conflicting rows for a thread`,
                });
              }
              const threadLink = link ?? previousLink;
              signals.set(id, {
                source: "vercel",
                key: `vercel:comment:${id}`,
                title: `${titlePrefix} Unresolved Toolbar comment ${id}`,
                evidence: `Vercel Toolbar thread ID: ${id}.${threadLink ? ` [Open comment](${threadLink})` : ""}`,
                legacyMarkers: threadLink ? [threadLink] : [],
                observedAt: timestamp,
                priority: "normal",
              });
            }
            return [...signals.values()].sort((a, b) => a.key.localeCompare(b.key));
          },
          catch: (e) =>
            e instanceof PoolError ? e : PoolError.make({ message: `${context} returned invalid JSON` }),
        });
      }),
  };
}
