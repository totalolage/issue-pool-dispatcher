import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { feedbackCommentIds, findCoveredIssues, groupIssues } from "./dedup";
import { failureReason, PoolError } from "./errors";
import { defaultSuppressionMarkers, sourceMarker } from "./protocol";
import type { AdmissionControlShape, IssueTrackerShape, WorkerRunnerShape } from "./services";
import type { PoolStore } from "./store";
import type { ManualApprovalOverride, PassResult, PoolConfig, Signal, TrackedIssue } from "./types";
import { resolveAdmissionLimits, resolveLabels } from "./types";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const ownedByPoolMarker = (issue: TrackedIssue) =>
  /<!-- (?:issue-pool-source:[0-9a-f]{64}|posthog-(?:log-uuid|error-issue|error-event|manual-issue):[^<>]+) -->/.test(
    issue.body,
  );

function matchesSignal(issue: TrackedIssue, signal: Signal): boolean {
  if (issue.body.includes(sourceMarker(signal.key))) return true;
  if (signal.source === "vercel") {
    const prefix = "vercel:comment:";
    return signal.key.startsWith(prefix) && feedbackCommentIds(issue.body).has(signal.key.slice(prefix.length));
  }
  return (signal.legacyMarkers ?? []).some((marker) => issue.body.includes(marker));
}

const needsIssue = Effect.fn("IssuePool.needsIssue")(function* (
  matching: ReadonlyArray<TrackedIssue>,
  signal: Signal,
  tracker: IssueTrackerShape,
  suppressionMarkers: ReadonlyArray<string>,
) {
  if (signal.source === "vercel") {
    return matching.length === 0;
  }
  for (const issue of matching) {
    if (
      issue.state !== "closed" ||
      issue.closedAt === null ||
      Date.parse(signal.observedAt) <= Date.parse(issue.closedAt) ||
      suppressionMarkers.some((marker) => issue.body.includes(marker)) ||
      (yield* tracker.suppressesRecurrence(issue.number))
    ) {
      return false;
    }
  }
  return true;
});

export interface PassOptions {
  readonly apply: boolean;
  readonly config: PoolConfig;
  readonly maxWorkers?: number | undefined;
  readonly maxIssuesPerPass?: number | undefined;
  readonly store: PoolStore;
  readonly tracker: IssueTrackerShape;
  readonly runner: WorkerRunnerShape;
  readonly admission: AdmissionControlShape;
  readonly fetchMain: () => Effect.Effect<void, PoolError>;
  readonly signals?: ReadonlyArray<Signal>;
  readonly failedSources?: ReadonlyArray<string>;
  /**
   * GitHub user ID the dispatcher authenticates as. Required when
   * `approval.trustedHumanActorIds` is non-empty, so the pass can prove the
   * dispatcher is not one of the trusted humans.
   */
  readonly dispatcherActorId?: number | undefined;
}

export const runPass = Effect.fn("IssuePool.runPass")(function* ({
  apply,
  config,
  maxWorkers: maxWorkersOverride,
  maxIssuesPerPass: maxIssuesOverride,
  store,
  tracker,
  runner,
  admission,
  fetchMain,
  signals = [],
  failedSources = [],
  dispatcherActorId,
}: PassOptions) {
  const limits = resolveAdmissionLimits(config);
  const maxWorkers = maxWorkersOverride ?? limits?.maxWorkers ?? 2;
  const maxIssuesPerPass = maxIssuesOverride ?? config.intake?.maxIssuesPerPass ?? 3;
  const labels = resolveLabels(config);
  const approvalEnabled = config.approval !== undefined;
  const maxRetries = config.approval?.maxRetries ?? 2;
  const humanName = config.approval?.humanName ?? "Maintainer";
  const orphanGraceMs = config.worker.orphanGraceMs ?? 600_000;
  const suppressionMarkers = config.intake?.suppressionMarkers ?? defaultSuppressionMarkers;
  const trustedHumans = new Set(approvalEnabled ? config.approval?.trustedHumanActorIds ?? [] : []);
  if (trustedHumans.size > 0) {
    if (dispatcherActorId === undefined) {
      return yield* PoolError.make({
        message:
          "approval.trustedHumanActorIds requires the dispatcher's authenticated GitHub actor ID",
      });
    }
    if (trustedHumans.has(dispatcherActorId)) {
      return yield* PoolError.make({
        message:
          `Dispatcher GitHub actor ${dispatcherActorId} is listed in approval.trustedHumanActorIds. ` +
          "Authenticate the dispatcher as a separate identity, such as a GitHub App, so its label " +
          "changes cannot pass for a trusted human's.",
      });
    }
  }

  const result: PassResult = {
    failedSources: [...failedSources],
    signalCount: signals.length,
    filed: [],
    plannedIntake: [],
    pendingIntake: [],
    duplicateGroups: [],
    blockedIssues: [],
    orphanedLaunches: [],
    plannedAssignments: [],
    started: [],
    adopted: [],
    manualOverrides: [],
    failures: [],
  };

  const fetched = yield* Effect.cached(fetchMain());
  let attempts = 0;
  const startedThreads = new Set<string>();

  const attempt = (
    number: number,
    operation: Effect.Effect<void, PoolError>,
    opKind: "assignment" | "intake" = "assignment",
  ) =>
    operation.pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          result.failures.push({
            issue: number,
            operation: opKind,
            reason: failureReason(error),
          });
        }),
      ),
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          result.failures.push({
            issue: number,
            operation: opKind,
            reason: failureReason(defect),
          });
        }),
      ),
    );

  // 1. Clean up any interrupted claim reservations
  const cleanClaim = Effect.fn("IssuePool.cleanClaim")(function* (number: number) {
    yield* tracker.releaseClaim(number);
    store.finishClaimCleanup(number);
  });
  const cleanups = apply ? store.pendingClaimCleanups() : [];
  const cleaning = new Set(Arr.map(cleanups, ({ number }) => number));
  for (const { number } of cleanups) {
    yield* attempt(
      number,
      cleanClaim(number).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            cleaning.delete(number);
          }),
        ),
      ),
    );
  }

  // 2. List issues from tracker
  const allIssues: TrackedIssue[] = [...(yield* tracker.list)];
  const sourceGroups = store.sourceGroups();
  const enrolledBySource = new Set<number>();
  for (const members of sourceGroups.values()) {
    for (const num of members) enrolledBySource.add(num);
  }

  // 3. Signal intake & deduplication (when signals or intake config are present)
  const hasIntake = config.intake !== undefined || signals.length > 0;
  let covered = new Map<number, TrackedIssue>();

  if (hasIntake) {
    const seenSignals = new Set<string>();
    const orderedSignals = Array.from(signals).sort(
      (left, right) =>
        Number(right.priority === "high") - Number(left.priority === "high") ||
        left.observedAt.localeCompare(right.observedAt) ||
        left.key.localeCompare(right.key),
    );

    const reports: Array<{
      signal: Signal;
      linked: Set<number>;
      matching: TrackedIssue[];
    }> = [];

    for (const signal of orderedSignals) {
      if (seenSignals.has(signal.key)) continue;
      seenSignals.add(signal.key);
      const linked = sourceGroups.get(signal.key) ?? new Set<number>();
      sourceGroups.set(signal.key, linked);
      const matching = allIssues.filter(
        (issue) => linked.has(issue.number) || matchesSignal(issue, signal),
      );
      for (const issue of matching) {
        enrolledBySource.add(issue.number);
        if (apply && !linked.has(issue.number)) {
          store.linkIssue(signal.key, issue.number);
        }
        linked.add(issue.number);
      }
      reports.push({ signal, linked, matching });
    }

    covered = yield* findCoveredIssues(groupIssues(allIssues, sourceGroups.values()), store, tracker);

    let intakeAttempts = 0;
    for (const { signal, linked, matching: original } of reports) {
      const matching = original.map((issue) => covered.get(issue.number) ?? issue);
      yield* Effect.gen(function* () {
        if (apply && signal.appendEvidence !== undefined && signal.appendEvidence.length > 0) {
          const existing = matching.find((issue) => issue.state === "open");
          if (existing !== undefined) {
            yield* tracker.appendEvidence(existing, signal.appendEvidence);
          }
        }
        if (!(yield* needsIssue(matching, signal, tracker, suppressionMarkers))) {
          return;
        }
        result.plannedIntake.push(signal.key);
        if (!apply || intakeAttempts >= maxIssuesPerPass) return;

        const previousIssue = Math.max(0, ...matching.map((issue) => issue.number));
        if (!store.reserveIntake(signal.key, previousIssue)) {
          result.pendingIntake.push(signal.key);
          return;
        }
        intakeAttempts += 1;
        const bodyParts = [
          signal.evidence,
          ...(signal.appendEvidence ?? []).map((item) => `${item.body}\n${item.marker}`),
          sourceMarker(signal.key),
          ...(signal.legacyMarkers ?? []).slice(-20),
        ];
        const fileLabels = labels.intakePool !== null ? [labels.intakePool] : undefined;
        const created = yield* tracker.file(signal.title, bodyParts.join("\n\n"), fileLabels);
        allIssues.push(created);
        store.linkIssue(signal.key, created.number);
        linked.add(created.number);
        enrolledBySource.add(created.number);
        result.filed.push(created.number);
      }).pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            result.pendingIntake.push(signal.key);
          }),
        ),
        Effect.catchDefect(() =>
          Effect.sync(() => {
            result.pendingIntake.push(signal.key);
          }),
        ),
      );
    }
  }

  // 4. Filter to open, eligible issues and resolve duplicate groups
  const pending = store.pendingAssignments();
  const reservedApprovals = new Set(
    pending
      .filter(({ number, phase }) => number < 0 && phase === "starting")
      .map(({ number }) => store.approvalIssue(-number)),
  );
  const canonicalOpen: TrackedIssue[] = [];
  const relatedIssues = new Map<number, TrackedIssue[]>();
  const openSiblings = new Map<number, TrackedIssue[]>();
  const groups = groupIssues(
    allIssues.toSorted((a, b) => a.number - b.number),
    sourceGroups.values(),
  );
  if (approvalEnabled) {
    for (const issue of allIssues) {
      if (issue.state !== "open" || !issue.approval || !store.tracksApproval(issue.number)) continue;
      const assignments = store.approvalAssignmentsForIssue(issue.number);
      if (!assignments.some(({ phase }) => phase === "claiming")) continue;
      yield* attempt(issue.number, Effect.gen(function* () {
        const event = yield* tracker.approvalRequest(issue.number);
        if (event === null) return;
        if (apply) {
          store.replaceSupersededClaimingApproval(event, issue.number);
        }
        reservedApprovals.add(issue.number);
      }));
    }
  }
  for (const related of groups) {
    const open = related.filter((issue) => issue.state === "open");
    for (const issue of open) {
      openSiblings.set(issue.number, open);
      relatedIssues.set(issue.number, related);
    }
    const candidate = open.find(
      (issue) => !covered.has(issue.number) &&
        (store.assignment(issue.number) !== null || reservedApprovals.has(issue.number)),
    ) ?? open.find(
      (issue) => approvalEnabled && !covered.has(issue.number) && (issue.approval || issue.parked),
    ) ?? open.find(
      (issue) =>
        !covered.has(issue.number) &&
        (issue.enrolledByLabel ||
          ownedByPoolMarker(issue) ||
          enrolledBySource.has(issue.number) ||
          store.assignment(issue.number) !== null),
    );
    if (candidate === undefined) continue;
    if (related.length > 1) {
      result.duplicateGroups.push(related.map((m) => m.number));
    }
    canonicalOpen.push(candidate);
  }

  const issues = new Map(canonicalOpen.map((issue) => [issue.number, issue] as const));
  const canonicalNumbers = new Set(issues.keys());
  if (approvalEnabled) {
    for (const issue of allIssues) {
      if (issue.state === "open" && !covered.has(issue.number) && store.tracksApproval(issue.number)) {
        issues.set(issue.number, issue);
      }
    }
  }
  const reclaimed = new Set<number>();

  const markBlocked = (number: number) => {
    if (!result.blockedIssues.includes(number)) result.blockedIssues.push(number);
  };

  const hasListedBlocker = (number: number) => {
    if (!openSiblings.get(number)?.some((issue) => issue.blockedBy > 0)) return false;
    markBlocked(number);
    return true;
  };

  const checkAvailability = Effect.fn("IssuePool.checkAvailability")(function* (
    number: number,
    approval: boolean,
    claimed = false,
  ) {
    const status = yield* tracker.isAvailable(number, approval, enrolledBySource.has(number), claimed);
    if (status === "blocked") markBlocked(number);
    return status;
  });

  const hasBlockedSibling = Effect.fn("IssuePool.hasBlockedSibling")(function* (number: number) {
    for (const sibling of openSiblings.get(number) ?? []) {
      if (sibling.number === number || !(yield* tracker.hasOpenBlockers(sibling.number))) continue;
      markBlocked(number);
      return true;
    }
    return false;
  });

  const withLaunch = (
    number: number,
    slot: number,
    launch: (
      prepareDispatch: Effect.Effect<boolean, PoolError, Scope.Scope>,
    ) => Effect.Effect<string | null, PoolError, Scope.Scope>,
    { record, retryThreadId }: {
      readonly record?: (threadId: string) => void;
      readonly retryThreadId?: string;
    } = {},
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const unconfirmed = new Set(
          pending
            .filter(({ number: slot, phase }) =>
              phase === "starting" &&
              !reclaimed.has(slot) &&
              store.assignment(slot)?.phase === "starting",
            )
            .map(({ number }) => number),
        );
        const priorAttempts = attempts;
        const occupied = priorAttempts + unconfirmed.size;
        if (occupied >= maxWorkers) return;
        const admissionResult = yield* admission.admit(number, occupied, startedThreads, {
          slot,
          unconfirmedSlots: unconfirmed,
          recordedThread: (slot) => store.assignment(slot)?.threadId,
        });
        if (admissionResult === false) return;
        const reservation = admissionResult === true ? null : admissionResult;
        const started = yield* restore(launch(reservation?.prepareDispatch ?? Effect.succeed(true))).pipe(
          Effect.onExit((exit) => {
            if (Exit.isFailure(exit)) {
              const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
              // The transport can lose the result after T3 accepted the launch.
              if (attempts > priorAttempts &&
                (error?.outcomeUnknown || Cause.hasInterrupts(exit.cause))) {
                if (retryThreadId !== undefined) startedThreads.add(retryThreadId);
                return reservation?.retain(retryThreadId) ?? Effect.void;
              }
              return reservation?.release ?? Effect.void;
            }
            const threadId = exit.value;
            if (threadId === null) return reservation?.release ?? Effect.void;
            startedThreads.add(threadId);
            return reservation === null ? Effect.void : reservation.confirm(threadId).pipe(
              Effect.onExit((confirmation) => Exit.isFailure(confirmation) ? reservation.retain(threadId) : Effect.void),
            );
          }),
        );
        if (started !== null) record?.(started);
      }),
    ).pipe(Effect.scoped);

  const adopt = Effect.fn("IssuePool.adopt")(function* (
    slot: number,
    threadId: string,
    number: number,
  ) {
    yield* (admission.bindRecovered?.(slot, threadId) ?? Effect.void);
    store.recordThread(slot, threadId, number);
    result.adopted.push(number);
  });

  const numbers = new Set([
    ...Arr.map(
      Arr.filter(pending, ({ number }) => number > 0),
      ({ number }) => number,
    ),
    ...Arr.sort(
      Arr.map(
        Arr.filter(canonicalOpen, ({ priority }) => priority),
        ({ number }) => number,
      ),
      Order.Number,
    ),
    ...Arr.sort(issues.keys(), Order.Number),
  ]);

  // A trusted human may approve by removing the approval label in the GitHub UI.
  // Only a removal by an ID in approval.trustedHumanActorIds counts, and runPass
  // already refused to run when the dispatcher's own actor is in that list.
  const overrides = new Map<number, ManualApprovalOverride | null>();

  const applyManualOverride = Effect.fn("IssuePool.applyManualOverride")(function* (
    issue: TrackedIssue,
    override: ManualApprovalOverride,
    actorLogin: string | undefined,
  ) {
    // Each step is idempotent and the SQLite record comes last, so a failure
    // anywhere leaves the override unrecorded and the next pass repeats it.
    // The override retires this request's approval slot and those of every
    // older request on the issue, so stop each of their threads first.
    const threads: string[] = [];
    for (const assignment of store.approvalAssignmentsForIssue(issue.number)) {
      const event = -assignment.number;
      if (event > override.event) continue;
      const threadId = assignment.threadId !== null && assignment.threadId !== ""
        ? assignment.threadId
        : assignment.phase === "starting"
          ? yield* runner.find(issue.number, event, true)
          : null;
      if (threadId !== null && threadId !== "" && !threads.includes(threadId)) threads.push(threadId);
    }
    const marker = yield* encodeJson({
      event: override.event,
      removalEvent: override.removalEvent,
      actorId: override.actorId,
    }).pipe(Effect.mapError(() => PoolError.make({ message: "Invalid manual approval override" })));
    const actor = actorLogin === undefined
      ? `GitHub user ${override.actorId}`
      : `${actorLogin} (GitHub user ${override.actorId})`;
    const label = labels.approvalNeeded ?? "approval-needed";
    yield* tracker.appendEvidence(issue, [{
      marker: `<!-- issue-pool-manual-override ${marker} -->`,
      body:
        `Approval override: ${actor} removed \`${label}\` in the GitHub UI ` +
        `(event ${override.removalEvent}). This approves request event ${override.event}.`,
    }]);
    for (const threadId of threads) {
      yield* runner.cancelApproval(
        threadId,
        `A trusted human, ${actor}, removed \`${label}\` on GitHub issue #${issue.number} ` +
          `(event ${override.removalEvent}). That approves request event ${override.event}, ` +
          "so this approval worker is no longer needed.",
      );
    }
    yield* tracker.clearParking(issue.number);
    const now = yield* Clock.currentTimeMillis;
    store.recordManualOverride(override, issue.number, now);
  });

  /**
   * True when the latest approval request is authorized, either already in
   * SQLite or by a trusted human removing the approval label after it. Under
   * --apply a new override is audited, reconciled and recorded; a dry run only
   * reports it in result.manualOverrides.
   */
  const manualOverride = Effect.fn("IssuePool.manualOverride")(function* (
    issue: TrackedIssue,
    latest: number,
  ) {
    if (store.isAuthorized(latest)) return true;
    const known = overrides.get(latest);
    if (known !== undefined) return known !== null;
    if (trustedHumans.size === 0) {
      overrides.set(latest, null);
      return false;
    }
    const removal = yield* tracker.approvalRemoval(issue.number, latest);
    // Only a human account counts. A missing type fails closed.
    if (
      removal === null ||
      removal.actorId === null ||
      removal.actorType !== "User" ||
      !trustedHumans.has(removal.actorId)
    ) {
      overrides.set(latest, null);
      return false;
    }
    const override: ManualApprovalOverride = {
      issue: issue.number,
      event: latest,
      removalEvent: removal.eventId,
      actorId: removal.actorId,
      applied: apply,
    };
    if (apply) yield* applyManualOverride(issue, override, removal.actorLogin);
    overrides.set(latest, override);
    result.manualOverrides.push(override);
    return true;
  });

  const hasOtherOwner = Effect.fn("IssuePool.hasOtherOwner")(function* (number: number, event: number | null) {
    let owned = false;
    // Siblings whose approval label is gone: resolve trusted human overrides
    // first, so a retired approval worker no longer counts as an owner.
    const unauthorizedRemovals = new Map<number, number>();
    const overridden = new Map<number, number>();
    if (approvalEnabled) {
      for (const sibling of openSiblings.get(number) ?? []) {
        if (sibling.approval || !store.tracksApproval(sibling.number)) continue;
        const latest = yield* tracker.approvalRequest(sibling.number);
        if (!(yield* manualOverride(sibling, latest))) {
          unauthorizedRemovals.set(sibling.number, latest);
        } else if (overrides.get(latest)) {
          overridden.set(sibling.number, latest);
        }
      }
    }
    for (const issue of relatedIssues.get(number) ?? []) {
      for (const assignment of store.approvalAssignmentsForIssue(issue.number)) {
        if (issue.number === number && event !== null && assignment.number === -event) continue;
        // A dry run keeps the rows an applied override would retire.
        if (-assignment.number <= (overridden.get(issue.number) ?? 0)) continue;
        if (
          assignment.phase === "starting" ||
          (assignment.phase === "assigned" && assignment.threadId && !(yield* runner.approvalFinished(assignment.threadId)))
        ) {
          owned = true;
        }
      }
    }
    for (const sibling of openSiblings.get(number) ?? []) {
      const approval =
        approvalEnabled && sibling.approval ? yield* tracker.approvalRequest(sibling.number) : null;
      let activeApproval = approval;
      const removed = unauthorizedRemovals.get(sibling.number);
      if (removed !== undefined) {
        owned = true;
        activeApproval = removed;
      }
      for (const otherEvent of activeApproval === null ? [null] : [null, activeApproval]) {
        if (sibling.number === number && otherEvent === event) continue;
        const slot = otherEvent === null ? sibling.number : -otherEvent;
        const assignment = store.assignment(slot);
        if (assignment !== null) owned = true;
        if (assignment?.threadId) continue;
        const thread = yield* runner.find(sibling.number, otherEvent, assignment?.phase === "starting");
        if (!thread) continue;
        owned = true;
        if (apply) {
          yield* adopt(slot, thread, sibling.number);
        }
      }
      if (sibling.number === number || owned) continue;
      if (sibling.claimed || sibling.assignees.length > 0) {
        owned = true;
        continue;
      }
      const availability = yield* tracker.isAvailable(sibling.number, approval !== null, true);
      if (availability === "blocked") markBlocked(number);
      if (availability !== true) owned = true;
    }
    return owned;
  });

  // 5. Approval workflow helpers
  const parkApproval = Effect.fn("IssuePool.parkApproval")(function* (
    number: number,
    event: number,
  ) {
    store.requestParking(event);
    const outcome = yield* tracker.parkApproval(number, event);
    if (outcome === "parked") store.finishParking(event);
    if (outcome === "superseded") store.removePendingParking(event);
  });

  if (apply && approvalEnabled) {
    for (const { number, event } of store.pendingParking()) {
      yield* attempt(number, parkApproval(number, event));
    }
  }

  const recoverApproval = Effect.fn("IssuePool.recoverApproval")(function* (
    number: number,
    event: number,
    threadId: string,
  ) {
    if (!(yield* runner.approvalFinished(threadId))) return;
    const availability = yield* checkAvailability(number, true);
    if (availability === false) return;
    if ((yield* tracker.approvalRequest(number)) !== event) return;
    const evidence = yield* runner.approvalEvidence(threadId, number, event);
    if (evidence?.kind === "council") {
      if (!store.hasHandoff(event)) {
        const marker = yield* encodeJson({
          event,
          verdict: "resolved",
          consensus: true,
          taskId: evidence.taskId,
        }).pipe(Effect.mapError(() => PoolError.make({ message: "Invalid Council evidence" })));
        yield* tracker.comment(
          number,
          `<!-- issue-pool-council ${marker} -->\n\n${evidence.decision}`,
        );
        store.recordHandoff(event);
      }
      yield* tracker.releaseApproval(number, event);
      return;
    }
    if (evidence?.kind === "human") {
      yield* parkApproval(number, event);
      return;
    }
    if (availability === "blocked" || hasListedBlocker(number)) return;
    if (store.approvalRetriesExhausted(event, maxRetries)) {
      yield* tracker.comment(
        number,
        `The approval worker finished without handing off this decision after ${maxRetries} retries. ${humanName}, please review the classification in T3 thread ${threadId}. The pool is parking the issue under ${labels.awaitingApproval ?? "awaiting-approval"}. Approve or decline in that thread; the pool releases the issue once the worker records your approval.`,
      );
      yield* parkApproval(number, event);
      return;
    }
    if (yield* hasOtherOwner(number, event)) return;
    yield* withLaunch(number, -event, (prepareDispatch) => Effect.gen(function* () {
      if (!(yield* prepareDispatch) || (yield* hasBlockedSibling(number))) return null;
      if ((yield* checkAvailability(number, true)) !== true) return null;
      if (!store.reserveApprovalRetry(event, maxRetries)) return null;
      attempts += 1;
      yield* runner.retryApproval(threadId, number, event);
      return threadId;
    }), { retryThreadId: threadId });
  });

  const releaseHumanApproval = Effect.fn("IssuePool.releaseHumanApproval")(function* (
    number: number,
    approval: number | null,
  ) {
    if (approval === null) {
      if (!store.tracksApproval(number)) return;
      const latest = yield* tracker.approvalRequest(number);
      if (store.isAuthorized(latest)) yield* tracker.clearParking(number);
      return;
    }
    if (store.approvalIssue(approval) !== number || !store.isParking(approval)) return;
    if (!store.isAuthorized(approval)) {
      const threadId = store.assignment(-approval)?.threadId;
      if (threadId === undefined || threadId === null || threadId === "") return;
      if (!(yield* runner.approvalFinished(threadId))) return;
      const approved = yield* runner.humanApproval(threadId, number, approval);
      if (approved === null) return;
      const marker = yield* encodeJson({
        event: approval,
        verdict: "approved",
        approver: "human",
        threadId,
      }).pipe(Effect.mapError(() => PoolError.make({ message: "Invalid human approval" })));
      yield* tracker.comment(number, `<!-- issue-pool-human ${marker} -->\n\n${approved.decision}`);
      if (!store.authorizeParking(approval)) return;
    }
    yield* tracker.releaseApproval(number, approval, true);
    yield* tracker.clearParking(number);
  });

  // 6. Reconcile unconfirmed starting reservations (orphans)
  const reconcile = Effect.fn("IssuePool.reconcile")(function* (slot: number, number: number) {
    const threadId = yield* runner.find(number, slot < 0 ? -slot : null, true);
    if (threadId !== null) {
      if (apply) {
        yield* adopt(slot, threadId, number);
      }
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    if (apply) store.observeOrphan(slot, now);
    const observation = store.orphan(slot);
    const mature = observation !== null && now - observation.observedAt >= orphanGraceMs;
    const branchExists =
      mature && (yield* runner.hasLocalBranch(number, slot < 0 ? -slot : null));
    const eligible = mature && !branchExists && reclaimed.size === 0;
    const status = { issue: number, slot, capacityReclaimed: false, branchExists };
    result.orphanedLaunches.push(status);
    if (apply && mature && observation?.reported !== 1) {
      yield* runner.notifyOrphan(number, slot);
      store.reportOrphan(slot);
    }
    if (!eligible) return;
    reclaimed.add(slot);
    status.capacityReclaimed = true;
  });

  for (const { number: slot, phase } of pending) {
    if (phase !== "starting") continue;
    const number = slot < 0 ? store.approvalIssue(-slot) : slot;
    if (number === undefined) continue;
    yield* attempt(number, reconcile(slot, number));
  }

  // 7. Process eligible issues
  const processIssue = Effect.fn("IssuePool.processIssue")(function* (number: number) {
    if (cleaning.has(number)) return;
    const issue = issues.get(number);
    const approval =
      approvalEnabled && issue?.approval === true ? yield* tracker.approvalRequest(number) : null;

    if (approvalEnabled && issue?.parked === true) {
      if (
        apply &&
        approval !== null &&
        store.approvalIssue(approval) === number &&
        store.assignment(-approval)?.phase === "assigned" &&
        !store.isParking(approval)
      ) {
        store.requestParking(approval);
        store.finishParking(approval);
      }
      // The approval label was added again after an older request was parked
      // or overridden. The dispatcher never parked this request, so the parked
      // label is left over: drop it and let the new request go through the gate.
      const staleParking =
        approval !== null && store.tracksApproval(number) && store.approvalIssue(approval) === undefined;
      if (staleParking && !apply) return;
      if (staleParking) yield* tracker.clearSupersededParking(number, approval);
      // The approval label is gone while the issue is still parked: only a
      // trusted human override may release it; anything else fails closed.
      let overridden: boolean | null = null;
      if (
        approval === null &&
        issue !== undefined &&
        (apply || trustedHumans.size > 0) &&
        store.tracksApproval(number)
      ) {
        const latest = yield* tracker.approvalRequest(number);
        if (!store.isAuthorized(latest)) overridden = yield* manualOverride(issue, latest);
      }
      if (overridden === false) {
        if (!apply) return;
        return yield* PoolError.make({
          message: "Approval label removed without a verified handoff",
        });
      }
      // A trusted human override cleared the parking, so the issue may dispatch now.
      if (overridden === null && !staleParking) {
        if (apply) yield* releaseHumanApproval(number, approval);
        return;
      }
    }

    if (apply && approval !== null) {
      store.replaceSupersededClaimingApproval(approval, number);
      if (store.isParking(approval)) return;
    }

    if (
      approvalEnabled &&
      issue !== undefined &&
      approval === null &&
      (apply || trustedHumans.size > 0) &&
      store.tracksApproval(number)
    ) {
      const latestRequest = yield* tracker.approvalRequest(number);
      if (!(yield* manualOverride(issue, latestRequest)) && apply) {
        return yield* PoolError.make({
          message: "Approval label removed without a verified handoff",
        });
      }
    }

    const slot = approval === null ? number : -approval;
    const assignment = store.assignment(slot);
    if (
      assignment?.threadId !== undefined &&
      assignment.threadId !== null &&
      assignment.threadId !== ""
    ) {
      store.hasWorkerBinding(slot, assignment.threadId);
      if (apply && approval !== null) {
        yield* recoverApproval(number, approval, assignment.threadId);
      }
      return;
    }

    const threadId = yield* runner.find(number, approval, assignment?.phase === "starting");
    if (threadId !== null && threadId !== "") {
      if (apply) {
        yield* adopt(slot, threadId, number);
      }
      return;
    }

    if (assignment?.phase === "starting") {
      return yield* PoolError.make({ message: "T3 has not confirmed the reserved worker" });
    }

    if (hasListedBlocker(number)) return;

    if (issue === undefined || issue.claimed) {
      if (assignment !== null) {
        return yield* PoolError.make({ message: "GitHub has not confirmed the reserved claim" });
      }
      return;
    }

    if (!canonicalNumbers.has(number)) return;

    if ((yield* hasOtherOwner(number, approval)) || attempts >= maxWorkers) return;

    const availability = yield* checkAvailability(number, approval !== null);
    if (availability === "blocked") return;
    if (availability === false) {
      if (assignment !== null) {
        return yield* PoolError.make({ message: "GitHub has not confirmed the reserved claim" });
      }
      return;
    }

    if (!apply) {
      result.plannedAssignments.push(number);
      attempts += 1;
      return;
    }

    yield* fetched;
    if (approval === null) yield* tracker.ensureClaimLabel;
    const freshAvailability = yield* checkAvailability(number, approval !== null);
    if (freshAvailability === "blocked") return;
    if (freshAvailability === false) {
      if (assignment !== null) {
        return yield* PoolError.make({ message: "GitHub has not confirmed the reserved claim" });
      }
      return;
    }
    yield* withLaunch(
      number,
      slot,
      (prepareDispatch) => Effect.gen(function* () {
        if (!(assignment !== null || store.reserveAssignment(slot))) return null;
        if (approval === null && !(yield* tracker.claim(number))) {
          store.requireClaimCleanup(number);
          yield* cleanClaim(number);
          return null;
        }
        const prepare = Effect.gen(function* () {
          if (!(yield* prepareDispatch) || (yield* hasBlockedSibling(number))) return false;
          return (yield* checkAvailability(number, approval !== null, approval === null)) === true;
        }).pipe(
          Effect.onError(() => approval === null
            ? Effect.sync(() => store.requireClaimCleanup(number))
            : Effect.void),
        );
        if (!(yield* prepare)) {
          if (approval === null) {
            store.requireClaimCleanup(number);
            yield* cleanClaim(number);
          }
          return null;
        }
        result.plannedAssignments.push(number);
        if (!store.reserveStart(slot)) return null;

        attempts += 1;
        return yield* runner.start(number, approval);
      }),
      {
        record: (started) => {
          store.recordThread(slot, started, number);
          result.started.push(number);
        },
      },
    );
  });

  for (const number of numbers) {
    yield* attempt(number, processIssue(number));
  }

  return result;
});
