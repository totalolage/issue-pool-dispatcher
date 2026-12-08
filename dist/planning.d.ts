import type { DispatchPlan, IntakePlan, IssueTracker, PoolIssue, SourceLinks } from "./tracker.ts";
import type { PoolConfig, Signal } from "./types.ts";
export declare function sourceMarker(key: string): string;
/** Vercel Toolbar comment IDs referenced by an issue body. */
export declare function feedbackCommentIds(body: string): Set<string>;
/** Connected components of issues sharing a body marker, a Vercel comment ID, or a source link. */
export declare function groupIssues(issues: ReadonlyArray<PoolIssue>, links: SourceLinks): PoolIssue[][];
/**
 * Open issues covered by a closed sibling that saw work (a merged closing PR,
 * an assignee, or the claim label) after they were created, mapped to it.
 */
export declare function findCoveredIssues(groups: ReadonlyArray<ReadonlyArray<PoolIssue>>, tracker: Pick<IssueTracker, "hasClosedWork">): Promise<Map<number, PoolIssue>>;
export declare function planIntake(input: {
    readonly signals: ReadonlyArray<Signal>;
    readonly issues: ReadonlyArray<PoolIssue>;
    readonly links: SourceLinks;
    readonly config: PoolConfig;
    readonly tracker: Pick<IssueTracker, "suppressesRecurrence" | "hasClosedWork">;
}): Promise<IntakePlan>;
export declare function planDispatch(input: {
    readonly issues: ReadonlyArray<PoolIssue>;
    readonly links: SourceLinks;
    readonly config: PoolConfig;
    readonly tracker: Pick<IssueTracker, "hasClosedWork" | "hasOpenBlockers">;
}): Promise<DispatchPlan>;
