import type * as Effect from "effect/Effect";
import type { PoolError } from "./errors";

export interface RepositoryInfo {
  readonly id: number;
  readonly full_name: string;
  readonly owner: {
    readonly id: number;
    readonly type?: string;
  };
}

export interface CommandOptions {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly input?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number | undefined;
}

export type Command = (options: CommandOptions) => Effect.Effect<string, PoolError>;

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
  readonly legacyMarkers?: ReadonlyArray<string>;
  readonly appendEvidence?: ReadonlyArray<AppendEvidence>;
}

export interface CollectorContext {
  readonly repo: RepositoryInfo;
  readonly projectRoot: string;
  readonly run: Command;
}

export interface SignalCollector {
  readonly name: string;
  readonly collect: (ctx: CollectorContext) => Effect.Effect<ReadonlyArray<Signal>, PoolError>;
}

export interface ApprovalTokens {
  readonly councilConsensus: string;
  readonly humanApproval: string;
  readonly humanApproved: string;
}

export interface WorkerBriefContext {
  readonly repo: RepositoryInfo;
  readonly issue: number;
  readonly branch: string;
}

export interface ApprovalBriefContext {
  readonly repo: RepositoryInfo;
  readonly issue: number;
  readonly eventId: number;
  readonly branch: string;
  readonly tokens: ApprovalTokens;
  readonly humanName: string;
}

export interface OrphanNoticeContext {
  readonly repo: RepositoryInfo;
  readonly issue: number;
  readonly slot: number;
  readonly humanName: string;
}

export interface IntakeConfig {
  readonly maxIssuesPerPass?: number;
  readonly poolLabel?: string;
  readonly suppressionMarkers?: ReadonlyArray<string>;
  readonly collectors: ReadonlyArray<SignalCollector>;
}

export interface ApprovalConfig {
  readonly label?: string;
  readonly parkedLabel?: string;
  readonly releasedLabel?: string;
  readonly maxRetries?: number;
  readonly minCouncilMembers?: number;
  readonly humanName?: string;
  /**
   * GitHub user IDs whose manual removal of the approval label in the GitHub UI
   * counts as an authoritative approval override. Each ID must belong to a human
   * account that is distinct from the dispatcher's authenticated GitHub actor
   * (for example a dedicated GitHub App bot). A pass fails closed when the
   * dispatcher's own actor ID appears here, because then a label removal by the
   * dispatcher could not be told apart from one by the human.
   */
  readonly trustedHumanActorIds?: ReadonlyArray<number>;
  readonly brief: (ctx: ApprovalBriefContext) => string;
}

export interface WorkerConfig {
  readonly title: (ctx: { readonly repo: RepositoryInfo; readonly issue: number }) => string;
  readonly brief: (ctx: WorkerBriefContext) => string;
  readonly orphanNotice?: (ctx: OrphanNoticeContext) => string;
  readonly orphanGraceMs?: number;
}

export interface AdmissionLimits {
  readonly maxWorkers: number;
  readonly minMemoryMiB: number;
  readonly maxLoadPercent: number;
  readonly minDiskMiB: number;
  readonly reservationMemoryMiB?: number | undefined;
  readonly reservationLoadPercent?: number | undefined;
  readonly reservationTtlSeconds?: number | undefined;
  readonly reservationPath?: string | undefined;
}

export interface AdmissionConfig {
  readonly maxWorkers?: number | undefined;
  readonly minMemoryMiB?: number | undefined;
  readonly maxLoadPercent?: number | undefined;
  readonly minDiskMiB?: number | undefined;
  readonly reservationMemoryMiB?: number | undefined;
  readonly reservationLoadPercent?: number | undefined;
  readonly reservationTtlSeconds?: number | undefined;
  readonly reservationPath?: string | undefined;
}

export interface SystemdConfig {
  readonly serviceName: string;
  readonly description?: string;
  readonly onCalendar?: string;
  readonly timeoutStartSec?: string;
  readonly configPath?: string;
  readonly extraPath?: ReadonlyArray<string>;
  /**
   * Absolute path of a systemd `EnvironmentFile=` holding GitHub App credentials
   * (or `GH_TOKEN`). Keep the file mode 0600. Secrets never belong in the pool
   * config itself.
   */
  readonly environmentFile?: string;
}

export interface PoolConfig {
  readonly repo: string;
  readonly expectedRepoId?: number;
  readonly expectedOwnerId?: number;
  readonly expectedOwnerType?: "Organization" | "User";
  readonly reporterId?: number;
  readonly trustedAuthors?: ReadonlyArray<number>;
  readonly labels: ReadonlyArray<string>;
  readonly priorityLabels?: ReadonlyArray<string>;
  readonly claimLabel?: string;
  readonly claimLabelColor?: string;
  readonly claimLabelDescription?: string;
  readonly baseBranch?: string;
  readonly branchPrefix?: string;
  readonly intake?: IntakeConfig;
  readonly approval?: ApprovalConfig;
  readonly worker: WorkerConfig;
  readonly admission?: AdmissionConfig | false;
  readonly systemd?: SystemdConfig;
}

export interface ResolvedLabels {
  readonly pool: ReadonlyArray<string>;
  readonly priority: ReadonlyArray<string>;
  readonly claim: string;
  readonly claimColor: string;
  readonly claimDescription: string;
  readonly approvalNeeded: string | null;
  readonly awaitingApproval: string | null;
  readonly released: string | null;
  readonly intakePool: string | null;
}

export interface TrackedIssue {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly createdAt: string;
  readonly closedAt: string | null;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
  readonly assignees: ReadonlyArray<string>;
  readonly claimed: boolean;
  readonly priority: boolean;
  readonly approval: boolean;
  readonly parked: boolean;
  readonly enrolledByLabel: boolean;
  readonly blockedBy: number;
}

export interface OrphanedLaunch {
  readonly issue: number;
  readonly slot: number;
  capacityReclaimed: boolean;
  readonly branchExists: boolean;
}

export interface PassFailure {
  readonly issue: number;
  readonly operation: "assignment" | "intake";
  readonly reason: string;
}

export interface ManualApprovalOverride {
  readonly issue: number;
  readonly event: number;
  readonly removalEvent: number;
  readonly actorId: number;
  /** False in a dry run, where the override is only planned. */
  readonly applied: boolean;
}

export interface PassResult {
  readonly failedSources: string[];
  readonly signalCount: number;
  readonly filed: number[];
  readonly plannedIntake: string[];
  readonly pendingIntake: string[];
  readonly duplicateGroups: number[][];
  readonly blockedIssues: number[];
  readonly orphanedLaunches: OrphanedLaunch[];
  readonly plannedAssignments: number[];
  readonly started: number[];
  readonly adopted: number[];
  readonly manualOverrides: ManualApprovalOverride[];
  readonly failures: PassFailure[];
}

export function definePool(config: PoolConfig): PoolConfig {
  return config;
}

export const defaultAdmissionLimits = {
  maxWorkers: 2,
  minMemoryMiB: 8192,
  maxLoadPercent: 75,
  minDiskMiB: 30720,
  reservationMemoryMiB: 2048,
  reservationLoadPercent: 15,
  reservationTtlSeconds: 300,
} satisfies AdmissionLimits;

export function resolveLabels(config: PoolConfig): ResolvedLabels {
  const approvalNeeded = config.approval ? (config.approval.label ?? "approval-needed") : null;
  const awaitingApproval = config.approval
    ? (config.approval.parkedLabel ?? "awaiting-approval")
    : null;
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
    awaitingApproval,
    released,
    intakePool,
  };
}

export function resolveAdmissionLimits(
  config: PoolConfig,
  overrides?: AdmissionConfig,
): AdmissionLimits | null {
  const admission = config.admission;
  if (admission === false) return null;
  return {
    maxWorkers: overrides?.maxWorkers ?? admission?.maxWorkers ?? defaultAdmissionLimits.maxWorkers,
    minMemoryMiB: overrides?.minMemoryMiB ?? admission?.minMemoryMiB ?? defaultAdmissionLimits.minMemoryMiB,
    maxLoadPercent: overrides?.maxLoadPercent ?? admission?.maxLoadPercent ?? defaultAdmissionLimits.maxLoadPercent,
    minDiskMiB: overrides?.minDiskMiB ?? admission?.minDiskMiB ?? defaultAdmissionLimits.minDiskMiB,
    reservationMemoryMiB:
      overrides?.reservationMemoryMiB ?? admission?.reservationMemoryMiB ?? defaultAdmissionLimits.reservationMemoryMiB,
    reservationLoadPercent:
      overrides?.reservationLoadPercent ?? admission?.reservationLoadPercent ?? defaultAdmissionLimits.reservationLoadPercent,
    reservationTtlSeconds:
      overrides?.reservationTtlSeconds ?? admission?.reservationTtlSeconds ?? defaultAdmissionLimits.reservationTtlSeconds,
    reservationPath: overrides?.reservationPath ?? admission?.reservationPath,
  };
}
