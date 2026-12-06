import * as BunServices from "@effect/platform-bun/BunServices";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { createAdmissionControl, readThreshold } from "../src/admission";
import { runCli } from "../src/cli";
import { createT3Runner } from "../src/t3";
import { defaultAdmissionLimits, definePool, resolveAdmissionLimits, type AdmissionLimits, type Command } from "../src/types";

const dirs: string[] = [];
const noThreads = new Set<string>();

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(overrides: Partial<AdmissionLimits> = {}, ledgerName = "launches.sqlite") {
  const dir = mkdtempSync(join(tmpdir(), "issue-pool-admission-"));
  dirs.push(dir);
  const host = { now: 1_000, memMiB: 9_000, load: 2, workers: [] as string[] };
  const log: string[] = [];
  const disk = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/test 70000000 10000000 60000000 20% /\n";
  const control = (pool = "project-a", assignmentState = "state-a", run: Command = () => Effect.succeed(disk)) =>
    createAdmissionControl({
    worktrees: dir,
    pool,
    assignmentState,
    limits: { ...defaultAdmissionLimits, reservationPath: join(dir, ledgerName), ...overrides },
    existingWorkers: Effect.sync(() => host.workers.map((id) => ({ id }))),
    run,
    fs: FileSystem.makeNoop({
      readFileString: () => Effect.sync(() => `MemAvailable: ${host.memMiB * 1024} kB\n`),
      makeDirectory: () => Effect.void,
    }),
    probes: { now: () => host.now, loadavg: () => [host.load], availableParallelism: () => 4 },
    log: (line) => log.push(line),
  });
  return { host, control, log, disk, dir };
}

test("subtracts host headroom within one pass and from a second pool sharing the ledger", async () => {
  const { control, log } = fixture();
  const firstPool = control();
  const first = await Effect.runPromise(firstPool.admit(1, 0, noThreads));
  expect(typeof first).toBe("object");
  if (typeof first === "boolean") throw new Error("Missing reservation");
  await Effect.runPromise(first.confirm("thread-a"));
  expect(await Effect.runPromise(firstPool.admit(2, 1, new Set(["thread-a"])))).toBe(false);
  expect(await Effect.runPromise(control("project-b").admit(3, 0, noThreads))).toBe(false);
  expect(log.at(-1)).toContain('"active":0');
  expect(log.at(-1)).toContain('"memoryMiB":6952');
  expect(log.at(-1)).toContain('"loadPercent":65');
  expect(log.at(-1)).toContain('"reservations":1');
});

test("releases a failed attempt and keeps confirmed reservations for a full ramp-up TTL", async () => {
  const { control, host } = fixture({ reservationTtlSeconds: 10 });
  const first = await Effect.runPromise(control().admit(1, 0, noThreads));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  await Effect.runPromise(first.release);
  const second = await Effect.runPromise(control().admit(2, 0, noThreads));
  if (typeof second === "boolean") throw new Error("Missing reservation");

  host.now = 10_000;
  await Effect.runPromise(second.confirm("thread-a"));
  await Effect.runPromise(second.release);
  host.now = 19_999;
  host.workers = ["thread-a"];
  expect(await Effect.runPromise(control().admit(3, 0, noThreads))).toBe(false);
  host.now = 20_000;
  expect(typeof await Effect.runPromise(control().admit(3, 0, noThreads))).toBe("object");
});

test("binding a recovered launch preserves its original expiry", async () => {
  const { control, host } = fixture({ reservationTtlSeconds: 10 });
  const first = await Effect.runPromise(control().admit(1, 0, noThreads, { slot: 1 }));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  host.now = 180_999;
  const admission = control();
  if (admission.bindRecovered === undefined) throw new Error("Missing recovery hook");
  await Effect.runPromise(admission.bindRecovered(1, "thread-a"));
  expect(await Effect.runPromise(control("project-b").admit(2, 0, noThreads))).toBe(false);
  host.now = 181_000;
  expect(typeof await Effect.runPromise(control("project-b").admit(2, 0, noThreads))).toBe("object");
});

test("an observed, adopted worker stops occupying a slot when it finishes", async () => {
  const { control, host, log } = fixture({ maxWorkers: 1 });
  host.memMiB = 30_000;
  const admission = control();
  const first = await Effect.runPromise(admission.admit(1, 0, noThreads, { slot: 1 }));
  if (typeof first === "boolean" || admission.bindRecovered === undefined) {
    throw new Error("Missing reservation or recovery hook");
  }
  await Effect.runPromise(admission.bindRecovered(1, "thread-a"));
  host.workers = ["thread-a"];
  expect(await Effect.runPromise(admission.admit(2, 0, noThreads))).toBe(false);
  host.workers = [];
  expect(typeof await Effect.runPromise(admission.admit(2, 0, noThreads))).toBe("object");
  expect(log.at(-1)).toContain('"memoryMiB":27952');
  expect(log.at(-1)).toContain('"loadPercent":65');
});

test("a dispatch reservation stays live until its owner finishes and an abandoned lease expires", async () => {
  const { control, host } = fixture({ reservationTtlSeconds: 10 });
  const first = await Effect.runPromise(control().admit(1, 0, noThreads, { slot: 1 }));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  host.now = 180_000;
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    expect(yield* first.prepareDispatch).toBe(true);
    host.now = 275_000;
    expect(yield* control("project-b").admit(2, 0, noThreads)).toBe(false);
  })));
  expect(await Effect.runPromise(first.prepareDispatch.pipe(Effect.scoped))).toBe(false);
  expect(typeof await Effect.runPromise(control("project-b").admit(2, 0, noThreads))).toBe("object");
});

test("dispatch works with a long custom ledger filename", async () => {
  const { control } = fixture({}, `${"a".repeat(220)}.sqlite`);
  const reservation = await Effect.runPromise(control().admit(1, 0, noThreads));
  if (typeof reservation === "boolean") throw new Error("Missing reservation");
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    expect(yield* reservation.prepareDispatch).toBe(true);
    yield* reservation.confirm("thread-a");
  })));
});

test("another pool stays blocked through T3 brief rendering, launch, and confirmation", async () => {
  const { control, host, dir } = fixture({ reservationTtlSeconds: 10 });
  const first = await Effect.runPromise(control().admit(1, 0, noThreads));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  const competingPool = control("project-b");
  const runner = await Effect.runPromise(createT3Runner({
    repo: { id: 99, full_name: "Acme/App", owner: { id: 1 } },
    config: definePool({
      repo: "Acme/App",
      labels: ["planned"],
      worker: {
        title: () => "Work",
        brief: () => {
          host.now += 2_000;
          return "brief";
        },
      },
    }),
    project: { id: "p", root: dir, registry: "", worktrees: dir },
    hasWorkerBinding: () => false,
    run: ({ executable }) => executable === "git" ? Effect.succeed("") : Effect.gen(function* () {
      host.now += 89_500;
      expect(yield* competingPool.admit(2, 0, noThreads)).toBe(false);
      return '{"threadId":"thread-a"}';
    }),
  }));
  host.now += 89_500;
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    expect(yield* first.prepareDispatch).toBe(true);
    const threadId = yield* runner.start(1, null);
    expect(yield* competingPool.admit(2, 0, noThreads)).toBe(false);
    yield* first.confirm(threadId);
  })));
  expect(await Effect.runPromise(competingPool.admit(2, 0, noThreads))).toBe(false);
  host.now += 10_000;
  expect(typeof await Effect.runPromise(competingPool.admit(2, 0, noThreads))).toBe("object");
});

test("counts an unprojected launch across passes and deduplicates it once T3 reports it", async () => {
  const { control, host } = fixture({ maxWorkers: 2 });
  host.memMiB = 30_000;
  host.load = 0;
  host.workers = ["other"];
  const first = await Effect.runPromise(control().admit(1, 0, noThreads));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  await Effect.runPromise(first.confirm("thread-a"));

  expect(await Effect.runPromise(control().admit(2, 0, noThreads))).toBe(false);
  host.workers = ["thread-a"];
  const next = await Effect.runPromise(control().admit(2, 0, noThreads));
  if (typeof next === "boolean") throw new Error("Projected thread counted twice");
  await Effect.runPromise(next.release);
  host.workers = ["other"];
  expect(typeof await Effect.runPromise(control().admit(3, 0, noThreads))).toBe("object");
});

test("deduplicates a reservation against local attempts and starting assignments", async () => {
  const { control, host } = fixture();
  host.memMiB = 30_000;
  host.load = 0;
  const first = await Effect.runPromise(control().admit(1, 0, noThreads, { slot: -123 }));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  expect(await Effect.runPromise(
    control("project-a", "other-state").admit(2, 1, noThreads, { slot: 2, unconfirmedSlots: new Set([-123]) }),
  )).toBe(false);
  const whileStarting = await Effect.runPromise(control().admit(2, 1, noThreads, { slot: 2, unconfirmedSlots: new Set([-123]) }));
  if (typeof whileStarting === "boolean") throw new Error("Starting slot counted twice");
  await Effect.runPromise(whileStarting.release);
  await Effect.runPromise(first.confirm("thread-a"));
  host.workers = ["thread-a"];
  expect(typeof await Effect.runPromise(
    control().admit(2, 1, new Set(["thread-a"])),
  )).toBe("object");
});

test("a newer ledger observation cannot erase a worker missing from an older projection snapshot", async () => {
  const { control, host, disk } = fixture({ maxWorkers: 1 });
  host.memMiB = 30_000;
  host.load = 0;
  const first = await Effect.runPromise(control().admit(1, 0, noThreads));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  await Effect.runPromise(first.confirm("thread-a"));

  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stale = control("project-a", "state-a", () => Effect.promise(async () => {
    paused.resolve();
    await resume.promise;
    return disk;
  }));
  const decision = Effect.runPromise(stale.admit(2, 0, noThreads));
  await paused.promise;
  try {
    host.workers = ["thread-a"];
    expect(await Effect.runPromise(control("project-a", "state-b").admit(3, 0, noThreads))).toBe(false);
  } finally {
    resume.resolve();
  }
  expect(await decision).toBe(false);
});

test("a snapshot of an earlier run cannot observe a newer retry in the same thread", async () => {
  const { control, host, disk } = fixture({ maxWorkers: 1 });
  host.memMiB = 30_000;
  host.workers = ["approval"];
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stale = control("project-a", "state-a", () => Effect.promise(async () => {
    paused.resolve();
    await resume.promise;
    return disk;
  }));
  const decision = Effect.runPromise(stale.admit(2, 0, noThreads));
  await paused.promise;
  try {
    host.workers = [];
    const retry = await Effect.runPromise(control("project-a", "state-b").admit(1, 0, noThreads));
    if (typeof retry === "boolean") throw new Error("Missing retry reservation");
    await Effect.runPromise(retry.confirm("approval"));
  } finally {
    resume.resolve();
  }
  expect(await decision).toBe(false);
  expect(await Effect.runPromise(control().admit(2, 0, noThreads))).toBe(false);
});

test("the public constructor applies reservation defaults to the original four-field limits", async () => {
  const { dir, disk } = fixture();
  const limits: AdmissionLimits = {
    maxWorkers: 2, minMemoryMiB: 8192, maxLoadPercent: 75, minDiskMiB: 30720,
  };
  const admission = createAdmissionControl({
    worktrees: dir,
    limits: { ...limits, reservationPath: join(dir, "launches.sqlite") },
    run: () => Effect.succeed(disk),
    existingWorkers: Effect.succeed([]),
    fs: FileSystem.makeNoop({
      readFileString: () => Effect.succeed("MemAvailable: 9216000 kB"),
      makeDirectory: () => Effect.void,
    }),
    probes: { now: () => 1_000, loadavg: () => [0], availableParallelism: () => 4 },
    log: () => {},
  });
  const first = await Effect.runPromise(admission.admit(1, 0, noThreads));
  if (typeof first === "boolean") throw new Error("Missing reservation");
  await Effect.runPromise(first.confirm("thread-a"));
  expect(await Effect.runPromise(admission.admit(2, 1, new Set(["thread-a"])))).toBe(false);
});

test("concurrent dispatcher processes cannot both reserve identical measured load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-pool-concurrent-"));
  dirs.push(dir);
  const admissionUrl = new URL("../src/admission.ts", import.meta.url).href;
  const typesUrl = new URL("../src/types.ts", import.meta.url).href;
  const script = `
    import * as Effect from "effect/Effect";
    import * as FileSystem from "effect/FileSystem";
    import { createAdmissionControl } from ${JSON.stringify(admissionUrl)};
    import { defaultAdmissionLimits } from ${JSON.stringify(typesUrl)};
    const [path, pool] = Bun.argv.slice(-2);
    const control = createAdmissionControl({
      worktrees: "/tmp",
      pool,
      limits: { ...defaultAdmissionLimits, reservationPath: path },
      existingWorkers: Effect.succeed([]),
      run: () => Effect.succeed("/dev/test 70000000 10000000 60000000 20% /"),
      fs: FileSystem.makeNoop({
        readFileString: () => Effect.succeed("MemAvailable: 30720000 kB"),
        makeDirectory: () => Effect.void,
      }),
      probes: { now: () => 1_000, loadavg: () => [2.4], availableParallelism: () => 4 },
      log: () => {},
    });
    const admitted = await Effect.runPromise(control.admit(1, 0, new Set()));
    console.log(admitted === false ? "blocked" : "admitted");
  `;
  const decisions = await Promise.all(["project-a", "project-b"].map(async (pool) => {
    const child = Bun.spawn([process.execPath, "-e", script, join(dir, "launches.sqlite"), pool], {
      stdout: "pipe",
    });
    const [decision, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    return decision.trim();
  }));
  expect(decisions.sort()).toEqual(["admitted", "blocked"]);
}, 20_000);

test("resolves reservation defaults, config and CLI overrides", async () => {
  const config = { repo: "Acme/App", labels: [], worker: { title: () => "", brief: () => "" } };
  expect(resolveAdmissionLimits(config)).toEqual(defaultAdmissionLimits);
  const flag = await Effect.runPromise(readThreshold("reservation-ttl-seconds", "42"));
  expect(resolveAdmissionLimits({
    ...config,
    admission: { reservationTtlSeconds: 90, reservationMemoryMiB: 4096 },
  }, { reservationTtlSeconds: flag })).toMatchObject({
    reservationTtlSeconds: 42, reservationMemoryMiB: 4096, reservationLoadPercent: 15,
  });
  expect(resolveAdmissionLimits({ ...config, admission: false }, { reservationTtlSeconds: flag })).toBeNull();
  for (const value of ["0", "-1", "1.5", "1e2", "99999999999999999"]) {
    await expect(Effect.runPromise(readThreshold("reservation-ttl-seconds", value))).rejects.toThrow(
      "--reservation-ttl-seconds must be a positive integer",
    );
  }
});

test("the run CLI accepts reservation flags and validates numeric values", async () => {
  const dir = mkdtempSync(join(tmpdir(), "issue-pool-cli-"));
  dirs.push(dir);
  const config = join(dir, "issue-pool.config.ts");
  writeFileSync(config, 'export default { repo: "Acme/App", labels: [], worker: { title: () => "", brief: () => "" } };');
  const args = ["run", "--apply", "--config", config];
  const run = (flags: string[]) => Effect.runPromise(runCli([...args, ...flags]).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
  ));
  await expect(run(["--reservation-ttl-seconds", "0"])).rejects.toThrow(
    "--reservation-ttl-seconds must be a positive integer",
  );
  await expect(run([
    "--reservation-ttl-seconds", "60",
    "--reservation-memory-mib", "2048",
    "--reservation-load-percent", "15",
    "--reservation-path", join(dir, "launches.sqlite"),
  ])).rejects.toThrow("--apply requires --state");
});
