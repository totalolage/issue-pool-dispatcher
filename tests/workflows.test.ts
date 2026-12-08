import { describe, expect, test } from "bun:test";
import type { HostProbe } from "../src/admission.ts";
import { sourceMarker } from "../src/planning.ts";
import type { PoolServices } from "../src/runtime.ts";
import type { Availability, IssueTracker, PoolIssue } from "../src/tracker.ts";
import { definePool, type PoolConfig, type Signal } from "../src/types.ts";
import { registerPoolWorkflows, runKeys, validatePoolConfig } from "../src/workflows.ts";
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
  async approvalRequestEvent(number: number) {
    return this.events.get(number) ?? null;
  }
  async ensureClaimLabel() {
    this.calls.push("ensure-claim-label");
  }
  async addLabel(number: number, label: string) {
    this.calls.push(`add ${number} ${label}`);
  }
  async removeLabel(number: number, label: string) {
    this.calls.push(`remove ${number} ${label}`);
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

function setup(config: PoolConfig = baseConfig(), tracker = new FakeTracker(), hostProbe = roomyHost) {
  const t3 = createFakeT3();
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
const agentCall = (journal: ReadonlyArray<JournalEntry>, name: string) =>
  journal.find((e) => e.kind === "agent" && e.name === name);

describe("registration", () => {
  test("registers intake, approval and worker with T3 options", () => {
    const { t3, registered } = setup();
    expect(registered.names).toEqual({ intake: "acme-intake", approval: "acme-approval", worker: "acme-worker" });
    const intake = t3.definitions.get("acme-intake")?.options;
    expect(intake.version).toBe(1);
    expect(intake.concurrency).toBe(1);
    expect(intake.triggers).toEqual([{ every: "5 minutes" }]);
    expect(t3.definitions.get("acme-approval")?.options.asks).toEqual({ approval: "Issue approval required" });
    expect(t3.definitions.get("acme-worker")?.options.version).toBe(1);
  });

  test("honours schedule and version, and skips approval when not configured", () => {
    const { t3, registered } = setup(
      baseConfig({ approval: undefined, workflow: { name: "acme", schedule: "30 minutes", version: 4 } }),
    );
    expect(registered.approval).toBeNull();
    expect([...t3.definitions.keys()].sort()).toEqual(["acme-intake", "acme-worker"]);
    expect(t3.definitions.get("acme-intake")?.options.triggers).toEqual([{ every: "30 minutes" }]);
    expect(t3.definitions.get("acme-worker")?.options.version).toBe(4);
  });

  test("rejects invalid configs and relative project roots", () => {
    const collector = { name: "dup", collect: async () => [] };
    expect(() => validatePoolConfig(baseConfig({ intake: { collectors: [collector, collector] } }))).toThrow(
      "collector name dup is used twice",
    );
    expect(() => validatePoolConfig(baseConfig({ workflow: { name: "Bad Name" } }))).toThrow("workflow.name");
    expect(() => validatePoolConfig(baseConfig({ admission: { maxWorkers: 0 } }))).toThrow("maxWorkers");
    const t3 = createFakeT3();
    expect(() => registerPoolWorkflows(t3.globals, baseConfig(), { projectRoot: "app" })).toThrow("absolute");
  });
});

describe("worker", () => {
  test("admits, re-checks, claims and launches an isolated worktree agent inside the pool", async () => {
    const { t3, tracker } = setup();
    const result = await t3.execute("acme-worker", payload(12));
    expect(result.outcome).toBe("completed");
    expect(result.steps).toEqual(["repository", "admission/0", "availability", "claim-label", "claim"]);
    expect(result.journal.find((e) => e.kind === "within")).toMatchObject({ name: "acme:agents", options: { limit: 2 } });
    expect(tracker.calls).toEqual([
      `origin ${projectRoot}`,
      "available worker 12",
      "ensure-claim-label",
      "add 12 pool:claimed",
    ]);
    const work = agentCall(result.journal, "work")?.options;
    expect(work).toEqual({
      project: projectRoot,
      issue: { project: projectRoot, url: "https://github.com/acme/app/issues/12" },
      title: "Acme #12",
      workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      brief: "Fix acme/app#12 on issue-pool/issue-12",
      timeout: "6 hours",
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
    const { t3 } = setup(baseConfig({ admission: false }));
    const result = await t3.execute("acme-worker", payload(12));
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

describe("approval", () => {
  test("records a council consensus and releases the labels without asking", async () => {
    const { t3, tracker } = setup();
    const result = await t3.execute("acme-approval", payload(5), { agents: { decide: () => verdict() } });
    expect(result.outcome).toBe("completed");
    expect(result.journal.some((e) => e.kind === "ask")).toBe(false);
    expect(result.steps).toEqual([
      "repository",
      "admission/0",
      "availability",
      "record-council",
      "release",
      "unrequest",
      "settle",
    ]);
    expect(tracker.comments).toHaveLength(1);
    expect(tracker.comments[0]?.body).toStartWith(`<!-- issue-pool-council {"repoId":7,"issue":5,"run":"${result.id}"} -->`);
    expect(tracker.comments[0]?.body).toContain("Ship option B behind a flag");
    expect(tracker.calls.slice(-3)).toEqual(["comment 5", "add 5 planned", "remove 5 approval-needed"]);
    const decide = agentCall(result.journal, "decide")?.options;
    expect(decide.brief).toStartWith("Decide #5 for Filip\n\n");
    expect(decide.workspace).toEqual({ type: "worktree", baseRef: "origin/main", startFromOrigin: true });
    expect(decide.returns).toBeDefined();
  });

  test("asks the human when the verdict needs one, then records approval and releases", async () => {
    const { t3, tracker } = setup();
    const human = verdict({ classification: "human-required", outcome: "human-required", decision: "" });
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => human },
      asks: { "human-approval": { choice: "approve", reason: "go" } },
    });
    expect(result.outcome).toBe("completed");
    const ask = result.journal.find((e) => e.kind === "ask")?.options;
    expect(ask).toMatchObject({ kind: "approval", choices: ["approve", "reject", "defer"], timeout: "7 days" });
    expect(ask.data).toEqual(human);
    expect(tracker.comments[0]?.body).toStartWith("<!-- issue-pool-human ");
    expect(tracker.comments[0]?.body).toContain("Filip's note: go");
    expect(tracker.calls.slice(-2)).toEqual(["add 5 planned", "remove 5 approval-needed"]);
  });

  test("an agent decision without consensus text still goes to the human", async () => {
    const { t3 } = setup();
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => verdict({ decision: "  " }) },
      asks: { "human-approval": { choice: "defer" } },
    });
    expect(result).toMatchObject({ outcome: "stopped", reason: "approval deferred" });
  });

  test("reject comments and stops; timeout stops; neither moves labels", async () => {
    const human = verdict({ classification: "human-required", outcome: "human-required" });
    const rejected = setup();
    const r1 = await rejected.t3.execute("acme-approval", payload(5), {
      agents: { decide: () => human },
      asks: { "human-approval": { choice: "reject" } },
    });
    expect(r1).toMatchObject({ outcome: "stopped", reason: "approval rejected" });
    expect(rejected.tracker.comments[0]?.body).toStartWith("<!-- issue-pool-human-rejected ");
    expect(rejected.tracker.calls.some((c) => c.startsWith("add") || c.startsWith("remove"))).toBe(false);

    const timedOut = setup();
    const r2 = await timedOut.t3.execute("acme-approval", payload(5), { agents: { decide: () => human } });
    expect(r2).toMatchObject({ outcome: "stopped", reason: "approval question timed out" });
    expect(timedOut.tracker.comments).toHaveLength(0);
  });

  test("a verdict outside the schema fails the agent step", async () => {
    const { t3 } = setup();
    const result = await t3.execute("acme-approval", payload(5), {
      agents: { decide: () => verdict({ classification: "maybe" }) },
    });
    expect(result.outcome).toBe("paused");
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
      asks: { "human-approval": { choice: "defer" } },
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
      [{ agents: { decide: () => human }, asks: { "human-approval": { choice: "approve" } } }, "approve"],
      [{ agents: { decide: () => human }, asks: { "human-approval": { choice: "reject" } } }, "reject"],
      [{ agents: { decide: () => human } }, "timeout"],
    ];
    for (const [script, outcome] of cases) {
      const { t3 } = setup();
      const result = await t3.execute("acme-approval", { ...payload(5), event: 9 }, script);
      expect({ outcome, value: t3.store.get("issue-pool/acme/approval/5/9") }).toEqual({
        outcome,
        value: { outcome, run: result.id },
      });
    }
    const { t3 } = setup();
    const manual = await t3.execute("acme-approval", payload(5), { agents: { decide: () => verdict() } });
    expect(manual.outcome).toBe("completed");
    expect([...t3.store.keys()]).toEqual([]);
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
    expect(value.failedSources).toEqual(["broken"]);
    const created = tracker.issues.map((i) => i.title);
    expect(created).toEqual(["Error a", "Error b"]);
    expect(tracker.issues[0]?.body).toContain(sourceMarker("a"));
    expect(tracker.issues[0]?.labels).toEqual(["issue-pool"]);

    const second = await t3.execute("acme-intake", { scheduledAt: "2026-12-08T10:05:00.000Z" });
    expect(tracker.issues.map((i) => i.title)).toEqual(["Error a", "Error b", "Error c"]);
    expect((second.value as { filed: number }).filed).toBe(1);
  });

  test("a retried filing step reuses the issue it already created", async () => {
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
    expect(first.outcome).toBe("paused");
    expect(first.steps).toContain("intake-plan");
    // T3 resumes the same run: completed steps replay, the failed filing step runs again.
    const retried = await t3.execute("acme-intake", tick, {}, first);
    expect(retried.outcome).toBe("completed");
    expect(tracker.issues.map((i) => i.title)).toEqual(["Error a"]);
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
