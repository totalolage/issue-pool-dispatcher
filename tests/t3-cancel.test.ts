import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { PoolError } from "../src/errors";
import { approvalTokens, wrapApprovalBrief, wrapWorkerBrief } from "../src/protocol";
import { approvalCancelledMarker, createT3Runner, renderApprovalCancelNote } from "../src/t3";
import { definePool, type Command, type CommandOptions, type RepositoryInfo } from "../src/types";

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

const repo: RepositoryInfo = { id: 99, full_name: "Acme/App", owner: { id: 1 } };
const brief = wrapApprovalBrief(repo.id, 10, 777, "Decide");
const reason =
  "A trusted human removed the approval label on GitHub, so this approval is cancelled.";
const sendArgs = (threadId: string) => [
  "thread",
  "send",
  "--log-level",
  "none",
  "--json",
  threadId,
  "-",
];

interface ThreadOptions {
  readonly project?: string;
  readonly parent?: string;
  readonly archived?: boolean;
  readonly deleted?: boolean;
  readonly settled?: boolean;
  readonly run?: "running" | "completed";
  readonly openSubagent?: boolean;
  readonly firstMessage?: string;
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "issue-pool-cancel-"));
  const registry = join(dir, "statev2.sqlite");
  const db = new Database(registry);
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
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
      completed_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);
  let clock = 0;
  // T3 stores CLI-sent messages as createdBy "user" with creationSource "server".
  const message = (
    threadId: string,
    role: "user" | "assistant",
    text: string,
    createdBy = role === "user" ? "user" : "agent",
  ) => {
    clock += 1;
    db.query("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 0, ?, ?)").run(
      `m${String(clock).padStart(3, "0")}`,
      threadId,
      role,
      `2026-12-05T00:${String(Math.floor(clock / 60)).padStart(2, "0")}:${String(clock % 60).padStart(2, "0")}Z`,
      JSON.stringify({ text, createdBy, creationSource: "server" }),
    );
  };
  const thread = (threadId: string, opts: ThreadOptions = {}) => {
    db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(
      threadId,
      opts.project ?? "proj-1",
      opts.archived ? "2026-12-05T01:00:00Z" : null,
      opts.deleted ? "2026-12-05T01:00:00Z" : null,
      JSON.stringify({
        branch: "issue-pool/approval-10-777",
        lineage: { parentThreadId: opts.parent ?? null },
        settledOverride: opts.settled ? "settled" : null,
        settledAt: opts.settled ? "2026-12-05T00:30:00Z" : null,
      }),
    );
    if (opts.run !== undefined) {
      db.query("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?)").run(
        `run-${threadId}`,
        threadId,
        opts.run,
        opts.run === "completed" ? "2026-12-05T00:20:00Z" : null,
      );
    }
    if (opts.openSubagent) {
      db.query("INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, NULL)").run(
        `sub-${threadId}`,
        threadId,
        `child-${threadId}`,
      );
    }
    message(threadId, "user", opts.firstMessage ?? brief);
    message(threadId, "assistant", "Working on it");
  };

  // Like T3, an accepted `thread send` records the user message at once, even while queued.
  const calls: CommandOptions[] = [];
  let failNext = false;
  const run: Command = (options) =>
    Effect.suspend(() => {
      calls.push(options);
      if (failNext) {
        failNext = false;
        return Effect.fail(PoolError.make({ message: "t3 send failed" }));
      }
      message(options.args.at(-2)!, "user", options.input ?? "");
      return Effect.succeed(JSON.stringify({ threadId: options.args.at(-2) }));
    });

  const config = definePool({
    repo: "Acme/App",
    labels: ["planned"],
    approval: { brief: () => "approve" },
    worker: { title: ({ issue }) => `#${issue}`, brief: () => "work" },
  });
  const runner = Effect.runSync(
    createT3Runner({
      repo,
      project: { id: "proj-1", root: dir, registry, worktrees: dir },
      config,
      run,
      hasWorkerBinding: () => true,
    }),
  );
  const cancel = (threadId: string) => Effect.runPromise(runner.cancelApproval(threadId, reason));
  const cancelExit = (threadId: string) =>
    Effect.runPromiseExit(runner.cancelApproval(threadId, reason));
  const failNextSend = () => {
    failNext = true;
  };
  return { thread, message, calls, cancel, cancelExit, failNextSend, runner };
}

describe("T3 cancelApproval", () => {
  test("steers an active approval thread with one queued note across repeated calls", async () => {
    const { thread, calls, cancel, runner } = setup();
    thread("t-active", { run: "running" });
    expect(await Effect.runPromise(runner.approvalFinished("t-active"))).toBe(false);

    await cancel("t-active");
    await cancel("t-active");

    // The installed CLI has no interrupt or settle verb, so the note is the only call.
    expect(calls).toEqual([
      { executable: "t3", args: sendArgs("t-active"), input: renderApprovalCancelNote(reason) },
    ]);
    const note = calls[0]!.input!;
    expect(note.split("\n")[0]).toBe(approvalCancelledMarker);
    expect(note).toContain(reason);
    expect(note).toContain("Do not write any ISSUE_POOL_ marker lines");
  });

  test("posts the note once to an idle thread", async () => {
    const { thread, calls, cancel } = setup();
    thread("t-idle", { run: "completed" });

    await cancel("t-idle");
    await cancel("t-idle");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-idle")]);
  });

  test("an idle parent with an open subagent gets one note", async () => {
    const { thread, calls, cancel, runner } = setup();
    thread("t-sub", { run: "completed", openSubagent: true });
    expect(await Effect.runPromise(runner.approvalFinished("t-sub"))).toBe(false);

    await cancel("t-sub");
    await cancel("t-sub");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-sub")]);
  });

  test("a settled thread gets one note across repeated calls", async () => {
    const { thread, calls, cancel } = setup();
    thread("t-settled", { run: "completed", settled: true });

    await cancel("t-settled");
    await cancel("t-settled");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-settled")]);
  });

  test("later replies and delegated results do not re-arm a cancelled thread", async () => {
    const { thread, message, calls, cancel } = setup();
    thread("t-done", { run: "completed", settled: true });
    message("t-done", "user", renderApprovalCancelNote(reason));
    message("t-done", "assistant", `${approvalCancelledMarker}\nquoted by the agent`);
    message("t-done", "user", "Delegated task council (Council) completed: consensus");
    message("t-done", "user", "Any update?");

    await cancel("t-done");

    expect(calls).toEqual([]);
  });

  test("a quoted marker in an assistant message does not count as a cancel", async () => {
    const { thread, message, calls, cancel } = setup();
    thread("t-quote", { run: "completed" });
    message("t-quote", "assistant", `${approvalCancelledMarker}\nquoted`);

    await cancel("t-quote");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-quote")]);
  });

  test("a later approval brief re-arms the cancel, including a legacy one", async () => {
    const { thread, message, calls, cancel } = setup();
    thread("t-retry", { run: "completed" });
    message("t-retry", "user", renderApprovalCancelNote(reason));
    message("t-retry", "user", wrapApprovalBrief(repo.id, 10, 777, "Decide again"));
    thread("t-legacy", { run: "completed" });
    message("t-legacy", "user", renderApprovalCancelNote(reason));
    message(
      "t-legacy",
      "user",
      "<!-- issue-pool-approval-brief -->\n\nOwn https://github.com/Acme/App/issues/10 again",
    );

    await cancel("t-retry");
    await cancel("t-legacy");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-retry"), sendArgs("t-legacy")]);
  });

  test("a failed send propagates and the next call sends again", async () => {
    const { thread, calls, cancelExit, cancel, failNextSend } = setup();
    thread("t-flaky", { run: "running" });
    failNextSend();

    const exit = await cancelExit("t-flaky");
    await cancel("t-flaky");
    await cancel("t-flaky");

    expect(exit._tag).toBe("Failure");
    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-flaky"), sendArgs("t-flaky")]);
  });

  test("archived, deleted and missing threads are no-ops", async () => {
    const { thread, calls, cancel } = setup();
    thread("t-archived", { run: "completed", archived: true });
    thread("t-deleted", { run: "completed", deleted: true });

    await cancel("t-archived");
    await cancel("t-deleted");
    await cancel("t-missing");

    expect(calls).toEqual([]);
  });

  test("rejects foreign, child, worker and brief-less threads without sending", async () => {
    const { thread, calls, cancelExit } = setup();
    thread("t-foreign", { project: "proj-2", run: "running" });
    thread("t-foreign-archived", { project: "proj-2", archived: true });
    thread("t-child", { parent: "t-root", run: "running" });
    thread("t-worker", { firstMessage: wrapWorkerBrief(repo.id, 10, "Work"), run: "running" });
    thread("t-other-repo", {
      firstMessage: wrapApprovalBrief(5, 10, 777, "Decide"),
      run: "running",
    });
    thread("t-plain", { firstMessage: "hello", run: "running" });

    for (const id of [
      "t-foreign",
      "t-foreign-archived",
      "t-child",
      "t-worker",
      "t-other-repo",
      "t-plain",
    ]) {
      expect((await cancelExit(id))._tag).toBe("Failure");
    }
    expect(calls).toEqual([]);
  });

  test("falls back to a generic reason when none is given", () => {
    const note = renderApprovalCancelNote("  ");
    expect(note).toContain("A trusted human cancelled this approval.");
    expect(note.startsWith(`${approvalCancelledMarker}\n\n`)).toBe(true);
  });
});

describe("humanApproval after a cancel", () => {
  const tokens = approvalTokens(repo.id, 10, 777);

  test("a cancel note is not a human reply", async () => {
    const { thread, message, runner } = setup();
    thread("t-h1", { run: "completed" });
    message("t-h1", "assistant", `Please approve\n${tokens.humanApproval}`);
    message("t-h1", "user", renderApprovalCancelNote(reason));
    message("t-h1", "user", brief);
    message("t-h1", "assistant", `Done\n${tokens.humanApproved}\nShip it.`);

    expect(await Effect.runPromise(runner.humanApproval("t-h1", 10, 777))).toBeNull();
  });

  test("returns null once a cancel note follows the latest brief", async () => {
    const { thread, message, runner } = setup();
    thread("t-h2", { run: "completed" });
    message("t-h2", "assistant", `Please approve\n${tokens.humanApproval}`);
    message("t-h2", "user", "Approved", "user");
    message("t-h2", "assistant", `Done\n${tokens.humanApproved}\nShip it.`);
    expect(await Effect.runPromise(runner.humanApproval("t-h2", 10, 777))).toEqual({
      decision: "Ship it.",
    });

    message("t-h2", "user", renderApprovalCancelNote(reason));

    expect(await Effect.runPromise(runner.humanApproval("t-h2", 10, 777))).toBeNull();
  });
});
