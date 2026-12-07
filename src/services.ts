import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { PoolError } from "./errors";
import type { AppendEvidence, Command, TrackedIssue } from "./types";

export interface IssueTrackerShape {
  readonly list: Effect.Effect<ReadonlyArray<TrackedIssue>, PoolError>;
  readonly ensureClaimLabel: Effect.Effect<void, PoolError>;
  isAvailable(
    number: number,
    approval: boolean,
    enrolled?: boolean,
    claimed?: boolean,
  ): Effect.Effect<boolean | "blocked", PoolError>;
  hasOpenBlockers(number: number): Effect.Effect<boolean, PoolError>;
  claim(number: number): Effect.Effect<boolean, PoolError>;
  releaseClaim(number: number): Effect.Effect<void, PoolError>;
  comment(number: number, body: string): Effect.Effect<void, PoolError>;
  file(
    title: string,
    body: string,
    labels?: ReadonlyArray<string>,
  ): Effect.Effect<TrackedIssue, PoolError>;
  hasClosedWork(number: number): Effect.Effect<boolean, PoolError>;
  suppressesRecurrence(number: number): Effect.Effect<boolean, PoolError>;
  appendEvidence(
    issue: TrackedIssue,
    items: ReadonlyArray<AppendEvidence>,
  ): Effect.Effect<void, PoolError>;
  approvalRequest(number: number): Effect.Effect<number, PoolError>;
  parkApproval(
    number: number,
    event: number,
  ): Effect.Effect<"parked" | "pending" | "superseded", PoolError>;
  releaseApproval(number: number, event: number, parked?: boolean): Effect.Effect<void, PoolError>;
  clearParking(number: number): Effect.Effect<void, PoolError>;
  /**
   * Remove a parked label left over from an older approval request once the
   * approval label was added again as `event`.
   */
  clearSupersededParking(number: number, event: number): Effect.Effect<void, PoolError>;
  /**
   * The latest `unlabeled` event for the approval label after `requestEventId`,
   * or null when the label has not been removed since that request.
   */
  approvalRemoval(
    number: number,
    requestEventId: number,
  ): Effect.Effect<ApprovalRemoval | null, PoolError>;
}

export interface ApprovalRemoval {
  readonly eventId: number;
  readonly actorId: number | null;
  readonly actorLogin?: string | undefined;
  /** GitHub account type, such as "User" or "Bot". Absent when GitHub omits it. */
  readonly actorType?: string | undefined;
}

export class IssueTracker extends Context.Service<IssueTracker, IssueTrackerShape>()(
  "IssuePool/IssueTracker",
) {}

export type ApprovalEvidence =
  | { readonly kind: "council"; readonly taskId: string; readonly decision: string }
  | { readonly kind: "human" }
  | null;

export interface WorkerRunnerShape {
  find(
    number: number,
    approval: number | null,
    reserved: boolean,
  ): Effect.Effect<string | null, PoolError>;
  start(number: number, approval: number | null): Effect.Effect<string, PoolError>;
  hasLocalBranch(issue: number, approval: number | null): Effect.Effect<boolean, PoolError>;
  notifyOrphan(issue: number, slot: number): Effect.Effect<void, PoolError>;
  approvalEvidence(
    thread: string,
    issue: number,
    event: number,
  ): Effect.Effect<ApprovalEvidence, PoolError>;
  humanApproval(
    thread: string,
    issue: number,
    event: number,
  ): Effect.Effect<{ readonly decision: string } | null, PoolError>;
  approvalFinished(thread: string): Effect.Effect<boolean, PoolError>;
  retryApproval(thread: string, issue: number, event: number): Effect.Effect<void, PoolError>;
  /**
   * Ask an approval thread to stop, with a note explaining why. Best effort: the
   * T3 CLI cannot interrupt a running turn, so the note runs as the thread's
   * next turn (or wakes an idle thread for one short turn). Must be idempotent,
   * and a missing, deleted or archived thread is a no-op.
   */
  cancelApproval(thread: string, reason: string): Effect.Effect<void, PoolError>;
}

export class WorkerRunner extends Context.Service<WorkerRunner, WorkerRunnerShape>()(
  "IssuePool/WorkerRunner",
) {}

export interface LaunchReservation {
  readonly prepareDispatch: Effect.Effect<boolean, PoolError, Scope.Scope>;
  confirm(threadId: string): Effect.Effect<void, PoolError>;
  readonly release: Effect.Effect<void, PoolError>;
  retain(threadId?: string): Effect.Effect<void, PoolError>;
}

export interface LaunchContext {
  readonly slot: number;
  readonly unconfirmedSlots?: ReadonlySet<number>;
  readonly recordedThread?: (slot: number) => string | null | undefined;
}

export interface AdmissionControlShape {
  bindRecovered?(slot: number, threadId: string): Effect.Effect<void, PoolError>;

  admit(
    issue: number,
    attempts: number,
    startedThreads: ReadonlySet<string>,
    launch?: LaunchContext,
  ): Effect.Effect<boolean | LaunchReservation, PoolError>;
}

export class AdmissionControl extends Context.Service<AdmissionControl, AdmissionControlShape>()(
  "IssuePool/AdmissionControl",
) {}

export class CommandRunner extends Context.Service<
  CommandRunner,
  { readonly run: Command }
>()("IssuePool/CommandRunner") {}
