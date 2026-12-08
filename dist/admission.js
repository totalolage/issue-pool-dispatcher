import { readFile, statfs } from "node:fs/promises";
import { availableParallelism, homedir, loadavg } from "node:os";
import { join } from "node:path";
import { expandHome } from "./command.js";
import { PoolError } from "./errors.js";
const memAvailable = /^MemAvailable:\s+(\d+)\s+kB$/m;
/** `MemAvailable` from `/proc/meminfo`, in MiB. */
export async function readAvailableMemoryMiB(meminfoPath = "/proc/meminfo") {
    let text;
    try {
        text = await readFile(meminfoPath, "utf8");
    }
    catch {
        throw new PoolError(`Unable to read ${meminfoPath}`);
    }
    const match = memAvailable.exec(text);
    if (match === null)
        throw new PoolError(`${meminfoPath} has no MemAvailable line`);
    return Math.floor(Number(match[1]) / 1024);
}
/** One-minute load average as a percentage of available CPUs. */
export function readLoadPercent() {
    return (100 * (loadavg()[0] ?? 0)) / Math.max(1, availableParallelism());
}
/** Space available to unprivileged users on `path`'s filesystem, in MiB. */
export async function readAvailableDiskMiB(path) {
    try {
        const stats = await statfs(path);
        return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
    }
    catch {
        throw new PoolError(`Unable to read free disk space for ${path}`);
    }
}
export const nodeHostProbe = {
    memoryMiB: () => readAvailableMemoryMiB(),
    loadPercent: async () => readLoadPercent(),
    diskMiB: (path) => readAvailableDiskMiB(path),
};
/** Default disk to guard: T3's home (`T3CODE_HOME` or `~/.t3`), where worktrees live. */
export function defaultDiskPath(env = process.env) {
    const t3Home = env["T3CODE_HOME"];
    return t3Home !== undefined && t3Home !== "" ? expandHome(t3Home) : join(homedir(), ".t3");
}
/** Pure decision over measurements. */
export function decideAdmission(limits, measured) {
    const reasons = [];
    if (measured.memoryMiB < limits.minMemoryMiB) {
        reasons.push(`memory ${measured.memoryMiB} MiB < ${limits.minMemoryMiB} MiB`);
    }
    if (measured.loadPercent >= limits.maxLoadPercent) {
        reasons.push(`load ${measured.loadPercent.toFixed(1)}% >= ${limits.maxLoadPercent}%`);
    }
    if (measured.diskMiB < limits.minDiskMiB) {
        reasons.push(`disk ${measured.diskMiB} MiB < ${limits.minDiskMiB} MiB`);
    }
    return {
        admitted: reasons.length === 0,
        reasons,
        memoryMiB: measured.memoryMiB,
        loadPercent: Math.round(measured.loadPercent * 10) / 10,
        diskMiB: measured.diskMiB,
    };
}
/**
 * Measures the host and decides whether one more agent may start:
 * `/proc/meminfo` MemAvailable, 1-minute load per CPU, and `statfs` free
 * space on `limits.diskPath` (default T3 home). Concurrency is bounded
 * separately by the workflow pool.
 */
export async function checkHostAdmission(limits, probe = nodeHostProbe) {
    const diskPath = limits.diskPath === undefined ? defaultDiskPath() : expandHome(limits.diskPath);
    const [memoryMiB, loadPercent, diskMiB] = await Promise.all([
        probe.memoryMiB(),
        probe.loadPercent(),
        probe.diskMiB(diskPath),
    ]);
    return decideAdmission(limits, { memoryMiB, loadPercent, diskMiB });
}
