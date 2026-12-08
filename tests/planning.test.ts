import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { planDispatch, planIntake, sourceMarker } from "../src/planning.ts";
import type { PoolIssue } from "../src/tracker.ts";
import type { PoolConfig, Signal } from "../src/types.ts";
import { definePool } from "../src/types.ts";

const baseConfig = definePool({
  repo: "Acme/App",
  labels: ["planned"],
  workflow: { name: "pool" },
  worker: { title: () => "Work", brief: () => "Go" },
});

const intakeConfig: PoolConfig = {
  ...baseConfig,
  intake: { poolLabel: "intake", collectors: [{ name: "c", collect: async () => [] }] },
};

function issue(overrides: Partial<PoolIssue> & { number: number }): PoolIssue {
  return {
    title: `Issue ${overrides.number}`,
    url: `https://github.com/Acme/App/issues/${overrides.number}`,
    state: "open",
    createdAt: "2026-12-01T00:00:00Z",
    closedAt: null,
    body: "",
    labels: [],
    assignees: [],
    claimed: false,
    priority: false,
    approval: false,
    enrolledByLabel: false,
    blockedBy: 0,
    ...overrides,
  };
}

function signal(overrides: Partial<Signal> & { key: string }): Signal {
  return {
    source: "posthog",
    title: `Signal ${overrides.key}`,
    evidence: `Evidence ${overrides.key}`,
    observedAt: "2026-12-05T00:00:00Z",
    priority: "normal",
    ...overrides,
  };
}

function fakeTracker(options: {
  closedWork?: ReadonlyArray<number>;
  suppressed?: ReadonlyArray<number>;
  blockers?: ReadonlyArray<number>;
} = {}) {
  const calls: string[] = [];
  return {
    calls,
    hasClosedWork: async (number: number) => {
      calls.push(`hasClosedWork:${number}`);
      return options.closedWork?.includes(number) ?? false;
    },
    suppressesRecurrence: async (number: number) => {
      calls.push(`suppressesRecurrence:${number}`);
      return options.suppressed?.includes(number) ?? false;
    },
    hasOpenBlockers: async (number: number) => {
      calls.push(`hasOpenBlockers:${number}`);
      return options.blockers?.includes(number) ?? false;
    },
  };
}

test("sourceMarker keeps the legacy sha256 format", () => {
  const digest = createHash("sha256").update("posthog:abc").digest("hex");
  expect(sourceMarker("posthog:abc")).toBe(`<!-- issue-pool-source:${digest} -->`);
});

describe("planIntake", () => {
  test("files new signals high priority first, capped, with overflow deferred", async () => {
    const signals = [
      signal({ key: "d", observedAt: "2026-12-01T00:00:00Z" }),
      signal({ key: "c", observedAt: "2026-12-02T00:00:00Z" }),
      signal({ key: "b", observedAt: "2026-12-02T00:00:00Z" }),
      signal({ key: "a", priority: "high", observedAt: "2026-12-09T00:00:00Z" }),
      signal({ key: "d", observedAt: "2026-12-03T00:00:00Z" }),
    ];
    const config = { ...intakeConfig, intake: { ...intakeConfig.intake!, maxIssuesPerPass: 2 } };
    const plan = await planIntake({ signals, issues: [], links: {}, config, tracker: fakeTracker() });
    expect(plan.actions.map((action) => action.key)).toEqual(["a", "d"]);
    expect(plan.deferred).toEqual(["b", "c"]);
  });

  test("defaults to three issues per pass", async () => {
    const signals = ["a", "b", "c", "d"].map((key) => signal({ key }));
    const plan = await planIntake({ signals, issues: [], links: {}, config: intakeConfig, tracker: fakeTracker() });
    expect(plan.actions).toHaveLength(3);
    expect(plan.deferred).toEqual(["d"]);
  });

  test("builds the issue body with evidence, appended items, source and legacy markers", async () => {
    const legacyMarkers = Array.from({ length: 22 }, (_, index) => `<!-- legacy:${index} -->`);
    const plan = await planIntake({
      signals: [signal({
        key: "k",
        legacyMarkers,
        appendEvidence: [{ marker: "<!-- ev:1 -->", body: "Seen again" }],
      })],
      issues: [],
      links: {},
      config: intakeConfig,
      tracker: fakeTracker(),
    });
    expect(plan.actions).toEqual([{
      kind: "file",
      key: "k",
      title: "Signal k",
      body: ["Evidence k", "Seen again\n<!-- ev:1 -->", sourceMarker("k"), ...legacyMarkers.slice(-20)].join("\n\n"),
      labels: ["intake"],
      previous: 0,
    }]);
    const unlabelled = await planIntake({ signals: [signal({ key: "k" })], issues: [], links: {}, config: baseConfig, tracker: fakeTracker() });
    expect(unlabelled.actions[0]).toMatchObject({ kind: "file", labels: [] });
  });

  test("an open match gets only unseen evidence appended and is not refiled", async () => {
    const open = issue({ number: 5, body: `${sourceMarker("k")}\n<!-- ev:1 -->` });
    const plan = await planIntake({
      signals: [signal({
        key: "k",
        appendEvidence: [{ marker: "<!-- ev:1 -->", body: "old" }, { marker: "<!-- ev:2 -->", body: "new" }],
      })],
      issues: [open],
      links: {},
      config: intakeConfig,
      tracker: fakeTracker(),
    });
    expect(plan.actions).toEqual([{ kind: "append", key: "k", issue: 5, evidence: { marker: "<!-- ev:2 -->", body: "new" } }]);
    expect(plan.links).toEqual({ k: [5] });
  });

  test("matches by existing links and legacy markers and returns merged links", async () => {
    const plan = await planIntake({
      signals: [signal({ key: "k", legacyMarkers: ["<!-- posthog-log-uuid:1 -->"] })],
      issues: [issue({ number: 3 }), issue({ number: 4, body: "<!-- posthog-log-uuid:1 -->" })],
      links: { k: [3], other: [9] },
      config: intakeConfig,
      tracker: fakeTracker(),
    });
    expect(plan.actions).toEqual([]);
    expect(plan.links).toEqual({ k: [3, 4], other: [9] });
  });

  test("a closed match refiles only when the signal was observed after it closed", async () => {
    const closed = issue({ number: 7, state: "closed", closedAt: "2026-12-03T00:00:00Z", body: sourceMarker("k") });
    const run = (observedAt: string, tracker = fakeTracker()) =>
      planIntake({ signals: [signal({ key: "k", observedAt })], issues: [closed], links: {}, config: intakeConfig, tracker });
    expect((await run("2026-12-02T00:00:00Z")).actions).toEqual([]);
    expect((await run("2026-12-04T00:00:00Z")).actions).toEqual([expect.objectContaining({ kind: "file", previous: 7 })]);
  });

  test("suppression in the body or a trusted comment stops a refile", async () => {
    const closed = (body: string) => issue({ number: 7, state: "closed", closedAt: "2026-12-03T00:00:00Z", body });
    const byBody = await planIntake({
      signals: [signal({ key: "k" })],
      issues: [closed(`${sourceMarker("k")}\n<!-- issue-pool:triage-non-actionable -->`)],
      links: {},
      config: intakeConfig,
      tracker: fakeTracker(),
    });
    expect(byBody.actions).toEqual([]);
    const tracker = fakeTracker({ suppressed: [7] });
    const byComment = await planIntake({ signals: [signal({ key: "k" })], issues: [closed(sourceMarker("k"))], links: {}, config: intakeConfig, tracker });
    expect(byComment.actions).toEqual([]);
    expect(tracker.calls).toContain("suppressesRecurrence:7");
  });

  test("Vercel signals match exact comment ids and never refile a closed match", async () => {
    const url = "https://vercel.com/team/app/c/comment";
    const vercel = (issues: PoolIssue[]) =>
      planIntake({
        signals: [signal({ source: "vercel", key: "vercel:comment:comment", legacyMarkers: [url], observedAt: "2027-01-01T00:00:00Z" })],
        issues,
        links: {},
        config: intakeConfig,
        tracker: fakeTracker(),
      });
    const exact = await vercel([issue({ number: 1, body: `${url}-other` }), issue({ number: 2, body: "<!-- vercel-comment:comment -->" })]);
    expect(exact.actions).toEqual([]);
    expect(exact.links).toEqual({ "vercel:comment:comment": [2] });
    const closed = await vercel([issue({ number: 2, state: "closed", closedAt: "2026-12-01T00:00:00Z", body: url })]);
    expect(closed.actions).toEqual([]);
    expect((await vercel([issue({ number: 1, body: `${url}-other` })])).actions).toEqual([
      expect.objectContaining({ kind: "file", key: "vercel:comment:comment" }),
    ]);
  });

  test("an open duplicate covered by closed work stands in as the closed issue", async () => {
    const marker = sourceMarker("k");
    const issues = [
      issue({ number: 1, state: "closed", closedAt: "2026-12-03T00:00:00Z", body: marker, assignees: ["dev"] }),
      issue({ number: 2, createdAt: "2026-12-02T00:00:00Z", body: marker }),
    ];
    const plan = await planIntake({
      signals: [signal({ key: "k", observedAt: "2026-12-04T00:00:00Z", appendEvidence: [{ marker: "<!-- ev -->", body: "x" }] })],
      issues,
      links: {},
      config: intakeConfig,
      tracker: fakeTracker(),
    });
    expect(plan.actions).toEqual([expect.objectContaining({ kind: "file", key: "k", previous: 1 })]);
  });
});

describe("planDispatch", () => {
  test("orders priority candidates first, then by number, and picks the kind", async () => {
    const config = { ...baseConfig, approval: { brief: () => "Decide" } };
    const plan = await planDispatch({
      issues: [
        issue({ number: 9, enrolledByLabel: true }),
        issue({ number: 3, enrolledByLabel: true }),
        issue({ number: 12, enrolledByLabel: true, priority: true, approval: true }),
        issue({ number: 5, enrolledByLabel: true, priority: true }),
        issue({ number: 6 }),
        issue({ number: 7, state: "closed", closedAt: "2026-12-02T00:00:00Z", enrolledByLabel: true }),
      ],
      links: {},
      config,
      tracker: fakeTracker(),
    });
    expect(plan.candidates.map(({ number, kind, priority }) => [number, kind, priority])).toEqual([
      [5, "worker", true],
      [12, "approval", true],
      [3, "worker", false],
      [9, "worker", false],
    ]);
    expect(plan.candidates[0]).toEqual({
      number: 5,
      title: "Issue 5",
      url: "https://github.com/Acme/App/issues/5",
      kind: "worker",
      priority: true,
      enrolledBySource: false,
    });
  });

  test("enrolls by pool marker and source link", async () => {
    const plan = await planDispatch({
      issues: [issue({ number: 1, body: sourceMarker("x") }), issue({ number: 2 }), issue({ number: 3 })],
      links: { y: [2] },
      config: baseConfig,
      tracker: fakeTracker(),
    });
    expect(plan.candidates.map(({ number, enrolledBySource }) => [number, enrolledBySource])).toEqual([[1, false], [2, true]]);
  });

  test("dispatches one canonical issue per duplicate group, approval first", async () => {
    const marker = "<!-- posthog-error-issue:abc -->";
    const issues = [
      issue({ number: 1, body: marker, enrolledByLabel: true }),
      issue({ number: 2, body: marker, enrolledByLabel: true, approval: true }),
      issue({ number: 3, body: "<!-- vercel-comment:c1 -->", enrolledByLabel: true }),
      issue({ number: 4, body: "Vercel Toolbar thread ID: c1", enrolledByLabel: true }),
    ];
    const withApproval = await planDispatch({
      issues,
      links: {},
      config: { ...baseConfig, approval: { brief: () => "Decide" } },
      tracker: fakeTracker(),
    });
    expect(withApproval.candidates.map(({ number, kind }) => [number, kind])).toEqual([[2, "approval"], [3, "worker"]]);
    expect(withApproval.duplicateGroups).toEqual([[1, 2], [3, 4]]);
    const linked = await planDispatch({
      issues: [issue({ number: 8 }), issue({ number: 6, enrolledByLabel: true }), issue({ number: 7, enrolledByLabel: true })],
      links: { k: [7, 8] },
      config: baseConfig,
      tracker: fakeTracker(),
    });
    expect(linked.candidates.map(({ number }) => number)).toEqual([6, 7]);
    expect(linked.duplicateGroups).toEqual([[7, 8]]);
  });

  test("skips groups where any open duplicate is claimed or assigned", async () => {
    const marker = "<!-- posthog-log-uuid:x -->";
    const plan = await planDispatch({
      issues: [
        issue({ number: 1, body: marker, enrolledByLabel: true }),
        issue({ number: 2, body: marker, claimed: true }),
        issue({ number: 3, enrolledByLabel: true, assignees: ["dev"] }),
        issue({ number: 4, enrolledByLabel: true, claimed: true }),
      ],
      links: {},
      config: baseConfig,
      tracker: fakeTracker(),
    });
    expect(plan.candidates).toEqual([]);
    expect(plan.blocked).toEqual([]);
  });

  test("reports own and sibling blockers as blocked", async () => {
    const marker = "<!-- posthog-log-uuid:x -->";
    const other = "<!-- posthog-log-uuid:y -->";
    const tracker = fakeTracker({ blockers: [6] });
    const plan = await planDispatch({
      issues: [
        issue({ number: 1, enrolledByLabel: true, blockedBy: 1 }),
        issue({ number: 2, body: marker, enrolledByLabel: true }),
        issue({ number: 3, body: marker, blockedBy: 2 }),
        issue({ number: 5, body: other, enrolledByLabel: true }),
        issue({ number: 6, body: other }),
        issue({ number: 9, enrolledByLabel: true }),
      ],
      links: {},
      config: baseConfig,
      tracker,
    });
    expect(plan.candidates.map(({ number }) => number)).toEqual([9]);
    expect(plan.blocked).toEqual([1, 2, 5]);
    expect(tracker.calls).toEqual(["hasOpenBlockers:6"]);
  });

  test("excludes open duplicates covered by a closed sibling with work", async () => {
    const marker = (group: number) => `<!-- posthog-log-uuid:x${group} -->`;
    const closed = (number: number, extra: Partial<PoolIssue> = {}) =>
      issue({ number, state: "closed", closedAt: "2026-12-03T00:00:00Z", body: marker(number), ...extra });
    const open = (number: number, siblingOf: number, createdAt = "2026-12-02T00:00:00Z") =>
      issue({ number, enrolledByLabel: true, createdAt, body: marker(siblingOf) });
    const tracker = fakeTracker({ closedWork: [1] });
    const plan = await planDispatch({
      issues: [
        closed(1), open(11, 1),
        closed(2, { claimed: true }), open(12, 2),
        closed(3, { assignees: ["dev"] }), open(13, 3, "2026-12-04T00:00:00Z"),
        closed(4), open(14, 4),
      ],
      links: {},
      config: baseConfig,
      tracker,
    });
    // 11: merged work, 12: claimed; 13 was opened after 3 closed; 4 saw no work.
    expect(plan.candidates.map(({ number }) => number)).toEqual([13, 14]);
    expect(tracker.calls).toEqual(["hasClosedWork:1", "hasClosedWork:4"]);
  });
});
