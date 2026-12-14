/**
 * Config contract and shared data types. This module is loaded by T3 Code
 * workflow files under Node's type stripping: keep it erasable TypeScript
 * and never import `effect` at runtime.
 */
export const defaultAdmissionLimits = {
    maxWorkers: 2,
    minMemoryMiB: 8192,
    maxLoadPercent: 75,
    minDiskMiB: 30720,
    diskPath: undefined,
    retryDelay: "2 minutes",
    maxRetries: 2,
    minLaunchGapSeconds: 120,
};
export const defaultSuppressionMarkers = [
    "<!-- issue-pool:triage-non-actionable -->",
    "<!-- posthog-agent:triage-non-actionable -->",
];
export function definePool(config) {
    return config;
}
export function resolveLabels(config) {
    const approvalNeeded = config.approval ? (config.approval.label ?? "approval-needed") : null;
    const released = config.approval ? (config.approval.releasedLabel ?? "planned") : null;
    const intakePool = config.intake?.poolLabel ?? null;
    const poolSet = new Set(config.labels);
    if (approvalNeeded !== null)
        poolSet.add(approvalNeeded);
    if (released !== null)
        poolSet.add(released);
    if (intakePool !== null)
        poolSet.add(intakePool);
    return {
        pool: [...poolSet],
        priority: [...(config.priorityLabels ?? [])],
        claim: config.claimLabel ?? "pool:claimed",
        claimColor: config.claimLabelColor ?? "5319e7",
        claimDescription: config.claimLabelDescription ?? "Issue picked up by the autonomous issue pool",
        approvalNeeded,
        released,
        intakePool,
    };
}
/** Admission limits, or `null` when `admission: false` turns the host guard off. */
export function resolveAdmissionLimits(config) {
    const admission = config.admission;
    if (admission === false)
        return null;
    return {
        maxWorkers: admission?.maxWorkers ?? defaultAdmissionLimits.maxWorkers,
        maxDispatchesPerRound: admission?.maxDispatchesPerRound,
        minMemoryMiB: admission?.minMemoryMiB ?? defaultAdmissionLimits.minMemoryMiB,
        maxLoadPercent: admission?.maxLoadPercent ?? defaultAdmissionLimits.maxLoadPercent,
        minDiskMiB: admission?.minDiskMiB ?? defaultAdmissionLimits.minDiskMiB,
        diskPath: admission?.diskPath,
        retryDelay: admission?.retryDelay ?? defaultAdmissionLimits.retryDelay,
        maxRetries: admission?.maxRetries ?? defaultAdmissionLimits.maxRetries,
        minLaunchGapSeconds: admission?.minLaunchGapSeconds ?? defaultAdmissionLimits.minLaunchGapSeconds,
    };
}
/** Concurrent agents allowed; applies even with `admission: false`. */
export function resolveMaxWorkers(config) {
    return (config.admission === false ? undefined : config.admission?.maxWorkers) ??
        defaultAdmissionLimits.maxWorkers;
}
export function workerBranchName(prefix, issue) {
    return `${prefix}/issue-${issue}`;
}
/** Default workflow version; raised by this package whenever the generated bodies change. */
export const poolWorkflowsVersion = 6;
/** Agent defaults: workers and decide agents wait across turns (PR checks, Council) before submitting. */
export const defaultAgentTiming = {
    workerTimeout: "24 hours",
    decideTimeout: "4 hours",
    quiet: "45 minutes",
};
