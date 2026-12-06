import { dlopen, FFIType } from "bun:ffi";
import { closeSync, fchmodSync, openSync } from "node:fs";
import * as Effect from "effect/Effect";
import { PoolError } from "./errors";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

let flockFn: ((fd: number, operation: number) => number) | null | undefined;

function loadFlock(): ((fd: number, operation: number) => number) | null {
  if (flockFn !== undefined) return flockFn;
  try {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const lib = dlopen(libName, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    flockFn = lib.symbols.flock;
  } catch {
    flockFn = null;
  }
  return flockFn;
}

export function hasStateLock(lockPath: string): boolean {
  const flock = loadFlock();
  if (flock === null) {
    throw PoolError.make({ message: "Advisory file locking (flock) is unavailable" });
  }
  let fd: number;
  try {
    fd = openSync(lockPath, "r+");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  try {
    return flock(fd, LOCK_EX | LOCK_NB) !== 0;
  } finally {
    closeSync(fd);
  }
}

export const acquireStateLock = (lockPath: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const fd = openSync(lockPath, "a+", 0o600);
        const flock = loadFlock();
        if (flock === null) {
          closeSync(fd);
          throw PoolError.make({ message: "Advisory file locking (flock) is unavailable" });
        }
        const result = flock(fd, LOCK_EX | LOCK_NB);
        if (result !== 0) {
          closeSync(fd);
          throw PoolError.make({
            message: `Another issue-pool process holds the lock at ${lockPath}`,
          });
        }
        try {
          fchmodSync(fd, 0o600);
          return fd;
        } catch (error) {
          closeSync(fd);
          throw error;
        }
      },
      catch: (error) =>
        error instanceof PoolError
          ? error
          : PoolError.make({ message: `Unable to acquire state lock at ${lockPath}` }),
    }),
    (fd) =>
      Effect.sync(() => {
        try {
          loadFlock()?.(fd, LOCK_UN);
        } finally {
          closeSync(fd);
        }
      }),
  );
