import { PoolError } from "../errors.ts";
import type { AppendEvidence, Command, Signal, SignalCollector } from "../types.ts";

export interface GitHubActionAnnotation {
  readonly title: string;
  readonly annotation_level: string;
  readonly message: string;
}

export interface ParsedActionAnnotation {
  readonly key: string;
  readonly title: string;
  readonly evidence: string;
  readonly priority?: "high" | "normal";
}

export interface GitHubActionsCollectorOptions {
  readonly name?: string;
  readonly workflow: string;
  readonly jobName: string;
  readonly branch?: string;
  readonly event?: string;
  readonly lookbackDays?: number;
  readonly requireBotActor?: boolean;
  readonly annotationTitle: string;
  readonly parseAnnotation: (
    annotation: GitHubActionAnnotation,
  ) => ParsedActionAnnotation | null | undefined;
  readonly formatRunEvidence?: (runUrl: string) => AppendEvidence;
}

const githubActionsBot = "github-actions[bot]";
export const githubActionsBotId = 41898282;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFailure(row: Record<string, unknown>): boolean {
  return (
    row["status"] === "completed" &&
    (row["conclusion"] === "failure" || row["conclusion"] === "timed_out")
  );
}

function isActionsBot(actor: unknown): boolean {
  return (
    isRecord(actor) && actor["id"] === githubActionsBotId && actor["login"] === githubActionsBot
  );
}

function positiveId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new PoolError("GitHub Actions returned an invalid identifier");
  }
  return value;
}

function parseTimestamp(value: unknown): string {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    const iso = new Date(value).toISOString();
    if (iso === value || iso.replace(".000Z", "Z") === value) return iso;
  }
  throw new PoolError("GitHub Actions returned an invalid timestamp");
}

const defaultRunEvidence = (runUrl: string): AppendEvidence => ({
  marker: `<!-- issue-pool-action-run:${runUrl} -->`,
  body: `- Failed run: ${runUrl}`,
});

function guard<T>(fallback: string, read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw e instanceof PoolError ? e : new PoolError(fallback);
  }
}

async function readGitHubRows(
  run: Command,
  endpoint: string,
  projection: string,
): Promise<Record<string, unknown>[]> {
  const output = await run({
    executable: "gh",
    args: [
      "api",
      endpoint,
      "--hostname",
      "github.com",
      "--method",
      "GET",
      "--paginate",
      "--jq",
      projection,
    ],
  });
  return guard("GitHub Actions returned malformed metadata", () => {
    const lines = output.trim();
    if (lines === "") return [];
    return lines.split("\n").map((line) => {
      const row: unknown = JSON.parse(line);
      if (!isRecord(row)) {
        throw new PoolError("Expected a GitHub metadata object");
      }
      return row;
    });
  });
}

export function githubActionsCollector(options: GitHubActionsCollectorOptions): SignalCollector {
  const branch = options.branch ?? "main";
  const event = options.event ?? "workflow_dispatch";
  const lookbackDays = options.lookbackDays ?? 7;
  const requireBotActor = options.requireBotActor ?? true;
  const formatRun = options.formatRunEvidence ?? defaultRunEvidence;

  return {
    name: options.name ?? `actions:${options.workflow}`,
    collect: async ({ repo, run }) => {
      const since = encodeURIComponent(
        `>=${new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString()}`,
      );
      const workflowEndpoint = `repos/${repo.full_name}/actions/workflows/${options.workflow}/runs`;
      const runs = await readGitHubRows(
        run,
        `${workflowEndpoint}?branch=${encodeURIComponent(branch)}&event=${encodeURIComponent(event)}&status=completed&created=${since}&per_page=100`,
        `.workflow_runs[] | {id, run_attempt, status, conclusion, event, head_branch,
          actor: {id: .actor.id, login: .actor.login},
          triggering_actor: {id: .triggering_actor.id, login: .triggering_actor.login},
          head_repository: {full_name: .head_repository.full_name},
          pr_count: (.pull_requests | if type == "array" then length else null end),
          updated_at}`,
      );

      const groups = new Map<
        string,
        {
          title: string;
          evidence: string;
          priority: "high" | "normal";
          observedAt: string;
          runUrls: Set<string>;
        }
      >();

      for (const row of runs) {
        const headRepo = row["head_repository"];
        if (
          !isFailure(row) ||
          row["event"] !== event ||
          row["head_branch"] !== branch ||
          (requireBotActor &&
            (!isActionsBot(row["actor"]) || !isActionsBot(row["triggering_actor"]))) ||
          !isRecord(headRepo) ||
          typeof headRepo["full_name"] !== "string" ||
          headRepo["full_name"].toLowerCase() !== repo.full_name.toLowerCase() ||
          row["pr_count"] !== 0
        ) {
          continue;
        }

        const { id, attempt, observedAt } = guard("Invalid GitHub Actions run row", () => ({
          id: positiveId(row["id"]),
          attempt: positiveId(row["run_attempt"]),
          observedAt: parseTimestamp(row["updated_at"]),
        }));
        const runUrl = `https://github.com/${repo.full_name}/actions/runs/${id}/attempts/${attempt}`;

        const jobs = await readGitHubRows(
          run,
          `repos/${repo.full_name}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
          `.jobs[] | select(.name == ${JSON.stringify(options.jobName)}) | {id, name, status, conclusion}`,
        );

        for (const job of jobs) {
          if (job["name"] !== options.jobName || !isFailure(job)) continue;
          const jobId = guard("Invalid GitHub Actions job ID", () => positiveId(job["id"]));
          const annotations = await readGitHubRows(
            run,
            `repos/${repo.full_name}/check-runs/${jobId}/annotations?per_page=100`,
            `.[] | select(.title == ${JSON.stringify(options.annotationTitle)} and .annotation_level == "failure") | {title, annotation_level, message}`,
          );

          for (const raw of annotations) {
            const title = raw["title"];
            const annotation_level = raw["annotation_level"];
            const message = raw["message"];
            if (
              typeof title !== "string" ||
              typeof annotation_level !== "string" ||
              typeof message !== "string"
            ) {
              continue;
            }
            const parsed = options.parseAnnotation({
              title,
              annotation_level,
              message,
            });
            if (parsed == null) continue;
            const existing = groups.get(parsed.key);
            if (existing !== undefined) {
              existing.runUrls.add(runUrl);
              if (observedAt > existing.observedAt) existing.observedAt = observedAt;
              if (parsed.priority === "high") existing.priority = "high";
            } else {
              groups.set(parsed.key, {
                title: parsed.title,
                evidence: parsed.evidence,
                priority: parsed.priority ?? "normal",
                observedAt,
                runUrls: new Set([runUrl]),
              });
            }
          }
        }
      }

      return [...groups]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(
          ([key, group]): Signal => ({
            source: options.name ?? "github-actions",
            key,
            title: group.title,
            evidence: group.evidence,
            observedAt: group.observedAt,
            priority: group.priority,
            appendEvidence: [...group.runUrls].sort().map(formatRun),
          }),
        );
    },
  };
}
