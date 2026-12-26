import { describe, expect, test } from "bun:test";
import { PoolError } from "../src/errors.ts";
import { createIssueTracker, isGitHubRepositorySlug } from "../src/github.ts";
import type { CommandOptions, PoolConfig } from "../src/types.ts";
import { definePool } from "../src/types.ts";

type Handler = (call: CommandOptions) => unknown;

/** Scripted `Command`: the first matching route answers; every call is recorded. */
function fakeRun(routes: ReadonlyArray<readonly [(call: CommandOptions) => boolean, Handler]>) {
  const calls: CommandOptions[] = [];
  const run = async (call: CommandOptions) => {
    calls.push(call);
    const route = routes.find(([matches]) => matches(call));
    if (route === undefined) throw new Error(`Unscripted call: ${call.executable} ${call.args.join(" ")}`);
    const result = route[1](call);
    return typeof result === "string" ? result : JSON.stringify(result);
  };
  return { run, calls };
}

const path = (fragment: string) => (call: CommandOptions) => call.args.some((arg) => arg.includes(fragment));
const method = (verb: string, fragment: string) => (call: CommandOptions) =>
  call.args.includes(verb) && path(fragment)(call);
const graphql = (call: CommandOptions) => call.args.includes("graphql");
const fail = (): never => {
  throw new PoolError("gh failed with exit status 1");
};

const baseConfig = definePool({
  repo: "Acme/App",
  labels: ["planned"],
  trustedAuthors: [1],
  workflow: { name: "pool" },
  worker: { title: () => "Work", brief: () => "Go" },
});

const actor = { id: 7, login: "pool-bot", type: "Bot" };

function restIssue(overrides: Record<string, unknown> = {}) {
  return {
    number: 42,
    title: "Fix it",
    html_url: "https://github.com/Acme/App/issues/42",
    state: "open",
    created_at: "2026-12-01T00:00:00Z",
    closed_at: null,
    body: "Body",
    labels: [{ name: "planned" }],
    assignees: [],
    user: { id: 1 },
    ...overrides,
  };
}

const closing = (nodes: ReadonlyArray<{ state: string }>, state = "OPEN") => ({
  data: { repository: { issue: { state, closedByPullRequestsReferences: { nodes } } } },
});

test("isGitHubRepositorySlug accepts owner/name only", () => {
  expect(isGitHubRepositorySlug("Acme/App")).toBe(true);
  expect(isGitHubRepositorySlug("Acme/..")).toBe(false);
  expect(isGitHubRepositorySlug(" Acme/App")).toBe(false);
  expect(isGitHubRepositorySlug("https://github.com/Acme/App")).toBe(false);
});

describe("resolveRepository", () => {
  const repository = { id: 99, full_name: "Acme/App", owner: { id: 5, type: "Organization" } };
  const resolve = (config: Partial<PoolConfig>, who: typeof actor | null = actor) => {
    const { run, calls } = fakeRun([[path("repos/Acme/App"), () => repository]]);
    const tracker = createIssueTracker({ config: { ...baseConfig, ...config }, run, actor: who });
    return { result: tracker.resolveRepository(), calls };
  };

  test("returns the repository and calls gh api on github.com", async () => {
    const { result, calls } = resolve({ expectedRepoId: 99, expectedOwnerId: 5, expectedOwnerType: "Organization" });
    expect(await result).toEqual(repository);
    expect(calls[0]).toMatchObject({ executable: "gh", args: ["api", "--hostname", "github.com", "repos/Acme/App"] });
  });

  test.each([
    [{ expectedRepoId: 100 }, "GitHub repository ID 99 does not match expected 100"],
    [{ expectedOwnerId: 6 }, "GitHub repository owner ID 5 does not match expected 6"],
    [{ expectedOwnerType: "User" as const }, "GitHub repository owner type Organization does not match expected User"],
    [{ reporterId: 8 }, "Authenticated GitHub account does not match the configured reporterId"],
  ])("rejects identity mismatch %o", async (config, message) => {
    await expect(resolve(config).result).rejects.toThrow(message);
  });

  test("requires a resolved actor when reporterId is set", async () => {
    await expect(resolve({ reporterId: 7 }, null).result).rejects.toThrow("authenticated GitHub actor was not resolved");
    expect(await resolve({ reporterId: 7 }).result).toEqual(repository);
  });

  test("rejects an invalid slug without calling gh", async () => {
    const { result, calls } = resolve({ repo: "not a slug" });
    await expect(result).rejects.toThrow("--repo must be a GitHub owner/name");
    await result.catch(() => {});
    expect(calls).toEqual([]);
  });
});

describe("verifyProjectOrigin", () => {
  const repository = { id: 99, full_name: "Acme/App", owner: { id: 5 } };
  const verify = (origin: string, renamed: unknown = { id: 99, full_name: "Acme/Renamed", owner: { id: 5 } }) => {
    const { run, calls } = fakeRun([
      [(call) => call.executable === "git", () => `${origin}\n`],
      [path("repos/Acme/App"), () => repository],
      [path("repos/Acme/Old"), () => renamed],
    ]);
    return { result: createIssueTracker({ config: baseConfig, run, actor }).verifyProjectOrigin("/src/app"), calls };
  };

  test("accepts https and ssh origins for the repository", async () => {
    const { result, calls } = verify("https://github.com/acme/app.git");
    await result;
    expect(calls[0]).toMatchObject({ executable: "git", args: ["-C", "/src/app", "remote", "get-url", "origin"] });
    await verify("git@github.com:Acme/App.git").result;
  });

  test("accepts an origin that resolves to the same repository ID", async () => {
    await verify("https://github.com/Acme/Old").result;
  });

  test.each([
    ["https://gitlab.com/Acme/App.git"],
    ["file:///Acme/App"],
    ["https://github.com/Other/App"],
  ])("rejects %s", async (origin) => {
    const { run } = fakeRun([
      [(call) => call.executable === "git", () => origin],
      [path("repos/Acme/App"), () => repository],
      [path("repos/Other/App"), () => ({ id: 1, full_name: "Other/App", owner: { id: 2 } })],
    ]);
    await expect(createIssueTracker({ config: baseConfig, run, actor }).verifyProjectOrigin("/src/app")).rejects.toThrow(
      "The project origin does not match the resolved GitHub repository",
    );
  });
});

describe("listIssues", () => {
  test("lists open issues per pool label, trusted authors only, without pull requests", async () => {
    const { run, calls } = fakeRun([
      [path("labels=planned"), () => [[
        restIssue({ number: 1, labels: [{ name: "planned" }, { name: "urgent" }], issue_dependencies_summary: { blocked_by: 2 } }),
        restIssue({ number: 2, user: { id: 2 } }),
        restIssue({ number: 3, pull_request: {} }),
      ], [restIssue({ number: 4, user: null })]]],
    ]);
    const config = { ...baseConfig, priorityLabels: ["urgent"] };
    const issues = await createIssueTracker({ config, run, actor }).listIssues();
    expect(issues).toEqual([{
      number: 1,
      title: "Fix it",
      url: "https://github.com/Acme/App/issues/42",
      state: "open",
      createdAt: "2026-12-01T00:00:00Z",
      closedAt: null,
      body: "Body",
      labels: ["planned", "urgent"],
      assignees: [],
      claimed: false,
      priority: true,
      approval: false,
      enrolledByLabel: true,
      blockedBy: 2,
    }]);
    expect(calls[0]?.args).toEqual([
      "api", "--hostname", "github.com", "--paginate", "--slurp", "repos/Acme/App/issues?state=open&labels=planned&per_page=100",
    ]);
  });

  test("an unset trust list admits every author", async () => {
    const { run } = fakeRun([[path("labels=planned"), () => [[restIssue({ number: 1 }), restIssue({ number: 2, user: { id: 2 } })]]]]);
    const config = { ...baseConfig, trustedAuthors: [] };
    expect((await createIssueTracker({ config, run, actor }).listIssues()).map(({ number }) => number)).toEqual([1, 2]);
  });

  test("with intake lists all issues in any state", async () => {
    const { run, calls } = fakeRun([[path("state=all"), () => [[restIssue({ number: 1, state: "closed", labels: [] })]]]]);
    const config = { ...baseConfig, intake: { collectors: [{ name: "c", collect: async () => [] }] } };
    const issues = await createIssueTracker({ config, run, actor }).listIssues();
    expect(issues.map(({ number, state }) => [number, state])).toEqual([[1, "closed"]]);
    expect(calls[0]?.args.at(-1)).toBe("repos/Acme/App/issues?state=all&per_page=100");
  });
});

describe("isAvailable", () => {
  const setup = (issue: Record<string, unknown>, nodes: { state: string }[] = [], pulls: unknown[] = [], config: PoolConfig = baseConfig) => {
    const { run, calls } = fakeRun([
      [graphql, () => closing(nodes)],
      [path("/pulls?"), () => pulls],
      [path("issues/42"), () => restIssue(issue)],
    ]);
    return { tracker: createIssueTracker({ config, run, actor }), calls };
  };

  test("an enrolled, open, unclaimed issue is available for a worker", async () => {
    const { tracker, calls } = setup({});
    expect(await tracker.isAvailable(42, "worker")).toEqual({ available: true, blocked: false, reason: "available" });
    expect(calls.at(-1)?.args).toEqual([
      "api", "--hostname", "github.com", "repos/Acme/App/pulls?state=open&head=Acme%3Aissue-pool%2Fissue-42&per_page=1",
    ]);
    expect(calls[1]?.args).toContain("number=42");
  });

  test.each([
    [{ state: "closed" }, "closed"],
    [{ user: { id: 2 } }, "untrusted author"],
    [{ labels: [] }, "not enrolled"],
    [{ labels: [{ name: "planned" }, { name: "pool:claimed" }] }, "claimed"],
    [{ assignees: [{ login: "someone" }] }, "assigned"],
    [{ pull_request: {} }, "pull request"],
  ])("unavailable for %o", async (issue, reason) => {
    expect(await setup(issue).tracker.isAvailable(42, "worker")).toEqual({ available: false, blocked: false, reason });
  });

  test("open blocked_by dependencies report blocked", async () => {
    expect(await setup({ issue_dependencies_summary: { blocked_by: 1, blocking: 0 } }).tracker.isAvailable(42, "worker"))
      .toEqual({ available: false, blocked: true, reason: "blocked" });
  });

  test("an open closing PR or branch PR makes a worker unavailable", async () => {
    expect((await setup({}, [{ state: "MERGED" }, { state: "OPEN" }]).tracker.isAvailable(42, "worker")).reason)
      .toBe("open closing pull request");
    expect((await setup({}, [{ state: "CLOSED" }], [{ number: 9 }]).tracker.isAvailable(42, "worker")).reason)
      .toBe("open worker branch pull request");
  });

  describe("resuming with an adopted draft", () => {
    const url = "https://github.com/acme/app/pull/768";
    const claimed = { labels: [{ name: "planned" }, { name: "pool:claimed" }] };
    const resume = { resume: { pullRequest: url } };
    const draft = { number: 768, html_url: "https://github.com/Acme/App/pull/768", draft: true,
      head: { ref: "renovate/dependency-upgrade" }, body: "", state: "open", merged_at: null };

    async function check(body: string, pull = {}) {
      const { run } = fakeRun([
        [path("issues/785"), () => restIssue({ ...claimed, number: 785, body })],
        [graphql, () => closing([])],
        [path("/pulls?"), () => []],
        [path("repos/Acme/App/pulls/768"), () => ({ ...draft, ...pull })],
      ]);
      return createIssueTracker({ config: baseConfig, run, actor }).isAvailable(785, "worker", resume);
    }

    test.each(["(draft PR #768)", "[draft](https://github.com/ACME/App/pull/768)"])("accepts %s", async body => {
      expect((await check(body)).available).toBe(true);
    });

    test.each([null, "2026-12-01T00:00:00Z"])("rejects terminal drafts with merged_at %s", async merged_at => {
      expect((await check("#768", { state: "closed", merged_at })).reason).toBe("reported PR is closed");
    });

    test.each(["", "#76", "#7680", "#768abc", "other/repo#768", "path/#768", url + "/files",
      url + "0", "https://example.org/" + url, url.replace("acme", "other")])("rejects %s without fetching", async body => {
      const { tracker } = setup({ ...claimed, body });
      expect((await tracker.isAvailable(42, "worker", resume)).reason).toBe("reported PR no longer linked");
    });

    test("rejects a foreign reported PR even with the same number", async () => {
      const { tracker } = setup({ ...claimed, body: "#768" });
      expect((await tracker.isAvailable(42, "worker", { resume: { pullRequest: url.replace("app", "other") } })).reason)
        .toBe("reported PR no longer linked");
    });

    test("existing links need no body reference or extra PR lookup", async () => {
      const closing = { state: "OPEN", url: draft.html_url };
      expect((await setup(claimed, [closing]).tracker.isAvailable(42, "worker", resume)).available).toBe(true);
      expect((await setup(claimed, [], [draft]).tracker.isAvailable(42, "worker", resume)).available).toBe(true);
    });

    test("body references cannot override competing work", async () => {
      const issue = { ...claimed, body: "#768" };
      const other = { state: "OPEN", url: "https://github.com/acme/app/pull/769" };
      expect((await setup(issue, [other]).tracker.isAvailable(42, "worker", resume)).reason)
        .toBe("open closing pull request");
      expect((await setup(issue, [], [{ html_url: other.url }]).tracker.isAvailable(42, "worker", resume)).reason)
        .toBe("open worker branch pull request");
    });
  });

  test("source enrollment admits an unlabelled issue", async () => {
    const { tracker } = setup({ labels: [], body: "<!-- vercel-comment:abc -->" });
    expect((await tracker.isAvailable(42, "worker")).reason).toBe("not enrolled");
    expect((await tracker.isAvailable(42, "worker", { enrolledBySource: true })).available).toBe(true);
  });

  test("with intake a pool source marker enrolls the issue", async () => {
    const config = { ...baseConfig, intake: { collectors: [{ name: "c", collect: async () => [] }] } };
    const body = `<!-- issue-pool-source:${"a".repeat(64)} -->`;
    expect((await setup({ labels: [], body }, [], [], config).tracker.isAvailable(42, "worker")).available).toBe(true);
  });

  test("approval kind requires the approval label; workers skip it", async () => {
    const config = { ...baseConfig, approval: { brief: () => "Decide" } };
    const approval = setup({ labels: [{ name: "approval-needed" }] }, [], [], config);
    expect(await approval.tracker.isAvailable(42, "approval")).toEqual({ available: true, blocked: false, reason: "available" });
    expect(approval.calls.some(graphql)).toBe(false);
    expect((await approval.tracker.isAvailable(42, "worker")).reason).toBe("awaiting approval");
    expect((await setup({}, [], [], config).tracker.isAvailable(42, "approval")).reason).toBe("approval label missing");
  });
});

describe("mutations", () => {
  test("addLabel posts the label and requires confirmation", async () => {
    const { run, calls } = fakeRun([[method("POST", "issues/42/labels"), () => [{ name: "planned" }, { name: "pool:claimed" }]]]);
    await createIssueTracker({ config: baseConfig, run, actor }).addLabel(42, "pool:claimed");
    expect(calls[0]?.args).toEqual([
      "api", "--hostname", "github.com", "--method", "POST", "repos/Acme/App/issues/42/labels", "-f", "labels[]=pool:claimed",
    ]);
    const missing = fakeRun([[method("POST", "issues/42/labels"), () => [{ name: "planned" }]]]);
    await expect(createIssueTracker({ config: baseConfig, run: missing.run, actor }).addLabel(42, "pool:claimed"))
      .rejects.toThrow("GitHub did not confirm the pool:claimed label");
  });

  test("removeLabel deletes a present label and is idempotent", async () => {
    let labels = [{ name: "planned" }, { name: "approval needed" }];
    const { run, calls } = fakeRun([
      [method("DELETE", "labels/"), () => {
        labels = labels.filter(({ name }) => name !== "approval needed");
        return fail();
      }],
      [path("issues/42"), () => restIssue({ labels })],
    ]);
    const tracker = createIssueTracker({ config: baseConfig, run, actor });
    // The DELETE fails (e.g. a 404 race) but the label is gone: success.
    await tracker.removeLabel(42, "approval needed");
    expect(calls.find((call) => call.args.includes("DELETE"))?.args).toEqual([
      "api", "--hostname", "github.com", "--method", "DELETE", "repos/Acme/App/issues/42/labels/approval%20needed",
    ]);
    const before = calls.length;
    await tracker.removeLabel(42, "approval needed");
    expect(calls.slice(before).some((call) => call.args.includes("DELETE"))).toBe(false);
  });

  test("removeLabel surfaces a failure when the label remains", async () => {
    const { run } = fakeRun([[method("DELETE", "labels/"), fail], [path("issues/42"), () => restIssue()]]);
    await expect(createIssueTracker({ config: baseConfig, run, actor }).removeLabel(42, "planned")).rejects.toThrow("exit status 1");
  });

  test("comment posts a JSON body on stdin", async () => {
    const { run, calls } = fakeRun([[method("POST", "comments"), () => ({})]]);
    await createIssueTracker({ config: baseConfig, run, actor }).comment(42, "Hello `x`");
    expect(calls[0]).toMatchObject({
      args: ["api", "--hostname", "github.com", "--method", "POST", "repos/Acme/App/issues/42/comments", "--input", "-"],
      input: JSON.stringify({ body: "Hello `x`" }),
    });
  });

  test("ensureClaimLabel creates a missing label once", async () => {
    const { run, calls } = fakeRun([
      [method("POST", "repos/Acme/App/labels"), () => ({})],
      [path("labels?per_page"), () => [[{ name: "planned" }]]],
    ]);
    const tracker = createIssueTracker({ config: baseConfig, run, actor });
    await tracker.ensureClaimLabel();
    await tracker.ensureClaimLabel();
    expect(calls.filter((call) => call.args.includes("POST")).map((call) => call.args)).toEqual([[
      "api", "--hostname", "github.com", "--method", "POST", "repos/Acme/App/labels",
      "-f", "name=pool:claimed", "-f", "color=5319e7", "-f", "description=Issue picked up by the autonomous issue pool",
    ]]);
  });

  test("ensureClaimLabel skips an existing label and tolerates a creation race", async () => {
    let exists = true;
    const { run, calls } = fakeRun([
      [method("POST", "repos/Acme/App/labels"), () => {
        exists = true;
        return fail();
      }],
      [path("labels?per_page"), () => [exists ? [{ name: "pool:claimed" }] : []]],
    ]);
    await createIssueTracker({ config: baseConfig, run, actor }).ensureClaimLabel();
    expect(calls.some((call) => call.args.includes("POST"))).toBe(false);
    exists = false;
    await createIssueTracker({ config: baseConfig, run, actor }).ensureClaimLabel();
    expect(calls.some((call) => call.args.includes("POST"))).toBe(true);
  });
});

describe("createIssue", () => {
  const input = { title: "Crash", body: "Evidence\n\n<!-- issue-pool-source:abc -->", labels: ["intake"] };

  test("posts title, body and labels and returns the issue", async () => {
    const { run, calls } = fakeRun([[method("POST", "repos/Acme/App/issues"), () => restIssue({ number: 50, body: input.body, user: { id: 7 } })]]);
    const config = { ...baseConfig, reporterId: 7 };
    const created = await createIssueTracker({ config, run, actor }).createIssue(input);
    expect(created.number).toBe(50);
    expect(calls[0]).toMatchObject({
      args: ["api", "--hostname", "github.com", "--method", "POST", "repos/Acme/App/issues", "--input", "-"],
      input: JSON.stringify({ title: "Crash", body: input.body, labels: ["intake"] }),
    });
  });

  test("rejects a different author or a stripped marker", async () => {
    const author = fakeRun([[method("POST", "issues"), () => restIssue({ body: input.body, user: { id: 8 } })]]);
    await expect(createIssueTracker({ config: { ...baseConfig, reporterId: 7 }, run: author.run, actor }).createIssue(input))
      .rejects.toThrow("Created issue did not have the authenticated author");
    const stripped = fakeRun([[method("POST", "issues"), () => restIssue({ body: "Evidence" })]]);
    await expect(createIssueTracker({ config: baseConfig, run: stripped.run, actor }).createIssue(input))
      .rejects.toThrow("Created issue did not retain the pool source marker");
  });
});

describe("comments and events", () => {
  const comments = [[
    { id: 1, body: "<!-- issue-pool:triage-non-actionable --> by stranger", user: { id: 3 } },
    { id: 2, body: "<!-- evidence:a --> by bot", user: { id: 7 } },
    { id: 3, body: null, user: null },
  ]];

  test("hasComment trusts the dispatcher and trusted authors only", async () => {
    const { run } = fakeRun([[path("comments"), () => comments]]);
    const tracker = createIssueTracker({ config: baseConfig, run, actor });
    expect(await tracker.hasComment(42, "<!-- evidence:a -->")).toBe(true);
    expect(await tracker.hasComment(42, "triage-non-actionable")).toBe(false);
  });

  test("suppressesRecurrence needs a trusted suppression comment", async () => {
    const { run } = fakeRun([[path("comments"), () => comments]]);
    expect(await createIssueTracker({ config: baseConfig, run, actor }).suppressesRecurrence(42)).toBe(false);
    const open = { ...baseConfig, trustedAuthors: undefined };
    expect(await createIssueTracker({ config: open, run, actor }).suppressesRecurrence(42)).toBe(true);
  });

  test("approvalRequestEvent returns the latest labeled event for the approval label", async () => {
    const config = { ...baseConfig, approval: { brief: () => "Decide" } };
    const events = [[
      { id: 10, event: "labeled", label: { name: "approval-needed" } },
      { id: 11, event: "unlabeled", label: { name: "approval-needed" } },
      { id: 12, event: "labeled", label: { name: "approval-needed" } },
      { id: 13, event: "labeled", label: { name: "other" } },
      { id: 14, event: "assigned" },
    ]];
    const { run } = fakeRun([[path("events"), () => events]]);
    expect(await createIssueTracker({ config, run, actor }).approvalRequestEvent(42)).toBe(12);
    const none = fakeRun([[path("events"), () => [[{ id: 1, event: "closed" }]]]]);
    expect(await createIssueTracker({ config, run: none.run, actor }).approvalRequestEvent(42)).toBeNull();
  });
});

describe("closing work and lookups", () => {
  test("hasClosedWork requires a closed issue with a merged closing PR", async () => {
    const check = (state: string, nodes: { state: string }[]) =>
      createIssueTracker({ config: baseConfig, run: fakeRun([[graphql, () => closing(nodes, state)]]).run, actor }).hasClosedWork(4);
    expect(await check("CLOSED", [{ state: "MERGED" }])).toBe(true);
    expect(await check("CLOSED", [{ state: "CLOSED" }])).toBe(false);
    expect(await check("OPEN", [{ state: "MERGED" }])).toBe(false);
  });

  test("hasOpenBlockers reads the dependency summary of an open issue", async () => {
    const blockers = (issue: Record<string, unknown>) =>
      createIssueTracker({ config: baseConfig, run: fakeRun([[path("issues/42"), () => restIssue(issue)]]).run, actor })
        .hasOpenBlockers(42);
    expect(await blockers({ issue_dependencies_summary: { blocked_by: 1 } })).toBe(true);
    expect(await blockers({ issue_dependencies_summary: null })).toBe(false);
    expect(await blockers({ state: "closed", issue_dependencies_summary: { blocked_by: 1 } })).toBe(false);
  });

  test("findIssueWithMarkers scans recent issues for every marker from a trusted author", async () => {
    const { run, calls } = fakeRun([[path("sort=created"), () => [
      restIssue({ number: 9, body: "<!-- a --> <!-- b -->", user: { id: 3 } }),
      restIssue({ number: 8, body: "<!-- a --> <!-- b -->", pull_request: {} }),
      restIssue({ number: 7, body: "<!-- a -->" }),
      restIssue({ number: 6, body: "<!-- a -->\n<!-- b -->" }),
    ]]]);
    const tracker = createIssueTracker({ config: baseConfig, run, actor });
    expect((await tracker.findIssueWithMarkers(["<!-- a -->", "<!-- b -->"]))?.number).toBe(6);
    expect(calls[0]?.args.at(-1)).toBe("repos/Acme/App/issues?state=all&sort=created&direction=desc&per_page=50");
    expect(await tracker.findIssueWithMarkers(["<!-- c -->"])).toBeNull();
    expect(await tracker.findIssueWithMarkers([])).toBeNull();
  });

  test("malformed responses fail with a PoolError", async () => {
    const { run } = fakeRun([[path("issues/42"), () => ({ number: "x" })]]);
    await expect(createIssueTracker({ config: baseConfig, run, actor }).readIssue(42)).rejects.toThrow("Unexpected GitHub issue response");
  });
});

test("recovery requires a live claim and rejects missing or competing PRs", async () => {
  const url = "https://github.com/Acme/App/pull/7";
  const issue = restIssue({ labels: [{ name: "planned" }, { name: "pool:claimed" }] });
  const nodes = [{ state: "OPEN", url }];
  const pulls = [{ html_url: url }];
  const events = [{ id: 8, actor, event: "labeled", label: { name: "pool:claimed" } }];
  const { run, calls } = fakeRun([
    [graphql, () => closing(nodes)], [path("/pulls?"), () => pulls],
    [path("/events"), () => [events]], [path("issues/42"), () => issue],
  ]);
  const tracker = createIssueTracker({ config: baseConfig, run, actor });
  const available = async (pullRequest: string | null) =>
    (await tracker.isAvailable(42, "worker", { resume: { pullRequest } })).available;
  expect(await tracker.workerClaimEvent?.(42)).toBe(8);
  expect(await available(url)).toBe(true);
  expect(await available(null)).toBe(false);
  expect(await tracker.workerClaimEvent?.(42, 0)).toBe(8);
  expect(calls.some(path("per_page=2"))).toBe(true);
  pulls.push({ html_url: url + "1" });
  expect(await available(url)).toBe(false);
  pulls.pop();
  nodes.push({ state: "OPEN", url: url + "1" });
  expect(await available(url)).toBe(false);
  nodes.length = 0;
  pulls.length = 0;
  expect(await available(url)).toBe(false);
  expect(await available(null)).toBe(true);
  events.push({ id: 9, actor, event: "unlabeled", label: { name: "pool:claimed" } });
  expect(await tracker.workerClaimEvent?.(42)).toBeNull();
  const boundary = await tracker.workerClaimBoundary?.(42);
  expect(boundary).toBe(9);
  events.push({ id: 10, actor: { ...actor, id: 99 }, event: "labeled", label: { name: "pool:claimed" } });
  expect(await tracker.workerClaimEvent?.(42, boundary)).toBeNull();
  events.push({ id: 11, actor, event: "unlabeled", label: { name: "pool:claimed" } });
  events.push({ id: 12, actor, event: "labeled", label: { name: "pool:claimed" } });
  expect(await tracker.workerClaimEvent?.(42, boundary)).toBeNull();
  expect(await tracker.workerClaimEvent?.(42, 11)).toBe(12);
  await expect(tracker.workerClaimBoundary!(42)).rejects.toThrow("already active");
});

describe("revisions", () => {
  const revisions = (issue: unknown, ref: unknown) => createIssueTracker({
    config: baseConfig, actor,
    run: fakeRun([[path("repos/Acme/App/issues/7"), () => issue], [path("repos/Acme/App/git/ref/heads/main"), () => ref]]).run,
  }).revisions!(7, "main");

  test("reads the issue update time and the branch head, and rejects anything else", async () => {
    const issue = { updated_at: "2026-12-26T12:00:00Z" };
    expect(await revisions(issue, { object: { sha: "abc" } })).toEqual({ issue: issue.updated_at, base: "abc" });
    expect(revisions({}, { object: { sha: "abc" } })).rejects.toThrow("Unexpected GitHub revision response");
    expect(revisions(issue, { object: {} })).rejects.toThrow("Unexpected GitHub revision response");
  });
});

describe("pullRequestState", () => {
  const restPull = (overrides: Record<string, unknown> = {}) => ({
    number: 7,
    html_url: "https://github.com/Acme/App/pull/7",
    state: "open",
    merged_at: null,
    ...overrides,
  });
  const stateOf = (response: () => unknown, number = 7) => {
    const { run, calls } = fakeRun([[path("repos/Acme/App/pulls/"), response]]);
    return { result: createIssueTracker({ config: baseConfig, run, actor }).pullRequestState!(number), calls };
  };

  test("reads open, merged and closed with one authenticated GET", async () => {
    const { result, calls } = stateOf(() => restPull());
    expect(await result).toBe("open");
    expect(calls.map((call) => call.args)).toEqual([["api", "--hostname", "github.com", "repos/Acme/App/pulls/7"]]);
    expect(await stateOf(() => restPull({ state: "closed", merged_at: "2026-12-01T00:00:00Z", merged: true })).result)
      .toBe("merged");
    expect(await stateOf(() => restPull({ state: "closed", merged: false })).result).toBe("closed");
    expect(await stateOf(() => restPull({ html_url: "https://github.com/acme/app/pull/7" })).result).toBe("open");
  });

  test.each([
    ["another repository", { html_url: "https://github.com/Other/App/pull/7" }],
    ["another number in the URL", { html_url: "https://github.com/Acme/App/pull/8" }],
    ["an issue URL", { html_url: "https://github.com/Acme/App/issues/7" }],
    ["another host", { html_url: "https://ghe.example.com/Acme/App/pull/7" }],
    ["a URL suffix", { html_url: "https://github.com/Acme/App/pull/7/files" }],
    ["URL credentials", { html_url: "https://x@github.com/Acme/App/pull/7" }],
    ["a mismatched number", { number: 8 }],
    ["a missing URL", { html_url: undefined }],
    ["a missing state", { state: undefined }],
    ["an unknown state", { state: "draft" }],
    ["an open merged PR", { merged_at: "2026-12-01T00:00:00Z" }],
    ["a missing merged_at", { merged_at: undefined }],
    ["merged disagreeing with merged_at", { state: "closed", merged: true }],
  ])("rejects %s", async (_, overrides) => {
    await expect(stateOf(() => restPull(overrides)).result).rejects.toThrow("Unexpected GitHub pull request response");
  });

  test("rejects malformed, failed and invalid lookups", async () => {
    await expect(stateOf(() => "not json").result).rejects.toThrow("Unexpected GitHub pull request response");
    await expect(stateOf(() => [restPull()]).result).rejects.toThrow("Unexpected GitHub pull request response");
    await expect(stateOf(fail).result).rejects.toThrow("exit status 1");
    const invalid = stateOf(() => restPull(), 0);
    await expect(invalid.result).rejects.toThrow("positive integer");
    expect(invalid.calls).toEqual([]);
  });
});
