import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { PoolError } from "./errors";
import { defaultSuppressionMarkers, workerBranchName } from "./protocol";
import type { ApprovalRemoval, IssueTrackerShape } from "./services";
import type {
  AppendEvidence,
  Command,
  PoolConfig,
  RepositoryInfo,
  ResolvedLabels,
  TrackedIssue,
} from "./types";
import { resolveLabels } from "./types";

const repoSlugPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/;
const githubSshOrigin = /^(?:[^@/:]+@)?github\.com:([^?#]+)$/i;
const pathSlashes = /^\/|\/$/g;
const gitSuffix = /\.git$/i;

export function isGitHubRepositorySlug(value: string): boolean {
  return repoSlugPattern.test(value) && value.trim() === value;
}

const RepositorySchema = Schema.Struct({
  id: Schema.Int,
  full_name: Schema.String,
  owner: Schema.Struct({
    id: Schema.Int,
    type: Schema.optionalKey(Schema.String),
  }),
});

const LabelSchema = Schema.Struct({ name: Schema.String });
const LabelEventSchema = Schema.Struct({
  id: Schema.Int,
  event: Schema.String,
  label: Schema.optionalKey(LabelSchema),
  actor: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.Int,
        login: Schema.optionalKey(Schema.String),
        type: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
const RestIssueSchema = Schema.Struct({
  number: Schema.Int,
  state: Schema.Literals(["open", "closed"]),
  created_at: Schema.String,
  closed_at: Schema.NullOr(Schema.String),
  body: Schema.NullOr(Schema.String),
  labels: Schema.Array(LabelSchema),
  assignees: Schema.Array(Schema.Struct({ login: Schema.String })),
  user: Schema.NullOr(Schema.Struct({ id: Schema.Int })),
  pull_request: Schema.optionalKey(Schema.JsonObject),
  issue_dependencies_summary: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    blocked_by: Schema.Int,
    blocking: Schema.Int,
    total_blocked_by: Schema.Int,
    total_blocking: Schema.Int,
  }))),
});
type RestIssue = typeof RestIssueSchema.Type;

const IssueCommentSchema = Schema.Struct({
  id: Schema.Int,
  body: Schema.NullOr(Schema.String),
  user: Schema.NullOr(Schema.Struct({ id: Schema.Int })),
});

const ClosingReferencesSchema = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.Struct({
      issue: Schema.NullOr(
        Schema.Struct({
          state: Schema.String,
          closedByPullRequestsReferences: Schema.Struct({
            nodes: Schema.Array(Schema.Struct({ state: Schema.String })),
          }),
        }),
      ),
    }),
  }),
});

const closingPullRequestsQuery = `query ($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      state
      closedByPullRequestsReferences(first: 100) { nodes { state } }
    }
  }
}`;

const api = (run: Command, args: ReadonlyArray<string>, input?: string) =>
  run({ executable: "gh", args: ["api", "--hostname", "github.com", ...args], input });

const decode =
  <A>(schema: Schema.Codec<A, unknown, never, never>, message: string) =>
  (body: string) =>
    Schema.decodeEffect(Schema.fromJsonString(schema))(body).pipe(
      Effect.mapError(() => PoolError.make({ message })),
    );

const decodeRepository = decode(RepositorySchema, "Unexpected GitHub repository identity");
const decodeIssue = decode(RestIssueSchema, "Unexpected GitHub issue response");
const decodeLabels = decode(Schema.Array(LabelSchema), "Unexpected GitHub label response");
const decodeClosingReferences = decode(
  ClosingReferencesSchema,
  "Unexpected GitHub closing reference response",
);
const decodePullRequests = decode(
  Schema.Array(Schema.Unknown),
  "Unexpected GitHub pull request response",
);

export const resolveRepository = Effect.fn("IssuePool.resolveRepository")(function* ({
  run,
  slug,
  expectedRepoId,
  expectedOwnerId,
  expectedOwnerType,
  reporterId,
  authenticatedActorId,
}: {
  readonly run: Command;
  readonly slug: string;
  readonly expectedRepoId?: number | undefined;
  readonly expectedOwnerId?: number | undefined;
  readonly expectedOwnerType?: "Organization" | "User" | undefined;
  readonly reporterId?: number | undefined;
  /** The dispatcher's resolved GitHub actor ID; required when `reporterId` is set. */
  readonly authenticatedActorId?: number | undefined;
}) {
  if (!isGitHubRepositorySlug(slug)) {
    return yield* PoolError.make({ message: "--repo must be a GitHub owner/name" });
  }
  const repository = yield* api(run, [`repos/${slug}`]).pipe(Effect.flatMap(decodeRepository));
  if (repository.id < 1 || !isGitHubRepositorySlug(repository.full_name)) {
    return yield* PoolError.make({ message: "Unexpected GitHub repository identity" });
  }
  if (expectedRepoId !== undefined && repository.id !== expectedRepoId) {
    return yield* PoolError.make({
      message: `GitHub repository ID ${repository.id} does not match expected ${expectedRepoId}`,
    });
  }
  if (expectedOwnerId !== undefined && repository.owner.id !== expectedOwnerId) {
    return yield* PoolError.make({
      message: `GitHub repository owner ID ${repository.owner.id} does not match expected ${expectedOwnerId}`,
    });
  }
  if (expectedOwnerType !== undefined && repository.owner.type !== expectedOwnerType) {
    return yield* PoolError.make({
      message: `GitHub repository owner type ${repository.owner.type ?? "unknown"} does not match expected ${expectedOwnerType}`,
    });
  }
  if (reporterId !== undefined) {
    if (authenticatedActorId === undefined) {
      return yield* PoolError.make({
        message: "reporterId is configured but the authenticated GitHub actor was not resolved",
      });
    }
    if (authenticatedActorId !== reporterId) {
      return yield* PoolError.make({
        message: "Authenticated GitHub account does not match the configured reporterId",
      });
    }
  }
  return repository satisfies RepositoryInfo;
});

const matchesRepository = Effect.fn("IssuePool.matchesRepository")(function* (
  run: Command,
  repository: RepositoryInfo,
  slug: string,
) {
  if (!isGitHubRepositorySlug(slug)) return false;
  if (Str.toLowerCase(slug) === Str.toLowerCase(repository.full_name)) return true;
  return yield* resolveRepository({ run, slug }).pipe(
    Effect.map((candidate) => candidate.id === repository.id),
    Effect.orElseSucceed(() => false),
  );
});

export const verifyProjectOrigin = Effect.fn("IssuePool.verifyProjectOrigin")(function* ({
  run,
  project,
  repository,
}: {
  readonly run: Command;
  readonly project: string;
  readonly repository: RepositoryInfo;
}) {
  const origin = yield* run({
    executable: "git",
    args: ["-C", project, "remote", "get-url", "origin"],
  }).pipe(Effect.map(Str.trim));
  const sshPath = githubSshOrigin.exec(origin)?.[1];
  const url = URL.parse(sshPath === undefined ? origin : `ssh://github.com/${sshPath}`);
  if (
    url === null ||
    !Arr.some(["https:", "ssh:", "git:"], (protocol) => protocol === url.protocol) ||
    !Arr.some(["github.com", "ssh.github.com"], (host) => host === url.hostname)
  ) {
    return yield* PoolError.make({
      message: "The project origin does not match the resolved GitHub repository",
    });
  }
  const slug = Str.replace(gitSuffix, "")(Str.replace(pathSlashes, "")(url.pathname));
  if (!(yield* matchesRepository(run, repository, slug))) {
    return yield* PoolError.make({
      message: "The project origin does not match the resolved GitHub repository",
    });
  }
});

const hasLabel = (issue: RestIssue, label: string) =>
  Arr.some(issue.labels, ({ name }) => name === label);

const toTrackedIssue = (issue: RestIssue, labels: ResolvedLabels): TrackedIssue => {
  const labelNames = issue.labels.map((l) => l.name);
  const enrolledByLabel = Arr.some(labelNames, (name) => labels.pool.includes(name));
  return {
    number: issue.number,
    state: issue.state,
    createdAt: issue.created_at,
    closedAt: issue.closed_at,
    body: issue.body ?? "",
    labels: labelNames,
    assignees: issue.assignees.map((a) => a.login),
    claimed: labelNames.includes(labels.claim),
    priority: Arr.some(labelNames, (name) => labels.priority.includes(name)),
    approval: labels.approvalNeeded !== null && labelNames.includes(labels.approvalNeeded),
    parked: labels.awaitingApproval !== null && labelNames.includes(labels.awaitingApproval),
    enrolledByLabel,
    blockedBy: issue.issue_dependencies_summary?.blocked_by ?? 0,
  };
};

export const createGitHubTracker = Effect.fn("IssuePool.createGitHubTracker")(function* ({
  repository,
  config,
  run,
  actorId,
}: {
  readonly repository: RepositoryInfo;
  readonly config: PoolConfig;
  readonly run: Command;
  /**
   * The dispatcher's own GitHub actor ID. Its comments count as trusted, so
   * marker dedupe (evidence and approval audits) sees what the dispatcher
   * already posted even when it is not listed in trustedAuthors.
   */
  readonly actorId?: number | undefined;
}) {
  const labels = resolveLabels(config);
  const branchPrefix = config.branchPrefix ?? "issue-pool";
  const hasIntake = config.intake !== undefined && config.intake.collectors.length > 0;
  const suppressionMarkers = config.intake?.suppressionMarkers ?? defaultSuppressionMarkers;
  const trustedSet =
    config.trustedAuthors !== undefined && config.trustedAuthors.length > 0
      ? new Set(config.trustedAuthors)
      : null;
  const isTrustedAuthor = (authorId: number | null | undefined) =>
    trustedSet === null || (authorId != null && trustedSet.has(authorId));
  const isTrustedCommenter = (authorId: number | null | undefined) =>
    isTrustedAuthor(authorId) || (actorId !== undefined && authorId === actorId);

  const base = `repos/${repository.full_name}`;
  const [owner = "", name = ""] = Str.split(repository.full_name, "/");

  const pages = <A>(path: string, schema: Schema.Codec<A, unknown, never, never>) =>
    api(run, ["--paginate", "--slurp", path]).pipe(
      Effect.flatMap(
        decode(schema.pipe(Schema.Array, Schema.Array), "Unexpected GitHub pagination response"),
      ),
      Effect.map(Arr.flatten),
    );

  const claimLabelExists = pages(`${base}/labels?per_page=100`, LabelSchema).pipe(
    Effect.map((all) => Arr.some(all, ({ name: labelName }) => labelName === labels.claim)),
  );

  const ensureClaimLabel = yield* Effect.cached(
    Effect.gen(function* () {
      if (yield* claimLabelExists) return;
      yield* api(run, [
        "--method",
        "POST",
        `${base}/labels`,
        "-f",
        `name=${labels.claim}`,
        "-f",
        `color=${labels.claimColor}`,
        "-f",
        `description=${labels.claimDescription}`,
      ]).pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          claimLabelExists.pipe(
            Effect.flatMap((found) => (found ? Effect.void : Effect.fail(error))),
          ),
        ),
      );
    }),
  );

  const issueComments = Effect.fn("IssuePool.issueComments")(function* (
    number: number,
    includeOwn = false,
  ) {
    const rows = yield* pages(`${base}/issues/${number}/comments?per_page=100`, IssueCommentSchema);
    return rows.filter((row) =>
      includeOwn ? isTrustedCommenter(row.user?.id) : isTrustedAuthor(row.user?.id),
    );
  });

  const addLabel = (number: number, label: string) =>
    api(run, ["--method", "POST", `${base}/issues/${number}/labels`, "-f", `labels[]=${label}`]).pipe(
      Effect.flatMap(decodeLabels),
    );

  const deleteLabel = (number: number, label: string) =>
    api(run, [
      "--method",
      "DELETE",
      `${base}/issues/${number}/labels/${encodeURIComponent(label)}`,
    ]).pipe(Effect.asVoid);

  const approvalRequest = Effect.fn("IssuePool.approvalRequest")(function* (number: number) {
    if (labels.approvalNeeded === null) {
      return yield* PoolError.make({ message: "Approval workflow is not enabled" });
    }
    const events = yield* pages(`${base}/issues/${number}/events?per_page=100`, LabelEventSchema);
    const event = Arr.findLast(
      events,
      (item) => item.event === "labeled" && item.label?.name === labels.approvalNeeded,
    );
    if (event._tag === "None") {
      return yield* PoolError.make({ message: "Missing approval label event" });
    }
    return event.value.id;
  });

  const approvalRemoval = Effect.fn("IssuePool.approvalRemoval")(function* (
    number: number,
    requestEventId: number,
  ) {
    if (labels.approvalNeeded === null) {
      return yield* PoolError.make({ message: "Approval workflow is not enabled" });
    }
    // One fetch, matched by position: the removal must follow the latest
    // approval request, and that request must still be `requestEventId`. A
    // re-add after the removal makes a newer request, so this returns null and
    // the engine fails closed instead of approving a request nobody removed.
    const events = yield* pages(`${base}/issues/${number}/events?per_page=100`, LabelEventSchema);
    const isApprovalLabel = (item: typeof events[number], kind: "labeled" | "unlabeled") =>
      item.event === kind && item.label?.name === labels.approvalNeeded;
    const request = Arr.findLastIndex(events, (item) => isApprovalLabel(item, "labeled"));
    if (request._tag === "None" || events[request.value]?.id !== requestEventId) return null;
    const removal = Arr.findLast(
      events.slice(request.value + 1),
      (item) => item.id > requestEventId && isApprovalLabel(item, "unlabeled"),
    );
    if (removal._tag === "None") return null;
    const actor = removal.value.actor ?? null;
    return {
      eventId: removal.value.id,
      actorId: actor?.id ?? null,
      ...(actor?.login === undefined ? {} : { actorLogin: actor.login }),
      ...(actor?.type === undefined ? {} : { actorType: actor.type }),
    } satisfies ApprovalRemoval;
  });

  const currentApproval = Effect.fn("IssuePool.currentApproval")(function* (
    number: number,
    event: number,
    parked: boolean,
  ) {
    if (labels.approvalNeeded === null || labels.awaitingApproval === null) return false;
    const issue = yield* api(run, [`${base}/issues/${number}`]).pipe(Effect.flatMap(decodeIssue));
    if (issue.state !== "open" || !hasLabel(issue, labels.approvalNeeded)) return false;
    if (hasLabel(issue, labels.awaitingApproval) !== parked) return false;
    return (yield* approvalRequest(number)) === event;
  });

  const parkingState = Effect.fn("IssuePool.parkingState")(function* (
    number: number,
    event: number,
  ) {
    if (labels.approvalNeeded === null || labels.awaitingApproval === null) {
      return "superseded" as const;
    }
    const issue = yield* api(run, [`${base}/issues/${number}`]).pipe(Effect.flatMap(decodeIssue));
    if (issue.state !== "open") return "closed" as const;
    const parked = hasLabel(issue, labels.awaitingApproval);
    if (!hasLabel(issue, labels.approvalNeeded) || (yield* approvalRequest(number)) !== event) {
      return parked ? ("superseded-park" as const) : ("superseded" as const);
    }
    return parked ? ("parked" as const) : ("open" as const);
  });

  const isEligiblePoolIssue = (issue: RestIssue, enrolled: boolean): boolean => {
    if (issue.pull_request !== undefined || issue.state !== "open") return false;
    if (!isTrustedAuthor(issue.user?.id)) return false;
    const hasPoolLabel = Arr.some(issue.labels, ({ name: labelName }) =>
      labels.pool.includes(labelName),
    );
    if (hasPoolLabel || enrolled) return true;
    if (hasIntake) {
      return /<!-- (?:issue-pool-source:[0-9a-f]{64}|posthog-(?:log-uuid|error-issue|error-event|manual-issue):[^<>]+) -->/.test(
        issue.body ?? "",
      );
    }
    return false;
  };

  const getIssue = (number: number) =>
    api(run, [`${base}/issues/${number}`]).pipe(Effect.flatMap(decodeIssue));

  return {
    list: Effect.gen(function* () {
      if (hasIntake) {
        const all = yield* pages(`${base}/issues?state=all&per_page=100`, RestIssueSchema);
        return all
          .filter((issue) => issue.pull_request === undefined && isTrustedAuthor(issue.user?.id))
          .map((issue) => toTrackedIssue(issue, labels));
      }

      const seen = new Set<number>();
      const result: TrackedIssue[] = [];
      // Parked issues are listed too, so a pool whose only pool label was the
      // removed approval label can still reconcile a manual override.
      const listed = labels.awaitingApproval === null ? labels.pool : [...labels.pool, labels.awaitingApproval];
      for (const label of listed) {
        const issues = yield* pages(
          `${base}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`,
          RestIssueSchema,
        );
        for (const issue of issues) {
          if (issue.pull_request !== undefined || issue.state !== "open") continue;
          if (!isTrustedAuthor(issue.user?.id)) continue;
          if (seen.has(issue.number)) continue;
          seen.add(issue.number);
          result.push(toTrackedIssue(issue, labels));
        }
      }
      return result;
    }),

    ensureClaimLabel,

    isAvailable: Effect.fn("IssuePool.isIssueAvailable")(function* (
      number: number,
      approval: boolean,
      enrolled = false,
      claimed = false,
    ) {
      const issue = yield* getIssue(number);
      if (
        !isEligiblePoolIssue(issue, enrolled) ||
        (labels.awaitingApproval !== null && hasLabel(issue, labels.awaitingApproval)) ||
        hasLabel(issue, labels.claim) !== claimed ||
        issue.assignees.length > 0
      ) {
        return false;
      }

      const hasApprovalLabel =
        labels.approvalNeeded !== null && hasLabel(issue, labels.approvalNeeded);
      if (hasApprovalLabel !== approval) return false;
      if ((issue.issue_dependencies_summary?.blocked_by ?? 0) > 0) return "blocked" as const;
      if (approval || claimed) return true;

      const references = yield* api(run, [
        "graphql",
        "-f",
        `query=${closingPullRequestsQuery}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
      ]).pipe(Effect.flatMap(decodeClosingReferences));

      const closingNodes =
        references.data.repository.issue?.closedByPullRequestsReferences.nodes ?? [];
      if (closingNodes.some((pr) => pr.state === "OPEN")) return false;

      const head = encodeURIComponent(`${owner}:${workerBranchName(branchPrefix, number)}`);
      const branchPRs = yield* api(run, [`${base}/pulls?state=open&head=${head}&per_page=1`]).pipe(
        Effect.flatMap(decodePullRequests),
      );
      return branchPRs.length === 0;
    }),

    hasOpenBlockers: (number: number) =>
      getIssue(number).pipe(
        Effect.map((issue) =>
          issue.state === "open" && (issue.issue_dependencies_summary?.blocked_by ?? 0) > 0),
      ),

    claim: Effect.fn("IssuePool.claimIssue")(function* (number: number) {
      const updated = yield* addLabel(number, labels.claim);
      if (!Arr.some(updated, ({ name: labelName }) => labelName === labels.claim)) {
        return yield* PoolError.make({ message: "GitHub did not confirm the issue claim label" });
      }
      const blockedByApproval = Arr.some(
        updated,
        ({ name: labelName }) =>
          (labels.approvalNeeded !== null && labelName === labels.approvalNeeded) ||
          (labels.awaitingApproval !== null && labelName === labels.awaitingApproval),
      );
      return !blockedByApproval;
    }),

    releaseClaim: Effect.fn("IssuePool.releaseIssueClaim")(function* (number: number) {
      const issue = yield* api(run, [`${base}/issues/${number}`]).pipe(Effect.flatMap(decodeIssue));
      if (!hasLabel(issue, labels.claim)) return;
      yield* deleteLabel(number, labels.claim);
    }),

    comment: (number: number, body: string) =>
      api(
        run,
        ["--method", "POST", `${base}/issues/${number}/comments`, "--input", "-"],
        JSON.stringify({ body }),
      ).pipe(Effect.asVoid),

    file: Effect.fn("IssuePool.fileIssue")(function* (
      title: string,
      body: string,
      issueLabels?: ReadonlyArray<string>,
    ) {
      const payload: Record<string, unknown> = { title, body };
      if (issueLabels !== undefined && issueLabels.length > 0) {
        payload["labels"] = [...issueLabels];
      }
      const created = yield* api(
        run,
        ["--method", "POST", `${base}/issues`, "--input", "-"],
        JSON.stringify(payload),
      ).pipe(Effect.flatMap(decodeIssue));
      if (config.reporterId !== undefined && created.user?.id !== config.reporterId) {
        return yield* PoolError.make({
          message: "Created issue did not have the authenticated author",
        });
      }
      if ((created.body ?? "") !== body) {
        return yield* PoolError.make({
          message: "Created issue did not retain the pool source marker",
        });
      }
      return toTrackedIssue(created, labels);
    }),

    hasClosedWork: Effect.fn("IssuePool.hasClosedWork")(function* (number: number) {
      const references = yield* api(run, [
        "graphql",
        "-f",
        `query=${closingPullRequestsQuery}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${number}`,
      ]).pipe(Effect.flatMap(decodeClosingReferences));
      const issue = references.data.repository.issue;
      if (issue?.state !== "CLOSED") return false;
      return issue.closedByPullRequestsReferences.nodes.some((pr) => pr.state === "MERGED");
    }),

    suppressesRecurrence: Effect.fn("IssuePool.suppressesRecurrence")(function* (number: number) {
      const comments = yield* issueComments(number);
      return comments.some(({ body }) =>
        suppressionMarkers.some((marker) => (body ?? "").includes(marker)),
      );
    }),

    appendEvidence: Effect.fn("IssuePool.appendEvidence")(function* (
      issue: TrackedIssue,
      items: ReadonlyArray<AppendEvidence>,
    ) {
      if (items.length === 0) return;
      const comments = yield* issueComments(issue.number, true);
      const known = [issue.body, ...comments.map(({ body }) => body ?? "")];
      const unseen = items.filter((item) => !known.some((text) => text.includes(item.marker)));
      if (unseen.length === 0) return;
      const body = unseen.map((item) => `${item.body}\n${item.marker}`).join("\n");
      yield* api(
        run,
        ["--method", "POST", `${base}/issues/${issue.number}/comments`, "--input", "-"],
        JSON.stringify({ body }),
      ).pipe(Effect.asVoid);
    }),

    approvalRequest,

    approvalRemoval,

    parkApproval: Effect.fn("IssuePool.parkApproval")(function* (number: number, event: number) {
      if (labels.awaitingApproval === null) return "superseded" as const;
      const current = yield* parkingState(number, event);
      if (current === "superseded-park") return "superseded" as const;
      if (current === "open") yield* addLabel(number, labels.awaitingApproval);
      const confirmed = current === "open" ? yield* parkingState(number, event) : current;
      if (confirmed === "superseded-park") {
        yield* deleteLabel(number, labels.awaitingApproval);
        return "superseded" as const;
      }
      if (confirmed === "parked" || confirmed === "superseded") return confirmed;
      return "pending" as const;
    }),

    releaseApproval: Effect.fn("IssuePool.releaseApproval")(function* (
      number: number,
      event: number,
      parked = false,
    ) {
      if (labels.approvalNeeded === null || labels.released === null) return;
      if (!(yield* currentApproval(number, event, parked))) return;
      const updated = yield* addLabel(number, labels.released);
      if (!Arr.some(updated, ({ name: labelName }) => labelName === labels.released)) {
        return yield* PoolError.make({
          message: `GitHub did not confirm the ${labels.released} label`,
        });
      }
      if (!(yield* currentApproval(number, event, parked))) return;
      yield* deleteLabel(number, labels.approvalNeeded);
    }),

    clearSupersededParking: Effect.fn("IssuePool.clearSupersededParking")(function* (
      number: number,
      event: number,
    ) {
      if (labels.approvalNeeded === null || labels.awaitingApproval === null) return;
      const issue = yield* api(run, [`${base}/issues/${number}`]).pipe(Effect.flatMap(decodeIssue));
      if (
        issue.state !== "open" ||
        !hasLabel(issue, labels.approvalNeeded) ||
        !hasLabel(issue, labels.awaitingApproval) ||
        (yield* approvalRequest(number)) !== event
      ) {
        return;
      }
      yield* deleteLabel(number, labels.awaitingApproval);
    }),

    clearParking: Effect.fn("IssuePool.clearParking")(function* (number: number) {
      if (labels.approvalNeeded === null || labels.awaitingApproval === null) return;
      const issue = yield* api(run, [`${base}/issues/${number}`]).pipe(Effect.flatMap(decodeIssue));
      if (hasLabel(issue, labels.approvalNeeded) || !hasLabel(issue, labels.awaitingApproval)) {
        return;
      }
      yield* deleteLabel(number, labels.awaitingApproval);
    }),
  } satisfies IssueTrackerShape;
});
