import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { githubActionsCollector } from "../src/collectors/github-actions";
import { posthogCollector } from "../src/collectors/posthog";
import { vercelCollector } from "../src/collectors/vercel";
import type { Command, RepositoryInfo } from "../src/types";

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

    const run: Command = ({ executable, args }) =>
      Effect.sync(() => {
        expect(executable).toBe("posthog-cli");
        const tool = args[5];
        if (tool === "logs-count") {
          return JSON.stringify({ count: 2 });
        }
        if (tool === "query-logs") {
          return JSON.stringify({
            results: [
              {
                uuid: "11111111-1111-1111-1111-111111111111",
                timestamp: "2026-12-04T10:00:00Z",
                severity_text: "error",
                body: "Failed to load user 42",
                attributes: { operation: "getUser" },
              },
              {
                uuid: "22222222-2222-2222-2222-222222222222",
                timestamp: "2026-12-04T11:00:00Z",
                severity_text: "fatal",
                body: "Failed to load user 99",
                attributes: { operation: "getUser" },
              },
            ],
            hasMore: false,
          });
        }
        if (tool === "query-error-tracking-issues-list") {
          return JSON.stringify({
            results: [
              {
                id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
                last_seen: "2026-12-04T12:00:00Z",
                aggregations: { occurrences: 5 },
              },
            ],
            hasMore: false,
          });
        }
        throw new Error(`Unexpected tool: ${tool}`);
      });

    const signals = await Effect.runPromise(
      collector.collect({ repo, projectRoot: "/tmp", run }),
    );
    expect(signals).toHaveLength(2);
    const logSig = signals.find((s) => s.key.startsWith("posthog:log:"));
    expect(logSig?.priority).toBe("high");
    expect(logSig?.evidence).toContain("past 7 days: 2");
    const errSig = signals.find((s) => s.key === "posthog:error:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    expect(errSig?.evidence).toContain("occurrences in the past 7 days: 5");
  });

  test("vercelCollector parses threads and sorts deterministically", async () => {
    const collector = vercelCollector({
      fetchScript: "/usr/local/bin/fetch.sh",
      directory: "apps/web",
    });

    const run: Command = ({ executable, args }) =>
      Effect.sync(() => {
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
      });

    const signals = await Effect.runPromise(
      collector.collect({ repo, projectRoot: "/repo", run }),
    );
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

    const run: Command = ({ args }) =>
      Effect.sync(() => {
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
      });

    const signals = await Effect.runPromise(
      collector.collect({ repo, projectRoot: "/repo", run }),
    );
    expect(signals).toHaveLength(1);
    expect(signals[0]?.key).toBe("nightly:case=login");
    expect(signals[0]?.appendEvidence).toEqual([
      {
        marker: "<!-- issue-pool-action-run:https://github.com/Acme/App/actions/runs/500/attempts/1 -->",
        body: "- Failed run: https://github.com/Acme/App/actions/runs/500/attempts/1",
      },
    ]);
  });
});
