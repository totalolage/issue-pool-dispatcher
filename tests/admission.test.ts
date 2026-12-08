import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkHostAdmission,
  decideAdmission,
  defaultDiskPath,
  readAvailableDiskMiB,
  readAvailableMemoryMiB,
  readLoadPercent,
} from "../src/admission.ts";
import { definePool, resolveAdmissionLimits, resolveMaxWorkers } from "../src/types.ts";

const limits = { minMemoryMiB: 8192, maxLoadPercent: 75, minDiskMiB: 30720 };

describe("decideAdmission", () => {
  test("admits a roomy host", () => {
    expect(decideAdmission(limits, { memoryMiB: 9000, loadPercent: 74.94, diskMiB: 40000 })).toEqual({
      admitted: true,
      reasons: [],
      memoryMiB: 9000,
      loadPercent: 74.9,
      diskMiB: 40000,
    });
  });

  test("names every failed limit, with load at the limit refused", () => {
    const decision = decideAdmission(limits, { memoryMiB: 8191, loadPercent: 75, diskMiB: 30719 });
    expect(decision.admitted).toBe(false);
    expect(decision.reasons).toEqual([
      "memory 8191 MiB < 8192 MiB",
      "load 75.0% >= 75%",
      "disk 30719 MiB < 30720 MiB",
    ]);
  });
});

describe("host readings", () => {
  test("reads MemAvailable in MiB and fails closed without it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "meminfo-"));
    const path = join(dir, "meminfo");
    await writeFile(path, "MemTotal:       32000000 kB\nMemAvailable:   16777216 kB\n");
    expect(await readAvailableMemoryMiB(path)).toBe(16384);
    await writeFile(path, "MemTotal: 1 kB\n");
    await expect(readAvailableMemoryMiB(path)).rejects.toThrow("has no MemAvailable line");
    await expect(readAvailableMemoryMiB(join(dir, "missing"))).rejects.toThrow("Unable to read");
  });

  test("reads statfs free space and load on this host", async () => {
    expect(await readAvailableDiskMiB(tmpdir())).toBeGreaterThan(0);
    await expect(readAvailableDiskMiB("/definitely/not/here")).rejects.toThrow("Unable to read free disk space");
    expect(readLoadPercent()).toBeGreaterThanOrEqual(0);
  });

  test("checks the configured disk path and defaults to T3 home", async () => {
    const seen: string[] = [];
    const probe = {
      memoryMiB: async () => 10000,
      loadPercent: async () => 5,
      diskMiB: async (path: string) => {
        seen.push(path);
        return 1;
      },
    };
    const decision = await checkHostAdmission({ ...limits, diskPath: "~/scratch" }, probe);
    expect(decision.reasons).toEqual(["disk 1 MiB < 30720 MiB"]);
    expect(seen[0]?.endsWith("/scratch")).toBe(true);
    expect(seen[0]?.startsWith("~")).toBe(false);
    expect(defaultDiskPath({ T3CODE_HOME: "/srv/t3" })).toBe("/srv/t3");
    expect(defaultDiskPath({})).toEndWith("/.t3");
  });
});

describe("admission config", () => {
  const base = {
    repo: "a/b",
    labels: ["x"],
    workflow: { name: "p" },
    worker: { title: () => "t", brief: () => "b" },
  };

  test("fills defaults", () => {
    expect(resolveAdmissionLimits(definePool(base))).toEqual({
      maxWorkers: 2,
      minMemoryMiB: 8192,
      maxLoadPercent: 75,
      minDiskMiB: 30720,
      diskPath: undefined,
      retryDelay: "2 minutes",
      maxRetries: 2,
      minLaunchGapSeconds: 120,
    });
  });

  test("admission: false disables the host guard but keeps two workers", () => {
    const config = definePool({ ...base, admission: false });
    expect(resolveAdmissionLimits(config)).toBeNull();
    expect(resolveMaxWorkers(config)).toBe(2);
    expect(resolveMaxWorkers(definePool({ ...base, admission: { maxWorkers: 5 } }))).toBe(5);
  });
});
