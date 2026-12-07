import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { wrapApprovalBrief } from "../src/protocol";
import { approvalCancelledMarker, createT3Runner, renderApprovalCancelNote } from "../src/t3";
import { definePool, type Command, type CommandOptions, type RepositoryInfo } from "../src/types";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const repo: RepositoryInfo = { id: 99, full_name: "Acme/App", owner: { id: 1 } };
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "issue-pool-cancel-"));
  tempDirs.push(dir);
  const registry = join(dir, "statev2.sqlite");
  const db = new Database(registry);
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
  const message = (threadId: string, role: string, text: string) => {
    clock += 1;
    const at = `2026-12-05T00:00:${String(clock).padStart(2, "0")}Z`;
    db.query("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 0, ?, ?)").run(
      `m${clock}`,
      threadId,
      role,
      at,
      JSON.stringify({ text, createdBy: "agent" }),
    );
  };
  const thread = (
    threadId: string,
    opts: {
      project?: string;
      archived?: boolean;
      deleted?: boolean;
      settled?: boolean;
      run?: "running" | "completed";
    } = {},
  ) => {
    db.query("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?)").run(
      threadId,
      opts.project ?? "proj-1",
      opts.archived ? "2026-12-05T01:00:00Z" : null,
      opts.deleted ? "2026-12-05T01:00:00Z" : null,
      JSON.stringify({
        branch: "issue-pool/approval-10-777",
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
    message(threadId, "user", wrapApprovalBrief(repo.id, 10, 777, "Decide"));
    message(threadId, "assistant", "Working on it");
  };

  // Like T3, `thread send` records the user message as soon as it is accepted.
  const calls: CommandOptions[] = [];
  const run: Command = (options) =>
    Effect.sync(() => {
      calls.push(options);
      const threadId = options.args.at(-2)!;
      message(threadId, "user", options.input ?? "");
      return JSON.stringify({ threadId });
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
  return { db, thread, message, calls, cancel, runner };
}

describe("T3 cancelApproval", () => {
  test("steers an active approval thread with one queued cancellation note", async () => {
    const { thread, calls, cancel, runner } = setup();
    thread("t-active", { run: "running" });
    expect(await Effect.runPromise(runner.approvalFinished("t-active"))).toBe(false);

    await cancel("t-active");

    // The installed CLI has no interrupt or settle verb, so the note is the only call.
    expect(calls).toEqual([
      {
        executable: "t3",
        args: sendArgs("t-active"),
        input: renderApprovalCancelNote(reason),
      },
    ]);
    expect(calls[0]!.input!.split("\n")[0]).toBe(approvalCancelledMarker);
    expect(calls[0]!.input).toContain(reason);
  });

  test("posts the note once to an idle thread", async () => {
    const { thread, calls, cancel } = setup();
    thread("t-idle", { run: "completed" });

    await cancel("t-idle");
    await cancel("t-idle");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-idle")]);
  });

  test("a settled thread gets one note across repeated calls", async () => {
    const { thread, calls, cancel } = setup();
    thread("t-settled", { run: "completed", settled: true });

    await cancel("t-settled");
    await cancel("t-settled");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-settled")]);
  });

  test("an already-cancelled thread stays cancelled after the agent replies", async () => {
    const { thread, message, calls, cancel } = setup();
    thread("t-done", { run: "completed", settled: true });
    message("t-done", "user", renderApprovalCancelNote(reason));
    message("t-done", "assistant", "Stopped.");
    message("t-done", "user", "Any update?");

    await cancel("t-done");

    expect(calls).toEqual([]);
  });

  test("a later approval brief re-arms the cancel", async () => {
    const { thread, message, calls, cancel } = setup();
    thread("t-retry", { run: "completed" });
    message("t-retry", "user", renderApprovalCancelNote(reason));
    message("t-retry", "user", wrapApprovalBrief(repo.id, 10, 777, "Decide again"));

    await cancel("t-retry");

    expect(calls.map(({ args }) => args)).toEqual([sendArgs("t-retry")]);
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

  test("rejects a thread from another project without sending", async () => {
    const { thread, calls, runner } = setup();
    thread("t-foreign", { project: "proj-2", run: "running" });

    const exit = await Effect.runPromiseExit(runner.cancelApproval("t-foreign", reason));

    expect(exit._tag).toBe("Failure");
    expect(calls).toEqual([]);
  });

  test("falls back to a generic reason when none is given", () => {
    const note = renderApprovalCancelNote("  ");
    expect(note).toContain("A trusted human cancelled this approval.");
    expect(note.startsWith(`${approvalCancelledMarker}\n\n`)).toBe(true);
  });
});
