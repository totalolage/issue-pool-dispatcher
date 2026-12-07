import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { createGitHubTracker, resolveRepository, verifyProjectOrigin } from "../src/github";
import { acquireStateLock } from "../src/lock";
import {
  approvalTokens,
  parseBriefEnvelope,
  wrapApprovalBrief,
  wrapWorkerBrief,
} from "../src/protocol";
import { renderSystemdUnits } from "../src/systemd";
import { activePoolWorkers, createT3Runner } from "../src/t3";
import { definePool, type Command, type RepositoryInfo } from "../src/types";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "issue-pool-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("protocol envelopes", () => {
  test("wraps and parses modern worker and approval briefs", () => {
    const workerText = wrapWorkerBrief(123, 45, "Do the thing");
    expect(parseBriefEnvelope(workerText)).toEqual({ repoId: 123, issue: 45, eventId: undefined });

    const approvalText = wrapApprovalBrief(123, 45, 999, "Decide");
    expect(parseBriefEnvelope(approvalText)).toEqual({ repoId: 123, issue: 45, eventId: 999 });
  });

  test("parses legacy KvitBit and Deskohub briefs for seamless adoption", () => {
    const kvitbit =
      "$full-send\n\n<!-- issue-pool-repository-id:888 -->\n\nOwn https://github.com/KvitBit/KvitBit/issues/77 through investigation.";
    expect(parseBriefEnvelope(kvitbit)).toEqual({ repoId: 888, issue: 77 });

    const deskohub =
      "$full-send\n\nOwn https://github.com/Deskohub/deskohub-site/issues/1620 through investigation.";
    expect(parseBriefEnvelope(deskohub)).toEqual({ issue: 1620 });
  });
});

describe("advisory state lock", () => {
  test("blocks concurrent acquisition and releases cleanly on scope exit", async () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "pool.sqlite.lock");

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* acquireStateLock(lockPath);
          const second = yield* acquireStateLock(lockPath).pipe(Effect.exit);
          expect(second._tag).toBe("Failure");
        }),
      ),
    );

    // Re-acquiring after scope exit succeeds
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* acquireStateLock(lockPath);
        }),
      ),
    );
  });
});

describe("systemd unit rendering", () => {
  test("renders service and timer units with flock and state directory", () => {
    const config = definePool({
      repo: "Acme/App",
      labels: ["planned"],
      worker: { title: ({ issue }) => `#${issue}`, brief: () => "go" },
      systemd: {
        serviceName: "acme-issue-pool",
        onCalendar: "*-*-* *:00/10:00",
      },
    });
    const units = renderSystemdUnits(config, { projectRoot: "/srv/acme team", configPath: 'config "with" spaces\\%h.ts' });
    expect(units.serviceFileName).toBe("acme-issue-pool.service");
    expect(units.timerFileName).toBe("acme-issue-pool.timer");
    expect(units.serviceContent).toContain('/usr/bin/flock -n "%S/acme-issue-pool/pass.lock"');
    expect(units.serviceContent).toContain('--state "%S/acme-issue-pool/pool.sqlite"');
    expect(units.serviceContent).toContain('--project "/srv/acme team"');
    expect(units.serviceContent).toContain(String.raw`--config "config \"with\" spaces\\%%h.ts"`);
    expect(units.timerContent).toContain("OnCalendar=*-*-* *:00/10:00");
  });
});

describe("github repository verification", () => {
  test("validates expectedRepoId, expectedOwnerId, and git origin", async () => {
    const run: Command = ({ executable, args }) =>
      Effect.sync(() => {
        if (executable === "gh" && args.includes("repos/Acme/App")) {
          return JSON.stringify({
            id: 1001,
            full_name: "Acme/App",
            owner: { id: 2002, type: "Organization" },
          });
        }
        if (executable === "git" && args.includes("origin")) {
          return "git@github.com:Acme/App.git\n";
        }
        throw new Error(`Unexpected command: ${executable} ${args.join(" ")}`);
      });

    const repo = await Effect.runPromise(
      resolveRepository({
        run,
        slug: "Acme/App",
        expectedRepoId: 1001,
        expectedOwnerId: 2002,
        expectedOwnerType: "Organization",
      }),
    );
    expect(repo.id).toBe(1001);
    await Effect.runPromise(verifyProjectOrigin({ run, project: "/repo", repository: repo }));
  });
});

const REGISTRY_SCHEMA = `
  CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    deleted_at TEXT
  );
  CREATE TABLE orchestration_v2_projection_runs (
    run_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    status TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE TABLE orchestration_v2_projection_subagents (
    subagent_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    child_thread_id TEXT,
    origin TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    payload_json TEXT NOT NULL
  );
  CREATE TABLE orchestration_v2_projection_messages (
    message_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    role TEXT NOT NULL,
    streaming INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    payload_json TEXT NOT NULL
  );
`;

function openRegistry() {
  const dir = makeTempDir();
  const registryPath = join(dir, "statev2.sqlite");
  const db = new Database(registryPath);
  db.exec(REGISTRY_SCHEMA);
  const project = { id: "proj-1", root: dir, registry: registryPath, worktrees: dir };
  return {
    db,
    project,
    thread: (id: string, branch: string | null, parentThreadId: string | null) =>
      db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)").run(
        id,
        "proj-1",
        JSON.stringify({ branch, lineage: { parentThreadId } }),
      ),
    run,
    subagent: (id: string, threadId: string, childThreadId: string, done: boolean) => {
      db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)").run(
        childThreadId,
        "proj-1",
        JSON.stringify({
          branch: null,
          lineage: { parentThreadId: threadId, relationshipToParent: "subagent" },
        }),
      );
      db.query(
        "INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        id,
        threadId,
        childThreadId,
        "app_owned",
        done ? "completed" : "running",
        "2026-12-05T00:00:00Z",
        done ? "2026-12-05T00:01:00Z" : null,
        JSON.stringify({ prompt: "work" }),
      );
      run(`run-${childThreadId}`, childThreadId, done);
    },
  };
  function run(id: string, threadId: string, done: boolean) {
    db.query("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)").run(
      id,
      threadId,
      1,
      done ? "completed" : "running",
      done ? "2026-12-05T00:01:00Z" : null,
    );
  }
}

describe("T3 SQLite registry verification", () => {
  test("verifies council speaker lineage, member count, human approval, and active workers", async () => {
    const dir = makeTempDir();
    const registryPath = join(dir, "statev2.sqlite");
    const db = new Database(registryPath);
    db.exec(REGISTRY_SCHEMA);

    const repo: RepositoryInfo = { id: 99, full_name: "Acme/App", owner: { id: 1 } };
    const tokens = approvalTokens(99, 10, 777);
    const verdict = `Summary\n${tokens.councilConsensus}\nPick architecture A.`;

    // Root approval thread + Council speaker + 2 members
    db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)").run(
      "root-1",
      "proj-1",
      JSON.stringify({ branch: "issue-pool/approval-10-777", lineage: { parentThreadId: null } }),
    );
    db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)").run(
      "speaker-thread",
      "proj-1",
      JSON.stringify({
        branch: null,
        lineage: { parentThreadId: "root-1", relationshipToParent: "subagent" },
      }),
    );
    db.query("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)").run(
      "run-speaker",
      "speaker-thread",
      1,
      "completed",
      "2026-12-05T00:01:00Z",
    );
    db.query("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "msg-speaker",
      "speaker-thread",
      "run-speaker",
      "assistant",
      0,
      "2026-12-05T00:01:00Z",
      JSON.stringify({ text: verdict }),
    );
    db.query(
      "INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      "sub-speaker",
      "root-1",
      "speaker-thread",
      "app_owned",
      "completed",
      "2026-12-05T00:00:00Z",
      "2026-12-05T00:01:00Z",
      JSON.stringify({ prompt: '<t3-subagent-profile role="council">decide', result: verdict }),
    );

    for (const label of ["alpha", "beta"]) {
      db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, NULL)").run(
        `seat-${label}`,
        "proj-1",
        JSON.stringify({
          branch: null,
          lineage: { parentThreadId: "speaker-thread", relationshipToParent: "subagent" },
        }),
      );
      db.query(
        "INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        `sub-${label}`,
        "speaker-thread",
        `seat-${label}`,
        "app_owned",
        "completed",
        "2026-12-05T00:00:10Z",
        "2026-12-05T00:00:50Z",
        JSON.stringify({ prompt: `<t3-subagent-profile role="council-member-${label}">vote` }),
      );
    }

    // Human approval conversation on root-1
    db.query("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m1",
      "root-1",
      "r1",
      "assistant",
      0,
      "2026-12-05T00:02:00Z",
      JSON.stringify({ text: `Need Filip\n${tokens.humanApproval}`, createdBy: "agent" }),
    );
    db.query("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m2",
      "root-1",
      "r2",
      "user",
      0,
      "2026-12-05T00:03:00Z",
      JSON.stringify({ text: "Approved", createdBy: "user" }),
    );
    db.query("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m3",
      "root-1",
      "r2",
      "assistant",
      0,
      "2026-12-05T00:04:00Z",
      JSON.stringify({
        text: `Done\n${tokens.humanApproved}\nProceed with migration.`,
        createdBy: "agent",
      }),
    );

    // Active run on root-1 to test activePoolWorkers
    db.query("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, NULL)").run(
      "run-active",
      "root-1",
      2,
      "running",
    );
    db.close();

    const config = definePool({
      repo: "Acme/App",
      labels: ["planned"],
      approval: { brief: () => "approve" },
      worker: { title: ({ issue }) => `#${issue}`, brief: () => "work" },
    });
    const project = { id: "proj-1", root: dir, registry: registryPath, worktrees: dir };
    const runner = await Effect.runPromise(
      createT3Runner({
        repo,
        project,
        config,
        run: () => Effect.succeed(""),
        hasWorkerBinding: () => true,
      }),
    );

    const evidence = await Effect.runPromise(runner.approvalEvidence("root-1", 10, 777));
    expect(evidence).toEqual({
      kind: "council",
      taskId: "sub-speaker",
      decision: "Pick architecture A.",
    });

    const human = await Effect.runPromise(runner.humanApproval("root-1", 10, 777));
    expect(human).toEqual({ decision: "Proceed with migration." });

    const active = await Effect.runPromise(activePoolWorkers(project));
    expect(active).toEqual([{ id: "root-1" }]);
  });
});

describe("activePoolWorkers", () => {
  test("collapses active subagents, including nested ones, onto their root thread", async () => {
    const registry = openRegistry();
    registry.thread("root-1", "issue-pool/issue-1", null);
    registry.run("run-root-1", "root-1", false);
    for (let i = 0; i < 10; i++) registry.subagent(`sub-${i}`, "root-1", `child-${i}`, false);
    registry.subagent("sub-grand", "child-0", "grandchild-0", false);
    registry.db.close();

    const active = await Effect.runPromise(activePoolWorkers(registry.project));
    expect(active).toEqual([{ id: "root-1" }]);
  });

  test("counts a root whose own run finished while a subagent is still active", async () => {
    const registry = openRegistry();
    registry.thread("root-1", "issue-pool/issue-1", null);
    registry.run("run-root-1", "root-1", true);
    registry.subagent("sub-done", "root-1", "child-done", true);
    registry.subagent("sub-live", "root-1", "child-live", false);
    registry.db.close();

    const active = await Effect.runPromise(activePoolWorkers(registry.project));
    expect(active).toEqual([{ id: "root-1" }]);
  });

  test("counts each distinct active root once", async () => {
    const registry = openRegistry();
    registry.thread("root-a", "issue-pool/issue-1", null);
    registry.run("run-root-a", "root-a", false);
    registry.subagent("sub-a", "root-a", "child-a", false);
    registry.thread("root-b", "issue-pool/issue-2", null);
    registry.run("run-root-b", "root-b", true);
    registry.subagent("sub-b", "root-b", "child-b", true);
    registry.subagent("sub-b-grand", "child-b", "grandchild-b", false);
    registry.thread("other", "feature/other", null);
    registry.run("run-other", "other", false);
    registry.db.close();

    const active = await Effect.runPromise(activePoolWorkers(registry.project));
    expect(active).toEqual([{ id: "root-a" }, { id: "root-b" }]);
  });

  test("counts a root whose descendant thread still has an open run after its subagent row completed", async () => {
    const registry = openRegistry();
    registry.thread("root-1", "issue-pool/issue-1", null);
    registry.run("run-root-1", "root-1", true);
    registry.subagent("sub-1", "root-1", "child-1", true);
    registry.subagent("sub-grand", "child-1", "grandchild-1", true);
    registry.run("run-grandchild-1-followup", "grandchild-1", false);
    registry.db.close();

    const active = await Effect.runPromise(activePoolWorkers(registry.project));
    expect(active).toEqual([{ id: "root-1" }]);
  });

  test("returns nothing when the root and all subagents are completed", async () => {
    const registry = openRegistry();
    registry.thread("root-1", "issue-pool/issue-1", null);
    registry.run("run-root-1", "root-1", true);
    registry.subagent("sub-1", "root-1", "child-1", true);
    registry.subagent("sub-grand", "child-1", "grandchild-1", true);
    registry.db.close();

    const active = await Effect.runPromise(activePoolWorkers(registry.project));
    expect(active).toEqual([]);
  });
});

test("verified source enrollment retains fresh GitHub availability checks", async () => {
  const repo: RepositoryInfo = { id: 99, full_name: "Acme/App", owner: { id: 1 } };
  const config = definePool({
    repo: "Acme/App",
    labels: ["planned"],
    trustedAuthors: [1],
    worker: { title: () => "Work", brief: () => "Go" },
  });
  const issue = {
    number: 42, state: "open", created_at: "", closed_at: null,
    body: "<!-- vercel-comment:abc -->", labels: [] as { name: string }[],
    assignees: [] as { login: string }[], user: { id: 1 },
  };
  let nodes: { state: string }[] = [];
  const tracker = await Effect.runPromise(createGitHubTracker({
    repository: repo, config,
    run: ({ args }) => Effect.succeed(JSON.stringify(args.includes("graphql")
      ? { data: { repository: { issue: { state: "OPEN", closedByPullRequestsReferences: { nodes } } } } }
      : args.some((arg) => arg.includes("/pulls?")) ? [] : issue)),
  }));
  const available = (enrolled?: boolean) => Effect.runPromise(tracker.isAvailable(42, false, enrolled));
  expect(await available()).toBe(false);
  expect(await available(true)).toBe(true);
  nodes = [{ state: "OPEN" }];
  expect(await available(true)).toBe(false);
  nodes = [];
  issue.assignees = [{ login: "someone" }];
  expect(await available(true)).toBe(false);
  issue.assignees = [];
  issue.labels = [{ name: "pool:claimed" }];
  expect(await available(true)).toBe(false);
  issue.labels = [];
  issue.user.id = 2;
  expect(await available(true)).toBe(false);
  issue.user.id = 1;
  issue.state = "closed";
  expect(await available(true)).toBe(false);
});

test("default orphan notice reports the configured grace period", async () => {
  const repo: RepositoryInfo = { id: 99, full_name: "Acme/App", owner: { id: 1 } };
  const config = definePool({
    repo: "Acme/App", labels: ["planned"],
    worker: { title: () => "Work", brief: () => "Go", orphanGraceMs: 12500 },
  });
  let message: string | undefined;
  const runner = await Effect.runPromise(createT3Runner({
    repo, config, project: { id: "p", root: "/repo", registry: "", worktrees: "" },
    hasWorkerBinding: () => false,
    run: ({ input }) => Effect.sync(() => {
      message = input;
      return '{"threadId":"notice"}';
    }),
  }));
  await Effect.runPromise(runner.notifyOrphan(42, -101));
  expect(message).toBe("The dispatcher could not confirm the launch for https://github.com/Acme/App/issues/42 (reservation -101) after 12.5 seconds.");
});

test("GitHub availability uses open dependency counts from issue responses", async () => {
  const repository: RepositoryInfo = { id: 99, full_name: "Acme/App", owner: { id: 1 } };
  const config = definePool({
    repo: "Acme/App",
    labels: ["planned"],
    trustedAuthors: [1],
    approval: { brief: () => "Approve" },
    worker: { title: () => "Work", brief: () => "Go" },
  });
  const base = {
    number: 42, state: "open", created_at: "", closed_at: null,
    body: "", labels: [{ name: "planned" }], assignees: [], user: { id: 1 },
  };
  const summary = { blocked_by: 1, total_blocked_by: 2, blocking: 0, total_blocking: 0 };
  const pr = { ...base, number: 43, pull_request: {}, issue_dependencies_summary: null };
  let issue = { ...base, issue_dependencies_summary: summary };
  const tracker = await Effect.runPromise(createGitHubTracker({
    repository, config,
    run: ({ args }) => {
      if (args.some((arg) => arg.includes("/issues?"))) {
        return Effect.succeed(JSON.stringify([[issue, pr, { ...base, number: 44 }]]));
      }
      if (args.includes("graphql") || args.some((arg) => arg.includes("/pulls?"))) {
        throw new Error("Blocked and approval paths should skip PR lookups");
      }
      return Effect.succeed(JSON.stringify(issue));
    },
  }));
  const listed = await Effect.runPromise(tracker.list);
  expect(listed.map(({ number, blockedBy }) => [number, blockedBy])).toEqual([[42, 1], [44, 0]]);
  expect(await Effect.runPromise(tracker.isAvailable(42, false))).toBe("blocked");
  expect(await Effect.runPromise(tracker.hasOpenBlockers(42))).toBe(true);
  issue = { ...issue, state: "closed" };
  expect(await Effect.runPromise(tracker.hasOpenBlockers(42))).toBe(false);
  issue = { ...issue, state: "open" };

  issue = { ...issue, labels: [...base.labels, { name: "pool:claimed" }] };
  expect(await Effect.runPromise(tracker.isAvailable(42, false, false, true))).toBe("blocked");

  issue = { ...issue, labels: [...base.labels, { name: "approval-needed" }] };
  expect(await Effect.runPromise(tracker.isAvailable(42, true))).toBe("blocked");
  issue = { ...issue, issue_dependencies_summary: { ...summary, blocked_by: 0 } };
  expect(await Effect.runPromise(tracker.isAvailable(42, true))).toBe(true);
});
