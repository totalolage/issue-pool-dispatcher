import { createHash } from "node:crypto";
import { PoolError } from "../errors.ts";
import type { Command, Signal, SignalCollector } from "../types.ts";

export interface PostHogCollectorOptions {
  readonly name?: string;
  readonly host: string;
  readonly projectId: string;
  readonly serviceNames: ReadonlyArray<string>;
  readonly environment?: string;
  readonly lookbackDays?: number;
  readonly severityLevels?: ReadonlyArray<"error" | "fatal">;
  readonly titlePrefix?: string;
  readonly includeLogs?: boolean;
  readonly includeErrorTracking?: boolean;
  readonly filterTestAccounts?: boolean;
}

const logLimit = 1000;
const maxLogWindows = 4096;
const issuePageSize = 100;
const maxIssuePages = 100;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const timestampPattern =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function record(value: unknown, context: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PoolError(`${context} returned a malformed object`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, context: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new PoolError(`${context} returned a malformed list`);
  }
  return value;
}

function count(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PoolError(`${context} returned an invalid count or offset`);
  }
  return value;
}

function identity(value: unknown, pattern: RegExp, context: string): string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new PoolError(`${context} returned an invalid identifier`);
  }
  return value;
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
  throw new PoolError(`${context} returned an invalid timestamp`);
}

function dateRange(start: number, end: number) {
  return {
    date_from: new Date(start).toISOString(),
    date_to: new Date(end).toISOString(),
  };
}

function firstMessage(body: string): string {
  const text = body.trimStart();
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return typeof parsed[0] === "string" ? parsed[0] : "";
      }
    } catch {
      // Plain text can also start with a bracket.
    }
  }
  return text.startsWith("{") ? "" : text;
}

function logFingerprint(body: string, attributes: unknown): string {
  const [firstLine = ""] = firstMessage(body).slice(0, 1024).split(/\r?\n/, 1);
  const template = firstLine
    .replace(/\bhttps?:\/\/\S+/gi, "<value>")
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "<value>")
    .replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, "<value>")
    .replace(
      /\b(access[ _-]*code|api[ _-]*key|authorization|email|password|secret|token)\s*[:=]\s*[^\s,;]+/gi,
      "$1 <value>",
    )
    .replace(/\bbearer\s+\S+/gi, "bearer <value>")
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, "<value>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<value>")
    .replace(/\b[\w-]*\d[\w-]*\b/g, "<value>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  const annotations = attributes === undefined ? {} : record(attributes, "PostHog log attributes");
  const classifications = [
    "boundary",
    "operation",
    "spanName",
    "failureKind",
    "_tag",
    "code",
    "statusCode",
  ].map((key) => {
    const value = annotations[key];
    return typeof value === "string" && /^[A-Za-z0-9_.:/-]{1,100}$/.test(value) ? value : null;
  });
  return createHash("sha256").update(JSON.stringify([template, classifications])).digest("hex");
}

interface LogGroup {
  latestId: string;
  observedAt: string;
  priority: Signal["priority"];
  occurrenceCount: number;
  markers: Set<string>;
}

function addLog(
  value: unknown,
  groups: Map<string, LogGroup>,
  seenLogs: Map<string, string>,
  windowIds: Set<string>,
) {
  const context = "PostHog log";
  const row = record(value, context);
  const rawId = identity(row["uuid"], uuidPattern, context);
  const id = rawId.toLowerCase();
  if (windowIds.has(id)) {
    throw new PoolError("PostHog repeated a log occurrence inside a window");
  }
  windowIds.add(id);
  const timestamp = observedAt(row["timestamp"], context);
  const severity = row["severity_text"];
  const body = row["body"];
  if (typeof body !== "string" || (severity !== "error" && severity !== "fatal")) {
    throw new PoolError(`${context} returned an invalid body or severity`);
  }
  const fingerprint = logFingerprint(body, row["attributes"]);
  const occurrence = `${fingerprint}:${timestamp}:${severity}`;
  const seen = seenLogs.get(id);
  if (seen !== undefined && seen !== occurrence) {
    throw new PoolError("PostHog returned conflicting rows for a log occurrence");
  }
  seenLogs.set(id, occurrence);

  const group = groups.get(fingerprint) ?? {
    latestId: id,
    observedAt: timestamp,
    priority: "normal" as const,
    occurrenceCount: 0,
    markers: new Set<string>(),
  };
  if (timestamp > group.observedAt || (timestamp === group.observedAt && id < group.latestId)) {
    group.latestId = id;
    group.observedAt = timestamp;
  }
  if (severity === "fatal") group.priority = "high";
  if (seen === undefined) group.occurrenceCount++;
  group.markers.add(`<!-- posthog-log-uuid:${rawId} -->`);
  group.markers.add(`<!-- posthog-log-uuid:${id} -->`);
  groups.set(fingerprint, group);
}

function compareSignals(left: Signal, right: Signal): number {
  if (left.key === right.key) return 0;
  return left.key < right.key ? -1 : 1;
}

function guard<T>(fallback: string, read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw e instanceof PoolError ? e : new PoolError(fallback);
  }
}

export function posthogCollector(options: PostHogCollectorOptions): SignalCollector {
  const host = options.host.replace(/\/+$/, "");
  const projectUrl = `${host}/project/${options.projectId}`;
  const environment = options.environment ?? "production";
  const lookbackDays = options.lookbackDays ?? 7;
  const severityLevels = options.severityLevels ?? ["error", "fatal"];
  const titlePrefix = options.titlePrefix ?? "[PostHog]";
  const includeLogs = options.includeLogs ?? true;
  const includeErrorTracking = options.includeErrorTracking ?? true;
  const filterTestAccounts = options.filterTestAccounts ?? true;

  const envFilter = {
    key: "deployment.environment.name",
    operator: "exact",
    value: environment,
  };

  const callPostHog = async (
    run: Command,
    tool: string,
    input: object,
  ): Promise<Record<string, unknown>> => {
    const output = await run({
      executable: "posthog-cli",
      args: ["--host", host, "api", "call", "--json", tool, JSON.stringify(input)],
      env: { POSTHOG_CLI_PROJECT_ID: options.projectId },
    });
    return guard(`PostHog ${tool} returned invalid JSON`, () =>
      record(JSON.parse(output), `PostHog ${tool}`),
    );
  };

  const collectLogs = async (run: Command, start: number, end: number): Promise<Signal[]> => {
    const groups = new Map<string, LogGroup>();
    const seen = new Map<string, string>();
    let windows = 0;

    const readWindow = async (from: number, to: number): Promise<number> => {
      if (++windows > maxLogWindows) {
        throw new PoolError("PostHog log collection exceeded its window limit");
      }
      const query = {
        dateRange: dateRange(from, to),
        severityLevels: [...severityLevels],
        serviceNames: [...options.serviceNames],
        filterGroup: [{ ...envFilter, type: "log_resource_attribute" }],
      };
      const result = await callPostHog(run, "logs-count", { query });
      const expected = guard("Invalid PostHog log count", () =>
        count(result["count"], "PostHog logs-count"),
      );
      if (expected > logLimit) {
        const middle = from + Math.floor((to - from) / 2);
        if (middle === from) {
          throw new PoolError("PostHog log count exceeds the limit in one millisecond");
        }
        const left = await readWindow(from, middle);
        const right = await readWindow(middle, to);
        if (left + right !== expected) {
          throw new PoolError("PostHog log counts changed while splitting a window");
        }
      } else if (expected > 0) {
        const page = await callPostHog(run, "query-logs", {
          query: {
            ...query,
            orderBy: "earliest",
            limit: logLimit,
            excludeAttributes: false,
          },
        });
        guard("Invalid PostHog log row", () => {
          const rows = list(page["results"], "PostHog query-logs");
          if (
            rows.length !== expected ||
            (page["hasMore"] !== undefined && page["hasMore"] !== false) ||
            page["nextCursor"] != null
          ) {
            throw new PoolError("PostHog returned an incomplete log window");
          }
          const windowIds = new Set<string>();
          for (const row of rows) {
            addLog(row, groups, seen, windowIds);
          }
        });
      }
      return expected;
    };

    await readWindow(start, end);
    return Array.from(groups, ([fingerprint, group]) => ({
      source: "posthog",
      key: `posthog:log:${fingerprint}`,
      title: `${titlePrefix} ${group.priority === "high" ? "fatal" : "error"} log ${fingerprint.slice(0, 12)}`,
      evidence: `Matching ${environment} log occurrences in the past ${lookbackDays} days: ${group.occurrenceCount}. Latest occurrence UUID: ${group.latestId}. [PostHog Logs](${projectUrl}/logs)`,
      legacyMarkers: [...group.markers].sort(),
      observedAt: group.observedAt,
      priority: group.priority,
    }));
  };

  const collectErrorIssues = async (
    run: Command,
    start: number,
    end: number,
  ): Promise<Signal[]> => {
    const context = "PostHog Error Tracking";
    const issues = new Map<string, Signal>();
    let offset = 0;

    for (let pageNumber = 0; pageNumber < maxIssuePages; pageNumber++) {
      const page = await callPostHog(run, "query-error-tracking-issues-list", {
        dateRange: dateRange(start, end),
        status: "all",
        filterTestAccounts,
        filterGroup: [{ ...envFilter, type: "event" }],
        orderBy: "last_seen",
        orderDirection: "ASC",
        limit: issuePageSize,
        offset,
        volumeResolution: lookbackDays,
      });

      const done = guard(`${context} failed to parse`, () => {
        const rows = list(page["results"], context);
        const hasMore = page["hasMore"];
        const pageOffset = page["offset"];
        const nextOffset = page["nextOffset"];
        if (
          rows.length > issuePageSize ||
          (hasMore !== undefined && typeof hasMore !== "boolean") ||
          (pageOffset !== undefined && pageOffset !== offset)
        ) {
          throw new PoolError(`${context} returned invalid pagination`);
        }
        const previousSize = issues.size;
        for (const value of rows) {
          const row = record(value, context);
          const rawId = identity(row["id"], uuidPattern, context);
          const id = rawId.toLowerCase();
          const timestamp = observedAt(row["last_seen"], context);
          const rawAgg = row["aggregations"];
          const rawOccurrences =
            rawAgg == null ? undefined : record(rawAgg, context)["occurrences"];
          const occurrences =
            rawOccurrences === undefined ? undefined : count(rawOccurrences, context);
          const previous = issues.get(id);
          const legacyMarkers = [
            ...new Set([
              ...(previous?.legacyMarkers ?? []),
              `<!-- posthog-error-issue:${rawId} -->`,
              `<!-- posthog-error-issue:${id} -->`,
            ]),
          ].sort();
          if (previous && previous.observedAt >= timestamp) {
            issues.set(id, { ...previous, legacyMarkers });
            continue;
          }
          issues.set(id, {
            source: "posthog",
            key: `posthog:error:${id}`,
            title: `${titlePrefix} browser exception ${id.slice(0, 8)}`,
            evidence: `PostHog Error Tracking issue UUID: ${id}.${occurrences === undefined ? "" : ` ${environment} occurrences in the past ${lookbackDays} days: ${occurrences}.`} [PostHog Error Tracking](${projectUrl}/error_tracking/${id})`,
            legacyMarkers,
            observedAt: timestamp,
            priority: "normal",
          });
        }
        if (offset > 0 && rows.length > 0 && issues.size === previousSize) {
          throw new PoolError(`${context} repeated a page without new issues`);
        }
        if (hasMore === true || nextOffset != null) {
          if (hasMore === false || rows.length === 0 || nextOffset !== offset + rows.length) {
            throw new PoolError(`${context} returned incomplete pagination`);
          }
        } else if (hasMore === false || rows.length < issuePageSize) {
          return true;
        }
        offset += rows.length;
        return false;
      });

      if (done) return [...issues.values()];
    }
    throw new PoolError(`${context} exceeded its page limit`);
  };

  return {
    name: options.name ?? "posthog",
    collect: async ({ run }) => {
      const end = Date.now();
      const start = end - lookbackDays * 24 * 60 * 60 * 1000;
      const logs = includeLogs ? await collectLogs(run, start, end) : [];
      const errors = includeErrorTracking ? await collectErrorIssues(run, start, end) : [];
      return [...logs, ...errors].sort(compareSignals);
    },
  };
}
