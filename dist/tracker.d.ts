/**
 * The GitHub surface the workflows use, and the deterministic planners that
 * turn issue snapshots into intake and dispatch actions. Implemented by
 * `github.ts` (`createIssueTracker`) and `planning.ts`.
 */
import type { AppendEvidence, RepositoryInfo } from "./types.ts";
/** A JSON-safe issue snapshot (journaled by workflow steps). */
export interface PoolIssue {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly state: "open" | "closed";
    readonly createdAt: string;
    readonly closedAt: string | null;
    readonly body: string;
    readonly labels: ReadonlyArray<string>;
    readonly assignees: ReadonlyArray<string>;
    /** Carries the claim label. */
    readonly claimed: boolean;
    /** Carries any `priorityLabels` label. */
    readonly priority: boolean;
    /** Carries the approval label (and approval is configured). */
    readonly approval: boolean;
    /** Carries any pool label. */
    readonly enrolledByLabel: boolean;
    /** Open `blocked_by` dependencies from `issue_dependencies_summary`. */
    readonly blockedBy: number;
}
export interface Availability {
    readonly available: boolean;
    /** True when unavailable only because of open `blocked_by` dependencies. */
    readonly blocked: boolean;
    /** Short reason for logs and run details. */
    readonly reason: string;
}
export interface IssueTracker {
    /** Fetches the repository and checks every configured identity expectation. */
    resolveRepository(): Promise<RepositoryInfo>;
    /** Checks the project's git `origin` points at the configured repository. */
    verifyProjectOrigin(projectRoot: string): Promise<void>;
    /** Issues enrolled by pool label, plus (with intake) issues carrying pool source markers; trusted authors only. */
    listIssues(): Promise<ReadonlyArray<PoolIssue>>;
    readIssue(number: number): Promise<PoolIssue>;
    /** Live re-check before a claim or approval: open, enrolled, unclaimed, unassigned, unblocked, no open closing PR or branch PR. */
    isAvailable(number: number, kind: "worker" | "approval", options?: {
        /** Enrolled through intake source links (`DispatchCandidate.enrolledBySource`), not only by label or marker. */
        readonly enrolledBySource?: boolean | undefined;
        /** Continue an existing claim. Only the reported PR may already be open. */
        readonly resume?: {
            readonly pullRequest: string | null;
        };
    }): Promise<Availability>;
    /** Last removal event, or zero for an untouched claim. Reject an active claim. */
    workerClaimBoundary?(number: number): Promise<number>;
    /** Dispatcher-owned active claim, optionally immediately following the recorded boundary. */
    workerClaimEvent?(number: number, boundary?: number): Promise<number | null>;
    hasOpenBlockers(number: number): Promise<boolean>;
    /** Id of the latest `labeled` event for the approval label, or null when absent. */
    approvalRequestEvent(number: number): Promise<number | null>;
    /** Creates the claim label when missing. */
    ensureClaimLabel(): Promise<void>;
    /** Adds a label; succeeds when it is already present. */
    addLabel(number: number, label: string): Promise<void>;
    /** Removes a label; succeeds when it is already absent. */
    removeLabel(number: number, label: string): Promise<void>;
    comment(number: number, body: string): Promise<void>;
    /** True when a comment by the dispatcher or a trusted author contains `marker`. */
    hasComment(number: number, marker: string): Promise<boolean>;
    /** Files an issue and verifies its author (reporterId) and markers. */
    createIssue(input: {
        readonly title: string;
        readonly body: string;
        readonly labels: ReadonlyArray<string>;
    }): Promise<PoolIssue>;
    /** A recently created issue whose body contains every marker, or null. */
    findIssueWithMarkers(markers: ReadonlyArray<string>): Promise<PoolIssue | null>;
    /** State of a pull request in the configured repository; rejects anything unverifiable. */
    pullRequestState?(number: number): Promise<"open" | "merged" | "closed">;
    /** Markers that change when the issue is updated or the branch moves. */
    revisions?(issue: number, branch: string): Promise<{
        issue: string;
        base: string;
    }>;
    /** Closed with a merged closing PR. */
    hasClosedWork(number: number): Promise<boolean>;
    /** A trusted comment carries a suppression marker. */
    suppressesRecurrence(number: number): Promise<boolean>;
}
/** Signal key -> issue numbers it was matched or filed to (persisted in T3 `store`). */
export type SourceLinks = Readonly<Record<string, ReadonlyArray<number>>>;
export type IntakeAction = {
    readonly kind: "file";
    readonly key: string;
    readonly title: string;
    readonly body: string;
    readonly labels: ReadonlyArray<string>;
    /** Highest previously matching issue number (0 when none); part of the idempotency key. */
    readonly previous: number;
} | {
    readonly kind: "append";
    readonly key: string;
    readonly issue: number;
    readonly evidence: AppendEvidence;
};
export interface IntakePlan {
    readonly actions: ReadonlyArray<IntakeAction>;
    /** Links after matching signals to existing issues. */
    readonly links: SourceLinks;
    /** Signal keys that need an issue but exceeded `maxIssuesPerPass`. */
    readonly deferred: ReadonlyArray<string>;
}
export interface DispatchCandidate {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly kind: "approval" | "worker";
    readonly priority: boolean;
    /** Matched to an intake signal through source links; pass to `isAvailable`. */
    readonly enrolledBySource: boolean;
}
export interface DispatchPlan {
    /** Priority issues first, then ascending issue number. */
    readonly candidates: ReadonlyArray<DispatchCandidate>;
    readonly blocked: ReadonlyArray<number>;
    readonly duplicateGroups: ReadonlyArray<ReadonlyArray<number>>;
}
