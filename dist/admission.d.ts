import type { AdmissionLimits } from "./types.ts";
export interface HostMeasurements {
    readonly memoryMiB: number;
    readonly loadPercent: number;
    readonly diskMiB: number;
}
export interface AdmissionDecision extends HostMeasurements {
    readonly admitted: boolean;
    /** Each limit the host failed, e.g. `memory 4096 MiB < 8192 MiB`. Empty when admitted. */
    readonly reasons: ReadonlyArray<string>;
}
/** Host readings; injectable for tests. */
export interface HostProbe {
    readonly memoryMiB: () => Promise<number>;
    readonly loadPercent: () => Promise<number>;
    readonly diskMiB: (path: string) => Promise<number>;
}
/** `MemAvailable` from `/proc/meminfo`, in MiB. */
export declare function readAvailableMemoryMiB(meminfoPath?: string): Promise<number>;
/** One-minute load average as a percentage of available CPUs. */
export declare function readLoadPercent(): number;
/** Space available to unprivileged users on `path`'s filesystem, in MiB. */
export declare function readAvailableDiskMiB(path: string): Promise<number>;
export declare const nodeHostProbe: HostProbe;
/** Default disk to guard: T3's home (`T3CODE_HOME` or `~/.t3`), where worktrees live. */
export declare function defaultDiskPath(env?: Readonly<Record<string, string | undefined>>): string;
/** Pure decision over measurements. */
export declare function decideAdmission(limits: Pick<AdmissionLimits, "minMemoryMiB" | "maxLoadPercent" | "minDiskMiB">, measured: HostMeasurements): AdmissionDecision;
/**
 * Measures the host and decides whether one more agent may start:
 * `/proc/meminfo` MemAvailable, 1-minute load per CPU, and `statfs` free
 * space on `limits.diskPath` (default T3 home). Concurrency is bounded
 * separately by the workflow pool.
 */
export declare function checkHostAdmission(limits: Pick<AdmissionLimits, "minMemoryMiB" | "maxLoadPercent" | "minDiskMiB" | "diskPath">, probe?: HostProbe): Promise<AdmissionDecision>;
