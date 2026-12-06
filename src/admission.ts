import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, rmSync } from "node:fs";
import { availableParallelism, homedir, loadavg } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { defaultCommandTimeoutMs } from "./command";
import { PoolError } from "./errors";
import { acquireStateLock, hasStateLock } from "./lock";
import type { AdmissionControlShape, LaunchContext, LaunchReservation } from "./services";
import { defaultAdmissionLimits, type AdmissionLimits, type Command } from "./types";

// Budget one command to claim and one to launch.
const pendingLeaseMs = 2 * defaultCommandTimeoutMs;

const positiveInteger = /^[1-9][0-9]*$/;
const availableMemory = /^MemAvailable:\s+(\d+) kB$/m;
const freeDisk = /^\S+\s+\d+\s+\d+\s+(\d+)\s+\d+%\s/m;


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

interface HostProbes {
  readonly loadavg: () => readonly number[];
  readonly availableParallelism: () => number;
  readonly now: () => number;
}

const systemProbes: HostProbes = { loadavg, availableParallelism, now: Date.now };

const measureHost = Effect.fn("IssuePool.measureHost")(function* (
  worktrees: string,
  run: Command,
  fs: FileSystem.FileSystem,
  probes: HostProbes,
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
  const loadPercent = (100 * (probes.loadavg()[0] ?? Number.POSITIVE_INFINITY)) /
    probes.availableParallelism();
  if (!Number.isFinite(loadPercent) || loadPercent < 0) {
    return yield* PoolError.make({ message: "Invalid host load" });
  }
  return {
    memoryMiB,
    diskMiB,
    loadPercent,
  };
});

interface ReservationRow {
  id: string;
  pool: string;
  assignmentState: string | null;
  slot: number | null;
  memoryMiB: number;
  loadPercent: number;
  threadId: string | null;
}

function withLedger<A>(path: string, operation: (db: Database) => A): Effect.Effect<A, PoolError> {
  return Effect.try({
    try: () => {
      closeSync(openSync(path, "a", 0o600));
      const db = new Database(path, { strict: true });
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.exec(`
          CREATE TABLE IF NOT EXISTS launch_reservation (
            id TEXT PRIMARY KEY NOT NULL,
            pool TEXT NOT NULL,
            assignmentState TEXT,
            slot INTEGER,
            memoryMiB INTEGER NOT NULL,
            loadPercent INTEGER NOT NULL,
            expiresAt INTEGER NOT NULL,
            threadId TEXT,
            confirmed INTEGER NOT NULL DEFAULT 0,
            observed INTEGER NOT NULL DEFAULT 0
          ) STRICT
        `);
        return db.transaction(() => operation(db)).immediate();
      } finally {
        db.close();
      }
    },
    catch: () => PoolError.make({ message: `Unable to update launch reservations at ${path}` }),
  });
}

export function createAdmissionControl({
  worktrees,
  pool = worktrees,
  assignmentState = null,
  limits,
  existingWorkers,
  run,
  fs,
  probes = systemProbes,
  log = (line) => {
    process.stderr.write(`${line}\n`);
  },
}: {
  readonly worktrees: string;
  readonly pool?: string;
  readonly assignmentState?: string | null;
  readonly limits: AdmissionLimits;
  readonly existingWorkers: Effect.Effect<ReadonlyArray<{ readonly id: string }>, PoolError>;
  readonly run: Command;
  readonly fs: FileSystem.FileSystem;
  readonly probes?: HostProbes;
  readonly log?: (line: string) => void;
}): AdmissionControlShape {
  const path = limits.reservationPath ?? join(homedir(), ".local", "state", "issue-pool-dispatcher", "launches.sqlite");
  const memoryMiB = limits.reservationMemoryMiB ?? defaultAdmissionLimits.reservationMemoryMiB;
  const loadPercent = limits.reservationLoadPercent ?? defaultAdmissionLimits.reservationLoadPercent;
  const ttlMs = (limits.reservationTtlSeconds ?? defaultAdmissionLimits.reservationTtlSeconds) * 1000;
  const dispatchLockPath = (id: string) => join(dirname(path), `.issue-pool-dispatch-${id}.lock`);
  const prepareLedger = Effect.gen(function* () {
    if (!isAbsolute(path)) {
      return yield* PoolError.make({ message: "The launch reservation path must be absolute" });
    }
    yield* fs.makeDirectory(dirname(path), { recursive: true, mode: 0o700 }).pipe(
      Effect.mapError(() => PoolError.make({ message: `Unable to create the launch reservation directory for ${path}` })),
    );
  });

  return {
    bindRecovered: (slot, threadId) =>
      assignmentState === null ? Effect.void : prepareLedger.pipe(
        Effect.andThen(withLedger(path, (db) => {
          db.run(`
            UPDATE launch_reservation SET threadId = ?, confirmed = 1
            WHERE pool = ? AND assignmentState = ? AND slot = ? AND (threadId IS NULL OR threadId = ?)
              AND expiresAt > ?
          `, [threadId, pool, assignmentState, slot, threadId, probes.now()]);
        })),
      ),
    admit: Effect.fn("IssuePool.admission")(function* (
      issue: number,
      attempts: number,
      startedThreads: ReadonlySet<string>,
      launch?: LaunchContext,
    ) {
      if (![memoryMiB, loadPercent, ttlMs].every(
        (value) => Number.isSafeInteger(value) && value > 0,
      )) {
        return yield* PoolError.make({ message: "Launch reservation estimates and TTL must be positive integers" });
      }
      yield* prepareLedger;
      // Only observations recorded before this worker snapshot can explain a missing thread.
      const confirmedSnapshot = yield* withLedger(path, (db) =>
        new Map(db.query<{ id: string; observed: number }, [string]>(
          "SELECT id, observed FROM launch_reservation WHERE pool = ? AND confirmed = 1",
        ).all(pool).map(({ id, observed }) => [id, observed])),
      );
      const workers = new Set((yield* existingWorkers).map(({ id }) => id));
      const host = yield* measureHost(worktrees, run, fs, probes).pipe(
        Effect.mapError(() => PoolError.make({ message: "Unable to measure host resources" })),
      );
      const id = randomUUID();
      const identity = [id, pool, assignmentState, launch?.slot ?? null, memoryMiB, loadPercent] as const;
      const decision = yield* withLedger(path, (db) => {
        const now = probes.now();
        const expired = db.query<{ id: string }, [number]>(
          "SELECT id FROM launch_reservation WHERE expiresAt <= ?",
        ).all(now);
        for (const { id } of expired) {
          const lockPath = dispatchLockPath(id);
          if (hasStateLock(lockPath)) continue;
          db.run("DELETE FROM launch_reservation WHERE id = ?", [id]);
          rmSync(lockPath, { force: true });
        }
        const reservations = db.query<ReservationRow, []>("SELECT * FROM launch_reservation").all();
        const effective = { ...host };
        const projected = new Set(workers);
        for (const threadId of startedThreads) projected.delete(threadId);
        const unprojected = new Set<string>();
        for (const reservation of reservations) {
          effective.memoryMiB -= reservation.memoryMiB;
          effective.loadPercent += reservation.loadPercent;
          if (reservation.pool !== pool) continue;
          const localSlot = assignmentState !== null && reservation.assignmentState === assignmentState
            ? reservation.slot
            : null;
          let { threadId } = reservation;
          if (threadId === null && localSlot !== null) {
            threadId = launch?.recordedThread?.(localSlot) || null;
            if (threadId !== null) {
              db.run("UPDATE launch_reservation SET threadId = ? WHERE id = ?", [threadId, reservation.id]);
            }
          }
          const countedByAssignment = localSlot !== null && launch?.unconfirmedSlots?.has(localSlot);
          if (threadId !== null && workers.has(threadId) && confirmedSnapshot.get(reservation.id) === 0) {
            db.run("UPDATE launch_reservation SET observed = 1 WHERE id = ?", [reservation.id]);
          }
          if (countedByAssignment) {
            if (threadId !== null) projected.delete(threadId);
          } else if (threadId === null) {
            unprojected.add(reservation.id);
          } else if (confirmedSnapshot.get(reservation.id) !== 1 && !workers.has(threadId) && !startedThreads.has(threadId)) {
            unprojected.add(threadId);
          }
        }
        effective.memoryMiB = Math.max(0, effective.memoryMiB);
        const active = projected.size + attempts + unprojected.size;
        const blocked = [
          { reason: "worker limit", crossed: active >= limits.maxWorkers },
          { reason: "memory", crossed: effective.memoryMiB < limits.minMemoryMiB },
          { reason: "load", crossed: effective.loadPercent >= limits.maxLoadPercent },
          { reason: "disk", crossed: effective.diskMiB < limits.minDiskMiB },
        ].filter(({ crossed }) => crossed).map(({ reason }) => reason);
        if (blocked.length === 0) {
          db.run(`
            INSERT INTO launch_reservation (id, pool, assignmentState, slot, memoryMiB, loadPercent, expiresAt)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `, [...identity, now + Math.max(ttlMs, pendingLeaseMs)]);
        }
        return { issue, active, host, effective, limits, reservations: reservations.length, blocked };
      });
      log(`issue-pool admission ${JSON.stringify(decision)}`);
      if (decision.blocked.length > 0) return false;

      return {
        prepareDispatch: Effect.gen(function* () {
          const lockPath = dispatchLockPath(id);
          // Keep the reservation live through runner setup, execution, and confirmation.
          yield* acquireStateLock(lockPath);
          yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(lockPath, { force: true })));
          const ready = yield* withLedger(path, (db) => {
            const now = probes.now();
            return db.run(`
              UPDATE launch_reservation SET expiresAt = max(expiresAt, ?)
              WHERE id = ? AND confirmed = 0 AND expiresAt > ?
            `, [now + defaultCommandTimeoutMs, id, now]).changes > 0;
          });
          if (!ready) log(`issue-pool reservation expired before dispatch for issue ${issue}`);
          return ready;
        }),
        confirm: (threadId) => withLedger(path, (db) => {
          db.run(`
            INSERT INTO launch_reservation (
              id, pool, assignmentState, slot, memoryMiB, loadPercent, expiresAt, threadId, confirmed
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
            ON CONFLICT(id) DO UPDATE SET expiresAt = excluded.expiresAt,
              threadId = excluded.threadId, confirmed = excluded.confirmed
          `, [...identity, probes.now() + ttlMs, threadId]);
        }),
        retain: (threadId) => withLedger(path, (db) => {
          db.run(`
            UPDATE launch_reservation SET expiresAt = max(expiresAt, ?), threadId = coalesce(threadId, ?)
            WHERE id = ?
          `, [probes.now() + ttlMs, threadId ?? null, id]);
        }),
        release: withLedger(path, (db) => {
          db.run("DELETE FROM launch_reservation WHERE id = ? AND confirmed = 0", [id]);
        }),
      } satisfies LaunchReservation;
    }),
  };
}

export const alwaysAdmit: AdmissionControlShape = {
  admit: () => Effect.succeed(true),
};
