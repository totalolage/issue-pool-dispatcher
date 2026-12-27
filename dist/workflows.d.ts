import { type HostProbe } from "./admission.ts";
import { type ServicesFactory } from "./runtime.ts";
import { type PoolConfig, type Signal } from "./types.ts";
type Any = any;
/** The globals T3 Code injects into workflow files. */
export interface WorkflowGlobals {
    readonly T3: Any;
    readonly Effect: Any;
    readonly Schema: Any;
    readonly Option: Any;
    readonly Duration?: Any;
    readonly Schedule: Any;
}
export interface RegisterOptions {
    /** Absolute path of the project the pool works on (agent `project`, git origin check, collector root). */
    readonly projectRoot: string;
    /**
     * t3-workflows' `limitedAgent` (`import { limitedAgent } from "./lib/agent-limits-v1.ts"`).
     * Runs every pool agent on the primary T3 server and handles quota admission,
     * usage-limit waits and cut-off turn continuations. It must support
     * `recheck`, which repeats the pool's live checks after a wait.
     */
    readonly limitedAgent: (T3: Any, run: {
        id: string;
    }) => {
        try(name: string, options: Record<string, unknown>): Any;
    };
    /** Overrides how steps reach GitHub (tests). */
    readonly services?: ServicesFactory | undefined;
    /** Overrides host readings for the admission guard (tests). */
    readonly hostProbe?: HostProbe | undefined;
}
export interface PoolWorkflowNames {
    readonly intake: string;
    readonly approval: string;
    readonly worker: string;
}
export interface RegisteredPoolWorkflows {
    readonly names: PoolWorkflowNames;
    readonly intake: unknown;
    readonly approval: unknown;
    readonly worker: unknown;
}
/** Payload of approval and worker runs. */
export interface PoolRunPayload {
    readonly number: number;
    readonly title: string;
    readonly url: string;
    readonly enrolledBySource?: boolean | undefined;
    readonly event?: number | undefined;
}
/** An ISO 8601 time with a time zone in milliseconds, else `NaN`. `Date.parse` alone takes "0" and 31 February. */
export declare function zonedTime(value: string): number;
/** Run statuses that still hold or will hold work for an issue. */
export declare const activeStatuses: ReadonlySet<string>;
export declare function poolWorkflowNames(name: string): PoolWorkflowNames;
/** Run keys, ending in `/` so prefixes never match a longer issue number. */
export declare const runKeys: {
    readonly issuePrefix: (issue: number) => string;
    /** One run per intake pass that starts it; the request is settled through `store` (see `approvalHandledKey`). */
    readonly approval: (issue: number, event: number, intakeRunId: string) => string;
    readonly worker: (issue: number, intakeRunId: string) => string;
};
/** Throws a descriptive error for a config the workflows cannot run. */
export declare function validatePoolConfig(config: PoolConfig): void;
/** Strips undefined and extra fields so a collector's output fits its journal schema. */
export declare function normalizeSignals(signals: ReadonlyArray<Signal>): Signal[];
/** Library-owned instructions appended to the worker brief. */
export declare const workerResultGuide = "Submit the structured result only when your work on this issue is finished:\n- status: \"completed\" (fixed, merged or closed with a verified disposition), \"not-actionable\" (you verified against the latest base branch that nothing is left to do), \"needs-human\" (handed to a person), or \"blocked\".\n- providerExhausted: true if a delegated agent provider ran out of usage quota (the workflow handles this worker's own usage limits automatically). Exclude product limits and external APIs.\n- summary: what you did and the outcome. pullRequests: URLs of the pull requests you opened.\nThe base branch moving while you work is routine, whatever revision the issue names. It never makes an issue stale or finished work worthless: rebase, repeat the checks and independent review, and continue. An issue is stale only if the problem is gone on the latest base branch. If the moved base still keeps you from finishing, submit blocked with retryReason \"base-moved\" and the workflow brings you back.\nFor a decision or manual step, immediately submit needs-human. This supersedes instructions to ask in chat or settle the thread. Provide question (one precise question), choices (2\u20135 distinct concise actions, or [] for written input), recommendation, summary and pullRequests. Never include secrets. Leave a short notice with the question and recommendation directing the user to Workflows \u2192 Needs you. The workflow asks once and returns the answer here. Do not separately prompt, wait in chat or treat a request as permission.\nWhen another owner's same-repository PR covers this work, do not compete or ask a person to manage the queue. Verify the overlap, then submit blocked with waitForPullRequest set to its exact https://github.com/OWNER/REPO/pull/NUMBER URL, providerExhausted false and no retryReason. Include only your own open linked PR in pullRequests, or [] if none. Never include the other PR or unrelated bot drafts in pullRequests. Explain the overlap in summary. IPD will wait for closure and return here for verification. Never use this for cancellations, uncertain ownership, your own checks or a pending decision.\nFor a technical failure use blocked. While waiting for checks, reviews or Council, end your turn without submitting.";
/** Library-owned instructions appended to the approval brief. */
export declare function approvalVerdictGuide(humanName: string, issue?: string, finalAttempt?: boolean): string;
/**
 * Registers `<name>-intake`, `<name>-approval` and `<name>-worker` with T3.
 * Call it from a workflow file with the injected globals and t3-workflows' `limitedAgent`:
 * `registerPoolWorkflows({ T3, Effect, Schema, Option, Duration, Schedule }, config, { projectRoot, limitedAgent })`.
 */
export declare function registerPoolWorkflows(globals: WorkflowGlobals, config: PoolConfig, options: RegisterOptions): RegisteredPoolWorkflows;
export {};
