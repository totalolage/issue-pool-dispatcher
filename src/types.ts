/**
 * Config contract and shared data types. This module is loaded by T3 Code
 * workflow files under Node's type stripping: keep it erasable TypeScript
 * and never import `effect` at runtime.
 */

export interface RepositoryInfo {
  readonly id: number;
  readonly full_name: string;
  readonly owner: {
    readonly id: number;
    readonly type?: string | undefined;
  };
}

export interface CommandOptions {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly input?: string | undefined;
  /** Overrides on top of the runner's base environment; `undefined` removes a variable. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly cwd?: string | undefined;
}

/** Runs a command and resolves with its stdout, or rejects with a `PoolError`. */
export type Command = (options: CommandOptions) => Promise<string>;

export interface AppendEvidence {
  readonly marker: string;
  readonly body: string;
}

export interface Signal {
  readonly source: string;
  readonly key: string;
  readonly title: string;
  readonly evidence: string;
  readonly observedAt: string;
  readonly priority: "high" | "normal";
  readonly legacyMarkers?: ReadonlyArray<string> | undefined;
  readonly appendEvidence?: ReadonlyArray<AppendEvidence> | undefined;
}

export interface CollectorContext {
  readonly repo: RepositoryInfo;
  readonly projectRoot: string;
  readonly run: Command;
}

export interface SignalCollector {
  readonly name: string;
  readonly collect: (ctx: CollectorContext) => Promise<ReadonlyArray<Signal>>;
}

export interface WorkerBriefContext {
  readonly repo: RepositoryInfo;
  readonly issue: number;
  readonly title: string;
  readonly url: string;
  /** Suggested branch name, `<branchPrefix>/issue-<n>`. */
  readonly branch: string;
}

export interface ApprovalBriefContext {
  readonly repo: RepositoryInfo;
  readonly issue: number;
  readonly title: string;
  readonly url: string;
  readonly humanName: string;
}

/** T3 agent model selection, passed through to `agent({ model })`. */
export interface AgentModel {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined;
}

export type RuntimeMode = "full-access" | "auto" | "auto-accept-edits" | "approval-required";
export type InteractionMode = "default" | "plan";

export interface AgentSettings {
  readonly model?: AgentModel | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: InteractionMode | undefined;
  /** Time limit per agent attempt, e.g. `"6 hours"`. */
  readonly timeout?: string | undefined;
  /** Idle grace period for agents that wait across turns, e.g. `"45 minutes"`. */
  readonly quiet?: string | undefined;
}

export interface WorkflowConfig {
  /** Workflow name prefix; registers `<name>-intake`, `<name>-approval`, `<name>-worker`. */
  readonly name: string;
  /** Intake interval for `every(...)`. Default `"5 minutes"`. */
  readonly schedule?: string | undefined;
  /**
   * Workflow version. Default `poolWorkflowsVersion`, which this package raises
   * whenever the generated bodies change. Config edits (briefs, labels) need no
   * new version. Retain the original definitions for unfinished runs.
   */
  readonly version?: number | undefined;
}

export interface IntakeConfig {
  /** Issues filed per intake pass. Default 3. */
  readonly maxIssuesPerPass?: number | undefined;
  /** Label added to issues filed from signals. */
  readonly poolLabel?: string | undefined;
  readonly suppressionMarkers?: ReadonlyArray<string> | undefined;
  readonly collectors: ReadonlyArray<SignalCollector>;
}

export interface ApprovalConfig extends Omit<AgentSettings, "timeout"> {
  /** Label that requests an approval decision. Default `"approval-needed"`. */
  readonly label?: string | undefined;
  /** Label added once approved; it enrolls the issue for workers. Default `"planned"`. */
  readonly releasedLabel?: string | undefined;
  /** How briefs and questions address the approver. Default `"Maintainer"`. */
  readonly humanName?: string | undefined;
  /** How long the human approval question stays open. Default `"7 days"`. */
  readonly timeout?: string | undefined;
  /** Time limit per decide-agent attempt. Default `"4 hours"`. */
  readonly agentTimeout?: string | undefined;
  readonly brief: (ctx: ApprovalBriefContext) => string;
}

export interface WorkerConfig extends AgentSettings {
  /** Resume safely retryable work in the original thread. Default false. */
  readonly autoRecover?: boolean | undefined;
  readonly title: (ctx: WorkerBriefContext) => string;
  readonly brief: (ctx: WorkerBriefContext) => string;
}

export interface AdmissionConfig {
  /** Concurrent worker and approval-decision agents. Default 2. */
  readonly maxWorkers?: number | undefined;
  /** New worker and approval runs combined per intake pass. Defaults to all free places. */
  readonly maxDispatchesPerRound?: number | undefined;
  readonly minMemoryMiB?: number | undefined;
  readonly maxLoadPercent?: number | undefined;
  readonly minDiskMiB?: number | undefined;
  /** Path whose filesystem must keep `minDiskMiB` free. Default `~/.t3`. */
  readonly diskPath?: string | undefined;
  /** Durable sleep between admission checks. Default `"2 minutes"`. */
  readonly retryDelay?: string | undefined;
  /** Host-wide minimum gap between admitted agent launches, so memory and load reflect the last one. Default 120. */
  readonly minLaunchGapSeconds?: number | undefined;
  /** Admission checks after the first before the run stops. Default 2. */
  readonly maxRetries?: number | undefined;
}

export interface PoolConfig {
  readonly repo: string;
  readonly expectedRepoId?: number | undefined;
  readonly expectedOwnerId?: number | undefined;
  readonly expectedOwnerType?: "Organization" | "User" | undefined;
  readonly reporterId?: number | undefined;
  readonly trustedAuthors?: ReadonlyArray<number> | undefined;
  readonly labels: ReadonlyArray<string>;
  readonly priorityLabels?: ReadonlyArray<string> | undefined;
  readonly claimLabel?: string | undefined;
  readonly claimLabelColor?: string | undefined;
  readonly claimLabelDescription?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly branchPrefix?: string | undefined;
  /** `KEY=VALUE` file loaded into the environment of `gh` and collectors. */
  readonly envFile?: string | undefined;
  /** Directories prepended to `PATH`; `~/` and `%h/` expand to the home directory. */
  readonly extraPath?: ReadonlyArray<string> | undefined;
  readonly workflow: WorkflowConfig;
  readonly intake?: IntakeConfig | undefined;
  readonly approval?: ApprovalConfig | undefined;
  readonly worker: WorkerConfig;
  readonly admission?: AdmissionConfig | false | undefined;
}

export interface ResolvedLabels {
  /** Every label that enrolls an issue: `labels`, approval, released and intake labels. */
  readonly pool: ReadonlyArray<string>;
  readonly priority: ReadonlyArray<string>;
  readonly claim: string;
  readonly claimColor: string;
  readonly claimDescription: string;
  readonly approvalNeeded: string | null;
  readonly released: string | null;
  readonly intakePool: string | null;
}

export interface AdmissionLimits {
  readonly maxWorkers: number;
  readonly maxDispatchesPerRound?: number | undefined;
  readonly minMemoryMiB: number;
  readonly maxLoadPercent: number;
  readonly minDiskMiB: number;
  readonly diskPath: string | undefined;
  readonly retryDelay: string;
  readonly maxRetries: number;
  readonly minLaunchGapSeconds: number;
}

export const defaultAdmissionLimits = {
  maxWorkers: 2,
  minMemoryMiB: 8192,
  maxLoadPercent: 75,
  minDiskMiB: 30720,
  diskPath: undefined,
  retryDelay: "2 minutes",
  maxRetries: 2,
  minLaunchGapSeconds: 120,
} as const satisfies AdmissionLimits;

export const defaultSuppressionMarkers = [
  "<!-- issue-pool:triage-non-actionable -->",
  "<!-- posthog-agent:triage-non-actionable -->",
] as const;

export function definePool<const Config extends PoolConfig>(config: Config): Config {
  return config;
}

export function resolveLabels(config: PoolConfig): ResolvedLabels {
  const approvalNeeded = config.approval ? (config.approval.label ?? "approval-needed") : null;
  const released = config.approval ? (config.approval.releasedLabel ?? "planned") : null;
  const intakePool = config.intake?.poolLabel ?? null;

  const poolSet = new Set<string>(config.labels);
  if (approvalNeeded !== null) poolSet.add(approvalNeeded);
  if (released !== null) poolSet.add(released);
  if (intakePool !== null) poolSet.add(intakePool);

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
export function resolveAdmissionLimits(config: PoolConfig): AdmissionLimits | null {
  const admission = config.admission;
  if (admission === false) return null;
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
export function resolveMaxWorkers(config: PoolConfig): number {
  return (config.admission === false ? undefined : config.admission?.maxWorkers) ??
    defaultAdmissionLimits.maxWorkers;
}

export function workerBranchName(prefix: string, issue: number): string {
  return `${prefix}/issue-${issue}`;
}

/** Default workflow version; raised by this package whenever the generated bodies change. */
export const poolWorkflowsVersion = 6;

/** Agent defaults: workers and decide agents wait across turns (PR checks, Council) before submitting. */
export const defaultAgentTiming = {
  workerTimeout: "24 hours",
  decideTimeout: "4 hours",
  quiet: "45 minutes",
} as const;
