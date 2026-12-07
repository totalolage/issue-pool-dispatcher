import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { createGitHubTracker } from "../src/github";
import { PoolStore } from "../src/store";
import { definePool, type Command, type CommandOptions, type RepositoryInfo } from "../src/types";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const repo: RepositoryInfo = { id: 99, full_name: "Acme/App", owner: { id: 1 } };
const config = definePool({
  repo: "Acme/App",
  labels: ["planned"],
  trustedAuthors: [1],
  approval: { trustedHumanActorIds: [41711263], brief: () => "Approve" },
  worker: { title: () => "Work", brief: () => "Go" },
});

const labelEvent = (
  id: number,
  event: "labeled" | "unlabeled",
  label: string,
  actor: { id: number; login?: string; type?: string } | null,
) => ({ id, event, label: { name: label, color: "ededed" }, actor, created_at: "2026-12-01T00:00:00Z" });

const eventsFixture = [
  labelEvent(100, "labeled", "approval-needed", { id: 7, login: "reporter", type: "User" }),
  labelEvent(101, "unlabeled", "approval-needed", { id: 41711263, login: "totalolage", type: "User" }),
  { id: 102, event: "assigned", actor: { id: 7 } },
  labelEvent(103, "labeled", "approval-needed", { id: 7, login: "reporter", type: "User" }),
  labelEvent(104, "labeled", "planned", { id: 7 }),
  labelEvent(105, "unlabeled", "awaiting-approval", { id: 41711263 }),
  labelEvent(106, "unlabeled", "approval-needed", { id: 555, login: "issue-pool[bot]", type: "Bot" }),
  labelEvent(107, "labeled", "approval-needed", { id: 7 }),
  labelEvent(108, "unlabeled", "approval-needed", null),
];

const trackerFor = (pages: unknown[][], calls: string[][] = []) => {
  const run: Command = ({ args }: CommandOptions) => {
    calls.push([...args]);
    return Effect.succeed(JSON.stringify(pages));
  };
  return Effect.runPromise(createGitHubTracker({ repository: repo, config, run, actorId: 555 }));
};

test("approvalRemoval decodes label event actors across labeled and unlabeled cycles", async () => {
  const calls: string[][] = [];
  const tracker = await trackerFor([eventsFixture.slice(0, 5), eventsFixture.slice(5)], calls);
  const removal = (request: number) => Effect.runPromise(tracker.approvalRemoval(42, request));

  // Only the latest request (107) can be overridden; older requests return null.
  expect(await removal(100)).toBeNull();
  expect(await removal(103)).toBeNull();
  expect(await removal(107)).toEqual({ eventId: 108, actorId: null });
  expect(await removal(108)).toBeNull();
  expect(await Effect.runPromise(tracker.approvalRequest(42))).toBe(107);
  const eventCall = calls.find((args) => args.includes("repos/Acme/App/issues/42/events?per_page=100"));
  expect(eventCall).toContain("--paginate");
});

test("approvalRemoval returns the removal after the latest request with its actor", async () => {
  const tracker = await trackerFor([eventsFixture.slice(0, 7)]);
  expect(await Effect.runPromise(tracker.approvalRemoval(42, 103))).toEqual({
    eventId: 106, actorId: 555, actorLogin: "issue-pool[bot]", actorType: "Bot",
  });
  expect(await Effect.runPromise(tracker.approvalRemoval(42, 100))).toBeNull();
  const first = await trackerFor([eventsFixture.slice(0, 3)]);
  expect(await Effect.runPromise(first.approvalRemoval(42, 100))).toEqual({
    eventId: 101, actorId: 41711263, actorLogin: "totalolage", actorType: "User",
  });
  const unremoved = await trackerFor([eventsFixture.slice(0, 1)]);
  expect(await Effect.runPromise(unremoved.approvalRemoval(42, 100))).toBeNull();
  // A re-add after the removal supersedes the request in the same fetch.
  const readded = await trackerFor([eventsFixture.slice(0, 4)]);
  expect(await Effect.runPromise(readded.approvalRemoval(42, 100))).toBeNull();
  expect(await Effect.runPromise(readded.approvalRemoval(42, 103))).toBeNull();
});

test("approvalRemoval accepts events without an actor field and rejects a malformed actor", async () => {
  const bare = await trackerFor([[{ id: 100, event: "labeled", label: { name: "approval-needed" } }, {
    id: 101, event: "unlabeled", label: { name: "approval-needed" },
  }]]);
  expect(await Effect.runPromise(bare.approvalRemoval(42, 100))).toEqual({ eventId: 101, actorId: null });
  const malformed = await trackerFor([[
    labelEvent(100, "labeled", "approval-needed", { id: 7 }),
    labelEvent(101, "unlabeled", "approval-needed", { id: "41711263" } as never),
  ]]);
  const exit = await Effect.runPromiseExit(malformed.approvalRemoval(42, 100));
  expect(exit._tag).toBe("Failure");
});

test("manual override audit comments dedupe against the dispatcher's own earlier comment", async () => {
  const marker = '<!-- issue-pool-manual-override {"event":100,"removalEvent":101,"actorId":41711263} -->';
  const posts: string[] = [];
  const issue = {
    number: 42, state: "open" as const, createdAt: "", closedAt: null, body: "",
    labels: [], assignees: [], claimed: false, priority: false, approval: false, parked: false,
    enrolledByLabel: true, blockedBy: 0,
  };
  let comments: Array<{ id: number; body: string; user: { id: number } }> = [
    { id: 1, body: `Approval override\n${marker}`, user: { id: 555 } },
  ];
  const run: Command = ({ args, input }: CommandOptions) => {
    if (args.includes("POST")) {
      posts.push(input ?? "");
      return Effect.succeed("{}");
    }
    return Effect.succeed(JSON.stringify([comments]));
  };
  const own = await Effect.runPromise(createGitHubTracker({ repository: repo, config, run, actorId: 555 }));
  await Effect.runPromise(own.appendEvidence(issue, [{ marker, body: "Approval override" }]));
  expect(posts).toEqual([]);

  // A copy of the marker from an untrusted commenter does not suppress the audit.
  comments = [{ id: 2, body: marker, user: { id: 999 } }];
  await Effect.runPromise(own.appendEvidence(issue, [{ marker, body: "Approval override" }]));
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0]!).body).toBe(`Approval override\n${marker}`);
});

test("PoolStore records manual overrides atomically and idempotently", () => {
  const store = new PoolStore(":memory:", 1);
  try {
    store.saveApprovalRequest(690, 5);
    store.reserveAssignment(-690);
    store.reserveStart(-690);
    store.requestParking(690);
    store.saveApprovalRequest(700, 5);
    store.recordThread(-700, "approval-thread", 5);
    store.requestParking(700);
    store.finishParking(700);
    store.saveApprovalRequest(705, 5);
    store.reserveAssignment(-705);
    store.saveApprovalRequest(720, 7);
    store.reserveAssignment(-720);

    expect(store.isAuthorized(700)).toBe(false);
    store.recordManualOverride({ event: 700, removalEvent: 701, actorId: 41711263 }, 5, 1000);
    // The override saves a request the store had not seen yet.
    store.recordManualOverride({ event: 710, removalEvent: 711, actorId: 41711263 }, 6, 2000);
    store.recordManualOverride({ event: 700, removalEvent: 799, actorId: 1 }, 5, 3000);

    expect(store.isAuthorized(700)).toBe(true);
    expect(store.isAuthorized(710)).toBe(true);
    expect(store.isAuthorized(690)).toBe(false);
    expect(store.isAuthorized(720)).toBe(false);
    expect(store.manualOverride(700)).toEqual({
      event: 700, removalEvent: 701, actorId: 41711263, recordedAt: 1000,
    });
    expect(store.approvalIssue(710)).toBe(6);
    expect(store.isParking(700)).toBe(false);
    expect(store.isParking(690)).toBe(false);
    expect(store.assignment(-700)).toBeNull();
    expect(store.assignment(-690)).toBeNull();
    expect(store.assignment(-705)?.phase).toBe("claiming");
    expect(store.assignment(-720)?.phase).toBe("claiming");
    expect(store.hasWorkerBinding(-700, "approval-thread")).toBe(false);
    expect(store.tracksApproval(5)).toBe(true);
    expect(store.status().manualOverrides).toEqual([
      { event: 700, removalEvent: 701, actorId: 41711263, recordedAt: 1000, issue: 5 },
      { event: 710, removalEvent: 711, actorId: 41711263, recordedAt: 2000, issue: 6 },
    ]);
  } finally {
    store.close();
  }
});

test("PoolStore adds the manual override table to an existing state file", () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-pool-override-"));
  tempDirs.push(dir);
  const path = join(dir, "pool.sqlite");
  const legacy = new Database(path, { create: true, strict: true });
  legacy.exec(`
    CREATE TABLE approval_handoff (repo_id INTEGER NOT NULL, event INTEGER NOT NULL, PRIMARY KEY (repo_id, event)) STRICT;
    INSERT INTO approval_handoff VALUES (1, 600);
  `);
  legacy.close();

  const readonlyStore = new PoolStore(path, 1, true);
  expect(readonlyStore.isAuthorized(600)).toBe(true);
  expect(readonlyStore.hasManualOverride(700)).toBe(false);
  readonlyStore.close();

  const store = new PoolStore(path, 1);
  store.recordManualOverride({ event: 700, removalEvent: 701, actorId: 41711263 }, 5, 1);
  store.close();
  const reopened = new PoolStore(path, 1, true);
  expect(reopened.isAuthorized(600)).toBe(true);
  expect(reopened.isAuthorized(700)).toBe(true);
  reopened.close();
});

test("clearSupersededParking removes the parked label only for the current re-added request", async () => {
  const deletes: string[] = [];
  let events = [
    labelEvent(100, "labeled", "approval-needed", { id: 7 }),
    labelEvent(101, "unlabeled", "approval-needed", { id: 41711263, type: "User" }),
    labelEvent(110, "labeled", "approval-needed", { id: 7 }),
  ];
  const issue = {
    number: 42, state: "open", created_at: "", closed_at: null, body: "",
    labels: [{ name: "approval-needed" }, { name: "awaiting-approval" }],
    assignees: [], user: { id: 1 },
  };
  const run: Command = ({ args }: CommandOptions) => {
    if (args.includes("DELETE")) {
      deletes.push(args.at(-1) ?? "");
      return Effect.succeed("");
    }
    if (args.some((arg) => arg.includes("/events"))) return Effect.succeed(JSON.stringify([events]));
    return Effect.succeed(JSON.stringify(issue));
  };
  const tracker = await Effect.runPromise(createGitHubTracker({ repository: repo, config, run }));

  // A newer request than the one the engine saw: leave the label alone.
  events = [...events, labelEvent(120, "labeled", "approval-needed", { id: 7 })];
  await Effect.runPromise(tracker.clearSupersededParking(42, 110));
  expect(deletes).toEqual([]);

  // Approval label gone again: not this method's job.
  issue.labels = [{ name: "awaiting-approval" }];
  await Effect.runPromise(tracker.clearSupersededParking(42, 120));
  expect(deletes).toEqual([]);

  issue.labels = [{ name: "approval-needed" }, { name: "awaiting-approval" }];
  await Effect.runPromise(tracker.clearSupersededParking(42, 120));
  expect(deletes).toEqual(["repos/Acme/App/issues/42/labels/awaiting-approval"]);
});
