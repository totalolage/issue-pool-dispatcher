import * as BunServices from "@effect/platform-bun/BunServices";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ConfigProvider from "effect/ConfigProvider";
import { runPool } from "../src/runner";
import { AdmissionControl, CommandRunner, IssueTracker, WorkerRunner } from "../src/services";
import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { alwaysAdmit, createAdmissionControl } from "../src/admission";
import { feedbackCommentIds } from "../src/dedup";
import { runPass } from "../src/engine";
import { PoolError } from "../src/errors";
import { sourceMarker } from "../src/protocol";
import type { AdmissionControlShape, ApprovalEvidence, ApprovalRemoval, IssueTrackerShape, WorkerRunnerShape } from "../src/services";
import { PoolStore } from "../src/store";
import { defaultAdmissionLimits, definePool, type Signal, type TrackedIssue } from "../src/types";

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
    blockedBy: 0,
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
  approvalRemovals: Map<number, ApprovalRemoval>;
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
  const approvalRemovals = new Map<number, ApprovalRemoval>();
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
    approvalRemovals,
    claimReturns: true,
    suppressed,
    closedWork,
    list: Effect.sync(() => [...issues.values()]),
    ensureClaimLabel: Effect.void,
    isAvailable: (num: number, approval: boolean, _enrolled = false, claimed = false) =>
      Effect.sync(() => {
        const i = issues.get(num);
        if (!i || i.state !== "open" || i.claimed !== claimed || i.parked || i.assignees.length > 0) {
          return false;
        }
        if (i.approval !== approval) return false;
        return i.blockedBy > 0 ? "blocked" as const : true;
      }),
    hasOpenBlockers: (num: number) => Effect.sync(() => {
      const issue = issues.get(num);
      return issue?.state === "open" && issue.blockedBy > 0;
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
    clearSupersededParking: (num: number, event: number) =>
      Effect.sync(() => {
        const i = issues.get(num);
        if (!i?.approval || !i.parked || approvalEvents.get(num) !== event) return;
        clearedParking.push(num);
        issues.set(num, { ...i, parked: false });
      }),
    approvalRemoval: (num: number, requestEventId: number) =>
      Effect.sync(() => {
        const removal = approvalRemovals.get(num);
        return removal !== undefined && removal.eventId > requestEventId ? removal : null;
      }),
  };
  return tracker;
}

function makeFakeRunner(): WorkerRunnerShape & {
  started: Array<{ issue: number; approval: number | null; threadId: string }>;
  retried: Array<{ thread: string; issue: number; event: number }>;
  cancelled: Array<{ thread: string; reason: string }>;
  notifiedOrphans: Array<{ issue: number; slot: number }>;
  existingThreads: Map<string, string>;
  localBranches: Set<string>;
  finishedThreads: Set<string>;
  evidenceByThread: Map<string, ApprovalEvidence>;
  humanApprovalByThread: Map<string, { decision: string } | null>;
} {
  const started: Array<{ issue: number; approval: number | null; threadId: string }> = [];
  const retried: Array<{ thread: string; issue: number; event: number }> = [];
  const cancelled: Array<{ thread: string; reason: string }> = [];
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
    cancelled,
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
    cancelApproval: (thread, reason) =>
      Effect.sync(() => {
        cancelled.push({ thread, reason });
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

test.each(["success", "claim", "expired claim", "reserve start", "start", "unknown start", "retry success", "retry failure", "unknown retry with worker", "unknown retry without worker", "expired retry", "adoption", "saved assignment"] as const)(
  "admission and cleanup before the next issue (%s)",
  async (outcome) => {
    const dir = mkdtempSync(join(tmpdir(), "issue-pool-launch-"));
    const store = new PoolStore(":memory:", 1);
    try {
      const unknownRetry = outcome === "unknown retry with worker" || outcome === "unknown retry without worker";
      const isRetry = unknownRetry || outcome === "retry success" || outcome === "retry failure" || outcome === "expired retry";
      const adopting = outcome === "adoption";
      const recovering = adopting || outcome === "saved assignment";
      const tracker = makeFakeTracker([
        ...(outcome === "saved assignment" ? [] : [makeIssue({ number: 1, approval: isRetry })]),
        makeIssue({ number: 2 }),
      ]);
      if (isRetry) {
        tracker.approvalEvents.set(1, 101);
        store.saveApprovalRequest(101, 1);
        store.recordThread(-101, "approval", 1);
      }
      const fake = makeFakeRunner();
      if (isRetry) fake.finishedThreads.add("approval");
      if (adopting) {
        store.reserveAssignment(1);
        store.reserveStart(1);
        fake.existingThreads.set("1:work", "recovered");
      }
      if (outcome === "saved assignment") store.recordThread(1, "recovered", 1);
      if (outcome === "reserve start") {
        const reserveStart = store.reserveStart.bind(store);
        store.reserveStart = (slot) => slot !== 1 && reserveStart(slot);
      }
      let now = 1_000;
      let retryDispatched = false;
      const decisions: string[] = [];
      const admission = createAdmissionControl({
        worktrees: dir,
        limits: { ...defaultAdmissionLimits, reservationPath: join(dir, "launches.sqlite") },
        assignmentState: "pool-state",
        existingWorkers: Effect.sync(() => {
          if (recovering) return [{ id: "recovered" }];
          return retryDispatched && outcome === "unknown retry with worker" ? [{ id: "approval" }] : [];
        }),
        run: () => Effect.succeed("/dev/test 70000000 10000000 60000000 20% /\n"),
        fs: FileSystem.makeNoop({
          readFileString: () => Effect.succeed(
            recovering || unknownRetry ? "MemAvailable: 30720000 kB\n" : "MemAvailable: 9216000 kB\n",
          ),
          makeDirectory: () => Effect.void,
        }),
        probes: { now: () => now, loadavg: () => [0], availableParallelism: () => 4 },
        log: (line) => decisions.push(line),
      });
      const runner: WorkerRunnerShape = {
        ...fake,
        start: (issue, approval) => {
          if (issue === 1 && outcome === "unknown start") {
            return fake.start(issue, approval).pipe(
              Effect.andThen(Effect.fail(PoolError.make({ message: "Lost launch result", outcomeUnknown: true }))),
            );
          }
          if (issue === 1 && outcome === "start") return Effect.fail(PoolError.make({ message: "Failed to start worker" }));
          return fake.start(issue, approval);
        },
        retryApproval: outcome === "retry failure"
          ? () => Effect.gen(function* () {
              const overlapping = yield* admission.admit(2, 0, new Set(), {
                slot: 2,
                recordedThread: (slot) => store.assignment(slot)?.threadId,
              });
              expect(overlapping).toBe(false);
              const ledger = new Database(join(dir, "launches.sqlite"), { readonly: true });
              try {
                expect(ledger.query("SELECT threadId FROM launch_reservation").all()).toEqual([
                  { threadId: "approval" },
                ]);
              } finally {
                ledger.close();
              }
              return yield* PoolError.make({ message: "Failed to retry approval" });
            })
          : unknownRetry
            ? () => Effect.sync(() => { retryDispatched = true; }).pipe(
                Effect.andThen(Effect.fail(PoolError.make({ message: "Lost retry result", outcomeUnknown: true }))),
              )
            : fake.retryApproval,
      };
      if (recovering) {
        const reservation = await Effect.runPromise(admission.admit(1, 0, new Set(), { slot: 1 }));
        if (typeof reservation === "boolean") throw new Error("Missing reservation");
      }
      const options = {
        apply: true,
        config: baseConfig,
        store,
        tracker: {
          ...tracker,
          claim: (issue) => {
            if (outcome === "claim" && issue === 1) return Effect.succeed(false);
            return tracker.claim(issue).pipe(Effect.tap(() => Effect.sync(() => {
              if (outcome === "expired claim" && issue === 1) now = 301_000;
            })));
          },
        },
        runner,
        admission: outcome === "expired retry" ? {
          ...admission,
          admit: (...args: Parameters<AdmissionControlShape["admit"]>) => admission.admit(...args).pipe(Effect.tap(() => Effect.sync(() => {
            if (args[3]?.slot === -101) now = 301_000;
          }))),
        } : admission,
        fetchMain: () => Effect.void,
      } satisfies Parameters<typeof runPass>[0];
      const result = await Effect.runPromise(runPass(options));
      expect(result.started).toEqual(outcome === "success" ? [1] : outcome === "retry success" || outcome === "unknown start" ? [] : [2]);
      if (outcome === "unknown start") {
        expect(result.failures.map(({ reason }) => reason)).toEqual(["Lost launch result"]);
        const recovered = await Effect.runPromise(runPass(options));
        expect(recovered.adopted).toEqual([1]);
        expect(recovered.started).toEqual([]);
        expect(decisions.at(-1)).toContain('"memoryMiB":6952');
      }
      if (unknownRetry) {
        expect(result.failures.map(({ reason }) => reason)).toEqual(["Lost retry result"]);
        expect(decisions.at(-1)).toContain('"active":1');
        expect(decisions.at(-1)).toContain('"memoryMiB":27952');
        expect(decisions.at(-1)).toContain('"loadPercent":15');
      }
      if (outcome === "retry success") expect(fake.retried).toHaveLength(1);
      if (outcome === "expired retry") {
        expect(fake.retried).toEqual([]);
        expect(store.approvalRetriesExhausted(101, 1)).toBe(false);
      }
      if (outcome === "expired claim") {
        expect(tracker.releasedClaims).toEqual([1]);
        expect(store.assignment(1)).toBeNull();
      }
      if (adopting) expect(result.adopted).toEqual([1]);
      if (recovering) {
        expect(decisions.at(-1)).toContain('"active":1');
        expect(decisions.at(-1)).toContain('"memoryMiB":27952');
        expect(decisions.at(-1)).toContain('"loadPercent":15');
      }
      if (outcome === "retry failure") {
        const ledger = new Database(join(dir, "launches.sqlite"), { readonly: true });
        try {
          expect(ledger.query("SELECT threadId FROM launch_reservation").all()).toEqual([
            { threadId: "thread-1" },
          ]);
        } finally {
          ledger.close();
        }
      }
      if (outcome === "start" || outcome === "retry failure") {
        const reason = outcome === "start" ? "Failed to start worker" : "Failed to retry approval";
        expect(result.failures.map(({ issue, reason }) => ({ issue, reason }))).toEqual([{ issue: 1, reason }]);
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("apply caps starts and approval retries with host admission disabled", async () => {
  const store = new PoolStore(":memory:", 1);
  const tracker = makeFakeTracker([
    makeIssue({ number: 1, approval: true }),
    makeIssue({ number: 2 }),
    makeIssue({ number: 3 }),
  ]);
  tracker.approvalEvents.set(1, 101);
  store.saveApprovalRequest(101, 1);
  store.recordThread(-101, "approval", 1);
  const runner = makeFakeRunner();
  runner.finishedThreads.add("approval");
  const options = {
    apply: true, config: baseConfig, store, tracker, runner, admission: alwaysAdmit,
    fetchMain: () => Effect.void,
  };
  const retryPass = await Effect.runPromise(runPass({ ...options, maxWorkers: 1 }));
  expect(runner.retried).toHaveLength(1);
  expect(retryPass.started).toEqual([]);
  runner.finishedThreads.clear();
  const startPass = await Effect.runPromise(runPass({ ...options, maxWorkers: 1 }));
  expect(startPass.started).toEqual([2]);
  store.close();
});

test.each(["worker", "worker before approval label", "approval worker", "assigned", "fresh claim", "conflicting reservations"])(
  "checks duplicate siblings for %s before starting",
  async (ownership) => {
    const store = new PoolStore(":memory:", 1);
    const body = sourceMarker("vercel:comment:shared");
    const tracker = makeFakeTracker([
      makeIssue({ number: 1, body }),
      makeIssue({ number: 2, body }),
      makeIssue({
        number: 3,
        body,
        approval: ownership === "worker before approval label" || ownership === "approval worker",
        assignees: ownership === "assigned" ? ["someone"] : [],
      }),
    ]);
    const runner = makeFakeRunner();
    tracker.approvalEvents.set(3, 103);
    if (ownership.startsWith("worker")) runner.existingThreads.set("3:work", "existing");
    if (ownership === "approval worker") runner.existingThreads.set("3:103", "existing");
    if (ownership === "conflicting reservations") {
      store.reserveAssignment(1);
      store.reserveAssignment(3);
    }
    const result = await Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, tracker, runner, admission: alwaysAdmit,
      fetchMain: () => Effect.void,
      ...(ownership === "fresh claim"
        ? { tracker: { ...tracker, isAvailable: (number: number) => Effect.succeed(number !== 3) } }
        : {}),
    }));
    expect(result.started).toEqual([]);
    expect(result.adopted).toEqual(ownership.includes("worker") ? [3] : []);
    store.close();
  },
);

test("resumes a duplicate issue with an interrupted local claim", async () => {
  const store = new PoolStore(":memory:", 1);
  const body = sourceMarker("vercel:comment:shared");
  const tracker = makeFakeTracker([makeIssue({ number: 1, body }), makeIssue({ number: 2, body })]);
  store.reserveAssignment(2);

  const result = await Effect.runPromise(runPass({
    apply: true, config: baseConfig, store, tracker, runner: makeFakeRunner(), admission: alwaysAdmit,
    fetchMain: () => Effect.void,
  }));

  expect(tracker.claimed).toEqual([2]);
  expect(result.started).toEqual([2]);
  expect(store.assignment(2)?.phase).toBe("assigned");
  store.close();
});

test.each(["saved", "discovered"])(
  "blocks an approval launch when the selected issue has a %s regular worker",
  async (binding) => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 1, approval: true })]);
    tracker.approvalEvents.set(1, 101);
    const runner = makeFakeRunner();
    if (binding === "saved") store.recordThread(1, "regular");
    else runner.existingThreads.set("1:work", "regular");

    const result = await Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, tracker, runner, admission: alwaysAdmit,
      fetchMain: () => Effect.void,
    }));

    expect(result.started).toEqual([]);
    expect(store.assignment(1)?.threadId).toBe("regular");
    expect(store.assignment(-101)).toBeNull();
    store.close();
  },
);

test("starts a reapplied approval after an interrupted claiming reservation", async () => {
  const store = new PoolStore(":memory:", 1);
  try {
    const tracker = makeFakeTracker([makeIssue({ number: 1, approval: true })]);
    const runner = makeFakeRunner();
    store.saveApprovalRequest(101, 1);
    expect(store.reserveAssignment(-101)).toBe(true);
    tracker.approvalEvents.set(1, 102);

    const pass = () => Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, tracker, runner, admission: alwaysAdmit,
      fetchMain: () => Effect.void,
    }));

    const result = await pass();
    expect(result.failures).toEqual([]);
    expect(result.started).toEqual([1]);
    expect(store.assignment(-101)).toBeNull();
    expect(store.assignment(-102)?.phase).toBe("assigned");
    expect((await pass()).started).toEqual([]);
    expect(runner.started).toHaveLength(1);
  } finally {
    store.close();
  }
});

test("defers a reapplied approval while the previous approval worker is running", async () => {
  const store = new PoolStore(":memory:", 1);
  try {
    const tracker = makeFakeTracker([makeIssue({ number: 1, approval: true })]);
    tracker.approvalEvents.set(1, 102);
    store.recordThread(-101, "previous-approval", 1);

    const result = await Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, tracker, runner: makeFakeRunner(), admission: alwaysAdmit,
      fetchMain: () => Effect.void,
    }));

    expect(result.failures).toEqual([]);
    expect(result.started).toEqual([]);
    expect(store.assignment(-102)).toBeNull();
  } finally {
    store.close();
  }
});

test("blocks duplicate dispatch when an approval label was removed without handoff", async () => {
  const store = new PoolStore(":memory:", 1);
  const body = sourceMarker("vercel:comment:shared");
  const tracker = makeFakeTracker([makeIssue({ number: 1, body }), makeIssue({ number: 2, body })]);
  tracker.approvalEvents.set(2, 102);
  store.recordThread(-102, "approval", 2);

  const result = await Effect.runPromise(runPass({
    apply: true, config: baseConfig, store, tracker, runner: makeFakeRunner(), admission: alwaysAdmit,
    fetchMain: () => Effect.void,
  }));

  expect(result.started).toEqual([]);
  expect(tracker.claimed).toEqual([]);
  expect(result.failures).toEqual([expect.objectContaining({
    issue: 2, reason: "Approval label removed without a verified handoff",
  })]);
  store.close();
});

test("resumes a duplicate issue with an interrupted approval reservation", async () => {
  const store = new PoolStore(":memory:", 1);
  const body = sourceMarker("vercel:comment:shared");
  const tracker = makeFakeTracker([
    makeIssue({ number: 1, body }),
    makeIssue({ number: 2, body, approval: true }),
  ]);
  tracker.approvalEvents.set(2, 102);
  store.saveApprovalRequest(102, 2);
  store.reserveAssignment(-102);

  const result = await Effect.runPromise(runPass({
    apply: true, config: baseConfig, store, tracker, runner: makeFakeRunner(), admission: alwaysAdmit,
    fetchMain: () => Effect.void,
  }));

  expect(tracker.claimed).toEqual([]);
  expect(result.started).toEqual([2]);
  expect(store.assignment(-102)?.phase).toBe("assigned");
  store.close();
});

test.each([false, true])(
  "keeps a superseded approval on its duplicate issue with first pass deferred = %s",
  async (deferred) => {
    const store = new PoolStore(":memory:", 1);
    try {
      const body = sourceMarker("vercel:comment:shared");
      const tracker = makeFakeTracker([
        makeIssue({ number: 1, body, approval: true }),
        makeIssue({ number: 2, body, approval: true }),
      ]);
      tracker.approvalEvents.set(1, 201);
      tracker.approvalEvents.set(2, 102);
      store.saveApprovalRequest(101, 2);
      expect(store.reserveAssignment(-101)).toBe(true);
      const runner = makeFakeRunner();
      let admit = !deferred;
      const pass = () => Effect.runPromise(runPass({
        apply: true, config: baseConfig, store, tracker, runner,
        admission: { admit: () => Effect.succeed(admit) },
        fetchMain: () => Effect.void,
      }));

      expect((await pass()).started).toEqual(deferred ? [] : [2]);
      expect(store.assignment(-101)).toBeNull();
      expect(store.approvalIssue(102)).toBe(2);
      if (deferred) expect(store.assignment(-102)?.phase).toBe("claiming");
      admit = true;
      expect((await pass()).started).toEqual(deferred ? [2] : []);
      expect((await pass()).started).toEqual([]);
      expect(runner.started).toEqual([{ issue: 2, approval: 102, threadId: "thread-1" }]);
      expect(tracker.claimed).toEqual([]);
      expect(store.assignment(1)).toBeNull();
    } finally {
      store.close();
    }
  },
);

test("defers approval retries while another duplicate issue is assigned", async () => {
  const store = new PoolStore(":memory:", 1);
  const body = sourceMarker("vercel:comment:shared");
  const tracker = makeFakeTracker([
    makeIssue({ number: 1, body, assignees: ["someone"] }),
    makeIssue({ number: 2, body, approval: true }),
  ]);
  tracker.approvalEvents.set(2, 102);
  store.saveApprovalRequest(102, 2);
  store.recordThread(-102, "approval", 2);
  const runner = makeFakeRunner();
  runner.finishedThreads.add("approval");
  const options = {
    apply: true, config: baseConfig, store, tracker, runner, admission: alwaysAdmit,
    fetchMain: () => Effect.void,
  };

  await Effect.runPromise(runPass(options));
  expect(runner.retried).toEqual([]);
  tracker.issues.set(1, makeIssue({ number: 1, body }));
  await Effect.runPromise(runPass(options));
  expect(runner.retried).toEqual([{ issue: 2, event: 102, thread: "approval" }]);
  store.close();
});

test("Vercel comment IDs cannot match a prefix of an overlong token", () => {
  const maxId = "a".repeat(128);
  for (const prefix of ["Vercel Toolbar thread ID: ", "https://vercel.com/team/app/c/"]) {
    expect(feedbackCommentIds(prefix + maxId)).toEqual(new Set([maxId]));
    expect(feedbackCommentIds(prefix + maxId + "-")).toEqual(new Set());
  }
});

test("Vercel intake enrolls an exact comment marker and ignores URL prefixes", async () => {
  const store = new PoolStore(":memory:", 1);
  const url = "https://vercel.com/team/app/c/comment";
  const tracker = makeFakeTracker([
    makeIssue({ number: 1, body: url + "-other", enrolledByLabel: false }),
    makeIssue({ number: 2, body: "<!-- vercel-comment:comment -->", enrolledByLabel: false }),
  ]);
  const result = await Effect.runPromise(runPass({
    apply: true, config: baseConfig, store, runner: makeFakeRunner(), admission: alwaysAdmit,
    tracker: { ...tracker, isAvailable: (_, __, enrolled) => Effect.succeed(enrolled === true) },
    fetchMain: () => Effect.void,
    signals: [{
      source: "vercel", key: "vercel:comment:comment", title: "Feedback", evidence: "Feedback",
      priority: "normal", observedAt: "2026-12-05T00:00:00Z", legacyMarkers: [url],
    }],
  }));
  expect(result.filed).toEqual([]);
  expect(result.started).toEqual([2]);
  store.close();
});

test.each([
  ["new directory", 0o700],
  ["empty directory", 0o700],
  ["pool-only directory", 0o700],
  ["unrelated file", 0o755],
  ["unrelated subdirectory", 0o755],
  ["subdirectory named pass.lock", 0o755],
  ["symlink named pass.lock", 0o755],
  ["project root", 0o755],
] as const)(
  "runPool enforces state permissions with %s without changing the umask",
  async (location, expectedMode) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pool-run-")));
    const originalUmask = process.umask();
    try {
      mkdirSync(join(root, "userdata"));
      const db = new Database(join(root, "userdata", "statev2.sqlite"));
      db.exec("CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT, deleted_at TEXT, archived_at TEXT)");
      db.query("INSERT INTO projection_projects VALUES ('project', ?, NULL, NULL)").run(root);
      db.close();

      const tracker = makeFakeTracker([makeIssue({ number: 1 }), makeIssue({ number: 2 })]);
      const runner = makeFakeRunner();
      const considered: number[] = [];
      const stateDir = location === "project root" ? root : join(root, "state");
      if (location !== "new directory") {
        mkdirSync(stateDir, { recursive: true });
        chmodSync(stateDir, 0o755);
      }
      if (location === "pool-only directory") writeFileSync(join(stateDir, "pass.lock"), "");
      if (location === "unrelated file") writeFileSync(join(stateDir, "pool.sqlite.backup"), "");
      if (location === "unrelated subdirectory") mkdirSync(join(stateDir, "other"));
      if (location === "subdirectory named pass.lock") mkdirSync(join(stateDir, "pass.lock"));
      if (location === "symlink named pass.lock") symlinkSync(join(root, "userdata"), join(stateDir, "pass.lock"));
      const statePath = join(stateDir, "pool.sqlite");
      const result = await Effect.runPromise(runPool({
        apply: true, config: baseConfig, projectPath: root, statePath,
      }).pipe(
        Effect.provideService(CommandRunner, {
          run: ({ executable, args }) => Effect.sync(() => {
            if (executable === "gh" && args.includes("repos/Acme/App")) {
              return JSON.stringify({ id: 1, full_name: "Acme/App", owner: { id: 2, type: "Organization" } });
            }
            if (executable === "git" && args.includes("get-url")) return "git@github.com:Acme/App.git";
            if (executable === "git" && args.includes("fetch")) return "";
            throw new Error(`Unexpected command ${executable} ${args.join(" ")}`);
          }),
        }),
        Effect.provideService(IssueTracker, tracker),
        Effect.provideService(WorkerRunner, runner),
        Effect.provideService(AdmissionControl, {
          admit: (number) => Effect.sync(() => {
            considered.push(number);
            return number === 2;
          }),
        }),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_HOME: root }))),
        Effect.provide(BunServices.layer),
        Effect.scoped,
      ));
      expect(considered).toEqual([1, 2]);
      expect(result.started).toEqual([2]);
      expect(statSync(stateDir).mode & 0o777).toBe(expectedMode);
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(statePath + ".lock").mode & 0o777).toBe(0o600);
      expect(process.umask()).toBe(originalUmask);
    } finally {
      if (process.umask() !== originalUmask) process.umask(originalUmask);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each([1, 2])("a blocker on duplicate #%i defers the canonical issue", async (blocked) => {
  const store = new PoolStore(":memory:", 1);
  try {
    const body = sourceMarker("vercel:comment:shared");
    const tracker = makeFakeTracker([
      makeIssue({ number: 1, body, priority: true, blockedBy: blocked === 1 ? 1 : 0 }),
      makeIssue({ number: 2, body, blockedBy: blocked === 2 ? 1 : 0 }),
      makeIssue({ number: 3 }),
    ]);
    const runner = makeFakeRunner();
    const admitted: number[] = [];
    const pass = () => Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, tracker, runner, maxWorkers: 1,
      admission: { admit: (number) => Effect.sync(() => { admitted.push(number); return true; }) },
      fetchMain: () => Effect.void,
    }));

    const deferred = await pass();
    expect(deferred.started).toEqual([3]);
    expect(deferred.blockedIssues).toEqual([1]);
    expect(admitted).toEqual([3]);
    expect(store.assignment(1)).toBeNull();

    tracker.issues.set(blocked, makeIssue({ number: blocked, body }));
    expect((await pass()).started).toEqual([1]);
  } finally {
    store.close();
  }
});

test.each([false, true])("a live blocker defers an interrupted claim with approval = %s", async (approval) => {
  const store = new PoolStore(":memory:", 1);
  try {
    const issue = makeIssue({ number: 1, approval });
    const tracker = makeFakeTracker([issue]);
    const slot = approval ? -101 : 1;
    if (approval) {
      store.saveApprovalRequest(101, 1);
      tracker.approvalEvents.set(1, 101);
    }
    expect(store.reserveAssignment(slot)).toBe(true);
    tracker.issues.set(1, { ...issue, blockedBy: 1 });
    const pass = () => Effect.runPromise(runPass({
      apply: true, config: baseConfig, store,
      tracker: { ...tracker, list: Effect.succeed([issue]) },
      runner: makeFakeRunner(), admission: alwaysAdmit, fetchMain: () => Effect.void,
    }));

    const deferred = await pass();
    expect(deferred.failures).toEqual([]);
    expect(deferred.blockedIssues).toEqual([1]);
    expect(deferred.started).toEqual([]);
    expect(store.assignment(slot)?.phase).toBe("claiming");

    tracker.issues.set(1, issue);
    expect((await pass()).started).toEqual([1]);
  } finally {
    store.close();
  }
});

test.each([1, 3])("releases the claim if issue #%i gains a blocker while claiming", async (blocked) => {
  const store = new PoolStore(":memory:", 1);
  try {
    const body = sourceMarker("vercel:comment:shared");
    const tracker = makeFakeTracker([
      makeIssue({ number: 1, body }), makeIssue({ number: 2 }), makeIssue({ number: 3, body }),
    ]);
    const result = await Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, maxWorkers: 1,
      tracker: {
        ...tracker,
        claim: (number) => tracker.claim(number).pipe(Effect.tap(() => Effect.sync(() => {
          const issue = tracker.issues.get(blocked);
          if (number === 1 && issue) tracker.issues.set(blocked, { ...issue, blockedBy: 1 });
        }))),
      },
      runner: makeFakeRunner(), admission: alwaysAdmit, fetchMain: () => Effect.void,
    }));

    expect(result.failures).toEqual([]);
    expect(result.blockedIssues).toEqual([1]);
    expect(result.started).toEqual([2]);
    expect(tracker.releasedClaims).toEqual([1]);
    expect(store.assignment(1)).toBeNull();
  } finally {
    store.close();
  }
});

test("holds an approval retry until its last blocker closes", async () => {
  const store = new PoolStore(":memory:", 1);
  try {
    const issue = makeIssue({ number: 1, approval: true });
    const tracker = makeFakeTracker([{ ...issue, blockedBy: 1 }]);
    const runner = makeFakeRunner();
    tracker.approvalEvents.set(1, 101);
    store.recordThread(-101, "approval", 1);
    runner.finishedThreads.add("approval");
    const pass = () => Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, tracker, runner,
      admission: alwaysAdmit, fetchMain: () => Effect.void,
    }));

    expect((await pass()).blockedIssues).toEqual([1]);
    expect(runner.retried).toEqual([]);
    expect(store.assignment(-101)?.threadId).toBe("approval");

    tracker.issues.set(1, issue);
    expect((await pass()).failures).toEqual([]);
    expect(runner.retried).toEqual([{ issue: 1, event: 101, thread: "approval" }]);
  } finally {
    store.close();
  }
});

test("a sibling blocked during retry admission leaves the retry budget intact", async () => {
  const store = new PoolStore(":memory:", 1);
  try {
    const body = sourceMarker("vercel:comment:shared");
    const sibling = makeIssue({ number: 2, body, approval: true });
    const tracker = makeFakeTracker([makeIssue({ number: 1, body, approval: true }), sibling]);
    const runner = makeFakeRunner();
    tracker.approvalEvents.set(1, 101);
    tracker.approvalEvents.set(2, 102);
    store.recordThread(-101, "approval", 1);
    runner.finishedThreads.add("approval");
    const pass = (admission: AdmissionControlShape) => Effect.runPromise(runPass({
      apply: true, config: baseConfig, store, tracker, runner, admission,
      fetchMain: () => Effect.void,
    }));

    const deferred = await pass({
      admit: () => Effect.sync(() => {
        tracker.issues.set(2, { ...sibling, blockedBy: 1 });
        return true;
      }),
    });
    expect(deferred.failures).toEqual([]);
    expect(deferred.blockedIssues).toEqual([1]);
    expect(runner.retried).toEqual([]);
    expect(store.approvalRetriesExhausted(101, 1)).toBe(false);

    tracker.issues.set(2, sibling);
    expect((await pass(alwaysAdmit)).failures).toEqual([]);
    expect(runner.retried).toEqual([{ issue: 1, event: 101, thread: "approval" }]);
  } finally {
    store.close();
  }
});

describe("trusted human approval overrides", () => {
  const trustedHuman = 41711263;
  const dispatcherActorId = 900001;
  const overrideConfig = definePool({
    ...baseConfig,
    approval: { ...baseConfig.approval!, trustedHumanActorIds: [trustedHuman] },
  });
  const trustedRemoval = { eventId: 701, actorId: trustedHuman, actorLogin: "totalolage", actorType: "User" };
  const overrideMarker = `<!-- issue-pool-manual-override {"event":700,"removalEvent":701,"actorId":${trustedHuman}} -->`;

  const pass = (
    options: {
      store: PoolStore;
      tracker: IssueTrackerShape;
      runner: WorkerRunnerShape;
      apply?: boolean;
      config?: typeof overrideConfig;
      dispatcherActorId?: number | undefined;
    },
  ) =>
    runPass({
      apply: options.apply ?? true,
      config: options.config ?? overrideConfig,
      store: options.store,
      tracker: options.tracker,
      runner: options.runner,
      admission: alwaysAdmit,
      fetchMain: () => Effect.void,
      dispatcherActorId: "dispatcherActorId" in options ? options.dispatcherActorId : dispatcherActorId,
    });

  const removedApproval = (setup: "unstarted" | "running" | "parked") => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 5, parked: setup === "parked" })]);
    const runner = makeFakeRunner();
    tracker.approvalEvents.set(5, 700);
    store.saveApprovalRequest(700, 5);
    if (setup === "unstarted") {
      store.reserveAssignment(-700);
    } else {
      store.recordThread(-700, "approval-thread", 5);
    }
    if (setup === "parked") {
      store.requestParking(700);
      store.finishParking(700);
    }
    return { store, tracker, runner };
  };

  test("an override before any approval worker starts records, audits and dispatches in the same pass", async () => {
    const { store, tracker, runner } = removedApproval("unstarted");
    tracker.approvalRemovals.set(5, trustedRemoval);
    try {
      const result = await Effect.runPromise(pass({ store, tracker, runner }));
      expect(result.failures).toEqual([]);
      expect(result.manualOverrides).toEqual([
        { issue: 5, event: 700, removalEvent: 701, actorId: trustedHuman, applied: true },
      ]);
      expect(store.hasManualOverride(700)).toBe(true);
      expect(store.isAuthorized(700)).toBe(true);
      expect(store.manualOverride(700)).toMatchObject({ removalEvent: 701, actorId: trustedHuman });
      expect(store.assignment(-700)).toBeNull();
      expect(tracker.appended).toEqual([{ issue: 5, markers: [overrideMarker] }]);
      expect(runner.cancelled).toEqual([]);
      expect(result.started).toEqual([5]);
      expect(store.assignment(5)?.phase).toBe("assigned");

      const again = await Effect.runPromise(pass({ store, tracker, runner }));
      expect(again.failures).toEqual([]);
      expect(again.manualOverrides).toEqual([]);
      expect(tracker.appended).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test.each(["running", "parked"] as const)(
    "an override while the approval worker is %s settles its thread and dispatches",
    async (setup) => {
      const { store, tracker, runner } = removedApproval(setup);
      tracker.approvalRemovals.set(5, trustedRemoval);
      try {
        const result = await Effect.runPromise(pass({ store, tracker, runner }));
        expect(result.failures).toEqual([]);
        expect(runner.cancelled).toEqual([
          { thread: "approval-thread", reason: expect.stringContaining("totalolage (GitHub user 41711263)") },
        ]);
        expect(tracker.clearedParking).toContain(5);
        expect(tracker.issues.get(5)?.parked).toBe(false);
        expect(store.isParking(700)).toBe(false);
        expect(store.assignment(-700)).toBeNull();
        expect(store.hasManualOverride(700)).toBe(true);
        expect(tracker.appended).toEqual([{ issue: 5, markers: [overrideMarker] }]);
        expect(result.started).toEqual([5]);
      } finally {
        store.close();
      }
    },
  );

  test("a failed thread cancel leaves the override unrecorded and the next pass repeats it", async () => {
    const { store, tracker, runner } = removedApproval("running");
    tracker.approvalRemovals.set(5, trustedRemoval);
    let failCancel = true;
    const flaky: WorkerRunnerShape = {
      ...runner,
      cancelApproval: (thread, reason) =>
        failCancel ? Effect.fail(PoolError.make({ message: "T3 unavailable" })) : runner.cancelApproval(thread, reason),
    };
    try {
      const first = await Effect.runPromise(pass({ store, tracker, runner: flaky }));
      expect(first.failures).toEqual([expect.objectContaining({ issue: 5, reason: "T3 unavailable" })]);
      expect(store.hasManualOverride(700)).toBe(false);
      expect(store.assignment(-700)?.threadId).toBe("approval-thread");
      expect(first.started).toEqual([]);

      failCancel = false;
      const second = await Effect.runPromise(pass({ store, tracker, runner: flaky }));
      expect(second.failures).toEqual([]);
      expect(runner.cancelled.map(({ thread }) => thread)).toEqual(["approval-thread"]);
      expect(store.hasManualOverride(700)).toBe(true);
      expect(second.started).toEqual([5]);
      // The audit comment is retried with the same marker, which the GitHub
      // tracker dedupes against existing comments.
      expect(tracker.appended).toEqual([
        { issue: 5, markers: [overrideMarker] },
        { issue: 5, markers: [overrideMarker] },
      ]);
    } finally {
      store.close();
    }
  });

  test.each([
    ["an untrusted human", { eventId: 701, actorId: 123, actorLogin: "someone" }, undefined],
    ["the dispatcher bot", { eventId: 701, actorId: dispatcherActorId, actorLogin: "issue-pool[bot]", actorType: "Bot" }, undefined],
    ["a trusted ID reported as a bot", { eventId: 701, actorId: trustedHuman, actorType: "Bot" }, undefined],
    ["a trusted ID with no account type", { eventId: 701, actorId: trustedHuman }, undefined],
    ["a deleted actor", { eventId: 701, actorId: null }, undefined],
    ["nobody since the request", null, undefined],
    ["a trusted human with no trusted list configured", trustedRemoval, baseConfig],
  ] as const)("a removal by %s fails closed", async (_, removal, config) => {
    for (const setup of ["running", "parked"] as const) {
      const { store, tracker, runner } = removedApproval(setup);
      if (removal !== null) tracker.approvalRemovals.set(5, removal);
      try {
        const result = await Effect.runPromise(pass({ store, tracker, runner, ...(config ? { config } : {}) }));
        expect(result.failures).toEqual([expect.objectContaining({
          issue: 5, reason: "Approval label removed without a verified handoff",
        })]);
        expect(result.manualOverrides).toEqual([]);
        expect(result.started).toEqual([]);
        expect(store.hasManualOverride(700)).toBe(false);
        expect(store.assignment(-700)?.threadId).toBe("approval-thread");
        expect(tracker.appended).toEqual([]);
        expect(tracker.clearedParking).toEqual([]);
        expect(runner.cancelled).toEqual([]);
      } finally {
        store.close();
      }
    }
  });

  test.each([
    ["is listed as a trusted human", dispatcherActorId, "Dispatcher GitHub actor 900001 is listed in approval.trustedHumanActorIds"],
    ["is unknown", undefined, "requires the dispatcher's authenticated GitHub actor ID"],
  ] as const)("the pass fails closed when the dispatcher actor %s", async (_, actor, message) => {
    const { store, tracker, runner } = removedApproval("running");
    tracker.approvalRemovals.set(5, trustedRemoval);
    const config = definePool({
      ...overrideConfig,
      approval: { ...overrideConfig.approval!, trustedHumanActorIds: [trustedHuman, dispatcherActorId] },
    });
    try {
      const error = await Effect.runPromise(
        Effect.flip(pass({ store, tracker, runner, config, dispatcherActorId: actor })),
      );
      expect(error.message).toContain(message);
      expect(store.hasManualOverride(700)).toBe(false);
      expect(runner.cancelled).toEqual([]);
      expect(tracker.appended).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("an override retires older approval slots on the issue, cancelling any thread they started", async () => {
    const { store, tracker, runner } = removedApproval("running");
    tracker.approvalRemovals.set(5, trustedRemoval);
    store.saveApprovalRequest(680, 5);
    store.reserveAssignment(-680);
    store.reserveStart(-680);
    store.saveApprovalRequest(690, 5);
    store.reserveAssignment(-690);
    store.reserveStart(-690);
    runner.existingThreads.set("5:690", "late-approval-thread");
    try {
      const result = await Effect.runPromise(pass({ store, tracker, runner }));
      expect(result.failures).toEqual([]);
      expect(runner.cancelled.map(({ thread }) => thread).toSorted()).toEqual([
        "approval-thread", "late-approval-thread",
      ]);
      expect(store.assignment(-680)).toBeNull();
      expect(store.assignment(-690)).toBeNull();
      expect(store.assignment(-700)).toBeNull();
      expect(result.started).toEqual([5]);
    } finally {
      store.close();
    }
  });

  test("a parked label left over from an overridden request does not hold a re-added approval", async () => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 5, approval: true, parked: true })]);
    const runner = makeFakeRunner();
    store.saveApprovalRequest(700, 5);
    store.recordManualOverride({ event: 700, removalEvent: 701, actorId: trustedHuman }, 5, 1);
    tracker.approvalEvents.set(5, 710);
    try {
      const dry = await Effect.runPromise(pass({ store, tracker, runner, apply: false }));
      expect(dry.failures).toEqual([]);
      expect(tracker.clearedParking).toEqual([]);
      expect(dry.plannedAssignments).toEqual([]);

      const result = await Effect.runPromise(pass({ store, tracker, runner }));
      expect(result.failures).toEqual([]);
      expect(tracker.clearedParking).toEqual([5]);
      expect(store.approvalIssue(710)).toBe(5);
      expect(runner.started).toEqual([{ issue: 5, approval: 710, threadId: "thread-1" }]);
    } finally {
      store.close();
    }
  });

  test("re-adding the approval label after an override re-enters the approval gate", async () => {
    const store = new PoolStore(":memory:", 1);
    const tracker = makeFakeTracker([makeIssue({ number: 5, approval: true })]);
    const runner = makeFakeRunner();
    store.saveApprovalRequest(700, 5);
    store.recordManualOverride({ event: 700, removalEvent: 701, actorId: trustedHuman }, 5, 1);
    tracker.approvalEvents.set(5, 710);
    tracker.approvalRemovals.set(5, trustedRemoval);
    try {
      const gated = await Effect.runPromise(pass({ store, tracker, runner }));
      expect(gated.failures).toEqual([]);
      expect(store.isAuthorized(710)).toBe(false);
      expect(runner.started).toEqual([{ issue: 5, approval: 710, threadId: "thread-1" }]);
      expect(gated.manualOverrides).toEqual([]);

      tracker.issues.set(5, makeIssue({ number: 5 }));
      tracker.approvalRemovals.set(5, { eventId: 711, actorId: 123 });
      const removed = await Effect.runPromise(pass({ store, tracker, runner }));
      expect(removed.failures).toEqual([expect.objectContaining({
        issue: 5, reason: "Approval label removed without a verified handoff",
      })]);
      expect(runner.started).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test.each(["running", "parked"] as const)(
    "a dry run plans a %s override without touching SQLite, GitHub or T3",
    async (setup) => {
      const { store, tracker, runner } = removedApproval(setup);
      tracker.approvalRemovals.set(5, trustedRemoval);
      try {
        const result = await Effect.runPromise(pass({ store, tracker, runner, apply: false }));
        expect(result.failures).toEqual([]);
        expect(result.manualOverrides).toEqual([
          { issue: 5, event: 700, removalEvent: 701, actorId: trustedHuman, applied: false },
        ]);
        // A parked issue still carries awaiting-approval until --apply clears it.
        expect(result.plannedAssignments).toEqual(setup === "running" ? [5] : []);
        expect(store.hasManualOverride(700)).toBe(false);
        expect(store.assignment(-700)?.threadId).toBe("approval-thread");
        expect(store.isParking(700)).toBe(setup === "parked");
        expect(tracker.appended).toEqual([]);
        expect(tracker.clearedParking).toEqual([]);
        expect(tracker.claimed).toEqual([]);
        expect(runner.cancelled).toEqual([]);
        expect(runner.started).toEqual([]);
      } finally {
        store.close();
      }
    },
  );

  test.each([true, false])(
    "a duplicate sibling overridden by a trusted human does not block dispatch (apply = %s)",
    async (apply) => {
      const store = new PoolStore(":memory:", 1);
      const body = sourceMarker("vercel:comment:shared");
      const tracker = makeFakeTracker([makeIssue({ number: 1, body }), makeIssue({ number: 2, body })]);
      const runner = makeFakeRunner();
      tracker.approvalEvents.set(2, 102);
      tracker.approvalRemovals.set(2, { eventId: 103, actorId: trustedHuman, actorType: "User" });
      store.recordThread(-102, "approval", 2);
      try {
        const result = await Effect.runPromise(pass({ store, tracker, runner, apply }));
        expect(result.failures).toEqual([]);
        expect(result.manualOverrides).toEqual([
          { issue: 2, event: 102, removalEvent: 103, actorId: trustedHuman, applied: apply },
        ]);
        if (apply) {
          expect(result.started).toEqual([1]);
          expect(runner.cancelled.map(({ thread }) => thread)).toEqual(["approval"]);
          expect(store.hasManualOverride(102)).toBe(true);
        } else {
          expect(result.plannedAssignments).toEqual([1]);
          expect(runner.cancelled).toEqual([]);
          expect(store.assignment(-102)?.threadId).toBe("approval");
        }
      } finally {
        store.close();
      }
    },
  );
});
