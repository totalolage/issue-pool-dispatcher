import { availableParallelism, loadavg } from "node:os";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { PoolError } from "./errors";
import type { AdmissionControlShape } from "./services";
import type { AdmissionLimits, Command } from "./types";

const positiveInteger = /^[1-9][0-9]*$/;
const availableMemory = /^MemAvailable:\s+(\d+) kB$/m;
const freeDisk = /^\S+\s+\d+\s+\d+\s+(\d+)\s+\d+%\s/m;
const encodeLog = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const readThreshold = Effect.fn("IssuePool.readThreshold")(function* (
  flag: string,
  value: string,
) {
  const number = Number(value);
  if (!(positiveInteger.test(value) && Number.isSafeInteger(number))) {
    return yield* PoolError.make({ message: `--${flag} must be a positive integer` });
  }
  return number;
});

const measureHost = Effect.fn("IssuePool.measureHost")(function* (
  worktrees: string,
  run: Command,
  fs: FileSystem.FileSystem,
) {
  const meminfo = yield* fs.readFileString("/proc/meminfo");
  const memoryMiB = Number(availableMemory.exec(meminfo)?.[1]) / 1024;
  if (!Number.isFinite(memoryMiB)) {
    return yield* PoolError.make({ message: "Missing MemAvailable in /proc/meminfo" });
  }
  const disk = yield* run({ executable: "df", args: ["-Pk", "--", worktrees] });
  const diskMiB = Number(freeDisk.exec(disk)?.[1]) / 1024;
  if (!Number.isFinite(diskMiB)) {
    return yield* PoolError.make({ message: "Missing available space on the T3 worktree volume" });
  }
  return {
    memoryMiB,
    diskMiB,
    loadPercent: (100 * (loadavg()[0] ?? Number.POSITIVE_INFINITY)) / availableParallelism(),
  };
});

export function createAdmissionControl({
  worktrees,
  limits,
  existingWorkers,
  run,
  fs,
  log = (line) => {
    process.stderr.write(`${line}\n`);
  },
}: {
  readonly worktrees: string;
  readonly limits: AdmissionLimits;
  readonly existingWorkers: Effect.Effect<ReadonlyArray<{ readonly id: string }>, PoolError>;
  readonly run: Command;
  readonly fs: FileSystem.FileSystem;
  readonly log?: (line: string) => void;
}): AdmissionControlShape {
  return {
    admit: Effect.fn("IssuePool.admission")(function* (
      issue: number,
      attempts: number,
      startedThreads: ReadonlySet<string>,
    ) {
      const workers = yield* existingWorkers;
      const active = Arr.filter(workers, ({ id }) => !startedThreads.has(id)).length + attempts;
      const host = yield* measureHost(worktrees, run, fs).pipe(
        Effect.mapError(() => PoolError.make({ message: "Unable to measure host resources" })),
      );
      const checks = [
        { reason: "worker limit", crossed: active >= limits.maxWorkers },
        { reason: "memory", crossed: host.memoryMiB < limits.minMemoryMiB },
        { reason: "load", crossed: host.loadPercent >= limits.maxLoadPercent },
        { reason: "disk", crossed: host.diskMiB < limits.minDiskMiB },
      ];
      const blocked = Arr.map(
        Arr.filter(checks, ({ crossed }) => crossed),
        ({ reason }) => reason,
      );
      const encoded = yield* encodeLog({ issue, active, host, limits, blocked }).pipe(
        Effect.mapError(() => PoolError.make({ message: "Unable to encode admission decision" })),
      );
      log(`issue-pool admission ${encoded}`);
      return blocked.length === 0;
    }),
  };
}

export const alwaysAdmit: AdmissionControlShape = {
  admit: () => Effect.succeed(true),
};
