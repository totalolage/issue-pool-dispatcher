import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PoolError } from "../src/errors.ts";
import { githubActionsCollector } from "../src/collectors/github-actions.ts";
import { posthogCollector } from "../src/collectors/posthog.ts";
import { vercelCollector } from "../src/collectors/vercel.ts";
import type { Command, RepositoryInfo } from "../src/types.ts";

const repo: RepositoryInfo = {
  id: 42,
  full_name: "Acme/App",
  owner: { id: 7, type: "Organization" },
};

describe("collectors", () => {
  test("posthogCollector fingerprints logs, splits windows, and paginates error tracking", async () => {
    const collector = posthogCollector({
      host: "https://eu.posthog.com",
      projectId: "12345",
      serviceNames: ["web"],
    });

    type DateRange = { date_from: string; date_to: string };
    const countRanges: DateRange[] = [];
    const logRanges: DateRange[] = [];
    let logPages = 0;
    const offsets: number[] = [];
    const run: Command = async ({ executable, args }) => {
      expect(executable).toBe("posthog-cli");
      const tool = args[5];
      if (tool === "logs-count") {
        countRanges.push(JSON.parse(args[6]!).query.dateRange);
        return JSON.stringify({ count: [1001, 1000, 1][countRanges.length - 1] });
      }
      if (tool === "query-logs") {
        logRanges.push(JSON.parse(args[6]!).query.dateRange);
        const second = ++logPages === 2;
        return JSON.stringify({
          results: Array.from({ length: second ? 1 : 1000 }, (_, index) => ({
            uuid: `11111111-1111-1111-1111-${String(second ? 1001 : index).padStart(12, "0")}`,
            timestamp: second ? "2026-12-04T11:00:00Z" : new Date(Date.parse("2026-12-01T10:00:00Z") + index * 1000).toISOString(),
            severity_text: second ? "fatal" : "error",
            body: "Failed to load user 42",
            attributes: { operation: "getUser" },
          })),
          hasMore: false,
        });
      }
      if (tool === "query-error-tracking-issues-list") {
        const { offset } = JSON.parse(args[6]!);
        offsets.push(offset);
        return JSON.stringify({
          results: [{
            id: offset === 0 ? "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" : "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            last_seen: "2026-12-04T12:00:00Z",
            aggregations: { occurrences: 5 },
          }],
          hasMore: offset === 0,
          ...(offset === 0 ? { nextOffset: 1 } : {}),
        });
      }
      throw new Error(`Unexpected tool: ${tool}`);
    };

    const signals = await collector.collect({ repo, projectRoot: "/tmp", run });
    expect(logPages).toBe(2);
    expect(countRanges).toHaveLength(3);
    const [original, ...children] = countRanges;
    const start = Date.parse(original!.date_from);
    const end = Date.parse(original!.date_to);
    const midpoint = new Date(start + Math.floor((end - start) / 2)).toISOString();
    expect(children).toEqual([
      { date_from: original!.date_from, date_to: midpoint },
      { date_from: midpoint, date_to: original!.date_to },
    ]);
    expect(logRanges).toEqual(children);
    expect(offsets).toEqual([0, 1]);
    expect(signals).toHaveLength(3);
    expect(signals.map((signal) => signal.key)).toContain("posthog:error:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb");
    const logSig = signals.find((s) => s.key.startsWith("posthog:log:"));
    expect(logSig?.key).toBe("posthog:log:9c122d306b9dc4b1f917ba1475f1c73da402d24a50d64fb9df341fe476d07af1");
    expect(logSig?.priority).toBe("high");
    expect(logSig?.evidence).toContain("past 7 days: 1001");
    const errSig = signals.find((s) => s.key === "posthog:error:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    expect(errSig?.evidence).toContain("occurrences in the past 7 days: 5");
  });

  test("vercelCollector parses threads and sorts deterministically", async () => {
    const collector = vercelCollector({
      fetchScript: "/usr/local/bin/fetch.sh",
      directory: "apps/web",
    });

    const run: Command = async ({ executable, args }) => {
      expect(executable).toBe("bash");
      expect(args).toEqual(["/usr/local/bin/fetch.sh", "/repo/apps/web"]);
      return JSON.stringify({
        count: 2,
        threads: [
          {
            id: "c_bbb",
            createdAt: "2026-12-04T10:00:00Z",
            link: "https://vercel.com/acme/web/c/c_bbb",
          },
          {
            id: "c_aaa",
            createdAt: "2026-12-04T09:00:00Z",
          },
        ],
      });
    };

    const signals = await collector.collect({ repo, projectRoot: "/repo", run });
    expect(signals.map((s) => s.key)).toEqual(["vercel:comment:c_aaa", "vercel:comment:c_bbb"]);
    expect(signals[1]?.legacyMarkers).toEqual(["https://vercel.com/acme/web/c/c_bbb"]);
  });

  test("githubActionsCollector parses bot-triggered failing annotations and attaches run evidence", async () => {
    const collector = githubActionsCollector({
      workflow: "e2e.yml",
      jobName: "test-e2e",
      annotationTitle: "E2E failed",
      parseAnnotation: ({ message }) =>
        message.startsWith("case=")
          ? { key: `nightly:${message}`, title: `Nightly: ${message}`, evidence: message }
          : null,
    });

    const run: Command = async ({ args }) => {
      const endpoint = args[1] ?? "";
      if (endpoint.includes("/actions/workflows/e2e.yml/runs")) {
        return JSON.stringify({
          id: 500,
          run_attempt: 1,
          status: "completed",
          conclusion: "failure",
          event: "workflow_dispatch",
          head_branch: "main",
          actor: { id: 41898282, login: "github-actions[bot]" },
          triggering_actor: { id: 41898282, login: "github-actions[bot]" },
          head_repository: { full_name: "Acme/App" },
          pr_count: 0,
          updated_at: "2026-12-05T03:00:00Z",
        });
      }
      if (endpoint.includes("/jobs")) {
        return JSON.stringify({
          id: 600,
          name: "test-e2e",
          status: "completed",
          conclusion: "failure",
        });
      }
      if (endpoint.includes("/annotations")) {
        return JSON.stringify({
          title: "E2E failed",
          annotation_level: "failure",
          message: "case=login",
        });
      }
      return "";
    };

    const signals = await collector.collect({ repo, projectRoot: "/repo", run });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.key).toBe("nightly:case=login");
    expect(signals[0]?.appendEvidence).toEqual([
      {
        marker: "<!-- issue-pool-action-run:https://github.com/Acme/App/actions/runs/500/attempts/1 -->",
        body: "- Failed run: https://github.com/Acme/App/actions/runs/500/attempts/1",
      },
    ]);
  });

  test("collectors reject malformed output with PoolError and propagate command failures", async () => {
    const collector = vercelCollector({ fetchScript: "fetch.sh", directory: "." });
    const invalid: Command = async () => "not json";
    const error = await collector.collect({ repo, projectRoot: "/repo", run: invalid }).catch((e) => e);
    expect(error).toBeInstanceOf(PoolError);
    expect(error.message).toBe("Vercel feedback returned invalid JSON");

    const failure = new PoolError("command failed");
    const failing: Command = async () => {
      throw failure;
    };
    await expect(collector.collect({ repo, projectRoot: "/repo", run: failing })).rejects.toBe(
      failure,
    );

    const posthog = posthogCollector({ host: "https://eu.posthog.com", projectId: "1", serviceNames: ["web"] });
    await expect(posthog.collect({ repo, projectRoot: "/repo", run: invalid })).rejects.toThrow(
      "PostHog logs-count returned invalid JSON",
    );

    const actions = githubActionsCollector({
      workflow: "e2e.yml",
      jobName: "e2e",
      annotationTitle: "E2E failed",
      parseAnnotation: () => null,
    });
    await expect(actions.collect({ repo, projectRoot: "/repo", run: invalid })).rejects.toThrow(
      "GitHub Actions returned malformed metadata",
    );
  });

  test("collector modules import neither effect nor Bun runtime APIs", () => {
    for (const name of ["posthog", "vercel", "github-actions"]) {
      const source = readFileSync(new URL(`../src/collectors/${name}.ts`, import.meta.url), "utf8");
      expect(source).not.toMatch(/from\s+["']effect/);
      expect(source).not.toContain("bun:");
      expect(source).not.toContain("Bun.spawn");
    }
  });
});
