/**
 * Registers a pool's three T3 Code workflows. Loaded by `~/.t3/workflows/*.ts`
 * files under Node's type stripping, so this module never imports `effect`:
 * T3 injects `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule`,
 * and the workflow file passes them in as `globals`.
 *
 * Every GitHub read or write, host reading, clock-dependent check, `store`
 * access, `start` and `runs` call happens inside a `step`, one external
 * mutation per step, so replays and retries are safe.
 */
import { repositoryPullNumber } from "./github.js";
import { workerQuestion } from "./worker-decision.js";
import { createHash } from "node:crypto";
import { checkHostAdmission } from "./admission.js";
import { failureReason } from "./errors.js";
import { planDispatch, planIntake, sourceMarker } from "./planning.js";
import { defaultServices } from "./runtime.js";
import { defaultAgentTiming, poolWorkflowsVersion, resolveAdmissionLimits, resolveLabels, resolveMaxWorkers, workerBranchName, } from "./types.js";
const sourceEnrollment = (issue) => ({
    enrolledBySource: issue.enrolledBySource === true,
});
/** An ISO 8601 time with a time zone in milliseconds, else `NaN`. `Date.parse` alone takes "0" and 31 February. */
export function zonedTime(value) {
    const match = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.exec(value);
    const day = match ? Date.parse(`${match[1]}T00:00:00Z`) : NaN;
    if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== match?.[1])
        return NaN;
    return Date.parse(value);
}
/** Run statuses that still hold or will hold work for an issue. */
export const activeStatuses = new Set(["running", "waiting", "paused"]);
const workflowName = /^[a-z0-9][a-z0-9-]{0,62}$/;
const collectorName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export function poolWorkflowNames(name) {
    return { intake: `${name}-intake`, approval: `${name}-approval`, worker: `${name}-worker` };
}
/** Run keys, ending in `/` so prefixes never match a longer issue number. */
export const runKeys = {
    issuePrefix: (issue) => `issue/${issue}/`,
    /** One run per intake pass that starts it; the request is settled through `store` (see `approvalHandledKey`). */
    approval: (issue, event, intakeRunId) => `issue/${issue}/approval/${event}/${intakeRunId}/`,
    worker: (issue, intakeRunId) => `issue/${issue}/worker/${intakeRunId}/`,
};
const hasExplicitModel = (model) => model !== undefined &&
    typeof model.instanceId === "string" && model.instanceId.trim() !== "" &&
    typeof model.model === "string" && model.model.trim() !== "";
/** Throws a descriptive error for a config the workflows cannot run. */
export function validatePoolConfig(config) {
    const problems = [];
    if (typeof config.repo !== "string" || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(config.repo)) {
        problems.push("repo must be an owner/name GitHub slug");
    }
    if (!Array.isArray(config.labels) || config.labels.length === 0)
        problems.push("labels must list pool labels");
    if (typeof config.workflow?.name !== "string" || !workflowName.test(config.workflow.name)) {
        problems.push("workflow.name must be lowercase letters, digits and '-' (max 63)");
    }
    const version = config.workflow?.version ?? poolWorkflowsVersion;
    if (!Number.isSafeInteger(version) || version < poolWorkflowsVersion) {
        problems.push(`workflow.version must be an integer of at least ${poolWorkflowsVersion}`);
    }
    if (typeof config.worker?.title !== "function" || typeof config.worker?.brief !== "function") {
        problems.push("worker.title and worker.brief must be functions");
    }
    if (!hasExplicitModel(config.worker?.model)) {
        problems.push("worker.model must specify instanceId and model");
    }
    if (config.approval !== undefined && typeof config.approval.brief !== "function") {
        problems.push("approval.brief must be a function");
    }
    if (config.approval !== undefined && !hasExplicitModel(config.approval.model)) {
        problems.push("approval.model must specify instanceId and model");
    }
    if (config.worker?.autoRecover !== undefined && typeof config.worker.autoRecover !== "boolean") {
        problems.push("worker.autoRecover must be a boolean");
    }
    const maxWorkers = resolveMaxWorkers(config);
    if (!Number.isSafeInteger(maxWorkers) || maxWorkers < 1)
        problems.push("admission.maxWorkers must be a positive integer");
    const limits = resolveAdmissionLimits(config);
    const maxDispatches = limits?.maxDispatchesPerRound;
    if (maxDispatches !== undefined && (!Number.isSafeInteger(maxDispatches) || maxDispatches < 1)) {
        problems.push("admission.maxDispatchesPerRound must be a positive integer");
    }
    const maxRetries = limits?.maxRetries ?? 0;
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
        problems.push("admission.maxRetries must be a non-negative integer");
    const maxIssues = config.intake?.maxIssuesPerPass ?? 3;
    if (!Number.isSafeInteger(maxIssues) || maxIssues < 0)
        problems.push("intake.maxIssuesPerPass must be a non-negative integer");
    const seen = new Set();
    for (const collector of config.intake?.collectors ?? []) {
        if (typeof collector?.collect !== "function" || !collectorName.test(collector.name ?? "")) {
            problems.push(`collector ${JSON.stringify(collector?.name)} needs a simple name and a collect function`);
        }
        else if (seen.has(collector.name)) {
            problems.push(`collector name ${collector.name} is used twice`);
        }
        seen.add(collector?.name);
    }
    if (problems.length > 0) {
        throw new Error(`Invalid issue pool config for ${String(config.repo)}: ${problems.join("; ")}`);
    }
}
const shortHash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
/** Step failures carry the error message only (PoolError messages never hold secrets). */
const toError = (cause) => new Error(cause instanceof Error ? cause.message : failureReason(cause));
function plainRepository(repo) {
    return {
        id: repo.id,
        full_name: repo.full_name,
        owner: repo.owner.type === undefined ? { id: repo.owner.id } : { id: repo.owner.id, type: repo.owner.type },
    };
}
/** Strips undefined and extra fields so a collector's output fits its journal schema. */
export function normalizeSignals(signals) {
    return signals.map((signal) => ({
        source: String(signal.source),
        key: String(signal.key),
        title: String(signal.title),
        evidence: String(signal.evidence),
        observedAt: String(signal.observedAt),
        priority: signal.priority === "high" ? "high" : "normal",
        ...(signal.legacyMarkers === undefined ? {} : { legacyMarkers: signal.legacyMarkers.map(String) }),
        ...(signal.appendEvidence === undefined
            ? {}
            : {
                appendEvidence: signal.appendEvidence.map((item) => ({ marker: String(item.marker), body: String(item.body) })),
            }),
    }));
}
/** Library-owned instructions appended to the worker brief. */
export const workerResultGuide = `Submit the structured result only when your work on this issue is finished:
- status: "completed" (fixed, merged or closed with a verified disposition), "not-actionable" (you verified against the latest base branch that nothing is left to do), "needs-human" (handed to a person), or "blocked".
- providerExhausted: true if a delegated agent provider ran out of usage quota (the workflow handles this worker's own usage limits automatically). Exclude product limits and external APIs.
- summary: what you did and the outcome. pullRequests: URLs of the pull requests you opened.
The base branch moving while you work is routine, whatever revision the issue names. It never makes an issue stale or finished work worthless: rebase, repeat the checks and independent review, and continue. An issue is stale only if the problem is gone on the latest base branch. If the moved base still keeps you from finishing, submit blocked with retryReason "base-moved" and the workflow brings you back.
For a decision or manual step, immediately submit needs-human. This supersedes instructions to ask in chat or settle the thread. Provide question (one precise question), choices (2–5 distinct concise actions, or [] for written input), recommendation, summary and pullRequests. Never include secrets. Leave a short notice with the question and recommendation directing the user to Workflows → Needs you. The workflow asks once and returns the answer here. Do not separately prompt, wait in chat or treat a request as permission.
When another owner's same-repository PR covers this work, do not compete or ask a person to manage the queue. Verify the overlap, then submit blocked with waitForPullRequest set to its exact https://github.com/OWNER/REPO/pull/NUMBER URL, providerExhausted false and no retryReason. Include only your own open linked PR in pullRequests, or [] if none. Never include the other PR or unrelated bot drafts in pullRequests. Explain the overlap in summary. IPD will wait for closure and return here for verification. Never use this for cancellations, uncertain ownership, your own checks or a pending decision.
For a technical failure use blocked. While waiting for checks, reviews or Council, end your turn without submitting.`;
const retryGuide = `For a temporary CI failure, preview capacity problem or a required rebase you cannot finish now, submit status "blocked" with retryReason "ci", "preview" or "rebase", providerExhausted false and the exact existing PR URL if any. This includes a check that you restarted and that is still running: name its reason and the workflow brings you back later. Only do this if you own the work, have no other pending actions or live competing sessions, and a later attempt is safe. Omit retryReason for all other cases, including human decisions, cancellations, provider limits and uncertain ownership.`;
/** Library-owned instructions appended to the approval brief. */
export function approvalVerdictGuide(humanName, issue = "this issue", finalAttempt = false) {
    return `The following response contract supersedes any conflicting routing instructions above.
Submit your verdict as the structured result. Never ask a person yourself, answer workflow questions, post comments or edit labels. The workflow owns the only question and records the result.
Choose exactly one classification/outcome pair:
- classification "agent-decision", outcome "council-consensus": explicit, actionable Council consensus with no human action required.
- classification "human-required", outcome "human-required": ${humanName} must authorize or act, or Council completed with substantive disagreement.
- classification "agent-decision", outcome "council-unavailable": Council could not run or finish (including quota, provider configuration, serviceTier, timeout or transport failure). Leave decision and approvalRequired empty and put a short sanitized diagnostic in councilInput. Never ask for policy approval to bypass a technical failure.
Other fields:
- summary: what the issue asks for. decision: the agreed decision and scope (empty unless council-consensus).
- recommendation, options, risks: your recommendation, the options considered, and the risks.
- approvalRequired: the exact approval ${humanName} must give (empty for council-consensus).
- councilInput: Council's verdict or dissent. Required for council-consensus: it is recorded on the issue.
Before submitting a result that requires human judgment, leave a concise visible message in this session for ${issue}. State the precise decision and your recommendation. Tell ${humanName} to open Workflows → Needs you after submission and choose approve, reject or defer there. Do not ask for a chat reply or imply that the question already exists. Chat replies do not count as consent.
For council-unavailable, leave a visible technical notice for ${issue} before submitting. ${finalAttempt ? "Direct the operator to Workflows → Needs you after submission to retry or hold automation." : "Explain that the workflow will retry automatically."} No policy decision is requested.`;
}
function agentSettings(settings) {
    const out = {};
    if (settings.model !== undefined)
        out["model"] = settings.model;
    if (settings.runtimeMode !== undefined)
        out["runtimeMode"] = settings.runtimeMode;
    if (settings.interactionMode !== undefined)
        out["interactionMode"] = settings.interactionMode;
    if (settings.timeout !== undefined)
        out["timeout"] = settings.timeout;
    if (settings.quiet !== undefined)
        out["quiet"] = settings.quiet;
    return out;
}
/**
 * Registers `<name>-intake`, `<name>-approval` and `<name>-worker` with T3.
 * Call it from a workflow file with the injected globals and t3-workflows' `limitedAgent`:
 * `registerPoolWorkflows({ T3, Effect, Schema, Option, Duration, Schedule }, config, { projectRoot, limitedAgent })`.
 */
export function registerPoolWorkflows(globals, config, options) {
    validatePoolConfig(config);
    if (typeof options?.projectRoot !== "string" || !options.projectRoot.startsWith("/")) {
        throw new Error("registerPoolWorkflows needs an absolute projectRoot");
    }
    if (typeof options.limitedAgent !== "function") {
        throw new Error("registerPoolWorkflows requires options.limitedAgent (t3-workflows' limitedAgent)");
    }
    const { T3, Effect, Schema: S, Option, Schedule } = globals;
    const { workflow, step, ask, sleep, title, subject, tags, stop, skip, within, store, start, runs, every, Tick } = T3;
    const projectRoot = options.projectRoot;
    const limitedAgent = options.limitedAgent;
    const services = options.services ?? defaultServices;
    const probe = options.hostProbe;
    const names = poolWorkflowNames(config.workflow.name);
    const version = config.workflow.version ?? poolWorkflowsVersion;
    const labels = resolveLabels(config);
    const limits = resolveAdmissionLimits(config);
    const maxWorkers = resolveMaxWorkers(config);
    const agentPool = `${config.workflow.name}:agents`;
    const storePrefix = `issue-pool/${config.workflow.name}/`;
    /** Shared by every pool on this T3 server: they share the host. */
    const lastLaunchKey = "issue-pool/host/last-launch";
    const humanName = config.approval?.humanName ?? "Maintainer";
    const branchPrefix = config.branchPrefix ?? "issue-pool";
    const baseBranch = config.baseBranch ?? "main";
    const workspace = { type: "worktree", baseRef: `origin/${baseBranch}`, startFromOrigin: true };
    const retry = { times: 3, schedule: Schedule.exponential("2 seconds") };
    // ---- schemas -------------------------------------------------------------
    const IssuePayload = S.Struct({
        number: S.Number,
        title: S.String,
        url: S.String,
        /** Enrolled through intake source links rather than a pool label or marker. */
        enrolledBySource: S.optional(S.Boolean),
        /** Approval runs: the `labeled` event id of the approval request being decided. */
        event: S.optional(S.Number),
    });
    const Repository = S.Struct({
        id: S.Number,
        full_name: S.String,
        owner: S.Struct({ id: S.Number, type: S.optional(S.String) }),
    });
    const Evidence = S.Struct({ marker: S.String, body: S.String });
    const SignalSchema = S.Struct({
        source: S.String,
        key: S.String,
        title: S.String,
        evidence: S.String,
        observedAt: S.String,
        priority: S.Literals(["high", "normal"]),
        legacyMarkers: S.optional(S.Array(S.String)),
        appendEvidence: S.optional(S.Array(Evidence)),
    });
    const ActionSchema = S.Union([
        S.Struct({
            kind: S.Literal("file"),
            key: S.String,
            title: S.String,
            body: S.String,
            labels: S.Array(S.String),
            previous: S.Number,
        }),
        S.Struct({ kind: S.Literal("append"), key: S.String, issue: S.Number, evidence: Evidence }),
    ]);
    const IntakePlanSchema = S.Struct({ actions: S.Array(ActionSchema), deferred: S.Array(S.String) });
    const Selected = S.Struct({
        event: S.optional(S.Number),
        kind: S.Literals(["approval", "worker"]),
        number: S.Number,
        title: S.String,
        url: S.String,
        key: S.String,
        enrolledBySource: S.Boolean,
    });
    const DispatchSchema = S.Struct({
        selected: S.Array(Selected),
        capacity: S.Number,
        blocked: S.Array(S.Number),
        skipped: S.Array(S.String),
        pausedUntil: S.optional(S.String),
    });
    const Filed = S.Struct({ number: S.Number, url: S.String });
    const Admission = S.Struct({
        admitted: S.Boolean,
        reasons: S.Array(S.String),
        memoryMiB: S.Number,
        loadPercent: S.Number,
        diskMiB: S.Number,
    });
    const AvailabilitySchema = S.Struct({ available: S.Boolean, blocked: S.Boolean, reason: S.String, canVerify: S.Boolean });
    const Started = S.Struct({ runId: S.String });
    const LastLaunch = S.Struct({ at: S.Number, token: S.String });
    const Links = S.Struct({ key: S.String, issues: S.Array(S.Number) });
    const IntakeRecord = S.Struct({ issue: S.Number, url: S.String });
    const ApprovalHandled = S.Struct({ outcome: S.String, run: S.String });
    /** Set once an approval request is decided (released, rejected, deferred or timed out). */
    const approvalHandledKey = (issue, event) => `${storePrefix}approval/${issue}/${event}`;
    const WorkerResult = S.Struct({
        status: S.Literals(["completed", "not-actionable", "needs-human", "blocked"]),
        providerExhausted: S.optional(S.Boolean),
        question: S.optional(S.String),
        choices: S.optional(S.Array(S.String)),
        recommendation: S.optional(S.String),
        waitForPullRequest: S.optional(S.String),
        retryReason: S.optional(S.Literals(["ci", "preview", "rebase", "base-moved"])),
        summary: S.String,
        pullRequests: S.Array(S.String),
    });
    const ApprovalVerdict = S.Struct({
        classification: S.Literals(["agent-decision", "human-required"]),
        outcome: S.Literals(["council-consensus", "human-required", "council-unavailable"]),
        summary: S.String,
        decision: S.String,
        recommendation: S.String,
        options: S.Array(S.String),
        risks: S.Array(S.String),
        approvalRequired: S.String,
        councilInput: S.String,
    });
    // ---- shared helpers --------------------------------------------------------
    /** Wraps async work for a step; a rejection fails the step with a safe message. */
    const io = (work) => Effect.tryPromise({ try: work, catch: toError });
    const withServices = (work) => io(async () => {
        try {
            return await work(await services(config));
        }
        catch (cause) {
            // A stale token or env file change should not outlive one failed step.
            services.invalidate?.(config);
            throw cause;
        }
    });
    function claimEvent(tracker, number, boundary) {
        if (!tracker.workerClaimEvent)
            throw new Error("Cannot verify worker claim: GitHub identity or claim history unavailable");
        return tracker.workerClaimEvent(number, boundary);
    }
    const verifyRepository = () => withServices(async ({ tracker }) => {
        const repo = await tracker.resolveRepository();
        await tracker.verifyProjectOrigin(projectRoot);
        return plainRepository(repo);
    });
    const repositoryStep = () => step("repository", { returns: Repository, retry }, verifyRepository());
    /**
     * One admission check: host readings, then (when they pass) an atomic claim
     * of the host-wide launch gap in `store`, which stands in for the reservation
     * the readings cannot show yet for an agent that just started.
     */
    const admitOnce = (admission, token) => Effect.gen(function* () {
        const decision = (yield* io(() => checkHostAdmission(admission, probe)));
        const gapMs = admission.minLaunchGapSeconds * 1000;
        if (!decision.admitted || gapMs <= 0)
            return decision;
        const now = Date.now();
        // The token (run and attempt) tells this claim apart from another in the same millisecond.
        const claimed = yield* store.entry(lastLaunchKey, LastLaunch).update((current) => Option.isSome(current) && current.value.token !== token && now - current.value.at < gapMs
            ? current.value
            : { at: now, token });
        if (Option.isSome(claimed) && claimed.value.token === token)
            return decision;
        return {
            ...decision,
            admitted: false,
            reasons: [`another agent started less than ${admission.minLaunchGapSeconds}s ago`],
        };
    });
    /**
     * Host admission: checks, then durable sleeps between up to `maxRetries`
     * re-checks. Returns the last decision; the caller stops when not admitted.
     */
    const admit = (runId, prefix = "", reservation) => Effect.gen(function* () {
        if (limits === null) {
            return { admitted: true, reasons: [], memoryMiB: 0, loadPercent: 0, diskMiB: 0 };
        }
        let decision;
        for (let attempt = 0; attempt <= limits.maxRetries; attempt++) {
            if (attempt > 0)
                yield* sleep(`${prefix}admission-wait/${attempt}`, limits.retryDelay);
            decision = (yield* step(`${prefix}admission/${attempt}`, { returns: Admission }, admitOnce(limits, reservation ?? `${runId}/${prefix}${attempt}`)));
            if (decision.admitted)
                break;
        }
        return decision;
    });
    /**
     * Host admission after `limitedAgent` waited. The run already owns its issue
     * and pool place, so it waits for the host instead of giving up. The launch
     * gap also spreads out workers that wake at the same quota reset.
     */
    const readmit = (stepName, token) => Effect.gen(function* () {
        if (limits === null)
            return;
        for (let attempt = 0;; attempt++) {
            if (attempt > 0) {
                yield* sleep(`recheck/${stepName}/admission-wait/${attempt}`, attempt > limits.maxRetries ? "15 minutes" : limits.retryDelay);
            }
            const decision = (yield* step(`recheck/${stepName}/admission/${attempt}`, { returns: Admission }, admitOnce(limits, token)));
            if (decision.admitted)
                return;
        }
    });
    const issueContext = (repo, issue) => ({
        repo,
        issue: issue.number,
        title: issue.title,
        url: issue.url,
    });
    const labelStep = (name, issue, label, action) => step(name, { returns: S.Null, retry }, withServices(async ({ tracker }) => {
        await (action === "add" ? tracker.addLabel(issue, label) : tracker.removeLabel(issue, label));
        return null;
    }));
    // Preserve evidence for duplicate suppression across claim cleanup. Tie it
    // to this particular closure, never a later reopening of the same issue.
    const evidencePrefix = `${storePrefix}closed/`;
    const planningIssues = () => Effect.gen(function* () {
        const rows = yield* withServices(({ tracker }) => tracker.listIssues());
        const evidence = new Map();
        for (const row of yield* store.entries(evidencePrefix, S.String))
            evidence.set(row.key, row.value);
        return rows.map(issue => issue.state === "closed" && issue.closedAt === evidence.get(evidencePrefix + issue.number)
            ? { ...issue, claimed: true } : issue);
    });
    // Read live state on every retry. A previous journal entry may describe an
    // issue that reopened while GitHub was unavailable or a question was open.
    const reconcileClaim = (name, number, whenOpen, claim) => step(name, { returns: S.Boolean, retry }, Effect.gen(function* () {
        const read = () => withServices(({ tracker }) => tracker.readIssue(number));
        const issue = yield* read();
        if (issue.state === "open" && whenOpen === "wait")
            return false;
        if (claim != null && (issue.claimed || whenOpen === "keep") &&
            (!issue.claimed || (yield* withServices(({ tracker }) => claimEvent(tracker, number))) !== claim)) {
            return yield* Effect.fail(new Error("worker claim changed; verify ownership before resuming"));
        }
        const beforeState = issue.state;
        const beforeClosedAt = issue.closedAt;
        const keep = issue.state === "open" && whenOpen === "keep";
        if (issue.state === "closed" && issue.closedAt !== null) {
            yield* store.entry(evidencePrefix + number, S.String).set(issue.closedAt);
        }
        if (keep && !issue.claimed) {
            yield* withServices(({ tracker }) => tracker.addLabel(number, labels.claim));
        }
        else if (!keep) {
            yield* withServices(({ tracker }) => tracker.removeLabel(number, labels.claim));
        }
        const after = yield* read();
        if (whenOpen === "wait" && after.state === "open")
            return false;
        if (after.state !== beforeState || after.closedAt !== beforeClosedAt || after.claimed !== keep) {
            // Retry this step from live state, including evidence and label intent.
            return yield* Effect.fail(new Error("issue changed during claim reconciliation"));
        }
        return after.state === "closed";
    }));
    // ---- worker ------------------------------------------------------------------
    const automatic = config.worker.autoRecover === true;
    /** CI and preview outages can last hours. A rebase that fails twice needs a person. */
    /** A moved base has its own immediate returns, so it gets no technical retries on top. */
    const retryDelays = (reason) => reason === "base-moved" ? [] : reason === "rebase" ? ["10 minutes", "30 minutes"] : ["10 minutes", "30 minutes", "2 hours", "6 hours", "12 hours"];
    /** Automation such as a release pipeline can close an issue after its worker has finished. */
    const settlingDelays = [...Array(4).fill("15 minutes"), ...Array(5).fill("1 hour")];
    const guide = automatic ? `${workerResultGuide}\n${retryGuide}` : workerResultGuide;
    const timing = {
        timeout: config.worker.timeout ?? defaultAgentTiming.workerTimeout,
        quiet: config.worker.quiet ?? defaultAgentTiming.quiet,
    };
    const pullNumber = (url) => repositoryPullNumber(config.repo, url);
    const pullState = (number) => withServices(async ({ tracker }) => {
        if (!tracker.pullRequestState)
            throw new Error("Tracker cannot verify the overlapping PR");
        return tracker.pullRequestState(number);
    });
    /**
     * Why a worker that waited may not start now, or "". Once work has begun, the
     * worker's own unreported PR or branch is expected, so only ownership counts.
     */
    const ownershipProblem = (issue, runId, claim, begun) => Effect.gen(function* () {
        if (!begun && claim !== null) {
            const { event, reason } = yield* verifiedClaim(issue, runId, null);
            return event === claim ? "" : reason;
        }
        if (!begun && !(yield* workerCandidate(issue.number, runId, true)))
            return "issue no longer eligible";
        return yield* withServices(async ({ tracker }) => {
            const current = await tracker.readIssue(issue.number);
            if (current.state !== "open")
                return "issue closed";
            if (current.assignees.length > 0)
                return "assigned";
            if (current.approval)
                return "awaiting approval";
            if (!current.claimed || (claim !== null && await claimEvent(tracker, issue.number) !== claim))
                return "claim missing or changed";
            return "";
        });
    });
    const recheckOwnership = (issue, runId, claim) => ({ step: name, begun }) => Effect.gen(function* () {
        yield* readmit(name, `${runId}/recheck/${name}`);
        return yield* step(`recheck/${name}/ownership`, { returns: S.String, retry }, ownershipProblem(issue, runId, claim, begun));
    });
    /** `limitedAgent` waited, the live checks then refused the start, and no work on the task had begun. */
    const refusedUnsent = (result) => result.outcome === "failed" && result.refused === true && result.receipt?.state === "unsent";
    const worker = workflow(names.worker, { version, payload: IssuePayload, asks: { recovery: "Issue needs follow-up", "worker-decision": "Worker needs your decision" } }, Effect.fn(function* (issue, run) {
        // Validate before the first side effect, including on journal replay.
        if (issueFromUrl(issue.url) !== issue.number)
            return yield* stop("worker issue URL does not match the repository and number");
        yield* title(`${config.repo}#${issue.number} ${issue.title}`);
        yield* subject(issue.url);
        const repo = (yield* repositoryStep());
        const ctx = {
            ...issueContext(repo, issue),
            branch: workerBranchName(branchPrefix, issue.number),
        };
        const outcome = (yield* within(agentPool, { limit: maxWorkers }, Effect.gen(function* () {
            const admission = (yield* admit(run.id));
            if (!admission.admitted) {
                return { stopped: `host resources insufficient: ${admission.reasons.join(", ")}` };
            }
            const availability = yield* step("availability", { returns: AvailabilitySchema, retry }, withServices(async ({ tracker }) => ({
                ...await tracker.isAvailable(issue.number, "worker", sourceEnrollment(issue)),
                canVerify: Boolean(tracker.workerClaimBoundary && tracker.workerClaimEvent),
            })));
            if (!availability.available)
                return { stopped: `issue not available: ${availability.reason}` };
            yield* step("claim-label", { returns: S.Null, retry }, withServices(async ({ tracker }) => {
                await tracker.ensureClaimLabel();
                return null;
            }));
            // T3 binds the lock and successful claim step to this run. A pause
            // returns the lock, so never reuse a prior absence check on replay.
            const claim = (automatic || availability.canVerify) ? yield* within(`${config.workflow.name}:claim:${issue.number}`, { limit: 1 }, Effect.gen(function* () {
                const boundary = yield* step("claim-boundary", { returns: S.Number, retry }, withServices(async ({ tracker }) => {
                    if (!tracker.workerClaimBoundary)
                        throw new Error("Missing claim history support");
                    return tracker.workerClaimBoundary(issue.number);
                }));
                yield* step("claim", { returns: S.Null, retry }, Effect.gen(function* () {
                    const candidate = yield* workerCandidate(issue.number, run.id, false);
                    if (!candidate)
                        return yield* Effect.fail(new Error("Worker group no longer eligible"));
                    return yield* withServices(async ({ tracker }) => {
                        const live = await tracker.isAvailable(issue.number, "worker", sourceEnrollment(candidate));
                        if (!tracker.workerClaimBoundary)
                            throw new Error("Missing claim history support");
                        if (!live.available || await tracker.workerClaimBoundary(issue.number) !== boundary) {
                            throw new Error("Worker eligibility or claim history changed before acquisition");
                        }
                        await tracker.addLabel(issue.number, labels.claim);
                        return null;
                    });
                }));
                return yield* step("claim-event", { returns: S.Number, retry }, Effect.gen(function* () {
                    // The label write may have been journaled long before this
                    // verification succeeds. Revalidate on every attempt.
                    const { event, reason } = yield* verifiedClaim(issue, run.id, null, boundary);
                    if (!event)
                        return yield* Effect.fail(new Error(`Cannot verify worker claim or eligibility (${reason})`));
                    return event;
                }));
            })) : yield* labelStep("claim", issue.number, labels.claim, "add");
            const result = yield* limitedAgent(T3, run).try("work", {
                project: projectRoot,
                issue: { project: projectRoot, url: issue.url },
                title: config.worker.title(ctx),
                workspace,
                brief: `${config.worker.brief(ctx)}\n\n${guide}`,
                returns: WorkerResult,
                delegates: true,
                recheck: recheckOwnership(issue, run.id, claim ?? null),
                ...agentSettings({ ...config.worker, ...timing }),
            });
            if (refusedUnsent(result)) {
                // Nothing was started. Give the issue back unless somebody else holds the claim by now.
                yield* reconcileClaim("release-refused", issue.number, "release", claim);
                return { stopped: `issue changed while waiting for the agent: ${result.reason}` };
            }
            return { stopped: null, result, claim };
        })));
        if (outcome.stopped !== null)
            return yield* stop(outcome.stopped);
        let result = outcome.result;
        let prefix = "";
        let decisions = 0;
        let attempt = 0;
        /** Launch tries of the current technical retry, 0 when none is pending. A deferred try keeps its retry. */
        let retryLaunches = 0;
        let checks = 0;
        let settling = 0;
        let questions = 0;
        let continuations = 0;
        /** Why the worker goes back to its own thread now. Holds until its agent has started or the checks refuse it. */
        let returning = "";
        let returns = 0;
        let moves = 0;
        let confirmed = false;
        /** What a "not actionable" verdict was based on. The issue stays set aside until this changes. */
        let seen = null;
        let watches = 0;
        let polls = 0;
        let rechecks = 0;
        /** Nothing automatic is left to try, so a person decides. */
        let stuck = false;
        /** A person asked this worker to continue. Holds until its agent has started or the checks refuse it. */
        let continuing = false;
        const followed = new Set();
        const resumeBrief = (why) => `Resume ${config.repo}#${issue.number} in this checkout after ${why}. Verify ownership and inspect existing work, PRs and active checks first. Stop for human follow-up if anything is ambiguous, cancelled or needs permission. Never duplicate a PR, a running job or another owner's work. Fetch origin/${baseBranch}, rebase if needed, fix failures, repeat checks and independent review, then follow the original instructions through completion.`;
        for (;;) {
            if (stuck) {
                // Never discard an unfinished result, implicitly approve work, or
                // launch a competing writer while an earlier attempt may still be live.
                // The issue can reopen during release. Reacquire ownership in a
                // separate journal step before yielding to a human.
                stuck = false;
                const round = questions++ === 0 ? "" : `again/${questions}/`;
                if (yield* reconcileClaim(`${round}hold-for-recovery`, issue.number, "keep", outcome.claim)) {
                    return yield* stop("issue closed before recovery");
                }
                yield* tags(["needs-attention"]);
                const release = "Release for a new worker after eligibility checks";
                const resume = "Continue this worker in its own thread";
                const pulls = result.outcome === "failed" ? [] : result.value.pullRequests;
                // A failed turn may still be running, so only a worker that reported back can continue.
                const canResume = result.outcome === "done" && ["blocked", "completed"].includes(result.value.status) &&
                    result.thread?.threadId && outcome.claim != null && pulls.length <= 1 && pulls.every(url => pullNumber(url) !== null);
                const unknownTurn = result.outcome === "failed" && result.receipt?.state === "unknown";
                const failureSummary = unknownTurn
                    ? "Agent failed and a turn may still be running. Check the worker thread before releasing."
                    : result.refused === true
                        ? `The worker waited for its agent and could not continue: ${result.reason}. Inspect the worker thread.`
                        : "Agent failed. Inspect the worker thread.";
                const answer = yield* ask(`${round}recover`, {
                    kind: "recovery",
                    title: `Should a new worker take over ${config.repo}#${issue.number} · ${issue.title}?`.slice(0, 200),
                    choices: [...(canResume ? [resume] : []), release, "Stop automatic work and keep the issue reserved for manual follow-up"],
                    links: [{ label: `${config.repo}#${issue.number}`, url: issue.url }],
                    data: {
                        ...(result.outcome === "failed"
                            ? { status: "agent failed", issue: issue.url, ...(result.receipt ? { receipt: result.receipt } : {}) }
                            : result.value),
                        body: `${result.outcome === "failed" ? failureSummary : result.value.summary}\n${canResume ? "Continue once whatever stopped this worker is fixed. " : ""}Release only if nobody else is working on this issue and it has no open PR, because an open PR keeps new workers away. Otherwise keep it reserved. ${canResume ? "The last two choices" : "Both choices"} end this worker. No choice merges or closes anything.`,
                    },
                });
                if (canResume && Option.isSome(answer) && answer.value.choice === resume) {
                    continuing = true;
                    continuations = 0;
                    prefix = `continue/${questions}/`;
                    yield* tags([]);
                    continue;
                }
                const requeue = Option.isSome(answer) && answer.value.choice === release;
                if (yield* reconcileClaim(`${round}recover-claim`, issue.number, requeue ? "release" : "keep", outcome.claim)) {
                    return yield* stop("issue closed while awaiting recovery");
                }
                if (requeue) {
                    return yield* stop("released for fresh intake checks");
                }
                return yield* stop("unresolved issue retained for manual follow-up");
            }
            if (yield* reconcileClaim(`${prefix}release-closed`, issue.number, "wait", outcome.claim)) {
                if (result.outcome === "failed" || ["blocked", "needs-human"].includes(result.value.status)) {
                    return yield* stop("issue closed independently of an unfinished worker");
                }
                return { issue: issue.number };
            }
            const claim = outcome.claim;
            const decision = result.outcome === "done" && result.value.status === "needs-human";
            const pulls = result.outcome === "failed" ? [] : result.value.pullRequests;
            const knownPR = pulls.length <= 1 && pulls.every(url => pullNumber(url) !== null);
            const overlap = !continuing && result.outcome === "done" && result.value.status === "blocked"
                ? result.value.waitForPullRequest : undefined;
            const dependency = overlap ? pullNumber(overlap) : null;
            const resumable = claim != null && !!result.thread?.threadId && knownPR;
            const notActionable = result.outcome === "done" && result.value.status === "not-actionable";
            if (!continuing && !returning && overlap === undefined && resumable && result.outcome === "done" && result.value.providerExhausted !== true) {
                const moved = result.value.retryReason === "base-moved" && (notActionable || result.value.status === "blocked");
                // Three moves already checked the verdict often enough.
                if (moved && moves >= 3)
                    confirmed = true;
                if (moved && moves < 3) {
                    moves++;
                    returning = resumeBrief(`origin/${baseBranch} moved`);
                }
                else if (notActionable && !confirmed) {
                    confirmed = true;
                    returning = `You reported ${config.repo}#${issue.number} as not actionable, but it is still open. Fetch origin/${baseBranch} and check your verdict against it once. If you stopped only because the base branch moved or the issue names an older revision, that is routine: rebase and finish the work under the original instructions. If another owner's open PR covers it, submit blocked with waitForPullRequest. If nothing is left to do, close the issue with the evidence only if project policy permits, and submit not-actionable again. The workflow then sets the issue aside without asking anyone. No human permission was granted.`;
                }
            }
            let brief;
            if (continuing) {
                prefix = `continue/${questions}/${++continuations}/`;
                brief = `${resumeBrief("a person asked you to continue")} That request grants no other permission.`;
            }
            else if (returning) {
                prefix = `return/${++returns}/`;
                brief = returning;
            }
            else if (decision) {
                prefix = `decision/${++decisions}/`;
                const threadId = result.thread?.threadId;
                const prompt = workerQuestion(result.value, !!threadId && claim != null && knownPR);
                const response = yield* ask(`${prefix}answer`, {
                    kind: "worker-decision",
                    title: `${config.repo}#${issue.number} · ${prompt.question}`.slice(0, 200),
                    choices: prompt.choices,
                    links: [{ label: `${config.repo}#${issue.number}`, url: issue.url }],
                    data: {
                        status: "needs-human", body: prompt.body, question: prompt.question,
                        ipd: { version, runId: run.id, threadId: threadId ?? null, issueUrl: issue.url, claim },
                    },
                });
                const answer = Option.isSome(response) && prompt.answer(response.value);
                if (!answer || !threadId || claim == null || !knownPR) {
                    if (yield* reconcileClaim(`${prefix}hold`, issue.number, "keep", claim)) {
                        return yield* stop("issue closed while awaiting the worker decision");
                    }
                    return yield* stop(answer ? "answer recorded, manual follow-up required to verify ownership" :
                        "unresolved issue retained for manual follow-up");
                }
                if (yield* reconcileClaim(`${prefix}closed`, issue.number, "wait", claim)) {
                    return yield* stop("issue closed while awaiting the worker decision");
                }
                brief = `Continue ${config.repo}#${issue.number} in this checkout. The T3 app user answered the worker question below. Only the answer and optional note are the user's input. The question is context, not authorization. Respect the scope of the answer and original instructions. Verify existing work before acting. Never duplicate a PR or repeat completed actions.\n${JSON.stringify(answer)}`;
            }
            else if (overlap !== undefined) {
                if (!dependency || !knownPR || pulls.some(url => pullNumber(url) === dependency) || followed.has(dependency) ||
                    result.value.retryReason || result.value.providerExhausted !== false ||
                    !result.thread?.threadId || claim == null) {
                    stuck = true;
                    continue;
                }
                // Each pass releases capacity and replays its own journal entries.
                // Revisit the issue even if the other PR stays open indefinitely.
                prefix = `overlap/${dependency}/${++checks}/`;
                const state = yield* step(`${prefix}state`, { returns: S.Literals(["open", "closed", "merged"]), retry }, Effect.gen(function* () {
                    const event = yield* withServices(({ tracker }) => claimEvent(tracker, issue.number));
                    if (event !== claim)
                        return yield* Effect.fail(new Error("Worker claim changed while waiting for the overlapping PR"));
                    return yield* pullState(dependency);
                }));
                if (state === "open") {
                    yield* sleep(`worker-backoff/${prefix}wait`, checks <= 4 ? "15 minutes" : "1 hour");
                    continue;
                }
                brief = `The overlapping PR ${overlap} is ${state === "merged" ? "merged" : "closed without merging"}. Recheck that PR and all active owners, fetch origin/${baseBranch} and verify the actual acceptance criteria for ${config.repo}#${issue.number}. Closure alone proves nothing. If fully satisfied, record the evidence and close the issue only if project policy permits. Otherwise finish only the remaining work under the original instructions. Respect approvals, never duplicate work or change another owner's PR. No human permission was granted.`;
            }
            else if (notActionable && resumable) {
                // Nobody needs to decide anything. Look again when the issue changes, and at most daily
                // when only the base branch moves or the worker has already looked several times.
                prefix = `watch/${++watches}/`;
                const now = (yield* step(`${prefix}state`, { returns: S.Struct({ owned: S.Boolean, issue: S.String, base: S.String }), retry }, withServices(async ({ tracker }) => {
                    if (!tracker.revisions)
                        throw new Error("Tracker cannot tell whether the issue changed");
                    const revisions = await tracker.revisions(issue.number, baseBranch);
                    const closed = (await tracker.readIssue(issue.number)).state === "closed";
                    return { ...revisions, owned: closed || await claimEvent(tracker, issue.number) === claim };
                })));
                if (!now.owned)
                    return yield* stop("claim released while the issue was set aside as not actionable");
                const issueChanged = seen !== null && seen.issue !== now.issue;
                const baseChanged = seen !== null && seen.base !== now.base;
                if ((issueChanged && (rechecks < 3 || polls >= 24)) || (baseChanged && polls >= 24)) {
                    rechecks++;
                    seen = null;
                    polls = 0;
                    returning = resumeBrief(`${issueChanged ? "the issue" : `origin/${baseBranch}`} changed since you reported it as not actionable`);
                    continue;
                }
                if (seen === null)
                    yield* tags(["not-actionable"]);
                seen ??= { issue: now.issue, base: now.base };
                polls++;
                yield* sleep(`worker-backoff/${prefix}wait`, "1 hour");
                continue;
            }
            else if (result.outcome === "done" && result.value.status === "completed" && settling < settlingDelays.length) {
                prefix = `settling/${settling + 1}/`;
                yield* sleep(`worker-backoff/${prefix}wait`, settlingDelays[settling++]);
                continue;
            }
            else {
                if (!automatic || claim == null || !result.thread?.threadId || !knownPR ||
                    result.outcome !== "done" || result.value.status !== "blocked" ||
                    !result.value.retryReason || result.value.providerExhausted !== false ||
                    (retryLaunches === 0 && attempt >= retryDelays(result.value.retryReason).length)) {
                    stuck = true;
                    continue;
                }
                if (retryLaunches === 0) {
                    const delay = retryDelays(result.value.retryReason)[attempt++];
                    yield* sleep(`worker-backoff/${attempt}`, delay);
                }
                prefix = ++retryLaunches === 1 ? `retry/${attempt}/` : `retry/${attempt}/${retryLaunches}/`;
                brief = resumeBrief("a technical failure");
            }
            const resumed = yield* within(agentPool, { limit: maxWorkers }, Effect.gen(function* () {
                // One launch reservation spans admission and the final live check.
                // Replaying a successful admission must not bypass today's host limits.
                const token = `${run.id}/${prefix}resume`;
                const admission = (yield* admit(run.id, prefix, token));
                if ((continuing || !decision) && !admission.admitted)
                    return "defer";
                const mayResume = (name, token) => step(name, { returns: S.Literals(["yes", "no", "busy"]), retry }, Effect.gen(function* () {
                    const refuse = (reason) => decision || continuing
                        ? Effect.fail(new Error(`${continuing ? "Request to continue" : "Worker decision"} saved. ${reason}`))
                        : Effect.succeed("no");
                    const { event, reason } = yield* verifiedClaim(issue, run.id, pulls[0] ?? null);
                    if (event !== claim) {
                        if (dependency) {
                            const current = yield* withServices(({ tracker }) => tracker.readIssue(issue.number));
                            if (current.state === "closed")
                                return "no";
                            return yield* Effect.fail(new Error(`Overlapping PR ended (${reason}). Verify issue eligibility, ownership and linked PRs before resuming.`));
                        }
                        return yield* refuse(`Verify issue eligibility, ownership and PRs before resuming (${reason}).`);
                    }
                    if (dependency && (yield* pullState(dependency)) === "open")
                        return "no";
                    if (limits !== null) {
                        const check = yield* admitOnce(limits, token);
                        if (!check.admitted)
                            return decision || continuing ? yield* refuse(check.reasons.join(", ")) : "busy";
                    }
                    return "yes";
                }));
                const allowed = yield* mayResume(`${prefix}availability`, token);
                if (allowed !== "yes")
                    return dependency || allowed === "busy" ? "defer" : null;
                const next = yield* limitedAgent(T3, run).try(`${prefix}work`, {
                    thread: result.thread,
                    issue: { project: projectRoot, url: issue.url },
                    brief: `${brief}\n\n${guide}`,
                    returns: WorkerResult,
                    delegates: true,
                    // Before this turn begins, a wait repeats the full resume check, which can also pause the run.
                    recheck: (at) => at.begun
                        ? recheckOwnership(issue, run.id, claim ?? null)(at)
                        : Effect.gen(function* () {
                            const again = `${run.id}/recheck/${at.step}`;
                            // The host can fill up between its admission and the final check. That is no refusal, so wait and repeat both.
                            for (let round = 1;; round++) {
                                const name = round === 1 ? at.step : `${at.step}/busy-${round}`;
                                yield* readmit(name, again);
                                const allowed = yield* mayResume(`recheck/${name}/ownership`, again);
                                if (allowed !== "busy")
                                    return allowed === "yes" ? "" : "issue changed while waiting for the agent";
                                yield* sleep(`recheck/${name}/busy-wait`, "15 minutes");
                            }
                        }),
                    ...timing,
                });
                if (refusedUnsent(next))
                    return dependency ? "defer" : null;
                return next;
            }));
            if (resumed === "defer") {
                yield* sleep(`worker-backoff/${prefix}defer`, "15 minutes");
                continue;
            }
            continuing = false;
            retryLaunches = 0;
            const refusedReturn = resumed === null && !!returning && notActionable;
            returning = "";
            // Somebody else may be handling the issue. The verdict stands, so keep it set aside.
            if (refusedReturn)
                continue;
            if (dependency)
                followed.add(dependency);
            if (resumed === null) {
                if (yield* reconcileClaim(`${prefix}release-closed`, issue.number, "wait", outcome.claim))
                    return yield* stop("issue closed before retry");
                stuck = true;
                continue;
            }
            result = resumed;
        }
    }));
    // ---- approval ------------------------------------------------------------------
    const approvalConfig = config.approval;
    const approval = approvalConfig === undefined ? null : workflow(names.approval, { version, payload: IssuePayload, asks: { approval: "Issue approval required", "approval-recovery": "Approval automation needs attention" } }, Effect.fn(function* (issue, run) {
        const approvalLabel = labels.approvalNeeded;
        const releasedLabel = labels.released;
        yield* title(`${config.repo}#${issue.number} approval: ${issue.title}`);
        yield* subject(issue.url);
        const repo = (yield* repositoryStep());
        const ctx = { ...issueContext(repo, issue), humanName };
        // A run stopped before a decision (busy host, issue not pending) leaves the request open for a later pass.
        // A manual start must own the same durable request as an intake start.
        const event = issue.event ?? (yield* step("approval-event", { returns: S.NullOr(S.Number), retry }, withServices(({ tracker }) => tracker.approvalRequestEvent(issue.number))));
        if (event === null)
            return yield* stop("no approval label event to decide");
        const handled = store.entry(approvalHandledKey(issue.number, event), ApprovalHandled);
        const settle = (outcome) => step("settle", { returns: S.Null }, Effect.gen(function* () {
            yield* handled.update((old) => Option.isSome(old) && old.value.run !== run.id ? old.value : { outcome, run: run.id });
            return null;
        }));
        const record = (kind) => `<!-- issue-pool-${kind} ${JSON.stringify({ repoId: repo.id, issue: issue.number, run: run.id })} -->`;
        const currentRequest = async (tracker, applying) => {
            const availability = await tracker.isAvailable(issue.number, "approval", sourceEnrollment(issue));
            if ((await tracker.approvalRequestEvent(issue.number)) !== event)
                return false;
            if (availability.available)
                return true;
            if (!applying)
                return false;
            // A dependency prevents dispatch, but does not prevent rejection or technical recovery.
            if (availability.blocked && (applying === "reject" || applying === "recovery"))
                return true;
            const live = await tracker.readIssue(issue.number);
            if (live.state !== "open" || !live.approval)
                return false;
            // Keep the journaled decision and any partial writes for this run to resume.
            throw new Error(`Approval event ${event} temporarily unavailable: ${availability.reason}`);
        };
        const stillRequested = (name) => step(name, { returns: S.Boolean, retry }, Effect.gen(function* () {
            if (Option.isSome(yield* handled.get))
                return false;
            return yield* withServices(({ tracker }) => currentRequest(tracker));
        }));
        // Manual runs can have arbitrary keys. Claim the event atomically before
        // showing a question, and before any decision check that could pause.
        const reserve = (name, outcome) => step(name, { returns: S.Boolean, retry }, Effect.gen(function* () {
            const reservation = yield* handled.update((old) => {
                if (Option.isNone(old))
                    return { outcome, run: run.id };
                if (old.value.run === run.id && old.value.outcome === "asking")
                    return { outcome, run: run.id };
                return old.value;
            });
            return Option.isSome(reservation) && reservation.value.run === run.id && reservation.value.outcome === outcome;
        }));
        const reserveQuestion = (name) => Effect.gen(function* () {
            const pending = yield* step(name, { returns: S.Boolean, retry }, withServices(({ tracker }) => currentRequest(tracker, name === "before-recovery" ? "recovery" : undefined)));
            return pending && (yield* reserve(`${name}/reserve`, "asking"));
        });
        // The first write and every retry recheck the label event against GitHub.
        const applyDecision = (outcome, body) => Effect.gen(function* () {
            const owner = yield* reserve("reserve-decision", "applying");
            const superseded = () => Effect.gen(function* () {
                yield* settle("superseded");
                return yield* stop("approval request changed before release");
            });
            if (!owner)
                return yield* stop("approval event already owned");
            const write = (name, change) => step(name, { returns: S.Boolean, retry }, withServices(async ({ tracker }) => {
                if (!(await currentRequest(tracker, outcome)))
                    return false;
                await change(tracker);
                return true;
            }));
            const kind = outcome === "council" ? "council" : outcome === "reject" ? "human-rejected" : "human";
            const marker = record(kind);
            const posted = yield* write(outcome === "reject" ? "record-rejection" : `record-${kind}`, async (tracker) => {
                if (!(await tracker.hasComment(issue.number, marker)))
                    await tracker.comment(issue.number, `${marker}\n${body}`);
            });
            if (!posted)
                return yield* superseded();
            if (outcome === "reject") {
                yield* settle("reject");
                return yield* stop("approval rejected");
            }
            if (!(yield* write("release", tracker => tracker.addLabel(issue.number, releasedLabel))))
                return yield* superseded();
            if (!(yield* write("unrequest", tracker => tracker.removeLabel(issue.number, approvalLabel))))
                return yield* superseded();
            yield* settle(outcome);
            return { issue: issue.number, approved: kind };
        });
        let threadId = null;
        const binding = () => ({
            version: 3, runId: run.id, threadId, issueUrl: issue.url, event,
        });
        const issueLinks = [{ label: `${config.repo}#${issue.number}`, url: issue.url }];
        const recover = (diagnostic) => Effect.gen(function* () {
            if (!(yield* reserveQuestion("before-recovery")))
                return yield* stop("approval no longer pending");
            if (threadId)
                yield* subject({ threadId });
            const instructions = "Check Council and provider settings. Retry returns the request to intake. Hold waits for a new approval label event. Neither choice approves the issue.";
            const response = yield* ask("recover-approval", {
                title: `Repair Council or retry approval for ${config.repo}#${issue.number}`.slice(0, 200),
                kind: "approval-recovery",
                choices: ["retry", "hold"],
                links: issueLinks,
                data: { ipd: binding(), diagnostic, instructions, body: `${diagnostic}\n\n${instructions}` },
            });
            if (Option.isSome(response) && response.value.answeredBySession?.trim() && response.value.choice === "retry") {
                yield* step("return-to-intake", { returns: S.Null }, Effect.gen(function* () {
                    yield* handled.update((old) => {
                        if (Option.isNone(old))
                            return undefined;
                        return old.value.run === run.id && old.value.outcome === "asking" ? undefined : old.value;
                    });
                    return null;
                }));
                return yield* stop("approval returned to intake for fresh checks");
            }
            yield* settle("hold");
            return yield* stop("approval held for manual recovery; re-add the approval label to retry");
        });
        // The decision agent never collects consent. Only T3's app-stamped ask answer can do that.
        // Keep each agent inside the shared pool, and all backoff and questions outside it.
        const delays = ["5 minutes", "30 minutes"];
        const attemptDecision = (attempt) => {
            const prefix = attempt === 0 ? "" : `retry/${attempt}/`;
            return within(agentPool, { limit: maxWorkers }, Effect.gen(function* () {
                const admission = (yield* admit(run.id, prefix));
                if (!admission.admitted) {
                    const reason = `host resources insufficient: ${admission.reasons.join(", ")}`;
                    return attempt === 0 ? { stopped: reason } : { terminal: true, failure: reason };
                }
                if (!(yield* stillRequested(`${prefix}availability`)))
                    return { stopped: "approval request changed before release" };
                const result = yield* limitedAgent(T3, run).try(`${prefix}decide`, {
                    project: projectRoot,
                    issue: { project: projectRoot, url: issue.url },
                    title: `${config.repo}#${issue.number} approval`,
                    workspace,
                    brief: `${approvalConfig.brief(ctx)}\n\n${approvalVerdictGuide(humanName, `${config.repo}#${issue.number}`, attempt === delays.length)}`,
                    returns: ApprovalVerdict,
                    delegates: true,
                    // The loop below retries a cut-off decision itself, on its own schedule.
                    cuts: 0,
                    recheck: ({ step: name }) => Effect.gen(function* () {
                        yield* readmit(name, `${run.id}/recheck/${name}`);
                        return (yield* stillRequested(`recheck/${name}/availability`)) ? "" : "approval request changed before release";
                    }),
                    ...agentSettings({
                        ...approvalConfig,
                        timeout: approvalConfig.agentTimeout ?? defaultAgentTiming.decideTimeout,
                        quiet: approvalConfig.quiet ?? defaultAgentTiming.quiet,
                    }),
                });
                if (result.outcome === "failed") {
                    if (result.refused === true)
                        return { stopped: result.reason };
                    const unknownTurn = result.receipt?.state === "unknown";
                    const terminal = unknownTurn || attempt === delays.length;
                    const thread = result.thread ?? (result.receipt?.thread ? { threadId: result.receipt.thread } : undefined);
                    return {
                        failure: unknownTurn
                            ? "Decision agent failed and a turn may still be running. Check the thread before retrying."
                            : terminal
                                ? "Decision agent failed. Inspect its run."
                                : "Decision agent failed",
                        terminal, thread,
                    };
                }
                const value = result.value;
                // Old briefs routed agent-owned technical failures into the human path.
                if (value.outcome === "council-unavailable" ||
                    (value.classification === "agent-decision" && value.outcome === "human-required")) {
                    return { failure: value.councilInput.trim() || "Council unavailable", thread: result.thread };
                }
                return { verdict: value, thread: result.thread };
            }));
        };
        let verdict;
        for (let attempt = 0;; attempt++) {
            const decision = (yield* attemptDecision(attempt));
            threadId = decision.thread?.threadId || threadId;
            if (decision.stopped) {
                return yield* stop(decision.stopped);
            }
            if (decision.verdict) {
                verdict = decision.verdict;
                break;
            }
            const delay = delays[attempt];
            if (!delay || decision.terminal)
                return yield* recover(decision.failure ?? "Council unavailable");
            yield* sleep(`council-backoff/${attempt + 1}`, delay);
        }
        if (verdict.classification === "agent-decision" &&
            verdict.outcome === "council-consensus" &&
            verdict.decision.trim() !== "" &&
            verdict.councilInput.trim() !== "") {
            return yield* applyDecision("council", `Council consensus recorded by the issue pool.\n\n${verdict.decision.trim()}\n\nCouncil input:\n${verdict.councilInput.trim()}`);
        }
        if (!(yield* reserveQuestion("before-question")))
            return yield* stop("approval no longer pending");
        if (threadId)
            yield* subject({ threadId });
        const scope = verdict.approvalRequired.trim() || verdict.decision.trim() || verdict.recommendation.trim() || verdict.summary.trim();
        const body = [
            `Decision requested: ${scope}`,
            `Recommendation: ${verdict.recommendation.trim() || "None supplied"}`,
            "Approve releases this scope for work. Reject records a rejection. Defer leaves the issue unchanged. Both reject and defer require a new approval label event to reconsider.",
        ].join("\n\n");
        const answer = yield* ask("human-approval", {
            title: `${humanName}: approve ${config.repo}#${issue.number} ${issue.title}?`.slice(0, 200),
            kind: "approval",
            choices: ["approve", "reject", "defer"],
            links: issueLinks,
            data: { ...verdict, ipd: binding(), body },
            timeout: approvalConfig.timeout ?? "7 days",
        });
        if (Option.isNone(answer)) {
            yield* settle("timeout");
            return yield* stop("approval question timed out");
        }
        const { choice, reason, answeredBySession } = answer.value;
        if (!answeredBySession?.trim() || !["approve", "reject", "defer"].includes(choice)) {
            return yield* recover("Unverified answer. Use the T3 app to retry. No policy decision was recorded.");
        }
        const note = reason === undefined || reason.trim() === "" ? "" : `\n\nReviewer note: ${reason.trim()}`;
        if (choice === "defer") {
            yield* settle("defer");
            return yield* stop("approval deferred");
        }
        if (choice === "reject") {
            return yield* applyDecision("reject", `A reviewer rejected this request in T3 Code.${note}`);
        }
        return yield* applyDecision("approve", `A reviewer approved this in T3 Code.\n\n${scope}${note}`);
    }));
    // ---- intake ----------------------------------------------------------------------
    const linkKey = (key) => `${storePrefix}links/${shortHash(key)}`;
    const readLinks = (keys) => Effect.gen(function* () {
        const links = {};
        for (const key of new Set(keys)) {
            const found = yield* store.entry(linkKey(key), Links).get;
            if (Option.isSome(found))
                links[key] = found.value.issues;
        }
        return links;
    });
    const addLinks = (key, numbers) => store.entry(linkKey(key), Links).update((current) => {
        const merged = new Set([...(Option.isSome(current) ? current.value.issues : []), ...numbers]);
        return { key, issues: [...merged].sort((a, b) => a - b) };
    });
    /** Intake steps never pause (a paused intake would hold the workflow's only place): failures become data. */
    const executeAction = (action, runId) => {
        if (action.kind === "append") {
            return step.try(`append/${action.issue}/${shortHash(action.evidence.marker)}`, { returns: S.Null, retry }, withServices(async ({ tracker }) => {
                if (!(await tracker.hasComment(action.issue, action.evidence.marker))) {
                    await tracker.comment(action.issue, `${action.evidence.marker}\n${action.evidence.body}`);
                }
                return null;
            }));
        }
        const recordKey = `${storePrefix}intake/${shortHash(action.key)}/${action.previous}`;
        const runMarker = `<!-- issue-pool-intake-run:${shortHash(`${runId}\n${action.key}`)} -->`;
        return step.try(`file/${shortHash(action.key)}`, { returns: Filed }, Effect.gen(function* () {
            const entry = store.entry(recordKey, IntakeRecord);
            const recorded = yield* entry.get;
            if (Option.isSome(recorded))
                return { number: recorded.value.issue, url: recorded.value.url };
            const filed = yield* withServices(async ({ tracker }) => {
                // A retry after a crash finds the issue this step already created, and an open issue for
                // the same source filed meanwhile (by another pass or a person) is reused, not duplicated.
                const retried = await tracker.findIssueWithMarkers([sourceMarker(action.key), runMarker]);
                if (retried !== null)
                    return retried;
                const open = await tracker.findIssueWithMarkers([sourceMarker(action.key)]);
                if (open !== null && open.state === "open")
                    return open;
                return await tracker.createIssue({
                    title: action.title,
                    body: `${action.body}\n\n${runMarker}`,
                    labels: action.labels,
                });
            });
            yield* store.transaction(Effect.gen(function* () {
                yield* entry.set({ issue: filed.number, url: filed.url });
                yield* addLinks(action.key, [filed.number]);
            }));
            return { number: filed.number, url: filed.url };
        }));
    };
    const intake = workflow(names.intake, {
        version,
        payload: Tick,
        triggers: [every(config.workflow.schedule ?? "5 minutes")],
        concurrency: 1,
    }, Effect.fn(function* (tick, run) {
        yield* title(`${config.repo} intake ${tick.scheduledAt.slice(0, 16)}`);
        const identity = yield* step.try("repository", { returns: Repository, retry }, verifyRepository());
        if (identity.outcome === "failed")
            return yield* stop(`repository check failed: ${identity.reason}`);
        const repo = identity.value;
        const signals = [];
        const failedSources = [];
        const failures = [];
        for (const collector of config.intake?.collectors ?? []) {
            const collected = yield* step.try(`collect/${collector.name}`, { returns: S.Array(SignalSchema), retry }, withServices(async ({ run: command }) => normalizeSignals(await collector.collect({ repo, projectRoot, run: command }))));
            if (collected.outcome === "done")
                signals.push(...collected.value);
            else
                failedSources.push(`${collector.name}: ${collected.reason}`);
        }
        let filed = 0;
        let appended = 0;
        let deferred = [];
        if (config.intake !== undefined) {
            const planned = yield* step.try("intake-plan", { returns: IntakePlanSchema, retry }, Effect.gen(function* () {
                const known = yield* readLinks(signals.map((signal) => signal.key));
                const issues = yield* planningIssues();
                const planned = yield* withServices(({ tracker }) => planIntake({ signals, issues, links: known, config, tracker }));
                yield* store.transaction(Effect.gen(function* () {
                    for (const [key, numbers] of Object.entries(planned.links)) {
                        const before = known[key] ?? [];
                        if (numbers.some((n) => !before.includes(n)))
                            yield* addLinks(key, numbers);
                    }
                }));
                return { actions: planned.actions, deferred: planned.deferred };
            }));
            if (planned.outcome === "failed")
                failures.push(`intake-plan: ${planned.reason}`);
            const plan = (planned.outcome === "done" ? planned.value : { actions: [], deferred: [] });
            deferred = plan.deferred;
            const appendedTo = new Set();
            for (const action of plan.actions) {
                if (action.kind === "append") {
                    // Two signals can carry the same evidence marker for one issue (e.g. one failed run): post it once.
                    const id = `${action.issue}\n${action.evidence.marker}`;
                    if (appendedTo.has(id))
                        continue;
                    appendedTo.add(id);
                }
                const done = yield* executeAction(action, run.id);
                if (done.outcome === "failed")
                    failures.push(`${action.kind} ${action.key}: ${done.reason}`);
                else if (action.kind === "file")
                    filed += 1;
                else
                    appended += 1;
            }
        }
        const dispatched = yield* step.try("dispatch-plan", { returns: DispatchSchema, retry }, Effect.gen(function* () {
            // A person can pause new starts until a set time. Nothing has to end the pause.
            const pause = yield* store.entry(`${storePrefix}paused-until`, S.String).get;
            if (Option.isSome(pause)) {
                const until = zonedTime(pause.value);
                if (Number.isNaN(until))
                    return yield* Effect.fail(new Error(`${storePrefix}paused-until is not an ISO 8601 time with a time zone: ${pause.value}`));
                if (Date.now() < until) {
                    return { selected: [], capacity: 0, blocked: [], skipped: [], pausedUntil: new Date(until).toISOString() };
                }
            }
            // A busy host starts nothing; started runs re-check inside the agent pool.
            if (limits !== null) {
                const host = (yield* io(() => checkHostAdmission(limits, probe)));
                if (!host.admitted) {
                    return { selected: [], capacity: 0, blocked: [], skipped: [`host busy: ${host.reasons.join(", ")}`] };
                }
            }
            // Snapshot ownership before reading GitHub. Keep those keys even
            // when a recovery finishes while the tracker returns stale labels.
            // Listed per status (each listing caps at 500 rows). Paused runs gave their pool place back,
            // so they block their issue but not capacity; approvals waiting on a human hold no place.
            const listActive = (target) => Effect.gen(function* () {
                const rows = new Map();
                for (const status of activeStatuses) {
                    for (const row of yield* runs({ workflow: target, status }))
                        rows.set(String(row.id), row);
                }
                return [...rows.values()];
            });
            const workerRuns = (yield* listActive(worker));
            const approvalRuns = approval === null ? [] : (yield* listActive(approval));
            const issues = yield* planningIssues();
            const links = yield* readAllLinks();
            const plan = yield* withServices(({ tracker }) => planDispatch({ issues, links, config, tracker }));
            const outsidePool = new Set(approval === null ? [] : (yield* runs({ workflow: approval, kind: "approval" })).map((r) => String(r.id)));
            if (approval !== null) {
                for (const pending of yield* runs({ workflow: approval, kind: "approval-recovery" })) {
                    outsidePool.add(String(pending.id));
                }
                for (const row of approvalRuns) {
                    if (row.status === "waiting" && row.detail?.startsWith("sleep council-backoff/"))
                        outsidePool.add(String(row.id));
                }
            }
            for (const row of workerRuns) {
                if (row.status === "waiting" && row.detail?.startsWith("sleep worker-backoff/"))
                    outsidePool.add(String(row.id));
            }
            for (const kind of ["recovery", "worker-decision"]) {
                for (const pending of yield* runs({ workflow: worker, kind }))
                    outsidePool.add(String(pending.id));
            }
            const occupied = [...workerRuns, ...approvalRuns].filter((r) => r.status !== "paused" && !outsidePool.has(String(r.id))).length;
            let capacity = Math.max(0, maxWorkers - occupied);
            const busy = new Set([...workerRuns, ...approvalRuns].map((r) => String(r.key)));
            const hasActiveRun = (issue) => [...busy].some((key) => key.startsWith(runKeys.issuePrefix(issue)));
            // A run owns its entire source group, even during a transient
            // claim gap or when another sibling becomes canonical.
            const owned = new Set();
            for (const group of plan.duplicateGroups) {
                if (group.some(hasActiveRun))
                    for (const number of group)
                        owned.add(number);
            }
            const selected = [];
            const skipped = [];
            for (const candidate of plan.candidates) {
                if (capacity <= 0 || selected.length >= (limits?.maxDispatchesPerRound ?? maxWorkers))
                    break;
                if (owned.has(candidate.number) || hasActiveRun(candidate.number))
                    continue;
                if (yield* stillOwned(candidate.number, plan.duplicateGroups, issues, skipped))
                    continue;
                if (candidate.kind === "approval") {
                    if (approval === null)
                        continue;
                    const event = yield* withServices(({ tracker }) => tracker.approvalRequestEvent(candidate.number));
                    if (event === null)
                        continue;
                    const key = runKeys.approval(candidate.number, event, run.id);
                    const handled = yield* store.entry(approvalHandledKey(candidate.number, event), ApprovalHandled).get;
                    // One decision per approval request: re-add the label to ask again.
                    if (Option.isSome(handled)) {
                        skipped.push(`#${candidate.number}: approval request ${event} already handled`);
                        continue;
                    }
                    const availability = yield* withServices(({ tracker }) => tracker.isAvailable(candidate.number, "approval", sourceEnrollment(candidate)));
                    if (!availability.available) {
                        skipped.push(`#${candidate.number}: ${availability.reason}`);
                        continue;
                    }
                    selected.push({
                        kind: "approval",
                        number: candidate.number,
                        title: candidate.title,
                        url: candidate.url,
                        key,
                        enrolledBySource: candidate.enrolledBySource,
                        event,
                    });
                }
                else {
                    const availability = yield* withServices(({ tracker }) => tracker.isAvailable(candidate.number, "worker", sourceEnrollment(candidate)));
                    if (!availability.available) {
                        skipped.push(`#${candidate.number}: ${availability.reason}`);
                        continue;
                    }
                    selected.push({
                        kind: "worker",
                        number: candidate.number,
                        title: candidate.title,
                        url: candidate.url,
                        key: runKeys.worker(candidate.number, run.id),
                        enrolledBySource: candidate.enrolledBySource,
                    });
                }
                capacity -= 1;
            }
            return { selected, capacity, blocked: [...plan.blocked], skipped };
        }));
        if (dispatched.outcome === "failed") {
            if (failedSources.length > 0 || failures.length > 0)
                yield* tags(["intake-failed"]);
            return yield* stop(`dispatch failed: ${dispatched.reason}`);
        }
        const dispatch = dispatched.value;
        const started = [];
        for (const item of dispatch.selected) {
            const target = item.kind === "approval" ? approval : worker;
            yield* step(`start/${item.kind}/${item.number}`, { returns: Started }, start(target, {
                number: item.number,
                title: item.title,
                url: item.url,
                enrolledBySource: item.enrolledBySource,
                ...(item.event === undefined ? {} : { event: item.event }),
            }, { key: item.key, subject: item.url }));
            started.push(item.number);
        }
        if (filed === 0 && appended === 0 && started.length === 0 && failedSources.length === 0 && failures.length === 0) {
            return yield* skip(dispatch.pausedUntil ? `new work paused until ${dispatch.pausedUntil}` : "no new work");
        }
        if (failedSources.length > 0 || failures.length > 0) {
            yield* tags([...(failedSources.length > 0 ? ["collector-failed"] : []), ...(failures.length > 0 ? ["intake-failed"] : [])]);
        }
        return {
            filed,
            appended,
            started,
            deferred,
            failedSources,
            failures,
            blocked: dispatch.blocked,
            skipped: dispatch.skipped,
            ...(dispatch.pausedUntil ? { pausedUntil: dispatch.pausedUntil } : {}),
        };
    }));
    // Re-plan on every claim write attempt and continuation. A sibling may
    // have gained an owner or become canonical during a pause or backoff.
    function workerCandidate(number, runId, continuing) {
        return Effect.gen(function* () {
            const issues = yield* planningIssues();
            let current = issues.find(row => row.number === number);
            if (!current) {
                current = (yield* withServices(({ tracker }) => tracker.readIssue(number)));
                issues.push(current);
            }
            if (current.state !== "open" || current.claimed !== continuing)
                return null;
            const links = yield* readAllLinks();
            const plan = yield* withServices(({ tracker }) => planDispatch({
                issues: issues.map(row => row.number === number ? { ...row, claimed: false } : row),
                links, config, tracker,
            }));
            const candidate = plan.candidates.find((row) => row.number === number);
            if (candidate?.kind !== "worker" ||
                (yield* stillOwned(number, plan.duplicateGroups, issues, [], runId)))
                return null;
            return candidate;
        });
    }
    function verifiedClaim(issue, runId, pullRequest, boundary) {
        return Effect.gen(function* () {
            const { number, url } = issue;
            if (issueFromUrl(url) !== number)
                return { event: null, reason: "issue URL mismatch" };
            const candidate = yield* workerCandidate(number, runId, true);
            if (!candidate)
                return { event: null, reason: "issue no longer eligible" };
            return yield* withServices(async ({ tracker }) => {
                const live = await tracker.isAvailable(number, "worker", {
                    ...sourceEnrollment(candidate), resume: { pullRequest },
                });
                if (!live.available)
                    return { event: null, reason: live.reason };
                return { event: await claimEvent(tracker, number, boundary), reason: "claim missing or changed" };
            });
        });
    }
    // T3 matches subjects verbatim. Legacy manual runs may use comment
    // anchors, query strings or mixed case, and have no issue-prefixed key.
    function issueFromUrl(url) {
        const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)\/?(?:[?#].*)?$/i.exec(url);
        if (!match || match[1]?.toLowerCase() !== config.repo.toLowerCase())
            return null;
        const number = Number(match[2]);
        return Number.isSafeInteger(number) ? number : null;
    }
    function ownerIssues(row) {
        const key = /^issue\/([1-9]\d*)\//.exec(row.key);
        const title = /^([^\s/]+\/[^\s/]+)#(\d+)(?:\s|$)/.exec(row.title);
        if (title && title[1]?.toLowerCase() !== config.repo.toLowerCase())
            return null;
        const url = typeof row.subject === "string" ? row.subject : row.subject?.url;
        // If a legacy title disagrees with its subject, protect both tickets
        // and their duplicate groups. Never pick one identity over the other.
        const identities = [];
        if (url) {
            const number = issueFromUrl(url);
            if (number === null)
                return null;
            identities.push(number);
        }
        if (key)
            identities.push(Number(key[1]));
        if (title)
            identities.push(Number(title[2]));
        return identities.length && identities.every(n => n > 0 && Number.isSafeInteger(n)) ? identities : null;
    }
    // Page without a status filter so a paused owner resuming between reads
    // cannot disappear. Unknown identity or incomplete history blocks launch.
    function stillOwned(number, groups, issues, skipped, ownRun) {
        return Effect.gen(function* () {
            const group = groups.find((g) => g.includes(number)) ?? [number];
            for (const target of [worker, approval]) {
                if (target === null)
                    continue;
                let before;
                for (;;) {
                    const history = yield* runs({ workflow: target, before, limit: 500 });
                    for (const row of history) {
                        if (row.id === ownRun || !activeStatuses.has(row.status))
                            continue;
                        const owners = ownerIssues(row);
                        if (owners === null) {
                            skipped.push(`#${number}: unknown active run ownership`);
                            return true;
                        }
                        if (owners.some(owner => group.includes(owner)))
                            return true;
                    }
                    if (history.length < 500)
                        break;
                    const cursor = history.at(-1)?.id;
                    if (!cursor || cursor === before) {
                        skipped.push(`#${number}: ownership history truncated`);
                        return true;
                    }
                    before = cursor;
                }
            }
            // The candidate gets a separate live isAvailable check below.
            for (const member of group) {
                if (member === number)
                    continue;
                const current = yield* withServices(({ tracker }) => tracker.readIssue(member));
                const before = issues.find((row) => row.number === member);
                if (!before || current.state !== before.state || current.closedAt !== before.closedAt ||
                    (current.state === "open" && (current.claimed || current.assignees.length > 0)))
                    return true;
            }
            return false;
        });
    }
    function readAllLinks() {
        return Effect.gen(function* () {
            const rows = (yield* store.entries(`${storePrefix}links/`, Links));
            const links = {};
            for (const row of rows)
                links[row.value.key] = row.value.issues;
            return links;
        });
    }
    return { names, intake, approval, worker };
}
