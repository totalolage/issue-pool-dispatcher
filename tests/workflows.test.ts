import { describe, expect, test } from "bun:test";
import { createIssueTracker } from "../src/github.ts";
import type { HostProbe } from "../src/admission.ts";
import { sourceMarker } from "../src/planning.ts";
import type { PoolServices } from "../src/runtime.ts";
import type { Availability, IssueTracker, PoolIssue } from "../src/tracker.ts";
import { definePool, type PoolConfig, type Signal } from "../src/types.ts";
import { registerPoolWorkflows, runKeys, validatePoolConfig, workerResultGuide } from "../src/workflows.ts";
import { createFakeT3, type JournalEntry } from "./support/fake-t3.ts";

const projectRoot = "/work/app";

function issue(number: number, overrides: Partial<PoolIssue> = {}): PoolIssue {
  return {
    number,
    title: `Issue ${number}`,
    url: `https://github.com/acme/app/issues/${number}`,
    state: "open",
    createdAt: "2026-12-01T00:00:00Z",
    closedAt: null,
    body: "",
    labels: ["planned"],
    assignees: [],
    claimed: false,
    priority: false,
    approval: false,
    enrolledByLabel: true,
    blockedBy: 0,
    ...overrides,
  };
}

class FakeTracker implements IssueTracker {
  issues: PoolIssue[];
  calls: string[] = [];
  comments: Array<{ issue: number; body: string }> = [];
  unavailable = new Map<number, string>();
  events = new Map<number, number>();
  private next = 100;

  constructor(issues: PoolIssue[] = []) {
    this.issues = issues;
  }

  async resolveRepository() {
    return { id: 7, full_name: "acme/app", owner: { id: 3, type: "Organization" } };
  }
  async verifyProjectOrigin(root: string) {
    this.calls.push(`origin ${root}`);
  }
  async listIssues() {
    return this.issues;
  }
  async readIssue(number: number) {
    const found = this.issues.find((i) => i.number === number);
    if (found === undefined) throw new Error("missing");
    return found;
  }
  async isAvailable(number: number, kind: "worker" | "approval"): Promise<Availability> {
    this.calls.push(`available ${kind} ${number}`);
    const reason = this.unavailable.get(number);
    return reason === undefined
      ? { available: true, blocked: false, reason: "available" }
      : { available: false, blocked: reason === "blocked", reason };
  }
  async hasOpenBlockers() {
    return false;
  }
  async workerClaimBoundary() { return 0; }
  async workerClaimEvent(_number: number, _boundary?: number): Promise<number | null> { return 81; }
  async approvalRequestEvent(number: number) {
    return this.events.get(number) ?? null;
  }
  async ensureClaimLabel() {
    this.calls.push("ensure-claim-label");
  }
  async addLabel(number: number, label: string) {
    this.calls.push(`add ${number} ${label}`);
    const item = this.issues.find(i => i.number === number);
    if (item && label === "pool:claimed") Object.assign(item, { claimed: true });
  }
  async removeLabel(number: number, label: string) {
    this.calls.push(`remove ${number} ${label}`);
    const item = this.issues.find(i => i.number === number);
    if (item && label === "pool:claimed") Object.assign(item, { claimed: false });
  }
  async comment(number: number, body: string) {
    this.calls.push(`comment ${number}`);
    this.comments.push({ issue: number, body });
  }
  async hasComment(number: number, marker: string) {
    return this.comments.some((c) => c.issue === number && c.body.includes(marker));
  }
  async createIssue(input: { title: string; body: string; labels: ReadonlyArray<string> }) {
    const created = issue(this.next++, { title: input.title, body: input.body, labels: [...input.labels] });
    this.calls.push(`create ${created.number} ${input.title}`);
    this.issues = [...this.issues, created];
    return created;
  }
  async findIssueWithMarkers(markers: ReadonlyArray<string>) {
    return this.issues.find((i) => markers.every((m) => i.body.includes(m))) ?? null;
  }
  async hasClosedWork() {
    return false;
  }
  async suppressesRecurrence() {
    return false;
  }
}

// A legacy integration without a claim history API can dispatch but cannot
// safely continue a worker after an answer.
function withoutHistory(tracker: FakeTracker) {
  Object.assign(tracker, { workerClaimBoundary: undefined, workerClaimEvent: undefined });
  return tracker;
}

const roomyHost: HostProbe = {
  memoryMiB: async () => 64_000,
  loadPercent: async () => 10,
  diskMiB: async () => 500_000,
};

function baseConfig(overrides: Partial<PoolConfig> = {}): PoolConfig {
  return definePool({
    repo: "acme/app",
    labels: ["issue-pool"],
    priorityLabels: ["urgent"],
    workflow: { name: "acme" },
    worker: {
      title: ({ issue }) => `Acme #${issue}`,
      brief: ({ repo, issue, branch }) => `Fix ${repo.full_name}#${issue} on ${branch}`,
      timeout: "6 hours",
    },
    approval: {
      humanName: "Filip",
      brief: ({ issue, humanName }) => `Decide #${issue} for ${humanName}`,
    },
    admission: { maxWorkers: 2, maxRetries: 2, retryDelay: "1 minute" },
    ...overrides,
  });
}

function setup(config: PoolConfig = baseConfig(), tracker = new FakeTracker(), hostProbe = roomyHost, t3 = createFakeT3()) {
  const services = async (): Promise<PoolServices> => ({
    run: async () => {
      throw new Error("no commands in tests");
    },
    tracker,
    actor: null,
  });
  const registered = registerPoolWorkflows(t3.globals, config, { projectRoot, services, hostProbe });
  return { t3, tracker, registered };
}

const payload = (n: number) => ({ number: n, title: `Issue ${n}`, url: `https://github.com/acme/app/issues/${n}` });
const verdict = (overrides: Record<string, unknown> = {}) => ({
  classification: "agent-decision",
  outcome: "council-consensus",
  summary: "Add a toggle",
  decision: "Ship option B behind a flag",
  recommendation: "Option B",
  options: ["A", "B"],
  risks: ["none"],
  approvalRequired: "",
  councilInput: "unanimous",
  ...overrides,
});
const workDone = { agents: { work: () => ({ status: "completed", summary: "fixed", pullRequests: ["https://github.com/acme/app/pull/1"] }) } };
const agentCall = (journal: ReadonlyArray<JournalEntry>, name: string) =>
  journal.find((e) => e.kind === "agent" && e.name === name);

const tick = { scheduledAt: "2026-12-11T00:00:00Z" };
function tracked(issues: PoolIssue[]) {
  const tracker = new FakeTracker(issues);
  tracker.addLabel = async (n, label) => {
    const i = await tracker.readIssue(n);
    if (label === "pool:claimed") Object.assign(i, { claimed: true, labels: [...i.labels, label] });
  };
  tracker.removeLabel = async (n, label) => {
    const i = await tracker.readIssue(n);
    if (label === "pool:claimed") Object.assign(i, { claimed: false, labels: i.labels.filter((l) => l !== label) });
  };
  const model = { instanceId: "codex", model: "gpt-6.3-astra" };
  return setup(
    baseConfig({
      admission: false,
      intake: { collectors: [{ name: "fixture", collect: async () => [] }] },
      worker: { ...baseConfig().worker, model },
      approval: { ...baseConfig().approval!, model },
    }),
    tracker,
  );
}
test("explicit provider exhaustion throttles subsequent intake", async () => {
  const { t3 } = tracked([issue(1), issue(2)]);
  await t3.execute("acme-worker", payload(1), {
    agents: {
      work: () => ({
        status: "blocked",
        summary: "You've hit your usage limit. Try again in 5 hours.",
        pullRequests: [],
      }),
    },
    asks: { recover: { choice: "Stop automatic work and keep the issue reserved for manual follow-up" } },
  });
  await t3.execute("acme-intake", tick);
  expect(t3.registry).toHaveLength(0);
});
test("closed work suppresses same-source duplicate", async () => {
  const body = sourceMarker("same");
  const original = issue(1, { body });
  const { t3 } = tracked([original, issue(2, { body })]);
  await t3.execute("acme-worker", payload(1), {
    agents: {
      work: () => {
        Object.assign(original, { state: "closed", closedAt: "2026-12-10T00:00:00Z" });
        return { status: "not-actionable", summary: "Verified obsolete and closed", pullRequests: [] };
      },
    },
  });
  await t3.execute("acme-intake", tick);
  expect(t3.registry).toHaveLength(0);
});
test("provider still exhausted on the next half hour", async () => {
  const { t3, tracker } = tracked([issue(1, { approval: true, labels: ["approval-needed"] })]);
  tracker.events.set(1, 21);
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  try {
    for (let i = 0; i < 3; i++) {
      await t3.execute("acme-intake", { scheduledAt: new Date(now).toISOString() });
      const run = t3.registry.at(-1)!;
      if (run.status === "waiting") {
        const worker = await t3.execute("acme-approval", run.payload, {
          agents: {
            decide: () => {
              throw new Error("Usage limit reached until tomorrow");
            },
          },
        });
        run.status = worker.outcome;
      }
      now += 31 * 60 * 1000;
    }
    expect(t3.registry).toHaveLength(1);
  } finally {
    Date.now = real;
  }
});
test("issue closes while waiting on recovery", async () => {
  const original = issue(1);
  const { t3 } = tracked([original]);
  await t3.execute("acme-worker", payload(1), {
    agents: { work: () => ({ status: "blocked", summary: "Pending merge", pullRequests: [] }) },
    asks: {
      get recover() {
        Object.assign(original, { state: "closed", closedAt: "2026-12-11T00:00:00Z" });
        return { choice: "Stop automatic work and keep the issue reserved for manual follow-up" };
      },
    },
  });
  expect(original.claimed).toBe(false);
});
test("reopening during paused label cleanup", async () => {
  const original = issue(1);
  const { t3, tracker } = tracked([original]);
  const remove = tracker.removeLabel;
  tracker.removeLabel = async () => {
    throw new Error("rate limited");
  };
  const finished = { status: "completed", summary: "closed", pullRequests: [] };
  const paused = await t3.execute("acme-worker", payload(1), {
    agents: {
      work: () => {
        Object.assign(original, { state: "closed", closedAt: "2026-12-10T00:00:00Z" });
        return finished;
      },
    },
  });
  expect(paused.outcome).toBe("paused");
  tracker.removeLabel = remove;
  Object.assign(original, { state: "open", closedAt: null });
  const resumed = await t3.execute("acme-worker", payload(1), { agents: { work: () => finished } }, paused);
  expect(resumed.outcome).not.toBe("completed");
});

test("keep claimed after closure is reversed during removal", async () => {
  const item = issue(1, { labels: ["issue-pool"] });
  const { t3, tracker } = tracked([item]);
  withoutHistory(tracker);
  const remove = tracker.removeLabel;
  tracker.removeLabel = async (n, label) => {
    await remove(n, label);
    Object.assign(item, { state: "open", closedAt: null });
  };
  await t3.execute("acme-worker", payload(1), {
    agents: {
      work: () => {
        Object.assign(item, { state: "closed", closedAt: "2026-12-10T00:00:00Z" });
        return { status: "blocked", summary: "investigation pending", pullRequests: [] };
      },
    },
    asks: {
      get recover() {
        expect(item.claimed).toBe(true);
        return { choice: "Stop automatic work and keep the issue reserved for manual follow-up" };
      },
    },
  });
  await t3.execute("acme-intake", tick);
  expect(item.claimed).toBe(true);
  expect(t3.registry).toHaveLength(0);
});
test("keep claimed completing during the GitHub read still protects its duplicate group", async () => {
  const body = sourceMarker("reopened");
  const owner = issue(2, { body });
  const { t3, tracker } = tracked([issue(1, { body }), owner]);
  const live = { id: "owner", workflow: "acme-worker", key: "issue/2/worker/old/", status: "running", payload: payload(2) };
  t3.registry.push(live);
  // Return the stale list fetched before the operator retained ownership.
  tracker.hasOpenBlockers = async () => {
    live.status = "stopped";
    tracker.issues = [issue(1, { body }), issue(2, { body, claimed: true })];
    return false;
  };
  await t3.execute("acme-intake", tick);
  expect(live.status).toBe("stopped");
  expect(t3.registry).toHaveLength(1);
});

test("a resumed owner beyond the global history cap still protects its sibling", async () => {
  const body = sourceMarker("reopened");
  const t3 = createFakeT3();
  const tracker = new FakeTracker([issue(1, { body }), issue(2, { body })]);
  for (let i = 3; i < 503; i++) {
    t3.registry.push({ id: String(i), workflow: "acme-worker", key: `issue/${i}/worker/x/`, status: "completed", payload: payload(i) });
  }
  const owner = { id: "owner", workflow: "acme-worker", key: "issue/2/worker/x/", status: "paused", payload: payload(2) };
  t3.registry.push(owner);
  const { T3, Effect } = t3.globals;
  const list = T3.runs;
  T3.runs = (filter = {}) => list(filter).pipe(Effect.map(rows => {
    if (filter.status === "running") owner.status = "running";
    return rows.slice(0, 500);
  }));
  setup(baseConfig(), tracker, roomyHost, t3);
  tracker.hasOpenBlockers = async () => {
    owner.status = "stopped";
    tracker.issues = [issue(1, { body }), issue(2, { body, claimed: true })];
    return false;
  };
  const result = await t3.execute("acme-intake", tick);
  expect(result.outcome).toBe("skipped");
  expect(owner.status).toBe("stopped");
  expect(t3.registry).toHaveLength(501);
});

test("active recovery protects an unclaimed sibling during retries and human waits", async () => {
  for (const status of ["paused", "running", "waiting"]) {
    const body = sourceMarker("reopened");
    const { t3 } = tracked([issue(1, { body }), issue(2, { body }), issue(3)]);
    t3.registry.push({
      id: "recovering", workflow: "acme-worker", key: "issue/2/worker/old/", status,
      kind: "recovery", payload: payload(2),
    });
    await t3.execute("acme-intake", tick);
    expect(t3.registry.map(r => r.key.split("/")[1])).toEqual(["2", "3"]);
  }
});

test("manual handoff on provider exhaustion", async () => {
  const { t3 } = tracked([issue(1), issue(2)]);
  await t3.execute("acme-worker", payload(1), {
    agents: {
      work: () => ({
        status: "needs-human",
        summary: "You've hit your usage limit. Ask the operator to restore Codex quota.",
        pullRequests: [],
      }),
    },
    asks: { recover: { choice: "Stop automatic work and keep the issue reserved for manual follow-up" } },
  });
  await t3.execute("acme-intake", tick);
  expect(t3.registry).toHaveLength(0);
});
test("closure while retrying explicit release", async () => {
  const body = sourceMarker("same");
  const item = issue(1, { body });
  const { t3, tracker } = tracked([item, issue(2, { body })]);
  const remove = tracker.removeLabel;
  tracker.removeLabel = async () => {
    throw new Error("unavailable");
  };
  const script = {
    agents: { work: () => ({ status: "blocked", summary: "pending", pullRequests: [] }) },
    asks: { recover: { choice: "Release for a new worker after eligibility checks" } },
  };
  const paused = await t3.execute("acme-worker", payload(1), script);
  expect(paused.outcome).toBe("paused");
  tracker.removeLabel = remove;
  Object.assign(item, { state: "closed", closedAt: "2026-12-10T00:00:00Z" });
  await t3.execute("acme-worker", payload(1), script, paused);
  await t3.execute("acme-intake", tick);
  expect(t3.registry).toHaveLength(0);
});
test("an unrelated quota mentioned in a blocker should not disable this provider", async () => {
  const { t3 } = tracked([issue(1), issue(2)]);
  await t3.execute("acme-worker", payload(1), {
    agents: {
      work: () => ({
        status: "blocked",
        summary: "Waiting for product to decide the account quota for free users.",
        pullRequests: [],
      }),
    },
    asks: { recover: { choice: "Stop automatic work and keep the issue reserved for manual follow-up" } },
  });
  await t3.execute("acme-intake", tick);
  expect(t3.registry).toHaveLength(1);
});
test("structured provider exhaustion overrides a generic handoff", async () => {
  const { t3 } = tracked([issue(1), issue(2)]);
  await t3.execute("acme-worker", payload(1), {
    agents: { work: () => ({ status: "blocked", providerExhausted: true, summary: "try later", pullRequests: [] }) },
    asks: { recover: { choice: "Stop automatic work and keep the issue reserved for manual follow-up" } },
  });
  await t3.execute("acme-intake", tick);
  expect(t3.registry).toHaveLength(0);
});

describe("registration", () => {
  test("registers intake, approval and worker with T3 options", () => {
    const { t3, registered } = setup();
    expect(registered.names).toEqual({ intake: "acme-intake", approval: "acme-approval", worker: "acme-worker" });
    const intake = t3.definitions.get("acme-intake")?.options;
    expect(intake.version).toBe(6);
    expect(intake.concurrency).toBe(1);
    expect(intake.triggers).toEqual([{ every: "5 minutes" }]);
    expect(t3.definitions.get("acme-approval")?.options.asks).toEqual({ approval: "Issue approval required", "approval-recovery": "Approval automation needs attention" });
    expect(t3.definitions.get("acme-worker")?.options.version).toBe(6);
  });

  test("honours schedule and version, and skips approval when not configured", () => {
    const { t3, registered } = setup(
      baseConfig({ approval: undefined, workflow: { name: "acme", schedule: "30 minutes", version: 6 } }),
    );
    expect(registered.approval).toBeNull();
    expect([...t3.definitions.keys()].sort()).toEqual(["acme-intake", "acme-worker"]);
    expect(t3.definitions.get("acme-intake")?.options.triggers).toEqual([{ every: "30 minutes" }]);
    expect(t3.definitions.get("acme-worker")?.options.version).toBe(6);
  });

  test("rejects invalid configs and relative project roots", () => {
    const collector = { name: "dup", collect: async () => [] };
    expect(() => validatePoolConfig(baseConfig({ intake: { collectors: [collector, collector] } }))).toThrow(
      "collector name dup is used twice",
    );
    expect(() => validatePoolConfig(baseConfig({ workflow: { name: "Bad Name" } }))).toThrow("workflow.name");
    for (const version of [1, 2, 3, 4, 5]) {
      expect(() => validatePoolConfig(baseConfig({ workflow: { name: "acme", version } }))).toThrow("workflow.version");
    }
    for (const maxDispatchesPerRound of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => validatePoolConfig(baseConfig({ admission: { maxDispatchesPerRound } }))).toThrow("maxDispatchesPerRound");
    }
    expect(() => validatePoolConfig(baseConfig({ admission: { maxWorkers: 0 } }))).toThrow("maxWorkers");
    const t3 = createFakeT3();
    expect(() => registerPoolWorkflows(t3.globals, baseConfig(), { projectRoot: "app" })).toThrow("absolute");
  });
});

describe("worker", () => {
  test("never counts unfinished work as delivered and only requeues on request", async () => {
    for (const status of ["blocked", "needs-human", "completed", "not-actionable"]) {
      const { t3, tracker } = setup(baseConfig(), new FakeTracker([issue(12)]));
      const result = await t3.execute("acme-worker", payload(12), {
        agents: { work: () => ({ status, summary: "pending", pullRequests: [] }) },
        asks: { recover: { choice: status === "blocked" ? "Release for a new worker after eligibility checks" : "Stop automatic work and keep the issue reserved for manual follow-up" } },
      });
      expect(result.outcome).toBe("stopped");
      expect(result.journal.find(e => e.kind === "ask")?.options.data.status).toBe(status);
      expect(tracker.calls.includes("remove 12 pool:claimed")).toBe(status === "blocked");
    }
  });

  test("a failed provider throttles dispatch without losing ownership or holding capacity forever", async () => {
    const { t3, tracker } = setup(baseConfig(), new FakeTracker([issue(12), issue(13), issue(14)]));
    const failed = await t3.execute("acme-worker", payload(12), {
      agents: { work: () => { throw new Error("turn cut short"); } },
    });
    expect(failed.outcome).toBe("stopped");
    expect(tracker.calls).not.toContain("remove 12 pool:claimed");
    const tick = { scheduledAt: "2026-12-08T10:00:00.000Z" };
    await t3.execute("acme-intake", tick);
    expect(t3.registry).toHaveLength(0);
    t3.store.set("issue-pool/cooldown/acme/app/default", 0);
    t3.registry.push({ id: "waiting", workflow: "acme-worker", key: "issue/12/worker/x/", status: "waiting", kind: "recovery", payload: {} });
    await t3.execute("acme-intake", tick);
    expect(t3.registry.map(r => r.key.split("/")[1])).toEqual(["12", "13", "14"]);
  });

  test("admits, re-checks, claims and launches an isolated worktree agent inside the pool", async () => {
    const { t3, tracker } = setup(baseConfig(), withoutHistory(new FakeTracker([issue(12, { state: "closed" })])));
    const result = await t3.execute("acme-worker", payload(12), workDone);
    expect(result.outcome).toBe("completed");
    expect(result.steps).toEqual(["repository", "admission/0", "availability", "claim-label", "claim", "release-closed"]);
    expect(result.journal.find((e) => e.kind === "within")).toMatchObject({ name: "acme:agents", options: { limit: 2 } });
    expect(tracker.calls).toEqual([
      `origin ${projectRoot}`,
      "available worker 12",
      "ensure-claim-label",
      "add 12 pool:claimed",
      "remove 12 pool:claimed",
    ]);
    const { returns, ...work } = agentCall(result.journal, "work")?.options;
    expect(returns).toBeDefined();
    expect(work).toEqual({
      project: projectRoot,
      issue: { project: projectRoot, url: "https://github.com/acme/app/issues/12" },
      title: "Acme #12",
      workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      brief: `Fix acme/app#12 on issue-pool/issue-12\n\n${workerResultGuide}`,
      timeout: "6 hours",
      quiet: "45 minutes",
    });
    expect(result.journal.find((e) => e.kind === "subject")?.value).toBe("https://github.com/acme/app/issues/12");
  });

  test("sleeps between admission checks and stops without claiming when the host stays busy", async () => {
    const busy: HostProbe = { ...roomyHost, memoryMiB: async () => 1024 };
    const { t3, tracker } = setup(baseConfig(), new FakeTracker(), busy);
    const result = await t3.execute("acme-worker", payload(12));
    expect(result.outcome).toBe("stopped");
    expect(result.reason).toContain("memory 1024 MiB < 8192 MiB");
    expect(result.journal.filter((e) => e.kind === "sleep").map((e) => [e.name, e.options])).toEqual([
      ["admission-wait/1", "1 minute"],
      ["admission-wait/2", "1 minute"],
    ]);
    expect(result.steps).toEqual(["repository", "admission/0", "admission/1", "admission/2"]);
    expect(tracker.calls.some((c) => c.startsWith("add"))).toBe(false);
    expect(agentCall(result.journal, "work")).toBeUndefined();
  });

  test("skips the host guard with admission: false but keeps the pool limit", async () => {
    const { t3 } = setup(baseConfig({ admission: false }), withoutHistory(new FakeTracker([issue(12, { state: "closed" })])));
    const result = await t3.execute("acme-worker", payload(12), workDone);
    expect(result.outcome).toBe("completed");
    expect(result.steps).not.toContain("admission/0");
    expect(result.journal.find((e) => e.kind === "within")?.options).toEqual({ limit: 2 });
  });

  test("stops when the issue was taken meanwhile", async () => {
    const tracker = new FakeTracker();
    tracker.unavailable.set(12, "claimed");
    const { t3 } = setup(baseConfig(), tracker);
    const result = await t3.execute("acme-worker", payload(12));
    expect(result).toMatchObject({ outcome: "stopped", reason: "issue not available: claimed" });
    expect(tracker.calls).not.toContain("add 12 pool:claimed");
  });
});

function manualApproval(config = baseConfig()) {
  const tracker = new FakeTracker();
  tracker.events.set(5, 91);
  return setup(config, tracker);
}

describe("approval", () => {
  test("records a council consensus and releases the labels without asking", async () => {
    const { t3, tracker } = manualApproval();
    const result = await t3.execute("acme-approval", payload(5), { agents: { decide: () => verdict() } });
    expect(result.outcome).toBe("completed");
    expect(result.journal.some((e) => e.kind === "ask")).toBe(false);
    expect(result.steps).toEqual([
      "repository",
      "approval-event",
      "admission/0",
      "availability",
      "reserve-decision",
      "record-council",
      "release",
      "unrequest",
      "settle",
    ]);
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.comments[0]?.body).toStartWith(`<!-- issue-pool-council {"repoId":7,"issue":5,"run":"${result.id}"} -->`);
    expect(tracker.comments[0]?.body).toContain("Ship option B behind a flag");
    expect(tracker.calls.filter(c => !c.startsWith("available ")).slice(-3)).toEqual(["comment 5", "add 5 planned", "remove 5 approval-needed"]);
    const decide = agentCall(result.journal, "decide")?.options;
    expect(decide.brief).toStartWith("Decide #5 for Filip\n\n");
    expect(decide.workspace).toEqual({ type: "worktree", baseRef: "origin/main", startFromOrigin: true });
    expect(decide.returns).toBeDefined();
  });

  test("asks the human when the verdict needs one, then records approval and releases", async () => {
    const { t3, tracker } = manualApproval();
    const human = verdict({ classification: "human-required", outcome: "human-required", decision: "" });
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => human },
      asks: { "human-approval": { answeredBySession: "app", choice: "approve", reason: "go" } },
    });
    expect(result.outcome).toBe("completed");
    const ask = result.journal.find((e) => e.kind === "ask")?.options;
    expect(ask).toMatchObject({ kind: "approval", choices: ["approve", "reject", "defer"], timeout: "7 days" });
    expect(ask.links).toEqual([{ label: "acme/app#5", url: payload(5).url }]);
    expect(ask.data.body).toContain("Recommendation: Option B");
    expect(ask.data).toEqual({ ...human, body: expect.stringContaining("Decision requested: Option B"), ipd: {
      version: 3, runId: result.id, threadId: `thread-${result.id}-decide`, event: 91, issueUrl: payload(5).url,
    } });
    expect(result.journal.filter(e => e.kind === "subject").at(-1)?.value).toEqual({ threadId: ask.data.ipd.threadId });
    const brief = agentCall(result.journal, "decide")?.options.brief;
    expect(brief).toContain("visible message in this session for acme/app#5");
    expect(brief).toContain("Workflows → Needs you");
    expect(brief).toContain("Chat replies do not count as consent");
    expect(tracker.comments[0]?.body).toStartWith("<!-- issue-pool-human ");
    expect(tracker.comments[0]?.body).toContain("Reviewer note: go");
    expect(tracker.calls.filter(c => !c.startsWith("available ")).slice(-2)).toEqual(["add 5 planned", "remove 5 approval-needed"]);
  });

  test("an agent decision without consensus text still goes to the human", async () => {
    const { t3 } = manualApproval();
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => verdict({ decision: "  " }) },
      asks: { "human-approval": { answeredBySession: "app", choice: "defer" } },
    });
    expect(result).toMatchObject({ outcome: "stopped", reason: "approval deferred" });
  });

  test("reject comments and stops; timeout stops; neither moves labels", async () => {
    const human = verdict({ classification: "human-required", outcome: "human-required" });
    const rejected = manualApproval();
    const r1 = await rejected.t3.execute("acme-approval", payload(5), {
      agents: { decide: () => human },
      asks: { "human-approval": { answeredBySession: "app", choice: "reject" } },
    });
    expect(r1).toMatchObject({ outcome: "stopped", reason: "approval rejected" });
    expect(rejected.tracker.comments[0]?.body).toStartWith("<!-- issue-pool-human-rejected ");
    expect(rejected.tracker.calls.some((c) => c.startsWith("add") || c.startsWith("remove"))).toBe(false);

    const timedOut = manualApproval();
    const r2 = await timedOut.t3.execute("acme-approval", payload(5), { agents: { decide: () => human } });
    expect(r2).toMatchObject({ outcome: "stopped", reason: "approval question timed out" });
    expect(timedOut.tracker.comments).toHaveLength(0);
  });

  test("a verdict outside the schema fails the agent step", async () => {
    const { t3 } = manualApproval(baseConfig({ admission: false }));
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => verdict({ classification: "maybe" }) },
    });
    expect(result.outcome).toBe("stopped");
    expect(result.journal.find(e => e.kind === "ask")?.options.data.diagnostic).toContain("provider backoff");
  });
});

describe("v3 approval recovery", () => {
  const request = { ...payload(5), event: 91 };
  const key = "issue-pool/acme/approval/5/91";
  const unavailable = () => verdict({ outcome: "council-unavailable", decision: "", councilInput: "Weekly Council limit" });
  const human = () => verdict({
    classification: "human-required", outcome: "human-required", approvalRequired: "Enable option B for staff only?",
    decision: "", councilInput: "Council disagreed about the rollout",
  });
  const pending = () => {
    const tracker = new FakeTracker([issue(5, { approval: true, labels: ["approval-needed"] })]);
    tracker.events.set(5, 91);
    return setup(baseConfig({ admission: { maxWorkers: 10, maxDispatchesPerRound: 1, minLaunchGapSeconds: 0 } }), tracker);
  };

  test("manual recovery pins the current event and hold prevents intake from restarting it", async () => {
    const { t3, tracker } = pending();
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: unavailable, "retry/1/decide": unavailable, "retry/2/decide": unavailable },
      asks: { "recover-approval": { choice: "hold", answeredBySession: "app" } },
    });
    expect(result.journal.find(e => e.kind === "ask")?.options.data.ipd.event).toBe(91);
    expect(t3.store.get(key)).toEqual({ outcome: "hold", run: result.id });
    await t3.execute("acme-intake", tick);
    expect(t3.registry).toHaveLength(0);
    tracker.events.set(5, 92);
    await t3.execute("acme-intake", tick);
    expect(t3.registry.map(r => r.payload)).toMatchObject([{ number: 5, event: 92 }]);
    expect(tracker.comments).toHaveLength(0);
  });

  test("manual approval without a label event stops before launching an agent", async () => {
    const { t3 } = setup();
    const result = await t3.execute("acme-approval", payload(5));
    expect(result.reason).toBe("no approval label event to decide");
    expect(result.journal.some(e => e.kind === "agent" || e.kind === "ask")).toBe(false);
  });

  test("a new dependency during a human decision does not discard a rejection", async () => {
    const { t3, tracker } = pending();
    const result = await t3.execute("acme-approval", request, {
      agents: { decide: human },
      asks: { "human-approval": {
        answeredBySession: "app",
        get choice() { tracker.unavailable.set(5, "blocked"); return "reject"; },
      } },
    });
    expect(result.reason).toBe("approval rejected");
    expect(t3.store.get(key)).toEqual({ outcome: "reject", run: result.id });
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.comments[0]?.body).toContain("rejected this request");
    expect(tracker.calls.some(c => /^(add|remove) /.test(c))).toBe(false);
    tracker.unavailable.clear();
    await t3.execute("acme-intake", tick);
    expect(t3.registry).toHaveLength(0);
  });

  test("an arbitrary manual key retains its approved event across a blocker before the first write", async () => {
    const { t3, tracker } = pending();
    const first = await t3.execute("acme-approval", payload(5), {
      agents: { decide: human },
      asks: {
        get "human-approval"() {
          expect(t3.store.get(key)).toMatchObject({ outcome: "asking" });
          tracker.unavailable.set(5, "blocked");
          return { choice: "approve", answeredBySession: "app" };
        },
      },
    });
    expect(first.outcome).toBe("paused");
    expect(t3.store.get(key)).toEqual({ run: first.id, outcome: "applying" });
    expect(tracker.comments).toHaveLength(0);
    t3.registry.push({ id: first.id, workflow: "acme-approval", key: "manual-5", status: "paused", payload: payload(5) });
    tracker.unavailable.clear();
    await t3.execute("acme-intake", tick);
    expect(t3.registry).toHaveLength(1);
    const resumed = await t3.execute("acme-approval", payload(5), {}, first);
    expect(resumed.value).toEqual({ issue: 5, approved: "human" });
    expect(t3.store.get(key)).toEqual({ run: first.id, outcome: "approve" });
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.calls.filter(c => /^(add|remove) /.test(c))).toEqual(["add 5 planned", "remove 5 approval-needed"]);
  });

  test("an existing question owner prevents a competing manual prompt or decision", async () => {
    for (const decision of [human, () => verdict()]) {
      const { t3, tracker } = pending();
      const owner = { run: "manual-owner", outcome: "asking" };
      const result = await t3.execute("acme-approval", request, {
        agents: { decide: () => { t3.store.set(key, owner); return decision(); } },
      });
      expect(result.outcome).toBe("stopped");
      expect(result.journal.some(e => e.kind === "ask")).toBe(false);
      expect(t3.store.get(key)).toEqual(owner);
      expect(tracker.comments).toHaveLength(0);
    }
  });

  test("a blocker between writes preserves the decision and resumes only the missing label change", async () => {
    const { t3, tracker } = pending();
    const add = tracker.addLabel.bind(tracker);
    tracker.addLabel = async (number, label) => {
      await add(number, label);
      tracker.unavailable.set(number, "blocked");
    };
    const first = await t3.execute("acme-approval", request, {
      agents: { decide: human }, asks: { "human-approval": { choice: "approve", answeredBySession: "app" } },
    });
    expect(first.outcome).toBe("paused");
    expect(t3.store.get(key)).toMatchObject({ outcome: "applying" });
    expect(tracker.calls).not.toContain("remove 5 approval-needed");
    tracker.unavailable.clear();
    await t3.execute("acme-intake", tick);
    expect(t3.registry).toHaveLength(0);
    const resumed = await t3.execute("acme-approval", request, {}, first);
    expect(resumed.value).toEqual({ issue: 5, approved: "human" });
    expect(t3.store.get(key)).toEqual({ outcome: "approve", run: first.id });
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.calls.filter(c => /^(add|remove) /.test(c))).toEqual(["add 5 planned", "remove 5 approval-needed"]);
  });

  test("technical failures use bounded durable backoff, then offer only retry or hold", async () => {
    const { t3, tracker } = pending();
    const result = await t3.execute("acme-approval", request, {
      agents: {
        decide: () => verdict({ outcome: "human-required", councilInput: "unsupported serviceTier" }),
        "retry/1/decide": unavailable,
        "retry/2/decide": unavailable,
      },
      asks: { "recover-approval": { choice: "retry", answeredBySession: "app" } },
    });
    expect(result.outcome).toBe("stopped");
    expect(result.journal.filter(e => e.kind === "sleep").map(e => e.options)).toEqual(["5 minutes", "30 minutes"]);
    expect(result.journal.filter(e => e.kind === "within").map(e => e.options.limit)).toEqual([10, 10, 10]);
    expect(result.steps.filter(name => name.endsWith("admission/0"))).toHaveLength(3);
    const asks = result.journal.filter(e => e.kind === "ask");
    expect(asks.map(e => e.name)).toEqual(["recover-approval"]);
    expect(asks[0]?.options).toMatchObject({
      kind: "approval-recovery", choices: ["retry", "hold"], links: [{ label: "acme/app#5", url: request.url }],
      data: { ipd: { event: 91, threadId: `thread-${result.id}-retry/2/decide` }, diagnostic: "Weekly Council limit" },
    });
    expect(asks[0]?.options.data.body).toContain("Neither choice approves");
    expect(asks[0]?.options.data.body).toContain("Weekly Council limit");
    expect(agentCall(result.journal, "retry/2/decide")?.options.brief).toContain("retry or hold automation");
    expect(t3.store.has(key)).toBe(false);
    expect(tracker.comments).toHaveLength(0);
    expect(tracker.calls.some(c => /^(add|remove) /.test(c))).toBe(false);
    await t3.execute("acme-intake", tick);
    expect(t3.registry.map(r => r.payload)).toMatchObject([{ number: 5, event: 91 }]);
  });

  test("a successful retry releases once, ignoring later attempts for a settled event", async () => {
    const { t3, tracker } = pending();
    const script = { agents: { decide: unavailable, "retry/1/decide": () => verdict() } };
    const first = await t3.execute("acme-approval", request, script);
    expect(first.value).toEqual({ issue: 5, approved: "council" });
    expect(first.journal.some(e => e.kind === "ask")).toBe(false);
    const duplicate = await t3.execute("acme-approval", request, script);
    expect(duplicate.journal.some(e => e.kind === "agent")).toBe(false);
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.calls.filter(c => c === "add 5 planned")).toHaveLength(1);
  });

  test("a replaced request during backoff cannot start another agent or ask", async () => {
    const { t3, tracker } = pending();
    const result = await t3.execute("acme-approval", request, {
      agents: { decide: () => { tracker.events.set(5, 92); return unavailable(); } },
    });
    expect(result.outcome).toBe("stopped");
    expect(result.journal.filter(e => ["ask", "agent"].includes(e.kind)).map(e => e.name)).toEqual(["decide"]);
    expect(tracker.comments).toHaveLength(0);
  });

  test("missing session evidence cannot approve, even with an explicit choice", async () => {
    const { t3, tracker } = pending();
    const result = await t3.execute("acme-approval", request, {
      agents: { decide: human },
      asks: { "human-approval": { choice: "approve" }, "recover-approval": { choice: "hold", answeredBySession: "app" } },
    });
    expect(result.journal.filter(e => e.kind === "ask").map(e => e.name)).toEqual(["human-approval", "recover-approval"]);
    expect(tracker.comments).toHaveLength(0);
    expect(t3.store.get(key)).toEqual({ outcome: "hold", run: result.id });
    await t3.execute("acme-intake", tick);
    expect(t3.registry).toHaveLength(0);
  });

  test("a lost comment response resumes without asking twice, re-running Council or duplicating the release", async () => {
    const { t3, tracker } = pending();
    const comment = tracker.comment.bind(tracker);
    tracker.comment = async (n, body) => { await comment(n, body); throw new Error("response lost"); };
    const first = await t3.execute("acme-approval", request, {
      agents: { decide: unavailable, "retry/1/decide": human },
      asks: { "human-approval": { choice: "approve", answeredBySession: "app" } },
    });
    expect(first.outcome).toBe("paused");
    expect(t3.store.get(key)).toMatchObject({ outcome: "applying" });
    const question = first.journal.find(e => e.kind === "ask")?.options;
    expect(question.data.body).toContain("Enable option B for staff only?");
    expect(question.data.ipd.threadId).toBe(`thread-${first.id}-retry/1/decide`);
    const resumed = await t3.execute("acme-approval", request, {}, first);
    expect(resumed.value).toEqual({ issue: 5, approved: "human" });
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.comments[0]?.body).toContain("Enable option B for staff only?");
    expect(tracker.calls.filter(c => c === "add 5 planned")).toHaveLength(1);
    expect(t3.store.get(key)).toMatchObject({ outcome: "approve" });
  });

  test("a paused release cannot remove a new approval request on resume", async () => {
    const { t3, tracker } = pending();
    const add = tracker.addLabel.bind(tracker);
    tracker.addLabel = async () => { throw new Error("offline"); };
    const first = await t3.execute("acme-approval", request, { agents: { decide: () => verdict() } });
    expect(first.outcome).toBe("paused");
    tracker.events.set(5, 92);
    tracker.addLabel = add;
    const resumed = await t3.execute("acme-approval", request, {}, first);
    expect(resumed.outcome).toBe("stopped");
    expect(tracker.calls.some(c => /^(add|remove) /.test(c))).toBe(false);
    expect(t3.store.has("issue-pool/acme/approval/5/92")).toBe(false);
  });

  test("an exhausted decision provider opens recovery even without a thread", async () => {
    const { t3, tracker } = pending();
    const result = await t3.execute("acme-approval", request, {
      agents: { decide: () => { throw new Error("turn was cut short"); } },
      asks: { "recover-approval": { choice: "retry", answeredBySession: "app" } },
    });
    expect(result.journal.find(e => e.kind === "ask")?.options).toMatchObject({
      kind: "approval-recovery", data: { ipd: { threadId: null } },
    });
    expect([...t3.store.values()]).toContain(Number.MAX_SAFE_INTEGER);
    expect(tracker.comments).toHaveLength(0);
  });

  test("sleeping and recovering approvals retain ownership without occupying agent slots", async () => {
    const { t3 } = setup(baseConfig(), new FakeTracker([issue(1), issue(2), issue(3), issue(4)]));
    t3.registry.push(
      { id: "x", workflow: "acme-approval", key: "issue/1/approval/1/", status: "waiting", payload: {}, kind: "approval-recovery" },
      { id: "y", workflow: "acme-approval", key: "issue/2/approval/2/", status: "waiting", payload: {}, detail: "sleep council-backoff/1" },
    );
    const result = await t3.execute("acme-intake", tick);
    expect(result.steps.slice(-2)).toEqual(["start/worker/3", "start/worker/4"]);
  });
});

describe("intake", () => {
  const tick = { scheduledAt: "2026-12-08T10:00:00.000Z" };
  const signal = (key: string, overrides: Partial<Signal> = {}): Signal => ({
    source: "posthog",
    key,
    title: `Error ${key}`,
    evidence: `evidence for ${key}`,
    observedAt: "2026-12-08T09:00:00Z",
    priority: "normal",
    ...overrides,
  });

  test("skips quietly when nothing is filed or started", async () => {
    const { t3 } = setup();
    const result = await t3.execute("acme-intake", tick);
    expect(result).toMatchObject({ outcome: "skipped", reason: "no new work" });
    expect(result.steps).toEqual(["repository", "dispatch-plan"]);
  });

  test("starts workers priority-first within free capacity, keyed per issue", async () => {
    const tracker = new FakeTracker([issue(3), issue(9, { priority: true, labels: ["urgent", "planned"] }), issue(4)]);
    const { t3 } = setup(baseConfig(), tracker);
    const result = await t3.execute("acme-intake", tick);
    expect(result.outcome).toBe("completed");
    expect(result.steps).toEqual(["repository", "dispatch-plan", "start/worker/9", "start/worker/3"]);
    expect(t3.registry.map((r) => [r.workflow, r.key, r.subject])).toEqual([
      ["acme-worker", runKeys.worker(9, result.id), "https://github.com/acme/app/issues/9"],
      ["acme-worker", runKeys.worker(3, result.id), "https://github.com/acme/app/issues/3"],
    ]);
  });

  test("shares a fresh dispatch limit across approvals and workers, ignoring skipped candidates", async () => {
    const tracker = new FakeTracker([
      issue(1, { priority: true, labels: ["urgent", "planned"] }),
      issue(2, { priority: true, approval: true, labels: ["urgent", "approval-needed"] }),
      issue(3),
      issue(4),
    ]);
    tracker.unavailable.set(1, "claimed");
    tracker.events.set(2, 111);
    const { t3 } = setup(baseConfig({ admission: { maxWorkers: 10, maxDispatchesPerRound: 1 } }), tracker);
    const first = await t3.execute("acme-intake", tick);
    expect(first.steps).toEqual(["repository", "dispatch-plan", "start/approval/2"]);
    expect(tracker.calls).toContain("available worker 1");
    const next = await t3.execute("acme-intake", tick);
    expect(next.steps).toEqual(["repository", "dispatch-plan", "start/worker/3"]);
  });

  test("starts up to two eligible runs when the round limit is two", async () => {
    const tracker = new FakeTracker([issue(1), issue(2), issue(3)]);
    const { t3 } = setup(baseConfig({ admission: { maxWorkers: 10, maxDispatchesPerRound: 2 } }), tracker);
    const result = await t3.execute("acme-intake", tick);
    expect(result.steps).toEqual(["repository", "dispatch-plan", "start/worker/1", "start/worker/2"]);
  });

  test("a larger round limit cannot exceed free worker places", async () => {
    const tracker = new FakeTracker([issue(1), issue(2), issue(3)]);
    const { t3 } = setup(baseConfig({ admission: { maxWorkers: 2, maxDispatchesPerRound: 3 } }), tracker);
    t3.registry.push({ id: "old", workflow: "acme-worker", key: "issue/1/worker/x/", status: "running", payload: {} });
    const result = await t3.execute("acme-intake", tick);
    expect(result.steps).toEqual(["repository", "dispatch-plan", "start/worker/2"]);
  });

  test("counts active runs against capacity and never doubles up on an issue", async () => {
    const tracker = new FakeTracker([issue(3), issue(4), issue(5)]);
    const { t3 } = setup(baseConfig(), tracker);
    t3.registry.push({ id: "old", workflow: "acme-worker", key: "issue/3/worker/x/", status: "running", payload: {} });
    t3.registry.push({ id: "done", workflow: "acme-worker", key: "issue/4/worker/y/", status: "completed", payload: {} });
    const result = await t3.execute("acme-intake", tick);
    expect(result.steps).toEqual(["repository", "dispatch-plan", "start/worker/4"]);
  });

  test("approval waiting on a human frees its agent slot", async () => {
    const tracker = new FakeTracker([issue(3), issue(4)]);
    const { t3 } = setup(baseConfig(), tracker);
    t3.registry.push({ id: "a", workflow: "acme-approval", key: "issue/8/approval/1/", status: "waiting", payload: {}, kind: "approval" });
    t3.registry.push({ id: "b", workflow: "acme-approval", key: "issue/9/approval/1/", status: "running", payload: {} });
    const result = await t3.execute("acme-intake", tick);
    expect(result.steps).toEqual(["repository", "dispatch-plan", "start/worker/3"]);
  });

  test("re-dispatches an approval the host guard stopped, but never re-asks a decided request", async () => {
    const tracker = new FakeTracker([
      issue(6, { approval: true, labels: ["approval-needed"] }),
      issue(7, { approval: true, labels: ["approval-needed"] }),
    ]);
    tracker.events.set(6, 111);
    tracker.events.set(7, 222);
    let memoryMiB = 64_000;
    const probe: HostProbe = { ...roomyHost, memoryMiB: async () => memoryMiB };
    const { t3 } = setup(baseConfig(), tracker, probe);

    const first = await t3.execute("acme-intake", tick);
    expect(first.steps).toEqual(["repository", "dispatch-plan", "start/approval/6", "start/approval/7"]);
    const started = t3.registry.map((r) => ({ ...r }));
    expect(started.map((r) => r.key)).toEqual([
      runKeys.approval(6, 111, first.id),
      runKeys.approval(7, 222, first.id),
    ]);
    expect(started[0]?.payload).toMatchObject({ number: 6, event: 111 });

    const human = verdict({ classification: "human-required", outcome: "human-required" });
    const deferred = await t3.execute("acme-approval", started[1]?.payload, {
      agents: { decide: () => human },
      asks: { "human-approval": { answeredBySession: "app", choice: "defer" } },
    });
    expect(deferred.steps.at(-1)).toBe("settle");
    memoryMiB = 1024;
    const busy = await t3.execute("acme-approval", started[0]?.payload);
    expect(busy.outcome).toBe("stopped");
    expect(busy.steps).not.toContain("settle");
    for (const r of t3.registry) r.status = "stopped";

    memoryMiB = 64_000;
    const second = await t3.execute("acme-intake", { scheduledAt: "2026-12-08T10:05:00.000Z" });
    expect(second.steps).toEqual(["repository", "dispatch-plan", "start/approval/6"]);
    expect(t3.registry.at(-1)?.key).toBe(runKeys.approval(6, 111, second.id));
    expect((second.value as { skipped: string[] }).skipped).toEqual(["#7: approval request 222 already handled"]);
  });

  test("every decided approval path settles its request; a manual start without an event still runs", async () => {
    const human = verdict({ classification: "human-required", outcome: "human-required" });
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ agents: { decide: () => verdict() } }, "council"],
      [{ agents: { decide: () => human }, asks: { "human-approval": { answeredBySession: "app", choice: "approve" } } }, "approve"],
      [{ agents: { decide: () => human }, asks: { "human-approval": { answeredBySession: "app", choice: "reject" } } }, "reject"],
      [{ agents: { decide: () => human } }, "timeout"],
    ];
    for (const [script, outcome] of cases) {
      const tracker = new FakeTracker();
      tracker.events.set(5, 9);
      const { t3 } = setup(baseConfig(), tracker);
      const result = await t3.execute("acme-approval", { ...payload(5), event: 9 }, script);
      expect({ outcome, value: t3.store.get("issue-pool/acme/approval/5/9") }).toEqual({
        outcome,
        value: { outcome, run: result.id },
      });
    }
    const { t3 } = manualApproval();
    const manual = await t3.execute("acme-approval", payload(5), { agents: { decide: () => verdict() } });
    expect(manual.outcome).toBe("completed");
    expect(t3.store.get("issue-pool/acme/approval/5/91")).toMatchObject({ outcome: "council" });
  });

  test("runs each collector in its own step, files capped issues once, and survives a failing collector", async () => {
    const tracker = new FakeTracker();
    const config = baseConfig({
      intake: {
        maxIssuesPerPass: 2,
        poolLabel: "issue-pool",
        collectors: [
          { name: "posthog", collect: async () => [signal("a"), signal("b"), signal("c")] },
          {
            name: "broken",
            collect: async () => {
              throw new Error("boom");
            },
          },
        ],
      },
      admission: { maxWorkers: 1 },
    });
    const { t3 } = setup(config, tracker);
    const first = await t3.execute("acme-intake", tick);
    expect(first.outcome).toBe("completed");
    expect(first.steps.slice(0, 4)).toEqual(["repository", "collect/posthog", "collect/broken", "intake-plan"]);
    const value = first.value as { filed: number; deferred: string[]; failedSources: string[] };
    expect(value.filed).toBe(2);
    expect(value.deferred).toEqual(["c"]);
    expect(value.failedSources).toEqual(["broken: boom"]);
    const created = tracker.issues.map((i) => i.title);
    expect(created).toEqual(["Error a", "Error b"]);
    expect(tracker.issues[0]?.body).toContain(sourceMarker("a"));
    expect(tracker.issues[0]?.labels).toEqual(["issue-pool"]);

    const second = await t3.execute("acme-intake", { scheduledAt: "2026-12-08T10:05:00.000Z" });
    expect(tracker.issues.map((i) => i.title)).toEqual(["Error a", "Error b", "Error c"]);
    expect((second.value as { filed: number }).filed).toBe(1);
  });

  test("a filing whose response was lost does not pause intake or file twice", async () => {
    const tracker = new FakeTracker();
    const config = baseConfig({
      intake: { collectors: [{ name: "posthog", collect: async () => [signal("a")] }] },
    });
    const { t3 } = setup(config, tracker);
    const originalCreate = tracker.createIssue.bind(tracker);
    let crash = true;
    tracker.createIssue = async (input) => {
      const created = await originalCreate(input);
      if (crash) {
        crash = false;
        throw new Error("lost response");
      }
      return created;
    };
    const first = await t3.execute("acme-intake", tick);
    expect(first.outcome).toBe("completed");
    expect((first.value as { failures: string[] }).failures).toEqual(["file a: lost response"]);
    const second = await t3.execute("acme-intake", { scheduledAt: "2026-12-08T10:05:00.000Z" });
    expect(second.outcome).not.toBe("paused");
    expect(tracker.issues.map((i) => i.title)).toEqual(["Error a"]);
  });

  test("a filing step reuses an open issue for the same source filed after planning", async () => {
    const tracker = new FakeTracker();
    const config = baseConfig({
      intake: { collectors: [{ name: "posthog", collect: async () => [signal("a")] }] },
    });
    const { t3 } = setup(config, tracker);
    const list = tracker.listIssues.bind(tracker);
    let planned = false;
    tracker.listIssues = async () => {
      const issues = await list();
      if (!planned) {
        planned = true;
        // Someone files the same source right after this pass planned.
        tracker.issues = [...tracker.issues, issue(77, { body: sourceMarker("a"), labels: ["issue-pool"] })];
      }
      return issues;
    };
    const result = await t3.execute("acme-intake", tick);
    expect(result.outcome).toBe("completed");
    expect(tracker.calls.filter((c) => c.startsWith("create"))).toEqual([]);
    expect(t3.store.get(`issue-pool/acme/intake/${[...t3.store.keys()].find((k) => k.includes("/intake/"))?.split("/intake/")[1]}`)).toMatchObject({ issue: 77 });
  });

  test("posts unseen append evidence once on the open match", async () => {
    const existing = issue(40, { body: `report\n${sourceMarker("a")}\n<!-- legacy-b -->`, labels: ["issue-pool"] });
    const tracker = new FakeTracker([existing]);
    tracker.unavailable.set(40, "claimed");
    const config = baseConfig({
      intake: {
        collectors: [
          {
            name: "nightly",
            collect: async () => [
              signal("a", { appendEvidence: [{ marker: "<!-- run:1 -->", body: "- run 1" }] }),
              // A second signal matching the same issue with the same run evidence.
              signal("b", {
                legacyMarkers: ["<!-- legacy-b -->"],
                appendEvidence: [{ marker: "<!-- run:1 -->", body: "- run 1" }],
              }),
            ],
          },
        ],
      },
    });
    const { t3 } = setup(config, tracker);
    const first = await t3.execute("acme-intake", tick);
    expect((first.value as { appended: number }).appended).toBe(1);
    expect(tracker.comments).toEqual([{ issue: 40, body: "<!-- run:1 -->\n- run 1" }]);
    await t3.execute("acme-intake", tick);
    expect(tracker.comments).toHaveLength(1);
  });
});

describe("capacity, outages and rechecks", () => {
  const tick = { scheduledAt: "2026-12-08T11:00:00.000Z" };
  const human = verdict({ classification: "human-required", outcome: "human-required" });

  test("a host-wide launch gap holds back a second agent until the first shows in host readings", async () => {
    const closed = withoutHistory(new FakeTracker([issue(1, { state: "closed" }), issue(2, { state: "closed" })]));
    const { t3, tracker } = setup(baseConfig(), closed);
    expect((await t3.execute("acme-worker", payload(1), workDone)).outcome).toBe("completed");
    const second = await t3.execute("acme-worker", payload(2), workDone);
    expect(second).toMatchObject({ outcome: "stopped" });
    expect(second.reason).toContain("another agent started less than 120s ago");
    expect(t3.store.has("issue-pool/host/last-launch")).toBe(true);
    expect(tracker.calls).not.toContain("add 2 pool:claimed");
    const relaxed = setup(baseConfig({ admission: { minLaunchGapSeconds: 0 } }), closed);
    await relaxed.t3.execute("acme-worker", payload(1), workDone);
    expect((await relaxed.t3.execute("acme-worker", payload(2), workDone)).outcome).toBe("completed");
  });

  test("a busy host makes intake start nothing", async () => {
    const busy: HostProbe = { ...roomyHost, loadPercent: async () => 99 };
    const { t3 } = setup(baseConfig(), new FakeTracker([issue(3)]), busy);
    const result = await t3.execute("acme-intake", tick);
    expect(result).toMatchObject({ outcome: "skipped" });
    expect(t3.registry).toEqual([]);
  });

  test("paused runs block their issue but give their capacity back", async () => {
    const { t3 } = setup(baseConfig(), new FakeTracker([issue(3), issue(4), issue(5)]));
    t3.registry.push({ id: "p", workflow: "acme-worker", key: "issue/3/worker/x/", status: "paused", payload: {} });
    const result = await t3.execute("acme-intake", tick);
    expect(result.steps).toEqual(["repository", "dispatch-plan", "start/worker/4", "start/worker/5"]);
  });

  test("intake stops instead of pausing when GitHub is unreachable", async () => {
    const tracker = new FakeTracker([issue(3)]);
    tracker.resolveRepository = async () => {
      throw new Error("gh api failed with exit status 1");
    };
    const { t3 } = setup(baseConfig(), tracker);
    expect(await t3.execute("acme-intake", tick)).toMatchObject({
      outcome: "stopped",
      reason: "repository check failed: gh api failed with exit status 1",
    });
    const listing = new FakeTracker([issue(3)]);
    listing.listIssues = async () => {
      throw new Error("timeout");
    };
    const second = setup(baseConfig(), listing);
    expect(await second.t3.execute("acme-intake", tick)).toMatchObject({
      outcome: "stopped",
      reason: "dispatch failed: timeout",
    });
  });

  test("a failed step drops the cached services so the next step rebuilds them", async () => {
    const t3 = createFakeT3();
    const tracker = new FakeTracker();
    tracker.isAvailable = async () => {
      throw new Error("401");
    };
    const invalidated: PoolConfig[] = [];
    const services = Object.assign(async () => ({ run: async () => "", tracker, actor: null }), {
      invalidate: (config: PoolConfig) => void invalidated.push(config),
    });
    const config = baseConfig();
    registerPoolWorkflows(t3.globals, config, { projectRoot, services, hostProbe: roomyHost });
    expect((await t3.execute("acme-worker", payload(1), workDone)).outcome).toBe("paused");
    expect(invalidated).toEqual([config]);
  });

  test("consensus without Council input goes to the human", async () => {
    const { t3 } = manualApproval();
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => verdict({ councilInput: "" }) },
      asks: { "human-approval": { answeredBySession: "app", choice: "defer" } },
    });
    expect(result).toMatchObject({ outcome: "stopped", reason: "approval deferred" });
    expect(result.journal.some((e) => e.kind === "ask")).toBe(true);
  });

  test("approval does not release when the request changed while the human decided", async () => {
    const tracker = new FakeTracker();
    tracker.events.set(5, 9);
    const { t3 } = setup(baseConfig(), tracker);
    const available = tracker.isAvailable.bind(tracker);
    tracker.isAvailable = async (number, kind) => {
      if (tracker.calls.filter(c => c === "available approval 5").length === 2) tracker.events.set(5, 10);
      return available(number, kind);
    };
    const result = await t3.execute("acme-approval", { ...payload(5), event: 9 }, {
      agents: { decide: () => human },
      asks: { "human-approval": { answeredBySession: "app", choice: "approve" } },
    });
    expect(result).toMatchObject({ outcome: "stopped", reason: "approval request changed before release" });
    expect(tracker.calls.some((c) => c.startsWith("add") || c.startsWith("remove") || c.startsWith("comment"))).toBe(
      false,
    );
    expect(t3.store.get("issue-pool/acme/approval/5/9")).toMatchObject({ outcome: "superseded" });
    expect(t3.store.has("issue-pool/acme/approval/5/10")).toBe(false);
  });

  test("the decide agent gets finite timing defaults and the ask keeps its own timeout", async () => {
    const { t3 } = manualApproval(baseConfig({ approval: { brief: () => "b", timeout: "3 days", agentTimeout: "1 hour" } }));
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => human },
      asks: { "human-approval": { answeredBySession: "app", choice: "defer" } },
    });
    expect(agentCall(result.journal, "decide")?.options).toMatchObject({ timeout: "1 hour", quiet: "45 minutes" });
    expect(result.journal.find((e) => e.kind === "ask")?.options.timeout).toBe("3 days");
  });
});

describe("automatic worker recovery", () => {
  const blocked = () => ({
    status: "blocked", summary: "Preview unavailable", providerExhausted: false,
    retryReason: "preview", pullRequests: ["https://github.com/acme/app/pull/42"],
  });
  const recovering = () => setup(baseConfig({
    worker: { ...baseConfig().worker, autoRecover: true },
    admission: { maxWorkers: 1, minLaunchGapSeconds: 0 },
  }), new FakeTracker([issue(1), issue(2)]));

  test("continues only the original thread, rechecks admission and releases on closure", async () => {
    const { t3, tracker } = recovering();
    const result = await t3.execute("acme-worker", payload(1), { agents: {
      work: blocked, "retry/1/work": blocked, "retry/2/work": () => {
        Object.assign(tracker.issues[0]!, { state: "closed" });
        return workDone.agents.work();
      },
    } });
    expect(result.outcome).toBe("completed");
    expect(result.journal.filter(e => e.kind === "sleep").map(e => e.options)).toEqual(["10 minutes", "30 minutes"]);
    for (const n of [1, 2]) {
      const options = agentCall(result.journal, `retry/${n}/work`)?.options;
      expect(options.thread.threadId).toBe(`thread-${result.id}-work`);
      expect(options.workspace).toBeUndefined();
      expect(result.steps).toContain(`retry/${n}/admission/0`);
    }
    expect(tracker.calls.filter(x => x.startsWith("add "))).toEqual(["add 1 pool:claimed"]);
    expect(tracker.issues[0]?.claimed).toBe(false);
    expect(result.journal.some(e => e.kind === "ask")).toBe(false);
  });

  test("bounded retries produce a single actionable fallback and replay without relaunching", async () => {
    const { t3 } = recovering();
    const result = await t3.execute("acme-worker", payload(1), {
      agents: { work: blocked, "retry/1/work": blocked, "retry/2/work": blocked },
    });
    expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(3);
    const asks = result.journal.filter(e => e.kind === "ask");
    expect(asks).toHaveLength(1);
    expect(asks[0]?.options.data.body).toContain("Preview unavailable");
    const replay = await t3.execute("acme-worker", payload(1), {}, result);
    expect(replay.steps).toEqual(result.steps);
    expect(replay.outcome).toBe("stopped");
  });

  test("refuses ambiguous, human, provider and cancellation cases", async () => {
    for (const change of [{ retryReason: undefined }, { status: "needs-human" }, { providerExhausted: true },
      { pullRequests: ["https://github.com/other/app/pull/1"] }]) {
      const { t3 } = recovering();
      const result = await t3.execute("acme-worker", payload(1), { agents: { work: () => ({ ...blocked(), ...change }) } });
      expect(result.journal.some(e => e.kind === "sleep")).toBe(false);
      expect(result.journal.some(e => e.kind === "ask")).toBe(true);
    }
    for (const reason of ["the agent's turn was stopped: cancelled", "the agent's turn was cut short: failed; its turn could not be stopped"]) {
      const { t3 } = recovering();
      const result = await t3.execute("acme-worker", payload(1), { failures: { work: reason } });
      expect(result.journal.some(e => e.kind === "sleep")).toBe(false);
    }
  });

  test("a confirmed dead turn gets one probe after cooldown, then holds", async () => {
    const { t3 } = recovering();
    const key = "issue-pool/cooldown/acme/app/default";
    const failure = "the agent's turn was cut short: failed";
    const result = await t3.execute("acme-worker", payload(1), {
      failures: { work: failure, "retry/1/work": failure },
      afterSleep: () => {
        expect(t3.store.get(key)).toBeLessThan(Number.MAX_SAFE_INTEGER);
        t3.store.set(key, 0);
      },
    });
    expect(result.journal.filter(e => e.kind === "sleep").map(e => e.options)).toEqual(["30 minutes"]);
    expect(result.steps).toContain("retry/1/provider-backoff");
    expect(t3.store.get(key)).toBe(Number.MAX_SAFE_INTEGER);
  });

  test("rechecks live ownership, eligibility, cooldown and closure after sleep", async () => {
    for (const condition of ["changed", "closed", "blocked", "cooling"]) {
      const { t3, tracker } = recovering();
      const result = await t3.execute("acme-worker", payload(1), {
        agents: { work: blocked }, afterSleep: () => {
          if (condition === "changed") tracker.workerClaimEvent = async () => 82;
          if (condition === "closed") Object.assign(tracker.issues[0]!, { state: "closed" });
          if (condition === "cooling") t3.store.set("issue-pool/cooldown/acme/app/default", Number.MAX_SAFE_INTEGER);
          if (condition === "blocked" || condition === "closed") tracker.unavailable.set(1, condition);
        },
      });
      expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
      expect(result.journal.some(e => e.kind === "ask")).toBe(["blocked", "cooling"].includes(condition));
      expect(tracker.issues[0]?.claimed).toBe(condition !== "closed");
      if (condition === "changed") expect(result.outcome).toBe("paused");
    }
  });

  test("a paused claim lookup cannot adopt a replacement on replay", async () => {
    const { tracker, t3 } = recovering();
    let boundary = 73;
    tracker.workerClaimBoundary = async () => boundary;
    tracker.workerClaimEvent = async () => { throw new Error("offline"); };
    const paused = await t3.execute("acme-worker", payload(1));
    expect(paused.outcome).toBe("paused");
    boundary = 75;
    tracker.workerClaimEvent = async (_, before) => before === boundary ? 76 : null;
    const replay = await t3.execute("acme-worker", payload(1), { agents: { work: blocked } }, paused);
    expect(replay.outcome).toBe("paused");
    expect(replay.journal.some(e => e.kind === "agent")).toBe(false);
    expect(tracker.calls.filter(x => x.startsWith("add "))).toHaveLength(1);
  });

  test("replaying claim verification rechecks assignments, human approval and live blockers", async () => {
    for (const change of ["assignment", "approval", "blocked", "control"]) {
      const { tracker, t3 } = recovering();
      tracker.workerClaimEvent = async () => { throw new Error("offline at claim-event"); };
      const paused = await t3.execute("acme-worker", payload(1));
      expect(paused.steps.at(-1)).toBe("claim");
      tracker.workerClaimEvent = async () => 81;
      if (change === "assignment") Object.assign(tracker.issues[0]!, { assignees: ["other"] });
      if (change === "approval") Object.assign(tracker.issues[0]!, { approval: true });
      if (change === "blocked") tracker.unavailable.set(1, "blocked");
      const replay = await t3.execute("acme-worker", payload(1), workDone, paused);
      expect(replay.journal.some(e => e.kind === "agent")).toBe(change === "control");
      expect(tracker.calls.filter(x => x.startsWith("add "))).toHaveLength(1);
    }
  });

  test("a failed add cannot adopt a later claim retained by the same GitHub actor", async () => {
    const { t3, tracker } = recovering();
    const add = tracker.addLabel.bind(tracker);
    tracker.addLabel = async () => { throw new Error("offline at add"); };
    const first = await t3.execute("acme-worker", payload(1));
    expect(first.outcome).toBe("paused");
    expect(first.steps.at(-1)).toBe("claim-boundary");
    expect(first.journal.some(e => e.name === "acme:claim:1" && e.options.limit === 1)).toBe(true);
    tracker.addLabel = add;
    const second = await t3.execute("acme-worker", payload(1), {
      agents: { work: () => ({ ...blocked(), status: "needs-human" }) },
      asks: { recover: { choice: "Stop automatic work and keep the issue reserved for manual follow-up" } },
    });
    expect(second.reason).toBe("unresolved issue retained for manual follow-up");
    const replay = await t3.execute("acme-worker", payload(1), { agents: { work: blocked } }, first);
    expect(replay.outcome).toBe("paused");
    expect(replay.journal.some(e => e.kind === "agent")).toBe(false);
    expect(tracker.calls.filter(x => x.startsWith("add "))).toHaveLength(1);
    Object.assign(tracker.issues[0]!, { claimed: false });
    tracker.workerClaimBoundary = async () => 92;
    const changed = await t3.execute("acme-worker", payload(1), {}, first);
    expect(changed.outcome).toBe("paused");
    expect(tracker.calls.filter(x => x.startsWith("add "))).toHaveLength(1);
  });

  test("rejects conflicting manual worker identities before claiming and accepts matching comment links", async () => {
    for (const url of [payload(2).url, "https://github.com/elsewhere/app/issues/1", "https://github.com/acme/app/pull/1"]) {
      const { tracker, t3 } = recovering();
      const result = await t3.execute("acme-worker", { ...payload(1), url }, { agents: { work: blocked } });
      expect(result.outcome).toBe("stopped");
      expect(result.journal.some(e => e.kind === "agent")).toBe(false);
      expect(tracker.calls).toEqual([]);
    }
    const { t3 } = recovering();
    const result = await t3.execute("acme-worker", {
      ...payload(1), url: "https://github.com/Acme/App/issues/1/?view=1#issuecomment-456",
    }, { agents: { work: blocked, "retry/1/work": workDone.agents.work } });
    expect(agentCall(result.journal, "retry/1/work")).toBeDefined();
  });

  test("respects new duplicate assignments and active sibling runs during backoff", async () => {
    for (const owner of ["manual", "standard", "assigned", "comment", "unknown", "conflict", "foreign-title"]) {
      const assigned = owner === "assigned";
      const { tracker, t3 } = recovering();
      const body = sourceMarker("same");
      Object.assign(tracker.issues[0]!, { body });
      const result = await t3.execute("acme-worker", payload(1), {
        agents: { work: blocked },
        afterSleep: () => {
          Object.assign(tracker.issues[1]!, { body, assignees: assigned ? ["other"] : [] });
          if (!assigned) t3.registry.push({ id: "another", workflow: "acme-worker",
            title: owner === "unknown" ? "" : owner === "foreign-title" ? "other/repo#3 test" : "acme/app#2 test",
            key: owner === "standard" ? "issue/2/worker/old/" : "manual-2",
            subject: owner === "unknown" ? null : { kind: "url",
              url: payload(owner === "conflict" || owner === "foreign-title" ? 3 : 2).url + (owner === "comment" ? "?view=1#issuecomment-456" : "") },
            status: "paused", payload: payload(2) });
        },
      });
      expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
      expect(result.journal.some(e => e.kind === "ask")).toBe(true);
    }
  });

  test("sleeping workers retain issue ownership without consuming an intake place", async () => {
    const { t3 } = recovering();
    t3.registry.push({ id: "old", workflow: "acme-worker", key: "issue/1/worker/old/", status: "waiting",
      detail: "sleep worker-backoff/1", payload: payload(1) });
    expect((await t3.execute("acme-intake", tick)).steps).toContain("start/worker/2");
  });
});

describe("worker decisions in Workflows → Needs you", () => {
  const request = () => ({
    status: "needs-human", question: "Which formats should the export support?",
    choices: ["CSV only", "CSV and JSON"], recommendation: "CSV only for the first release",
    summary: "Both formats can use the existing export service.", pullRequests: [],
  });
  const answer = { choice: "CSV only", answeredBySession: "app", reason: "Keep it small" };
  const fixture = () => setup(baseConfig({ admission: { maxWorkers: 1, minLaunchGapSeconds: 0 } }),
    new FakeTracker([issue(1), issue(2)]));

  test("asks the actual question outside the pool and resumes the same thread once, even without automatic recovery", async () => {
    const { t3, tracker } = fixture();
    let continuations = 0;
    const result = await t3.execute("acme-worker", payload(1), {
      agents: { work: request, "decision/1/work": () => {
        continuations++;
        Object.assign(tracker.issues[0]!, { state: "closed" });
        return workDone.agents.work();
      } },
      asks: { "decision/1/answer": answer },
    });
    expect(result.outcome).toBe("completed");
    const asks = result.journal.filter(e => e.kind === "ask");
    expect(asks).toHaveLength(1);
    const prompt = asks[0]?.options;
    expect(prompt.kind).toBe("worker-decision");
    expect(prompt.title).toContain(request().question);
    expect(prompt.data.body).toContain(request().recommendation);
    expect(prompt.data.body).toContain(request().summary);
    expect(prompt.data.ipd.threadId).toBe(`thread-${result.id}-work`);
    expect(prompt.choices).toEqual([...request().choices, { value: "Send my written answer", requireReason: true }, "Pause and keep ownership"]);
    const resumed = agentCall(result.journal, "decision/1/work")?.options;
    expect(resumed.thread.threadId).toBe(prompt.data.ipd.threadId);
    expect(resumed.workspace).toBeUndefined();
    expect(resumed.brief).toContain('"answer":"CSV only"');
    expect(resumed.brief).toContain("Keep it small");
    expect(tracker.issues[0]?.claimed).toBe(false);
    expect(tracker.comments).toHaveLength(0);
    const replay = await t3.execute("acme-worker", payload(1), {}, result);
    expect(replay.outcome).toBe("completed");
    expect(continuations).toBe(1);
  });

  test("a legacy summary accepts a written answer and a follow-up has its own journal key", async () => {
    const { t3 } = fixture();
    const result = await t3.execute("acme-worker", payload(1), {
      agents: {
        work: () => ({ status: "needs-human", summary: "Choose an export format", pullRequests: [] }),
        "decision/1/work": request,
      },
      asks: {
        "decision/1/answer": { ...answer, choice: "Send my written answer", reason: "Text files" },
        "decision/2/answer": { ...answer, choice: "Pause and keep ownership" },
      },
    });
    const questions = result.journal.filter(e => e.kind === "ask");
    expect(questions.map(e => e.name)).toEqual(["decision/1/answer", "decision/2/answer"]);
    expect(questions[0]?.options.title).toContain("Choose an export format");
    expect(agentCall(result.journal, "decision/1/work")?.options.brief).toContain("Text files");
    expect(agentCall(result.journal, "decision/2/work")).toBeUndefined();
  });

  test("withdrawal, forged answers, invalid choices and missing required text cannot release or continue", async () => {
    for (const response of [null, { choice: "CSV only" }, { ...answer, choice: "requeue" },
      { ...answer, choice: "Send my written answer", reason: " " }, { ...answer, choice: "Pause and keep ownership" }]) {
      const { t3, tracker } = fixture();
      const result = await t3.execute("acme-worker", payload(1), {
        agents: { work: request }, asks: { "decision/1/answer": response },
      });
      expect(result.outcome).toBe("stopped");
      expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
      expect(tracker.issues[0]?.claimed).toBe(true);
    }
  });

  test("a changed claim or new owner blocks continuation after an answer", async () => {
    for (const replaced of [false, true]) {
      const { t3, tracker } = fixture();
      const result = await t3.execute("acme-worker", payload(1), {
        agents: { work: request }, asks: { get "decision/1/answer"() {
          if (replaced) tracker.workerClaimEvent = async () => 82;
          else tracker.unavailable.set(1, "assigned");
          return answer;
        } },
      });
      expect(result.outcome).toBe("paused");
      expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
      expect(tracker.calls).not.toContain("remove 1 pool:claimed");
    }
  });

  test("pending decision keeps its issue but gives another worker the slot", async () => {
    const { t3 } = fixture();
    t3.registry.push({ id: "waiting", workflow: "acme-worker", key: "issue/1/worker/x/", status: "waiting", kind: "worker-decision", payload: {} });
    await t3.execute("acme-intake", tick);
    expect(t3.registry.map(r => r.key.split("/")[1])).toEqual(["1", "2"]);
  });
});

test("closure during a worker decision releases only the original claim and never relaunches", async () => {
  const item = issue(37);
  const { t3 } = setup(baseConfig(), new FakeTracker([item]));
  const result = await t3.execute("acme-worker", payload(37), {
    agents: { work: () => ({ status: "needs-human", summary: "Which scope?", pullRequests: [] }) },
    asks: { get "decision/1/answer"() {
      Object.assign(item, { state: "closed", closedAt: "2026-12-14T11:00:00Z" });
      return { choice: "Send my written answer", reason: "Skip it", answeredBySession: "app" };
    } },
  });
  expect(result.reason).toBe("issue closed while awaiting the worker decision");
  expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
  expect(item.claimed).toBe(false);
});

test("resuming an answered decision rechecks cooldown and host pressure without another question", async () => {
  let memory = 64000;
  const item = issue(1);
  const { t3 } = setup(baseConfig({ admission: { minLaunchGapSeconds: 0 } }), new FakeTracker([item]),
    { ...roomyHost, memoryMiB: async () => memory });
  const key = "issue-pool/cooldown/acme/app/default";
  const first = await t3.execute("acme-worker", payload(1), {
    agents: { work: () => ({ status: "needs-human", summary: "Scope?", pullRequests: [] }) },
    asks: { get "decision/1/answer"() {
      t3.store.set(key, Number.MAX_SAFE_INTEGER);
      return { choice: "Send my written answer", reason: "CSV", answeredBySession: "app" };
    } },
  });
  expect(first.outcome).toBe("paused");
  expect(first.steps).toContain("decision/1/admission/0");
  t3.store.delete(key);
  memory = 512;
  const busy = await t3.execute("acme-worker", payload(1), {}, first);
  expect(busy.outcome).toBe("paused");
  expect(agentCall(busy.journal, "decision/1/work")).toBeUndefined();
  memory = 64000;
  const resumed = await t3.execute("acme-worker", payload(1), { agents: { "decision/1/work": () => {
    Object.assign(item, { state: "closed" });
    return workDone.agents.work();
  } } }, busy);
  expect(resumed.outcome).toBe("completed");
  expect(agentCall(resumed.journal, "decision/1/work")?.options.brief).toContain('"answer":"CSV"');
  expect(resumed.journal.filter(e => e.kind === "ask")).toHaveLength(1);
});

test("answers stay recorded without relaunching when claim or PR ownership cannot be verified", async () => {
  for (const pulls of [[], ["https://github.com/acme/other/pull/42"], ["https://github.com/acme/app/pull/1", "https://github.com/acme/app/pull/2"]]) {
    const tracker = new FakeTracker([issue(1)]);
    if (!pulls.length) withoutHistory(tracker);
    const { t3 } = setup(baseConfig(), tracker);
    const result = await t3.execute("acme-worker", payload(1), {
      agents: { work: () => ({ status: "needs-human", summary: "Choose scope", pullRequests: pulls }) },
      asks: { "decision/1/answer": { choice: "Send my written answer", reason: "CSV", answeredBySession: "app" } },
    });
    expect(result.reason).toContain("answer recorded");
    expect(result.journal.find(e => e.kind === "ask")?.options.data.body).toContain("manual follow-up");
    expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
    expect(tracker.issues[0]?.claimed).toBe(true);
  }
});

describe("overlapping work owned by another PR", () => {
  const url = "https://github.com/acme/app/pull/745";
  const report = () => ({ status: "blocked", summary: "Another owner is upgrading both adapters",
    waitForPullRequest: url, providerExhausted: false, pullRequests: [] });
  const fixture = (...states: Array<"open" | "merged" | "closed">) => {
    const item = issue(1);
    const tracker = Object.assign(new FakeTracker([item, issue(2)]), {
      async pullRequestState(number: number) {
        expect(number).toBe(745);
        const state = states.shift();
        if (!state) throw new Error("unexpected PR read");
        return state;
      },
    });
    const { t3 } = setup(baseConfig({ admission: { maxWorkers: 1, minLaunchGapSeconds: 0 } }), tracker);
    const finish = () => {
      Object.assign(item, { state: "closed" });
      return workDone.agents.work();
    };
    return { t3, item, tracker, finish };
  };

  test("a verified terminal PR resumes the original worker once even with technical retries off", async () => {
    for (const state of ["closed", "merged"] as const) {
      const { t3, item, finish } = fixture("open", state, state);
      const result = await t3.execute("acme-worker", payload(1), {
        agents: { work: report, "overlap/745/2/work": finish },
        afterSleep: () => { expect(item.claimed).toBe(true); },
      });
      expect(result.outcome).toBe("completed");
      expect(result.journal.filter(e => e.kind === "sleep").map(e => e.options)).toEqual(["15 minutes"]);
      const options = agentCall(result.journal, "overlap/745/2/work")?.options;
      expect(options.thread.threadId).toBe(`thread-${result.id}-work`);
      expect(options.brief).toContain(state === "merged" ? "is merged" : "closed without merging");
      expect(item.claimed).toBe(false);
      expect(result.journal.some(e => e.kind === "ask")).toBe(false);
      const replay = await t3.execute("acme-worker", payload(1), {}, result);
      expect(replay.outcome).toBe("completed");
      expect(replay.steps).toEqual(result.steps);
    }
  });

  test.each(["(draft PR #768)", "unlinked"])("rechecks the adopted draft after merge with body %s", async body => {
    const { t3, item, tracker, finish } = fixture("open", "merged", "merged");
    const draft = "https://github.com/Acme/App/pull/768";
    const github = createIssueTracker({
      config: baseConfig(), actor: null,
      run: async ({ args }) => {
        if (args.includes("graphql")) return JSON.stringify({ data: { repository: { issue: {
          state: "OPEN", closedByPullRequestsReferences: { nodes: [] },
        } } } });
        const path = args.at(-1);
        if (path === "repos/acme/app/issues/1") return JSON.stringify({
          number: 1, title: item.title, html_url: item.url, state: "open", created_at: item.createdAt,
          closed_at: null, body, user: { id: 1 }, labels: [{ name: "issue-pool" }, { name: "pool:claimed" }], assignees: [],
        });
        if (path?.startsWith("repos/acme/app/pulls?")) return "[]";
        if (path === "repos/acme/app/pulls/768") return JSON.stringify({
          number: 768, html_url: draft, state: "open", merged_at: null, draft: true,
          head: { ref: "renovate/dependency-upgrade" }, body: "",
        });
        throw new Error("unexpected GitHub call");
      },
    });
    const result = await t3.execute("acme-worker", payload(1), {
      agents: { work: () => ({ ...report(), pullRequests: [draft] }), "overlap/745/2/work": finish },
      afterSleep: () => { tracker.isAvailable = github.isAvailable; },
    });
    if (body === "unlinked") {
      expect(result.outcome).toBe("paused");
      expect(result.reason).toContain("Overlapping PR ended (reported PR no longer linked)");
      expect(item.claimed).toBe(true);
    } else {
      expect(result.outcome).toBe("completed");
      expect(agentCall(result.journal, "overlap/745/2/work")?.options.thread.threadId).toBe(`thread-${result.id}-work`);
    }
  });

  test("a reopened PR defers continuation until it closes again", async () => {
    const { t3, finish } = fixture("closed", "open", "merged", "merged");
    const result = await t3.execute("acme-worker", payload(1), { agents: { work: report, "overlap/745/2/work": finish } });
    expect(result.outcome).toBe("completed");
    expect(agentCall(result.journal, "overlap/745/1/work")).toBeUndefined();
  });

  test("independent closure releases the claim without another agent", async () => {
    const { t3, item } = fixture("open");
    const result = await t3.execute("acme-worker", payload(1), {
      agents: { work: report }, afterSleep: () => { Object.assign(item, { state: "closed" }); },
    });
    expect(item.claimed).toBe(false);
    expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
    expect(result.journal.some(e => e.kind === "ask")).toBe(false);
  });

  test("a replacement claim prevents a second writer", async () => {
    const { t3, tracker, item } = fixture("open", "merged");
    const result = await t3.execute("acme-worker", payload(1), {
      agents: { work: report }, afterSleep: () => { tracker.workerClaimEvent = async () => 82; },
    });
    expect(result.outcome).toBe("paused");
    expect(item.claimed).toBe(true);
    expect(result.journal.filter(e => e.kind === "agent")).toHaveLength(1);
  });

  test("never infers permission from prose, conflicting fields or another repository", async () => {
    for (const change of [{ waitForPullRequest: undefined, summary: url }, { waitForPullRequest: url + "?x" },
      { waitForPullRequest: url.replace("app", "other") }, { pullRequests: [url] }, { pullRequests: [url.replace("acme", "Acme")] }, { providerExhausted: true },
      { retryReason: "ci" }, { status: "needs-human" }]) {
      const { t3 } = fixture();
      const result = await t3.execute("acme-worker", payload(1), { agents: { work: () => ({ ...report(), ...change }) } });
      expect(result.journal.some(e => e.kind === "ask")).toBe(true);
      expect(result.journal.some(e => e.kind === "sleep")).toBe(false);
    }
  });

  test("waiting for an overlap releases the only slot but retains ownership", async () => {
    const { t3 } = fixture();
    t3.registry.push({ id: "old", workflow: "acme-worker", key: "issue/1/worker/old/", status: "waiting",
      detail: "sleep worker-backoff/overlap/745/1/wait", payload: payload(1) });
    expect((await t3.execute("acme-intake", tick)).steps).toContain("start/worker/2");
  });
});

describe("guarded runtime (t3-workflows safeRuntime)", () => {
  // DRONE from t3-workflows/runtime/lib/drone1.ts: any explicit model passes through.
  const drone = { instanceId: "claudeAgent", model: "claude-haiku-5-5", options: [{ id: "effort", value: "xhigh" }] };
  const droneKey = "issue-pool/cooldown/claudeAgent/claude-haiku-5-5";
  const droneConfig = (overrides: Partial<PoolConfig> = {}) => baseConfig({
    worker: { ...baseConfig().worker, model: drone },
    approval: { ...baseConfig().approval!, model: drone },
    // Back-to-back runs share one store; the host-wide launch gap is covered elsewhere.
    admission: { maxWorkers: 2, maxRetries: 2, retryDelay: "1 minute", minLaunchGapSeconds: 0 },
    ...overrides,
  });
  const cooldowns = (store: Map<string, unknown>) => [...store.keys()].filter(k => k.startsWith("issue-pool/cooldown/"));
  const usageLimit = () => { throw new Error("Usage limit reached until tomorrow"); };

  /**
   * Mirrors model-budget-v1.ts: its guarded `agent.try` refuses `options.issue`
   * because the isolated worker peer cannot bind primary-environment issues.
   */
  function harness(guardedRuntime: boolean | undefined, config = droneConfig(), tracker = new FakeTracker(),
    { rejectIssue = true } = {}) {
    const t3 = createFakeT3();
    const { T3, Effect } = t3.globals;
    const refused: string[] = [];
    const agent = Object.assign(
      (name: string) => Effect.die(new Error(`IPD must use agent.try (${name})`)),
      {
        try: (name: string, options: Record<string, unknown>) => Effect.suspend(() => {
          if (rejectIssue && options["issue"] != null) {
            refused.push(name);
            return Effect.die(new Error("Invalid workflow dispatch"));
          }
          return T3.agent.try(name, options);
        }),
      },
    );
    const services = async (): Promise<PoolServices> => ({
      run: async () => { throw new Error("no commands in tests"); },
      tracker,
      actor: null,
    });
    registerPoolWorkflows({ ...t3.globals, T3: { ...T3, agent } }, config, {
      projectRoot, services, hostProbe: roomyHost, guardedRuntime,
    });
    return { t3, tracker, refused };
  }
  const approvalTracker = (issues: PoolIssue[] = []) => {
    const tracker = new FakeTracker(issues);
    tracker.events.set(5, 91);
    return tracker;
  };

  test("the worker launch has no issue binding but keeps subject, pool, admission and the explicit model", async () => {
    const { t3, refused } = harness(true, droneConfig(), withoutHistory(new FakeTracker([issue(12, { state: "closed" })])));
    const result = await t3.execute("acme-worker", payload(12), workDone);
    expect(result.outcome).toBe("completed");
    expect(refused).toEqual([]);
    expect(result.steps).toEqual(["repository", "admission/0", "availability", "claim-label", "claim", "release-closed"]);
    expect(result.journal.find(e => e.kind === "within")).toMatchObject({ name: "acme:agents", options: { limit: 2 } });
    expect(result.journal.find(e => e.kind === "subject")?.value).toBe("https://github.com/acme/app/issues/12");
    const { returns, ...work } = agentCall(result.journal, "work")?.options;
    expect(returns).toBeDefined();
    expect(work).toEqual({
      project: projectRoot,
      title: "Acme #12",
      workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      brief: `Fix acme/app#12 on issue-pool/issue-12\n\n${workerResultGuide}`,
      model: drone,
      timeout: "6 hours",
      quiet: "45 minutes",
    });
  });

  test("the approval decision has no issue binding and keeps the explicit model", async () => {
    const { t3, refused } = harness(true, droneConfig(), approvalTracker());
    const result = await t3.execute("acme-approval", payload(5), { agents: { decide: () => verdict() } });
    expect(result.outcome).toBe("completed");
    expect(refused).toEqual([]);
    expect(result.journal.find(e => e.kind === "subject")?.value).toBe("https://github.com/acme/app/issues/5");
    const decide = agentCall(result.journal, "decide")?.options;
    expect("issue" in decide).toBe(false);
    expect(decide).toMatchObject({
      project: projectRoot,
      title: "acme/app#5 approval",
      model: drone,
      workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      timeout: "4 hours",
      quiet: "45 minutes",
    });
  });

  test("failed and exhausted workers write no cooldown, and intake ignores an existing one", async () => {
    const { t3, refused } = harness(true, droneConfig(), new FakeTracker([issue(1), issue(2), issue(3)]));
    const failed = await t3.execute("acme-worker", payload(1), { agents: { work: usageLimit } });
    const exhausted = await t3.execute("acme-worker", payload(2), {
      agents: { work: () => ({ status: "blocked", providerExhausted: true, summary: "You've hit your usage limit.", pullRequests: [] }) },
    });
    for (const result of [failed, exhausted]) {
      expect(result.outcome).toBe("stopped");
      expect(result.steps.some(name => name.endsWith("provider-backoff"))).toBe(false);
    }
    expect(failed.journal.find(e => e.kind === "ask")?.options.data.body).toStartWith("Agent failed. Inspect the worker thread.\n");
    expect(cooldowns(t3.store)).toEqual([]);
    expect(refused).toEqual([]);

    t3.store.set(droneKey, Number.MAX_SAFE_INTEGER);
    const intake = await t3.execute("acme-intake", tick);
    expect(intake.outcome).toBe("completed");
    expect((intake.value as { skipped: string[] }).skipped).toEqual([]);
    expect(t3.registry.map(r => r.key.split("/")[1])).toContain("3");
  });

  test("an exhausted decision opens recovery without writing a cooldown", async () => {
    const { t3, refused } = harness(true, droneConfig(), approvalTracker([issue(5, { approval: true, labels: ["approval-needed"] })]));
    const result = await t3.execute("acme-approval", { ...payload(5), event: 91 }, { agents: { decide: usageLimit } });
    expect(result.outcome).toBe("stopped");
    expect(refused).toEqual([]);
    expect(result.steps).not.toContain("provider-backoff");
    expect(result.journal.find(e => e.kind === "ask")?.options).toMatchObject({
      kind: "approval-recovery", data: { diagnostic: "Decision agent failed. Inspect its run." },
    });
    expect(cooldowns(t3.store)).toEqual([]);
  });

  test("a decision retry neither checks nor is blocked by an existing cooldown", async () => {
    const { t3 } = harness(true, droneConfig(), approvalTracker([issue(5, { approval: true, labels: ["approval-needed"] })]));
    t3.store.set(droneKey, Number.MAX_SAFE_INTEGER);
    const result = await t3.execute("acme-approval", { ...payload(5), event: 91 }, {
      agents: { decide: () => { throw new Error("transport closed"); }, "retry/1/decide": () => verdict() },
    });
    expect(result.outcome).toBe("completed");
    expect(result.steps).not.toContain("retry/1/cooling");
    expect(result.journal.filter(e => e.kind === "sleep").map(e => e.name)).toEqual(["council-backoff/1"]);
    expect(agentCall(result.journal, "retry/1/decide")?.options.model).toEqual(drone);
    expect(cooldowns(t3.store)).toEqual([droneKey]);
  });

  test("automatic worker recovery resumes the thread despite an existing cooldown", async () => {
    const blocked = () => ({
      status: "blocked", summary: "Preview unavailable", providerExhausted: false,
      retryReason: "preview", pullRequests: ["https://github.com/acme/app/pull/42"],
    });
    const config = droneConfig({
      worker: { ...droneConfig().worker, autoRecover: true },
      admission: { maxWorkers: 1, minLaunchGapSeconds: 0 },
    });
    const tracker = new FakeTracker([issue(1)]);
    const { t3, refused } = harness(true, config, tracker);
    const result = await t3.execute("acme-worker", payload(1), {
      agents: {
        work: blocked,
        "retry/1/work": () => {
          Object.assign(tracker.issues[0]!, { state: "closed" });
          return workDone.agents.work();
        },
      },
      afterSleep: () => t3.store.set(droneKey, Number.MAX_SAFE_INTEGER),
    });
    expect(result.outcome).toBe("completed");
    expect(refused).toEqual([]);
    const resumed = agentCall(result.journal, "retry/1/work")?.options;
    expect(resumed.thread.threadId).toBe(`thread-${result.id}-work`);
    expect("issue" in resumed).toBe(false);
    expect(cooldowns(t3.store)).toEqual([droneKey]);
  });

  test.each([false, undefined])("guardedRuntime %p keeps the issue binding and provider cooldowns", async (guardedRuntime) => {
    // The guarded agent refuses the legacy dispatch outright.
    const strict = harness(guardedRuntime, droneConfig(), new FakeTracker([issue(1)]));
    const refusedRun = await strict.t3.execute("acme-worker", payload(1), workDone);
    expect(refusedRun.outcome).toBe("paused");
    expect(strict.refused).toEqual(["work"]);

    const { t3 } = harness(guardedRuntime, droneConfig(), new FakeTracker([issue(1), issue(2)]), { rejectIssue: false });
    const failed = await t3.execute("acme-worker", payload(1), { agents: { work: usageLimit } });
    expect(agentCall(failed.journal, "work")).toBeUndefined();
    expect(failed.steps).toContain("provider-backoff");
    expect(t3.store.get(droneKey)).toBe(Number.MAX_SAFE_INTEGER);
    expect(failed.journal.find(e => e.kind === "ask")?.options.data.body)
      .toStartWith("Agent failed. Inspect the worker thread and provider cooldown.\n");
    const intake = await t3.execute("acme-intake", tick);
    expect(intake).toMatchObject({ outcome: "stopped", reason: "provider backoff: check issue-pool/cooldown/ before resetting" });
    expect(t3.registry).toHaveLength(0);

    const approvals = harness(guardedRuntime, droneConfig(),
      approvalTracker([issue(5, { approval: true, labels: ["approval-needed"] })]), { rejectIssue: false });
    const done = await approvals.t3.execute("acme-approval", payload(5), { agents: { decide: () => verdict() } });
    expect(agentCall(done.journal, "decide")?.options.issue).toEqual({ project: projectRoot, url: "https://github.com/acme/app/issues/5" });
    approvals.t3.store.delete("issue-pool/acme/approval/5/91");
    approvals.t3.store.set(droneKey, Number.MAX_SAFE_INTEGER);
    const cooling = await approvals.t3.execute("acme-approval", { ...payload(5), event: 91 }, {
      agents: { decide: () => { throw new Error("transport closed"); }, "retry/1/decide": () => verdict() },
    });
    expect(cooling.steps).toContain("retry/1/cooling");
    expect(agentCall(cooling.journal, "retry/1/decide")).toBeUndefined();
    expect(cooling.journal.find(e => e.kind === "ask")?.options.data.diagnostic).toBe("Decision provider is on cooldown");
  });

  test("a guarded stop during worker launch or resume still reaches claim recovery without swallowing non-stop errors", async () => {
    const stopHarness = (stopReason: string | null, rawError?: unknown, onStep = "work") => {
      const t3 = createFakeT3();
      const T3: any = t3.globals.T3;
      const Effect: any = t3.globals.Effect;
      const tracker = new FakeTracker([issue(1)]);
      const agent = Object.assign(
        (name: string, options: Record<string, unknown>) => T3.agent(name, options),
        {
          try: (name: string, options: Record<string, unknown>) =>
            name === onStep
              ? (stopReason !== null ? T3.stop(stopReason) : Effect.fail(rawError))
              : T3.agent.try(name, options),
        },
      );
      const services = async (): Promise<PoolServices> => ({
        run: async () => { throw new Error("no commands in tests"); },
        tracker,
        actor: null,
      });
      registerPoolWorkflows({ ...t3.globals, T3: { ...T3, agent } }, droneConfig({ worker: { ...droneConfig().worker, autoRecover: true } }), {
        projectRoot, services, hostProbe: roomyHost, guardedRuntime: true,
      });
      return { t3, tracker };
    };

    // 1. T3.stop(...) during launch reaches recover question (claim is NOT stranded).
    const disarmed = stopHarness("Model budget closed. Inspect quota, worker and outstanding leases.");
    const r1 = await disarmed.t3.execute("acme-worker", payload(1), {
      asks: { recover: { choice: "Release for a new worker after eligibility checks" } },
    });
    expect(r1.outcome).toBe("stopped");
    expect(r1.reason).toBe("released for fresh intake checks");
    expect(r1.journal.some(e => e.kind === "ask" && e.name === "recover")).toBe(true);
    expect(disarmed.tracker.issues[0]?.claimed).toBe(false);

    // 2. Real T3 0.1.16 WorkflowStop error shape is caught identically; WorkflowStop with skipped:true is NOT swallowed.
    const wfStop = stopHarness(null, { _tag: "WorkflowStop", reason: "Stopped at the quota decision. No new dispatch." });
    const r2 = await wfStop.t3.execute("acme-worker", payload(1), {
      asks: { recover: { choice: "Stop automatic work and keep the issue reserved for manual follow-up" } },
    });
    expect(r2.journal.some(e => e.kind === "ask" && e.name === "recover")).toBe(true);
    expect(wfStop.tracker.issues[0]?.claimed).toBe(true);

    const skipped = stopHarness(null, { _tag: "WorkflowStop", reason: "skipped", skipped: true });
    const rSkip = await skipped.t3.execute("acme-worker", payload(1), {});
    expect(rSkip.journal.some(e => e.kind === "ask" && e.name === "recover")).toBe(false);

    const otherErr = stopHarness(null, new Error("unexpected failure"));
    const rErr = await otherErr.t3.execute("acme-worker", payload(1), {});
    expect(rErr.outcome).toBe("paused");
    expect(rErr.journal.some(e => e.kind === "ask" && e.name === "recover")).toBe(false);

    // 3. Guarded stop during worker resume also reaches recover question.
    const resumeStop = stopHarness("Stopped at the quota decision.", undefined, "decision/1/work");
    const r3 = await resumeStop.t3.execute("acme-worker", payload(1), {
      agents: { work: () => ({ status: "needs-human", question: "Proceed?", choices: ["Yes", "No"], recommendation: "Yes", summary: "x", pullRequests: [] }) },
      asks: {
        "decision/1/answer": { choice: "Yes", answeredBySession: "app" },
        recover: { choice: "Release for a new worker after eligibility checks" },
      },
    });
    expect(r3.journal.some(e => e.kind === "ask" && e.name === "recover")).toBe(true);
    expect(resumeStop.tracker.issues[0]?.claimed).toBe(false);
  });

  test("a guarded stop during approval opens recover-approval once and preserves issue URL subject with peer environment", async () => {
    const t3 = createFakeT3();
    const T3: any = t3.globals.T3;
    const Effect: any = t3.globals.Effect;
    const tracker = approvalTracker([issue(5, { approval: true, labels: ["approval-needed"] })]);
    let stopDecide = true;
    const agent = Object.assign(
      (name: string, options: Record<string, unknown>) => T3.agent(name, options),
      {
        try: (name: string, options: Record<string, unknown>) =>
          stopDecide
            ? T3.stop("Stopped at the quota decision. No new dispatch.")
            : Effect.map(T3.agent.try(name, options), (res: any) =>
                res.outcome === "done" ? { ...res, thread: { ...res.thread, environment: "worker-peer-1" } } : res),
      },
    );
    const services = async (): Promise<PoolServices> => ({
      run: async () => { throw new Error("no commands in tests"); },
      tracker,
      actor: null,
    });
    registerPoolWorkflows({ ...t3.globals, T3: { ...T3, agent } }, droneConfig(), {
      projectRoot, services, hostProbe: roomyHost, guardedRuntime: true,
    });

    // Guarded stop goes straight to recover-approval (no sleeps/retries) and settles on hold so next intake does not re-ask.
    const stopped = await t3.execute("acme-approval", { ...payload(5), event: 91 }, {
      asks: { "recover-approval": { choice: "hold", answeredBySession: "app" } },
    });
    expect(stopped.outcome).toBe("stopped");
    expect(stopped.journal.filter(e => e.kind === "sleep")).toEqual([]);
    expect(stopped.journal.find(e => e.kind === "ask")?.options).toMatchObject({
      kind: "approval-recovery",
      data: { diagnostic: expect.stringContaining("Stopped at the quota decision") },
    });
    expect(stopped.journal.filter(e => e.kind === "subject").map(e => e.value)).toEqual([payload(5).url]);

    // Human approval in guarded mode keeps issue URL as subject and records worker peer environment in data.ipd.
    stopDecide = false;
    t3.store.delete("issue-pool/acme/approval/5/91");
    const human = await t3.execute("acme-approval", { ...payload(5), event: 91 }, {
      agents: { decide: () => verdict({ classification: "human-required", outcome: "human-required" }) },
      asks: { "human-approval": { choice: "defer", answeredBySession: "app" } },
    });
    expect(human.journal.filter(e => e.kind === "subject").map(e => e.value)).toEqual([payload(5).url]);
    expect(human.journal.find(e => e.kind === "ask")?.options.data.ipd).toMatchObject({
      environment: "worker-peer-1",
      issueUrl: payload(5).url,
    });
  });

  test("guarded worker decision and overlap continuations preserve peer environment and omit issue", async () => {
    const t3 = createFakeT3();
    const T3: any = t3.globals.T3;
    const Effect: any = t3.globals.Effect;
    const tracker = new FakeTracker([issue(1)]);
    let prState: "open" | "merged" = "open";
    Object.assign(tracker, { pullRequestState: async () => prState });
    const seen: Array<{ name: string; opts: Record<string, unknown> }> = [];
    const agent = Object.assign(
      (name: string, options: Record<string, unknown>) => T3.agent(name, options),
      {
        try: (name: string, options: Record<string, unknown>) => {
          seen.push({ name, opts: options });
          if (options["issue"] != null) return Effect.die(new Error("issue forbidden"));
          if (options["thread"] && (options["model"] || options["project"])) return Effect.die(new Error("continuation forbids model/project"));
          return Effect.map(T3.agent.try(name, options), (res: any) =>
            res.outcome === "done" ? { ...res, thread: { ...res.thread, environment: "worker-peer-1" } } : res);
        },
      },
    );
    const services = async (): Promise<PoolServices> => ({
      run: async () => { throw new Error("no commands in tests"); },
      tracker,
      actor: null,
    });
    registerPoolWorkflows({ ...t3.globals, T3: { ...T3, agent } }, droneConfig(), {
      projectRoot, services, hostProbe: roomyHost, guardedRuntime: true,
    });
    const res = await t3.execute("acme-worker", payload(1), {
      agents: {
        work: () => ({
          status: "blocked", summary: "waiting on #99", providerExhausted: false,
          waitForPullRequest: "https://github.com/acme/app/pull/99", pullRequests: [],
        }),
        "overlap/99/2/work": () => ({
          status: "needs-human", question: "Ship?", choices: ["Yes", "No"], recommendation: "Yes", summary: "ready", pullRequests: [],
        }),
        "decision/1/work": () => {
          Object.assign(tracker.issues[0]!, { state: "closed" });
          return workDone.agents.work();
        },
      },
      afterSleep: () => { prState = "merged"; },
      asks: { "decision/1/answer": { choice: "Yes", answeredBySession: "app" } },
    });
    expect(res.outcome).toBe("completed");
    expect(seen.map(s => s.name)).toEqual(["work", "overlap/99/2/work", "decision/1/work"]);
    expect(seen[1]?.opts["thread"]).toMatchObject({ environment: "worker-peer-1" });
    expect(seen[2]?.opts["thread"]).toMatchObject({ environment: "worker-peer-1" });
  });
});
