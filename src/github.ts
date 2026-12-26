/**
 * `IssueTracker` over `gh api`. Loaded by T3 Code workflows under Node's type
 * stripping: erasable TypeScript only, no `effect`, no Bun APIs.
 */
import { PoolError } from "./errors.ts";
import type { Availability, IssueTracker, PoolIssue } from "./tracker.ts";
import type { Command, PoolConfig, RepositoryInfo, ResolvedLabels } from "./types.ts";
import { defaultSuppressionMarkers, resolveLabels, workerBranchName } from "./types.ts";

const repoSlugPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/;
const githubSshOrigin = /^(?:[^@/:]+@)?github\.com:([^?#]+)$/i;
const pathSlashes = /^\/|\/$/g;
const gitSuffix = /\.git$/i;

/** Body markers that enroll an issue for intake pools without a pool label. */
export const poolMarkerPattern =
  /<!-- (?:issue-pool-source:[0-9a-f]{64}|posthog-(?:log-uuid|error-issue|error-event|manual-issue):[^<>]+) -->/;

/** Recently created issues scanned by `findIssueWithMarkers`. */
const recentIssueWindow = 50;

export function isGitHubRepositorySlug(value: string): boolean {
  return repoSlugPattern.test(value) && value.trim() === value;
}

export function repositoryPullNumber(repo: string, url: string): number | null {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)$/i.exec(url);
  if (match?.[1]?.toLowerCase() !== repo.toLowerCase()) return null;
  const number = Number(match[2]);
  return Number.isSafeInteger(number) ? number : null;
}

function mentionsPull(body: string, url: string, number: number): boolean {
  // Require a standalone reference, excluding foreign repo#123 and URL fragments.
  const references = /(?:^|[\s([<{"'`])(#\d+|https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/\d+)(?=$|[\s)\]>}"'`,;:!]|\.(?:\s|$))/gi;
  for (const [, reference] of body.matchAll(references)) {
    if (reference === `#${number}` || reference?.toLowerCase() === url.toLowerCase()) return true;
  }
  return false;
}

export interface TrackerActor {
  readonly id: number;
  readonly login: string;
  readonly type: string;
}

interface RestLabel {
  readonly name: string;
}

interface RestIssue {
  readonly number: number;
  readonly title: string;
  readonly html_url: string;
  readonly state: "open" | "closed";
  readonly created_at: string;
  readonly closed_at: string | null;
  readonly body: string | null;
  readonly labels: ReadonlyArray<RestLabel>;
  readonly assignees: ReadonlyArray<{ readonly login: string }>;
  readonly user: { readonly id: number } | null;
  readonly pull_request?: unknown;
  readonly issue_dependencies_summary?: { readonly blocked_by: number } | null;
}

interface RestComment {
  readonly body: string | null;
  readonly user: { readonly id: number } | null;
}

interface RestLabelEvent {
  readonly actor?: unknown;
  readonly id: number;
  readonly event: string;
  readonly label?: RestLabel | undefined;
}

type Json = unknown;

const isRecord = (value: Json): value is Record<string, Json> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isInt = (value: Json): value is number => Number.isSafeInteger(value);
const isString = (value: Json): value is string => typeof value === "string";
const isNullOr = <A>(check: (value: Json) => value is A) => (value: Json): value is A | null =>
  value === null || check(value);
const isArrayOf = <A>(check: (value: Json) => value is A) => (value: Json): value is A[] =>
  Array.isArray(value) && value.every(check);

const isLabel = (value: Json): value is RestLabel => isRecord(value) && isString(value["name"]);
const isUser = (value: Json): value is { id: number } => isRecord(value) && isInt(value["id"]);

const isRepository = (value: Json): value is RepositoryInfo =>
  isRecord(value) &&
  isInt(value["id"]) &&
  isString(value["full_name"]) &&
  isRecord(value["owner"]) &&
  isInt(value["owner"]["id"]) &&
  (value["owner"]["type"] === undefined || isString(value["owner"]["type"]));

const isIssue = (value: Json): value is RestIssue => {
  if (!isRecord(value)) return false;
  const summary = value["issue_dependencies_summary"];
  return (
    isInt(value["number"]) &&
    isString(value["title"]) &&
    isString(value["html_url"]) &&
    (value["state"] === "open" || value["state"] === "closed") &&
    isString(value["created_at"]) &&
    isNullOr(isString)(value["closed_at"]) &&
    isNullOr(isString)(value["body"]) &&
    isArrayOf(isLabel)(value["labels"]) &&
    isArrayOf((item): item is { login: string } => isRecord(item) && isString(item["login"]))(
      value["assignees"],
    ) &&
    isNullOr(isUser)(value["user"]) &&
    (summary === undefined || summary === null || (isRecord(summary) && isInt(summary["blocked_by"])))
  );
};

const isComment = (value: Json): value is RestComment =>
  isRecord(value) && isNullOr(isString)(value["body"]) && isNullOr(isUser)(value["user"]);

const isLabelEvent = (value: Json): value is RestLabelEvent =>
  isRecord(value) &&
  isInt(value["id"]) &&
  isString(value["event"]) &&
  (value["label"] === undefined || value["label"] === null || isLabel(value["label"]));

interface ClosingReferences {
  readonly state: string;
  readonly nodes: ReadonlyArray<{ readonly state: string; readonly url?: string }>;
}

const closingPullRequestsQuery = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      closedByPullRequestsReferences(first: 100) { nodes { state url } }
    }
  }
}`;

function decode<A>(body: string, check: (value: Json) => value is A, message: string): A {
  let value: Json;
  try {
    value = JSON.parse(body);
  } catch {
    throw new PoolError(message);
  }
  if (!check(value)) throw new PoolError(message);
  return value;
}

const api = (run: Command, args: ReadonlyArray<string>, input?: string) =>
  run({ executable: "gh", args: ["api", "--hostname", "github.com", ...args], input });

const hasLabel = (issue: RestIssue, label: string) => issue.labels.some(({ name }) => name === label);

function toPoolIssue(issue: RestIssue, labels: ResolvedLabels): PoolIssue {
  const names = issue.labels.map(({ name }) => name);
  return {
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    state: issue.state,
    createdAt: issue.created_at,
    closedAt: issue.closed_at,
    body: issue.body ?? "",
    labels: names,
    assignees: issue.assignees.map(({ login }) => login),
    claimed: names.includes(labels.claim),
    priority: names.some((name) => labels.priority.includes(name)),
    approval: labels.approvalNeeded !== null && names.includes(labels.approvalNeeded),
    enrolledByLabel: names.some((name) => labels.pool.includes(name)),
    blockedBy: issue.issue_dependencies_summary?.blocked_by ?? 0,
  };
}

const unavailable = (reason: string, blocked = false): Availability => ({ available: false, blocked, reason });

export function createIssueTracker(options: {
  readonly config: PoolConfig;
  readonly run: Command;
  /** The dispatcher's own GitHub identity; its comments count as trusted. */
  readonly actor: TrackerActor | null;
}): IssueTracker {
  const { config, run, actor } = options;
  const labels = resolveLabels(config);
  const branchPrefix = config.branchPrefix ?? "issue-pool";
  const hasIntake = config.intake !== undefined && config.intake.collectors.length > 0;
  const suppressionMarkers = config.intake?.suppressionMarkers ?? defaultSuppressionMarkers;
  const trusted = config.trustedAuthors !== undefined && config.trustedAuthors.length > 0
    ? new Set(config.trustedAuthors)
    : null;
  const isTrustedAuthor = (id: number | undefined) => trusted === null || (id !== undefined && trusted.has(id));
  const isTrustedCommenter = (id: number | undefined) =>
    isTrustedAuthor(id) || (actor !== null && id === actor.id);

  const slugValid = isGitHubRepositorySlug(config.repo);
  const repoSlug = () => {
    if (!slugValid) throw new PoolError("--repo must be a GitHub owner/name");
    return config.repo;
  };
  const base = () => `repos/${repoSlug()}`;
  const [owner = "", name = ""] = config.repo.split("/");

  async function pages<A>(path: string, check: (value: Json) => value is A): Promise<A[]> {
    const body = await api(run, ["--paginate", "--slurp", path]);
    return decode(body, isArrayOf(isArrayOf(check)), "Unexpected GitHub pagination response").flat();
  }

  const getIssue = async (number: number) =>
    decode(await api(run, [`${base()}/issues/${number}`]), isIssue, "Unexpected GitHub issue response");

  const fetchRepository = async (slug: string) => {
    const repository = decode(
      await api(run, [`repos/${slug}`]),
      isRepository,
      "Unexpected GitHub repository identity",
    );
    if (repository.id < 1 || !isGitHubRepositorySlug(repository.full_name)) {
      throw new PoolError("Unexpected GitHub repository identity");
    }
    return {
      id: repository.id,
      full_name: repository.full_name,
      owner: repository.owner.type === undefined
        ? { id: repository.owner.id }
        : { id: repository.owner.id, type: repository.owner.type },
    } satisfies RepositoryInfo;
  };

  async function resolveRepository(): Promise<RepositoryInfo> {
    const repository = await fetchRepository(repoSlug());
    if (config.expectedRepoId !== undefined && repository.id !== config.expectedRepoId) {
      throw new PoolError(
        `GitHub repository ID ${repository.id} does not match expected ${config.expectedRepoId}`,
      );
    }
    if (config.expectedOwnerId !== undefined && repository.owner.id !== config.expectedOwnerId) {
      throw new PoolError(
        `GitHub repository owner ID ${repository.owner.id} does not match expected ${config.expectedOwnerId}`,
      );
    }
    if (config.expectedOwnerType !== undefined && repository.owner.type !== config.expectedOwnerType) {
      throw new PoolError(
        `GitHub repository owner type ${repository.owner.type ?? "unknown"} does not match expected ${config.expectedOwnerType}`,
      );
    }
    if (config.reporterId !== undefined) {
      if (actor === null) {
        throw new PoolError("reporterId is configured but the authenticated GitHub actor was not resolved");
      }
      if (actor.id !== config.reporterId) {
        throw new PoolError("Authenticated GitHub account does not match the configured reporterId");
      }
    }
    return repository;
  }

  async function verifyProjectOrigin(projectRoot: string): Promise<void> {
    const mismatch = () => new PoolError("The project origin does not match the resolved GitHub repository");
    const origin = (await run({ executable: "git", args: ["-C", projectRoot, "remote", "get-url", "origin"] }))
      .trim();
    const sshPath = githubSshOrigin.exec(origin)?.[1];
    const url = URL.parse(sshPath === undefined ? origin : `ssh://github.com/${sshPath}`);
    if (
      url === null ||
      !["https:", "ssh:", "git:"].includes(url.protocol) ||
      !["github.com", "ssh.github.com"].includes(url.hostname)
    ) {
      throw mismatch();
    }
    const slug = url.pathname.replace(pathSlashes, "").replace(gitSuffix, "");
    if (!isGitHubRepositorySlug(slug)) throw mismatch();
    const repository = await resolveRepository();
    if (slug.toLowerCase() === repository.full_name.toLowerCase()) return;
    // A renamed or transferred repository still resolves to the same ID.
    const candidate = await fetchRepository(slug).catch(() => null);
    if (candidate?.id !== repository.id) throw mismatch();
  }

  async function listIssues(): Promise<ReadonlyArray<PoolIssue>> {
    if (hasIntake) {
      const all = await pages(`${base()}/issues?state=all&per_page=100`, isIssue);
      return all
        .filter((issue) => issue.pull_request === undefined && isTrustedAuthor(issue.user?.id))
        .map((issue) => toPoolIssue(issue, labels));
    }
    const seen = new Set<number>();
    const result: PoolIssue[] = [];
    for (const label of labels.pool) {
      const issues = await pages(
        `${base()}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`,
        isIssue,
      );
      for (const issue of issues) {
        if (issue.pull_request !== undefined || issue.state !== "open") continue;
        if (!isTrustedAuthor(issue.user?.id) || seen.has(issue.number)) continue;
        seen.add(issue.number);
        result.push(toPoolIssue(issue, labels));
      }
    }
    return result;
  }

  async function closingReferences(number: number): Promise<ClosingReferences | null> {
    const body = await api(run, [
      "graphql",
      "-f",
      `query=${closingPullRequestsQuery}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `number=${number}`,
    ]);
    const message = "Unexpected GitHub closing reference response";
    const parsed = decode(body, isRecord, message);
    const data = parsed["data"];
    const repository = isRecord(data) ? data["repository"] : undefined;
    if (!isRecord(repository)) throw new PoolError(message);
    const issue = repository["issue"];
    if (issue === null) return null;
    if (!isRecord(issue) || !isString(issue["state"])) throw new PoolError(message);
    const refs = issue["closedByPullRequestsReferences"];
    const nodes = isRecord(refs) ? refs["nodes"] : undefined;
    if (!isArrayOf((node): node is { state: string } => isRecord(node) && isString(node["state"]))(nodes)) {
      throw new PoolError(message);
    }
    return { state: issue["state"], nodes };
  }

  async function isAvailable(
    number: number,
    kind: "worker" | "approval",
    availabilityOptions?: Parameters<IssueTracker["isAvailable"]>[2],
  ): Promise<Availability> {
    const issue = await getIssue(number);
    if (issue.pull_request !== undefined) return unavailable("pull request");
    if (issue.state !== "open") return unavailable("closed");
    if (!isTrustedAuthor(issue.user?.id)) return unavailable("untrusted author");
    const enrolled = issue.labels.some(({ name: label }) => labels.pool.includes(label)) ||
      availabilityOptions?.enrolledBySource === true ||
      (hasIntake && poolMarkerPattern.test(issue.body ?? ""));
    if (!enrolled) return unavailable("not enrolled");
    const resume = availabilityOptions?.resume;
    if (resume && !hasLabel(issue, labels.claim)) return unavailable("claim missing");
    if (!resume && hasLabel(issue, labels.claim)) return unavailable("claimed");
    if (issue.assignees.length > 0) return unavailable("assigned");
    const approval = labels.approvalNeeded !== null && hasLabel(issue, labels.approvalNeeded);
    if (kind === "approval" && !approval) return unavailable("approval label missing");
    if (kind === "worker" && approval) return unavailable("awaiting approval");
    if ((issue.issue_dependencies_summary?.blocked_by ?? 0) > 0) return unavailable("blocked", true);
    if (kind === "approval") return { available: true, blocked: false, reason: "available" };

    const references = await closingReferences(number);
    if (resume && (references?.state !== "OPEN" || references.nodes.length >= 100)) return unavailable("uncertain closing work");
    const reported = resume?.pullRequest;
    const ours = (url: unknown) => typeof url === "string" && url.toLowerCase() === reported?.toLowerCase();
    if ((references?.nodes ?? []).some((pr) => pr.state === "OPEN" && !ours(pr.url))) {
      return unavailable("open closing pull request");
    }
    const head = encodeURIComponent(`${owner}:${workerBranchName(branchPrefix, number)}`);
    const branchPulls = decode(
      await api(run, [`${base()}/pulls?state=open&head=${head}&per_page=${resume ? 2 : 1}`]),
      Array.isArray,
      "Unexpected GitHub pull request response",
    );
    if (branchPulls.length > 1 || branchPulls.some(pr => !isRecord(pr) || !ours(pr["html_url"]))) return unavailable("open worker branch pull request");
    if (reported && !branchPulls.length && !references?.nodes.some(pr => pr.state === "OPEN" && ours(pr.url))) {
      // An adopted bot draft may not have a closing keyword or a worker branch yet.
      const pull = repositoryPullNumber(repoSlug(), reported);
      if (pull === null || !mentionsPull(issue.body ?? "", reported, pull)) return unavailable("reported PR no longer linked");
      if (await pullRequestState(pull) !== "open") return unavailable("reported PR is closed");
    }
    return { available: true, blocked: false, reason: "available" };
  }

  async function hasOpenBlockers(number: number): Promise<boolean> {
    const issue = await getIssue(number);
    return issue.state === "open" && (issue.issue_dependencies_summary?.blocked_by ?? 0) > 0;
  }

  async function claimEvents(number: number) {
    const events = await pages(`${base()}/issues/${number}/events?per_page=100`, isLabelEvent);
    return events.filter(item => item.label?.name === labels.claim &&
      (item.event === "labeled" || item.event === "unlabeled"));
  }

  async function approvalRequestEvent(number: number): Promise<number | null> {
    if (labels.approvalNeeded === null) throw new PoolError("Approval workflow is not enabled");
    const events = await pages(`${base()}/issues/${number}/events?per_page=100`, isLabelEvent);
    const event = events.findLast((item) => item.event === "labeled" && item.label?.name === labels.approvalNeeded);
    return event?.id ?? null;
  }

  const claimLabelExists = async () =>
    (await pages(`${base()}/labels?per_page=100`, isLabel)).some(({ name: label }) => label === labels.claim);

  let claimLabelReady: Promise<void> | null = null;
  function ensureClaimLabel(): Promise<void> {
    claimLabelReady ??= (async () => {
      if (await claimLabelExists()) return;
      try {
        await api(run, [
          "--method",
          "POST",
          `${base()}/labels`,
          "-f",
          `name=${labels.claim}`,
          "-f",
          `color=${labels.claimColor}`,
          "-f",
          `description=${labels.claimDescription}`,
        ]);
      } catch (error) {
        // Another run may have created it concurrently.
        if (!(await claimLabelExists())) throw error;
      }
    })().catch((error: unknown) => {
      claimLabelReady = null;
      throw error;
    });
    return claimLabelReady;
  }

  async function addLabel(number: number, label: string): Promise<void> {
    const updated = decode(
      await api(run, ["--method", "POST", `${base()}/issues/${number}/labels`, "-f", `labels[]=${label}`]),
      isArrayOf(isLabel),
      "Unexpected GitHub label response",
    );
    if (!updated.some(({ name: current }) => current === label)) {
      throw new PoolError(`GitHub did not confirm the ${label} label`);
    }
  }

  async function removeLabel(number: number, label: string): Promise<void> {
    if (!hasLabel(await getIssue(number), label)) return;
    try {
      await api(run, ["--method", "DELETE", `${base()}/issues/${number}/labels/${encodeURIComponent(label)}`]);
    } catch (error) {
      // A 404 (already removed) is indistinguishable from other failures here; re-check.
      if (hasLabel(await getIssue(number), label)) throw error;
    }
  }

  async function comment(number: number, body: string): Promise<void> {
    await api(
      run,
      ["--method", "POST", `${base()}/issues/${number}/comments`, "--input", "-"],
      JSON.stringify({ body }),
    );
  }

  async function trustedComments(number: number, includeOwn: boolean): Promise<RestComment[]> {
    const rows = await pages(`${base()}/issues/${number}/comments?per_page=100`, isComment);
    return rows.filter((row) => includeOwn ? isTrustedCommenter(row.user?.id) : isTrustedAuthor(row.user?.id));
  }

  async function hasComment(number: number, marker: string): Promise<boolean> {
    return (await trustedComments(number, true)).some(({ body }) => (body ?? "").includes(marker));
  }

  async function createIssue(input: {
    readonly title: string;
    readonly body: string;
    readonly labels: ReadonlyArray<string>;
  }): Promise<PoolIssue> {
    const payload: Record<string, unknown> = { title: input.title, body: input.body };
    if (input.labels.length > 0) payload["labels"] = [...input.labels];
    const created = decode(
      await api(run, ["--method", "POST", `${base()}/issues`, "--input", "-"], JSON.stringify(payload)),
      isIssue,
      "Unexpected GitHub issue response",
    );
    if (config.reporterId !== undefined && created.user?.id !== config.reporterId) {
      throw new PoolError("Created issue did not have the authenticated author");
    }
    if ((created.body ?? "") !== input.body) {
      throw new PoolError("Created issue did not retain the pool source marker");
    }
    return toPoolIssue(created, labels);
  }

  async function findIssueWithMarkers(markers: ReadonlyArray<string>): Promise<PoolIssue | null> {
    if (markers.length === 0) return null;
    const recent = decode(
      await api(run, [`${base()}/issues?state=all&sort=created&direction=desc&per_page=${recentIssueWindow}`]),
      isArrayOf(isIssue),
      "Unexpected GitHub issue response",
    );
    const author = config.reporterId;
    const found = recent.find((issue) =>
      issue.pull_request === undefined &&
      (author === undefined ? isTrustedCommenter(issue.user?.id) : issue.user?.id === author) &&
      markers.every((marker) => (issue.body ?? "").includes(marker))
    );
    return found === undefined ? null : toPoolIssue(found, labels);
  }

  async function hasClosedWork(number: number): Promise<boolean> {
    const issue = await closingReferences(number);
    if (issue?.state !== "CLOSED") return false;
    return issue.nodes.some((pr) => pr.state === "MERGED");
  }

  async function revisions(number: number, branch: string) {
    const message = "Unexpected GitHub revision response";
    const issue = decode(await api(run, [`${base()}/issues/${number}`]), isRecord, message);
    const ref = decode(await api(run, [`${base()}/git/ref/heads/${encodeURIComponent(branch)}`]), isRecord, message);
    const target = ref["object"];
    if (!isString(issue["updated_at"]) || !isRecord(target) || !isString(target["sha"])) throw new PoolError(message);
    return { issue: issue["updated_at"], base: target["sha"] };
  }

  async function pullRequestState(number: number): Promise<"open" | "merged" | "closed"> {
    const message = "Unexpected GitHub pull request response";
    if (!isInt(number) || number < 1) throw new PoolError("Pull request number must be a positive integer");
    const pull = decode(await api(run, [`${base()}/pulls/${number}`]), isRecord, message);
    const url = pull["html_url"];
    if (!isString(url) || url.toLowerCase() !== `https://github.com/${repoSlug()}/pull/${number}`.toLowerCase() ||
        pull["number"] !== number) throw new PoolError(message);
    const mergedAt = pull["merged_at"];
    const merged = pull["merged"];
    if (!isNullOr(isString)(mergedAt) || (merged !== undefined && merged !== (mergedAt !== null))) {
      throw new PoolError(message);
    }
    if (pull["state"] === "open" && mergedAt === null) return "open";
    if (pull["state"] === "closed") return mergedAt === null ? "closed" : "merged";
    throw new PoolError(message);
  }

  async function suppressesRecurrence(number: number): Promise<boolean> {
    const comments = await trustedComments(number, false);
    return comments.some(({ body }) => suppressionMarkers.some((marker) => (body ?? "").includes(marker)));
  }

  return {
    resolveRepository,
    verifyProjectOrigin,
    listIssues,
    readIssue: async (number) => toPoolIssue(await getIssue(number), labels),
    isAvailable,
    hasOpenBlockers,
    revisions,
    approvalRequestEvent,
    async workerClaimBoundary(number) {
      if (!actor) throw new PoolError("Cannot verify the dispatcher's GitHub identity");
      const last = (await claimEvents(number)).at(-1);
      if (last?.event === "labeled") throw new PoolError("Worker claim already active");
      return last?.id ?? 0;
    },
    async workerClaimEvent(number, boundary) {
      const events = await claimEvents(number);
      const event = events.at(-1);
      if (boundary !== undefined && (events.at(-2)?.id ?? 0) !== boundary) return null;
      if (!actor || event?.event !== "labeled" || !isRecord(event.actor) || event.actor["id"] !== actor.id) return null;
      return event.id;
    },
    ensureClaimLabel,
    addLabel,
    removeLabel,
    comment,
    hasComment,
    createIssue,
    findIssueWithMarkers,
    hasClosedWork,
    pullRequestState,
    suppressesRecurrence,
  };
}
