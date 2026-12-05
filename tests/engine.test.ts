import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { alwaysAdmit } from "../src/admission";
import { runPass } from "../src/engine";
import { PoolError } from "../src/errors";
import { sourceMarker } from "../src/protocol";
import type { AdmissionControlShape, ApprovalEvidence, IssueTrackerShape, WorkerRunnerShape } from "../src/services";
import { PoolStore } from "../src/store";
import { definePool, type Signal, type TrackedIssue } from "../src/types";

const baseConfig = definePool({
  repo: "Acme/App",
  labels: ["visual-feedback", "planned"],
  priorityLabels: ["security"],
  approval: {
    humanName: "Filip",
    brief: ({ issue, tokens }) =>
      `Approve #${issue}\n${tokens.councilConsensus}\n${tokens.humanApproval}\n${tokens.humanApproved}`,
  },
  worker: {
    title: ({ issue }) => `Acme issue #${issue}`,
    brief: ({ issue }) => `Work on #${issue}`,
  },
});

function makeIssue(overrides: Partial<TrackedIssue> & { number: number }): TrackedIssue {
  return {
    state: "open",
    createdAt: "2026-12-01T00:00:00Z",
    closedAt: null,
    body: "",
    labels: ["planned"],
    assignees: [],
    claimed: false,
    priority: false,
    approval: false,
    parked: false,
    enrolledByLabel: true,
    ...overrides,
  };
}

function makeFakeTracker(initial: TrackedIssue[]): IssueTrackerShape & {
  issues: Map<number, TrackedIssue>;
  comments: Array<{ issue: number; body: string }>;
  claimed: number[];
  releasedClaims: number[];
  releasedApprovals: Array<{ issue: number; event: number; parked?: boolean | undefined }>;
  clearedParking: number[];
  appended: Array<{ issue: number; markers: string[] }>;
  approvalEvents: Map<number, number>;
  claimReturns: boolean;
  suppressed: Set<number>;
  closedWork: Set<number>;
} {
  const issues = new Map(initial.map((i) => [i.number, i]));
  const comments: Array<{ issue: number; body: string }> = [];
  const claimed: number[] = [];
  const releasedClaims: number[] = [];
  const releasedApprovals: Array<{ issue: number; event: number; parked?: boolean | undefined }> = [];
  const clearedParking: number[] = [];
  const appended: Array<{ issue: number; markers: string[] }> = [];
  const approvalEvents = new Map<number, number>();
  const suppressed = new Set<number>();
  const closedWork = new Set<number>();
  let nextNumber = Math.max(0, ...initial.map((i) => i.number)) + 1;

  const tracker = {
    issues,
    comments,
    claimed,
    releasedClaims,
    releasedApprovals,
    clearedParking,
    appended,
    approvalEvents,
    claimReturns: true,
    suppressed,
    closedWork,
    list: Effect.sync(() => [...issues.values()]),
    ensureClaimLabel: Effect.void,
    isAvailable: (num: number, approval: boolean) =>
      Effect.sync(() => {
        const i = issues.get(num);
        if (!i || i.state !== "open" || i.claimed || i.parked || i.assignees.length > 0) {
          return false;
        }
        return i.approval === approval;
      }),
    claim: (num: number) =>
      Effect.sync(() => {
        claimed.push(num);
        const i = issues.get(num);
        if (i) issues.set(num, { ...i, claimed: true });
        return tracker.claimReturns;
      }),
    releaseClaim: (num: number) =>
      Effect.sync(() => {
        releasedClaims.push(num);
        const i = issues.get(num);
        if (i) issues.set(num, { ...i, claimed: false });
      }),
    comment: (num: number, body: string) =>
      Effect.sync(() => {
        comments.push({ issue: num, body });
      }),
    file: (title: string, body: string, labels?: ReadonlyArray<string>) =>
      Effect.sync(() => {
        const num = nextNumber++;
        const created = makeIssue({
          number: num,
          body,
          labels: labels ? [...labels] : ["issue-pool"],
          enrolledByLabel: true,
        });
        issues.set(num, created);
        return created;
      }),
    hasClosedWork: (num: number) => Effect.sync(() => closedWork.has(num)),
    suppressesRecurrence: (num: number) => Effect.sync(() => suppressed.has(num)),
    appendEvidence: (issue: TrackedIssue, items: ReadonlyArray<{ marker: string; body: string }>) =>
      Effect.sync(() => {
        appended.push({ issue: issue.number, markers: items.map((x) => x.marker) });
      }),
    approvalRequest: (num: number) =>
      Effect.sync(() => {
        const ev = approvalEvents.get(num);
        if (ev === undefined) throw PoolError.make({ message: "Missing approval event" });
        return ev;
      }),
    parkApproval: (num: number) =>
      Effect.sync(() => {
        const i = issues.get(num);
        if (i) issues.set(num, { ...i, parked: true });
        return "parked" as const;
      }),
    releaseApproval: (num: number, event: number, parked?: boolean) =>
      Effect.sync(() => {
        releasedApprovals.push({ issue: num, event, parked });
        const i = issues.get(num);
        if (i) issues.set(num, { ...i, approval: false });
      }),
    clearParking: (num: number) =>
      Effect.sync(() => {
        clearedParking.push(num);
        const i = issues.get(num);
        if (i) issues.set(num, { ...i, parked: false });
      }),
  };
  return tracker;
}

function makeFakeRunner(): WorkerRunnerShape & {
  started: Array<{ issue: number; approval: number | null; threadId: string }>;
  retried: Array<{ thread: string; issue: number; event: number }>;
  notifiedOrphans: Array<{ issue: number; slot: number }>;
  existingThreads: Map<string, string>;
  localBranches: Set<string>;
  finishedThreads: Set<string>;
  evidenceByThread: Map<string, ApprovalEvidence>;
  humanApprovalByThread: Map<string, { decision: string } | null>;
} {
  const started: Array<{ issue: number; approval: number | null; threadId: string }> = [];
  const retried: Array<{ thread: string; issue: number; event: number }> = [];
  const notifiedOrphans: Array<{ issue: number; slot: number }> = [];
  const existingThreads = new Map<string, string>();
  const localBranches = new Set<string>();
  const finishedThreads = new Set<string>();
  const evidenceByThread = new Map<string, ApprovalEvidence>();
  const humanApprovalByThread = new Map<string, { decision: string } | null>();
  let seq = 1;

  const key = (issue: number, approval: number | null) => `${issue}:${approval ?? "work"}`;

  return {
    started,
    retried,
    notifiedOrphans,
    existingThreads,
    localBranches,
    finishedThreads,
    evidenceByThread,
    humanApprovalByThread,
    find: (issue, approval) => Effect.sync(() => existingThreads.get(key(issue, approval)) ?? null),
    start: (issue, approval) =>
      Effect.sync(() => {
        const threadId = `thread-${seq++}`;
        started.push({ issue, approval, threadId });
        existingThreads.set(key(issue, approval), threadId);
        return threadId;
      }),
    hasLocalBranch: (issue, approval) => Effect.sync(() => localBranches.has(key(issue, approval))),
    notifyOrphan: (issue, slot) =>
      Effect.sync(() => {
        notifiedOrphans.push({ issue, slot });
      }),
    approvalEvidence: (thread) => Effect.sync(() => evidenceByThread.get(thread) ?? null),
    humanApproval: (thread) => Effect.sync(() => humanApprovalByThread.get(thread) ?? null),
    approvalFinished: (thread) => Effect.sync(() => finishedThreads.has(thread)),
    retryApproval: (thread, issue, event) =>
      Effect.sync(() => {
        retried.push({ thread, issue, event });
      }),
  };
}

describe("runPass", () => {
  test("dry-run plans priority issues first up to maxWorkers without mutating", async () => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([
      makeIssue({ number: 10 }),
      makeIssue({ number: 20, priority: true }),
      makeIssue({ number: 30 }),
    ]);
    const runner = makeFakeRunner();

    const result = await Effect.runPromise(
      runPass({
        apply: false,
        config: baseConfig,
        maxWorkers: 2,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );

    expect(result.plannedAssignments).toEqual([20, 10]);
    expect(result.started).toEqual([]);
    expect(tracker.claimed).toEqual([]);
    expect(runner.started).toEqual([]);
    store.close();
  });

  test("apply claims, starts, records thread, and adopts existing workers", async () => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 1 }), makeIssue({ number: 2 })]);
    const runner = makeFakeRunner();
    runner.existingThreads.set("1:work", "existing-thread-1");

    const result = await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        maxWorkers: 2,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );

    expect(result.adopted).toEqual([1]);
    expect(result.started).toEqual([2]);
    expect(tracker.claimed).toEqual([2]);
    expect(store.assignment(1)?.threadId).toBe("existing-thread-1");
    expect(store.assignment(2)?.phase).toBe("assigned");
    store.close();
  });

  test("cleans up claim when approval label races with claim", async () => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 5 })]);
    tracker.claimReturns = false;
    const runner = makeFakeRunner();

    const result = await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );

    expect(result.started).toEqual([]);
    expect(tracker.releasedClaims).toEqual([5]);
    expect(store.assignment(5)).toBeNull();
    expect(store.pendingClaimCleanups()).toEqual([]);
    store.close();
  });

  test("approval workflow: council consensus releases issue to planned", async () => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 42, approval: true })]);
    tracker.approvalEvents.set(42, 9001);
    const runner = makeFakeRunner();

    // Pass 1: starts approval worker
    const pass1 = await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );
    expect(pass1.started).toEqual([42]);
    const threadId = runner.started[0]!.threadId;
    expect(store.assignment(-9001)?.threadId).toBe(threadId);

    // Pass 2: approval worker finishes with council consensus
    runner.finishedThreads.add(threadId);
    runner.evidenceByThread.set(threadId, {
      kind: "council",
      taskId: "council-1",
      decision: "Use option B.",
    });

    const pass2 = await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );
    expect(pass2.failures).toEqual([]);
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.comments[0]!.body).toContain("issue-pool-council");
    expect(tracker.comments[0]!.body).toContain("Use option B.");
    expect(tracker.releasedApprovals).toEqual([{ issue: 42, event: 9001, parked: undefined }]);
    expect(store.hasHandoff(9001)).toBe(true);
    store.close();
  });

  test("approval workflow: human-required parks and releases after human approval", async () => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 7, approval: true })]);
    tracker.approvalEvents.set(7, 555);
    const runner = makeFakeRunner();

    // Pass 1: launch approval worker
    await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );
    const threadId = runner.started[0]!.threadId;

    // Pass 2: worker posts human brief -> parks issue
    runner.finishedThreads.add(threadId);
    runner.evidenceByThread.set(threadId, { kind: "human" });
    await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );
    expect(tracker.issues.get(7)?.parked).toBe(true);
    expect(store.isParking(555)).toBe(true);

    // Pass 3: Filip approves in T3 thread -> releases and clears parking
    runner.humanApprovalByThread.set(threadId, { decision: "Approved for production." });
    await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
      }),
    );
    expect(tracker.comments.some((c) => c.body.includes("issue-pool-human"))).toBe(true);
    expect(tracker.releasedApprovals).toEqual([{ issue: 7, event: 555, parked: true }]);
    expect(tracker.clearedParking).toEqual([7]);
    store.close();
  });

  test("orphan reconciliation notifies after grace period and reclaims 1 slot when branch is absent", async () => {
    const store = new PoolStore(":memory:", 1);
    store.reserveAssignment(11);
    store.reserveStart(11);
    // Simulate orphan observed 11 minutes ago
    store.observeOrphan(11, Date.now() - 660_000);

    const tracker = makeFakeTracker([makeIssue({ number: 11 }), makeIssue({ number: 12 })]);
    const runner = makeFakeRunner();
    const observedAttempts: number[] = [];
    const admission: AdmissionControlShape = {
      admit: (_issue, attempts) =>
        Effect.sync(() => {
          observedAttempts.push(attempts);
          return true;
        }),
    };

    const result = await Effect.runPromise(
      runPass({
        apply: true,
        config: baseConfig,
        store,
        tracker,
        runner,
        admission,
        fetchMain: () => Effect.void,
      }),
    );

    expect(result.orphanedLaunches).toEqual([
      { issue: 11, slot: 11, capacityReclaimed: true, branchExists: false },
    ]);
    expect(runner.notifiedOrphans).toEqual([{ issue: 11, slot: 11 }]);
    expect(result.started).toEqual([12]);
    // Unconfirmed count excluded reclaimed slot 11
    expect(observedAttempts).toEqual([0]);
    store.close();
  });

  test("signal intake files new issues, respects cap, deduplicates, and appends evidence", async () => {
    const store = new PoolStore(":memory:", 1);
    const intakeConfig = definePool({
      ...baseConfig,
      intake: { maxIssuesPerPass: 1, poolLabel: "issue-pool", collectors: [] },
    });

    const existingSigKey = "nightly:case:existing";
    const tracker = makeFakeTracker([
      makeIssue({
        number: 100,
        body: `Old body\n\n${sourceMarker(existingSigKey)}`,
        claimed: true,
      }),
      makeIssue({
        number: 101,
        state: "closed",
        closedAt: "2026-12-01T00:00:00Z",
        body: `Suppressed\n\n${sourceMarker("posthog:error:suppressed")}`,
      }),
    ]);
    tracker.suppressed.add(101);

    const runner = makeFakeRunner();
    const signals: Signal[] = [
      {
        source: "nightly",
        key: existingSigKey,
        title: "Existing nightly",
        evidence: "Case X",
        observedAt: "2026-12-05T00:00:00Z",
        priority: "normal",
        appendEvidence: [{ marker: "<!-- run:1 -->", body: "- Run 1" }],
      },
      {
        source: "posthog",
        key: "posthog:error:suppressed",
        title: "Suppressed error",
        evidence: "Should not re-file",
        observedAt: "2026-12-05T00:00:00Z",
        priority: "normal",
      },
      {
        source: "posthog",
        key: "posthog:log:fatal-1",
        title: "Fatal log",
        evidence: "Fatal crash",
        observedAt: "2026-12-05T01:00:00Z",
        priority: "high",
      },
      {
        source: "posthog",
        key: "posthog:log:err-2",
        title: "Normal error",
        evidence: "Deferred by cap",
        observedAt: "2026-12-05T02:00:00Z",
        priority: "normal",
      },
    ];

    const result = await Effect.runPromise(
      runPass({
        apply: true,
        config: intakeConfig,
        maxWorkers: 2,
        store,
        tracker,
        runner,
        admission: alwaysAdmit,
        fetchMain: () => Effect.void,
        signals,
      }),
    );

    expect(tracker.appended).toEqual([{ issue: 100, markers: ["<!-- run:1 -->"] }]);
    expect(result.plannedIntake).toEqual(["posthog:log:fatal-1", "posthog:log:err-2"]);
    expect(result.filed).toEqual([102]);
    expect(result.started).toEqual([102]);
    store.close();
  });
});
