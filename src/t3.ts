import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { PoolError } from "./errors";
import {
  approvalTokens,
  branchForSlot,
  parseBriefEnvelope,
  wrapApprovalBrief,
  wrapWorkerBrief,
} from "./protocol";
import type { WorkerRunnerShape } from "./services";
import type { Command, PoolConfig, RepositoryInfo } from "./types";

const homePrefix = /^~(?=\/|$)/;
const jsonFlags = ["--log-level", "none", "--json"] as const;

/** First line of every approval cancellation note; marks the thread as already cancelled. */
export const approvalCancelledMarker = "<!-- issue-pool-approval-cancelled -->";

const legacyApprovalBriefMarker = "<!-- issue-pool-approval-brief -->";

const isCancelNote = (text: string) => Str.split(text, "\n")[0] === approvalCancelledMarker;

export const renderApprovalCancelNote = (reason: string) => {
  const why = Str.trim(reason) === "" ? "A trusted human cancelled this approval." : Str.trim(reason);
  return [
    approvalCancelledMarker,
    "",
    `Approval cancelled. ${why}`,
    "",
    "Stop all work on this approval now. Do not post to GitHub, push, merge, or start new work for it. Do not write any ISSUE_POOL_ marker lines. Cancel any subagents still running for it, then reply with one line confirming that you stopped.",
    "",
    "Later subagent or council results and later replies do not revive this approval. Only a new approval brief from the dispatcher can.",
  ].join("\n");
};

const ThreadSnapshot = Schema.Struct({
  thread: Schema.Struct({
    threadId: Schema.String,
    projectId: Schema.String,
    parentThreadId: Schema.NullOr(Schema.String),
    branch: Schema.NullOr(Schema.String),
  }),
  messages: Schema.Array(Schema.Struct({ role: Schema.String, text: Schema.String })),
});
const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadSnapshot));
const decodeStarted = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

export interface T3Project {
  readonly id: string;
  readonly root: string;
  readonly registry: string;
  readonly worktrees: string;
}

const readRegistry = <T>(path: string, read: (db: Database) => T) => {
  const unavailable = () =>
    PoolError.make({ message: "Unable to read the local T3 project registry" });
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => new Database(path, { readonly: true, create: false }),
      catch: unavailable,
    }),
    (db) =>
      Effect.try({
        try: () => {
          db.exec("PRAGMA busy_timeout = 5000");
          return read(db);
        },
        catch: unavailable,
      }),
    (db) => Effect.sync(() => db.close()),
  );
};

export const resolveT3Project = Effect.fn("IssuePool.resolveT3Project")(function* (
  requestedPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(requestedPath);
  const home = homedir();
  const homeEnv = yield* Config.String("T3CODE_HOME").pipe(Config.withDefault(""));
  const t3Home = Str.trim(homeEnv);
  const base =
    t3Home === "" ? path.join(home, ".t3") : path.resolve(Str.replace(homePrefix, home)(t3Home));
  const registry = path.join(base, "userdata", "statev2.sqlite");
  const projects = yield* readRegistry(registry, (db) =>
    db
      .query<{ id: string }, [string]>(`
        SELECT project_id AS id FROM projection_projects
        WHERE workspace_root = ? AND deleted_at IS NULL AND archived_at IS NULL
      `)
      .all(root),
  );
  const [project] = projects;
  if (project === undefined || projects.length !== 1) {
    return yield* PoolError.make({
      message: "--project must match one registered T3 workspace root",
    });
  }
  return {
    id: project.id,
    root,
    registry,
    worktrees: path.join(base, "worktrees"),
  } satisfies T3Project;
});

export const createT3Runner = Effect.fn("IssuePool.createT3Runner")(function* ({
  repo,
  project,
  config,
  run,
  hasWorkerBinding,
  executable = "t3",
}: {
  readonly repo: RepositoryInfo;
  readonly project: T3Project;
  readonly config: PoolConfig;
  readonly run: Command;
  readonly hasWorkerBinding: (issue: number, threadId: string) => boolean;
  readonly executable?: string;
}) {
  const branchPrefix = config.branchPrefix ?? "issue-pool";
  const baseBranch = config.baseBranch ?? "main";
  const humanName = config.approval?.humanName ?? "Maintainer";
  const minCouncilMembers = config.approval?.minCouncilMembers ?? 2;

  const isApprovalBrief = (text: string) => {
    const envelope = parseBriefEnvelope(text);
    return (
      envelope !== null &&
      (envelope.repoId === undefined || envelope.repoId === repo.id) &&
      (envelope.eventId !== undefined || text.startsWith(legacyApprovalBriefMarker))
    );
  };
  /** Whether the latest dispatcher message among user `texts` is a cancellation note. */
  const cancelledSinceBrief = (texts: ReadonlyArray<string>) =>
    Option.exists(
      Arr.findLast(texts, (text) => isCancelNote(text) || isApprovalBrief(text)),
      isCancelNote,
    );

  const localBranches = yield* Effect.cached(
    run({
      executable: "git",
      args: ["-C", project.root, "for-each-ref", "--format=%(refname)", `refs/heads/${branchPrefix}/`],
    }).pipe(Effect.map((output) => Str.split(Str.trim(output), "\n"))),
  );

  const readThread = Effect.fn("IssuePool.readThread")(function* (threadId: string, limit: number) {
    const response = yield* run({
      executable,
      args: ["thread", "show", "--messages", String(limit), ...jsonFlags, threadId],
    });
    const snapshot = yield* decodeSnapshot(response).pipe(
      Effect.mapError(() => PoolError.make({ message: "Unexpected T3 thread" })),
    );
    if (snapshot.thread.threadId !== threadId || snapshot.thread.projectId !== project.id) {
      return yield* PoolError.make({ message: "Unexpected T3 thread" });
    }
    return snapshot;
  });

  const findRootWorker = Effect.fn("IssuePool.findRootWorker")(function* (branch: string) {
    const candidates = yield* readRegistry(project.registry, (db) =>
      db
        .query<{ threadId: string }, [string, string]>(`
          SELECT thread_id AS threadId FROM orchestration_v2_projection_threads
          WHERE project_id = ? AND json_extract(payload_json, '$.branch') = ? AND deleted_at IS NULL
        `)
        .all(project.id, branch),
    );
    let match: string | null = null;
    for (const { threadId } of candidates) {
      const { thread } = yield* readThread(threadId, 0);
      if (thread.branch !== branch) {
        return yield* PoolError.make({ message: "Unexpected T3 worker branch" });
      }
      if (thread.parentThreadId !== null) continue;
      if (match !== null) {
        return yield* PoolError.make({ message: `Multiple T3 workers match branch ${branch}` });
      }
      match = threadId;
    }
    return match;
  });

  const history = Effect.fn("IssuePool.threadHistory")(function* (threadId: string) {
    for (const limit of [100, 1_000, 10_000]) {
      const snapshot = yield* readThread(threadId, limit);
      if (snapshot.messages.length < limit) return snapshot;
    }
    return yield* PoolError.make({ message: "T3 thread history exceeds the lookup limit" });
  });

  const hasLocalBranch = (number: number, approval: number | null) =>
    localBranches.pipe(
      Effect.map(
        Arr.some((ref) => ref === `refs/heads/${branchForSlot(branchPrefix, number, approval)}`),
      ),
    );

  const renderWorkerBrief = (number: number) => {
    const branch = branchForSlot(branchPrefix, number, null);
    const body = config.worker.brief({ repo, issue: number, branch });
    return wrapWorkerBrief(repo.id, number, body);
  };

  const renderApprovalBrief = (number: number, eventId: number) => {
    if (config.approval === undefined) {
      throw PoolError.make({ message: "Approval workflow is not configured" });
    }
    const branch = branchForSlot(branchPrefix, number, eventId);
    const tokens = approvalTokens(repo.id, number, eventId);
    const body = config.approval.brief({ repo, issue: number, eventId, branch, tokens, humanName });
    return wrapApprovalBrief(repo.id, number, eventId, body);
  };

  const findWorker = Effect.fn("IssuePool.findWorker")(function* (
    number: number,
    approval: number | null,
    reserved: boolean,
  ) {
    const branch = branchForSlot(branchPrefix, number, approval);
    const threadId = yield* findRootWorker(branch);
    if (threadId !== null && threadId !== "") {
      const { thread, messages } = yield* history(threadId);
      if (thread.branch !== branch || thread.parentThreadId !== null) {
        return yield* PoolError.make({ message: "Unexpected T3 worker branch or parent" });
      }
      const initialMessage = Option.getOrUndefined(
        Arr.findFirst(messages, ({ role }) => role === "user"),
      );
      const envelope = parseBriefEnvelope(initialMessage?.text ?? "");
      if (
        envelope === null ||
        envelope.issue !== number ||
        (envelope.repoId !== undefined && envelope.repoId !== repo.id)
      ) {
        return yield* PoolError.make({
          message: `T3 worker on branch ${branch} has no matching issue brief`,
        });
      }
      const savedBinding = hasWorkerBinding(
        approval === null ? number : -Number(approval),
        threadId,
      );
      if (envelope.repoId === undefined && !savedBinding) {
        return yield* PoolError.make({
          message: `Legacy T3 worker on branch ${branch} has no saved repository binding`,
        });
      }
      return threadId;
    }
    if (reserved) return null;
    if (yield* hasLocalBranch(number, approval)) {
      return yield* PoolError.make({
        message: `Worker branch ${branch} exists without a matching T3 thread`,
      });
    }
    return null;
  });

  const approvalEvidence = Effect.fn("IssuePool.approvalEvidence")(function* (
    threadId: string,
    issue: number,
    event: number,
  ) {
    const tokens = approvalTokens(repo.id, issue, event);
    const council = yield* readRegistry(project.registry, (db) =>
      db
        .query<{ taskId: string; verdict: string | null }, [string, string, number]>(`
          WITH latest_speaker AS (
            SELECT * FROM orchestration_v2_projection_subagents
            WHERE thread_id = ? AND origin = 'app_owned'
              AND json_extract(payload_json, '$.prompt') LIKE '<t3-subagent-profile role="council">%'
            ORDER BY started_at DESC, subagent_id DESC LIMIT 1
          )
          SELECT speaker.subagent_id AS taskId, json_extract(speaker.payload_json, '$.result') AS verdict
          FROM latest_speaker AS speaker
          JOIN orchestration_v2_projection_threads AS child ON child.thread_id = speaker.child_thread_id
          JOIN orchestration_v2_projection_runs AS run ON run.run_id = (
            SELECT run_id FROM orchestration_v2_projection_runs
            WHERE thread_id = child.thread_id ORDER BY ordinal DESC LIMIT 1
          )
          WHERE speaker.status = 'completed' AND run.status = 'completed'
            AND child.project_id = ? AND child.deleted_at IS NULL
            AND json_extract(child.payload_json, '$.lineage.parentThreadId') = speaker.thread_id
            AND json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            AND json_type(speaker.payload_json, '$.result') = 'text'
            AND json_extract(speaker.payload_json, '$.result') = (
              SELECT json_extract(message.payload_json, '$.text')
              FROM orchestration_v2_projection_messages AS message
              WHERE message.thread_id = child.thread_id AND message.run_id = run.run_id
                AND message.role = 'assistant' AND message.streaming = 0
              ORDER BY message.created_at DESC, message.message_id DESC LIMIT 1
            )
            AND (
              SELECT COUNT(DISTINCT substr(member.prompt, 1, instr(member.prompt, '">')))
              FROM (
                SELECT child_thread_id, json_extract(payload_json, '$.prompt') AS prompt
                FROM orchestration_v2_projection_subagents
                WHERE thread_id = child.thread_id AND origin = 'app_owned' AND status = 'completed'
              ) AS member
              JOIN orchestration_v2_projection_threads AS seat ON seat.thread_id = member.child_thread_id
              WHERE member.prompt LIKE '<t3-subagent-profile role="council-member-%">%'
                AND seat.project_id = child.project_id AND seat.deleted_at IS NULL
                AND json_extract(seat.payload_json, '$.lineage.parentThreadId') = child.thread_id
                AND json_extract(seat.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            ) >= ?
        `)
        .get(threadId, project.id, minCouncilMembers),
    );

    if (council !== null && council.verdict !== null) {
      const lines = Str.split(council.verdict, "\n");
      const marker = lines.indexOf(tokens.councilConsensus);
      const decision = Str.trim(Arr.join(lines.slice(marker + 1), "\n"));
      if (marker >= 0 && decision !== "") {
        return { kind: "council", taskId: council.taskId, decision } as const;
      }
    }

    const { messages } = yield* readThread(threadId, 20);
    const final = Arr.findLast(messages, ({ role }) => role === "assistant");
    const human =
      final._tag === "Some" && Str.split(final.value.text, "\n").includes(tokens.humanApproval);
    return human ? ({ kind: "human" } as const) : null;
  });

  const humanApproval = Effect.fn("IssuePool.humanApproval")(function* (
    threadId: string,
    issue: number,
    event: number,
  ) {
    const tokens = approvalTokens(repo.id, issue, event);
    const messages = yield* readRegistry(project.registry, (db) =>
      db
        .query<{ role: string; text: string | null; author: string | null }, [string]>(`
          SELECT role, json_extract(payload_json, '$.text') AS text,
            json_extract(payload_json, '$.createdBy') AS author
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ? AND streaming = 0
          ORDER BY created_at, message_id
        `)
        .all(threadId),
    );
    const userTexts = messages.flatMap(({ role, text }) => (role === "user" ? [text ?? ""] : []));
    if (cancelledSinceBrief(userTexts)) return null;
    const lines = (index: number) => Str.split(messages[index]?.text ?? "", "\n");
    const final = Arr.findLastIndex(messages, ({ role }) => role === "assistant");
    if (final._tag === "None") return null;
    const finalLines = lines(final.value);
    const marker = finalLines.indexOf(tokens.humanApproved);
    const decision = Str.trim(Arr.join(finalLines.slice(marker + 1), "\n"));
    if (marker < 0 || decision === "") return null;
    const brief = Arr.findLastIndex(
      messages,
      ({ role }, index) =>
        role === "assistant" &&
        index < final.value &&
        lines(index).includes(tokens.humanApproval),
    );
    if (brief._tag === "None") return null;
    // `t3 thread send` stores dispatcher messages as createdBy "user" too, so briefs and
    // cancellation notes are excluded by content.
    const replied = Arr.some(
      messages.slice(brief.value + 1, final.value),
      ({ role, author, text }) =>
        role === "user" &&
        author === "user" &&
        !isCancelNote(text ?? "") &&
        parseBriefEnvelope(text ?? "") === null,
    );
    return replied ? { decision } : null;
  });

  return {
    find: findWorker,
    hasLocalBranch,
    approvalEvidence,
    humanApproval,

    approvalFinished: (threadId: string) =>
      readRegistry(
        project.registry,
        (db) =>
          db
            .query<{ finished: number }, [string, string, string]>(`
              SELECT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                WHERE thread_id = ? AND completed_at IS NOT NULL
              ) AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                WHERE thread_id = ? AND completed_at IS NULL
              ) AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_subagents
                WHERE thread_id = ? AND completed_at IS NULL
              ) AS finished
            `)
            .get(threadId, threadId, threadId)?.finished === 1,
      ),

    notifyOrphan: (issue: number, slot: number) => {
      const notice =
        config.worker.orphanNotice?.({ repo, issue, slot, humanName }) ??
        `The dispatcher could not confirm the launch for https://github.com/${repo.full_name}/issues/${issue} (reservation ${slot}) after ${(config.worker.orphanGraceMs ?? 600_000) / 1000} seconds.`;
      return run({
        executable,
        args: [
          "thread",
          "start",
          "--title",
          `Issue pool notice #${issue}`,
          ...jsonFlags,
          project.id,
          "-",
        ],
        input: notice,
      }).pipe(
        Effect.flatMap(decodeStarted),
        Effect.asVoid,
        Effect.mapError(() =>
          PoolError.make({ message: "T3 did not confirm delivery of the orphan notice" }),
        ),
      );
    },

    retryApproval: (threadId: string, issue: number, event: number) =>
      run({
        executable,
        args: ["thread", "send", ...jsonFlags, threadId, "-"],
        input: renderApprovalBrief(issue, event),
      }).pipe(Effect.asVoid),

    start: Effect.fn("IssuePool.startWorker")(function* (number: number, approval: number | null) {
      const input =
        approval !== null ? renderApprovalBrief(number, approval) : renderWorkerBrief(number);
      const response = yield* run({
        executable,
        args: [
          "thread",
          "start",
          "--title",
          config.worker.title({ repo, issue: number }),
          "--worktree",
          `origin/${baseBranch}`,
          "--branch",
          branchForSlot(branchPrefix, number, approval),
          ...jsonFlags,
          project.id,
          "-",
        ],
        input,
      });
      const { threadId } = yield* decodeStarted(response).pipe(
        Effect.mapError(() => PoolError.make({ message: "T3 worker start returned no thread ID", outcomeUnknown: true })),
      );
      if (Str.trim(threadId) === "") {
        return yield* PoolError.make({ message: "T3 worker start returned no thread ID", outcomeUnknown: true });
      }
      return threadId;
    }),
    // Best effort. The installed t3 CLI (v0.1.5) exposes only `thread list|start|send|show`: it
    // cannot interrupt a run, archive a thread, or settle it. The best supported cancel is a
    // `thread send` note. On a busy thread T3 queues it as the next turn and does not interrupt
    // the current one, so the worker may finish its in-flight turn before it reads the note. On an
    // idle thread the note starts a short turn. T3 settles threads on its own once they go idle.
    //
    // Guards: a missing or deleted thread is a no-op; a thread from another project, a non-root
    // thread, or one without an approval brief for this repository is a PoolError; an archived
    // thread is a no-op.
    //
    // Idempotency: the note is skipped when the latest dispatcher message on the thread (an
    // approval brief or a cancellation note, first line `approvalCancelledMarker`) is already a
    // cancellation note. T3 records a queued `thread send` message immediately, so a second call
    // while the note is still queued is skipped too, and a later `retryApproval` brief re-arms the
    // cancel. Settled state is not a skip signal because T3 auto-settles idle threads, including
    // approval threads that are waiting for a human.
    cancelApproval: Effect.fn("IssuePool.cancelApproval")(function* (
      threadId: string,
      reason: string,
    ) {
      const state = yield* readRegistry(project.registry, (db) => {
        const thread = db
          .query<{ project: string; archived: number; root: number }, [string]>(`
            SELECT project_id AS project, archived_at IS NOT NULL AS archived,
              json_extract(payload_json, '$.lineage.parentThreadId') IS NULL AS root
            FROM orchestration_v2_projection_threads
            WHERE thread_id = ? AND deleted_at IS NULL
          `)
          .get(threadId);
        if (thread === null) return { kind: "gone" } as const;
        if (thread.project !== project.id) return { kind: "foreign" } as const;
        if (thread.archived === 1) return { kind: "gone" } as const;
        if (thread.root !== 1) return { kind: "foreign" } as const;
        const texts = db
          .query<{ text: string | null }, [string]>(`
            SELECT json_extract(payload_json, '$.text') AS text
            FROM orchestration_v2_projection_messages
            WHERE thread_id = ? AND role = 'user'
            ORDER BY created_at, message_id
          `)
          .all(threadId)
          .map(({ text }) => text ?? "");
        return { kind: "live", texts } as const;
      });
      if (state.kind === "gone") return;
      if (state.kind === "foreign" || !Arr.some(state.texts, isApprovalBrief)) {
        return yield* PoolError.make({ message: "Unexpected T3 approval thread" });
      }
      if (cancelledSinceBrief(state.texts)) return;
      yield* run({
        executable,
        args: ["thread", "send", ...jsonFlags, threadId, "-"],
        input: renderApprovalCancelNote(reason),
      });
    }),
  } satisfies WorkerRunnerShape;
});

/** Root pool threads whose own run or any descendant subagent is still active; one entry per root. */
export const activePoolWorkers = (project: T3Project, branchPrefix = "issue-pool") =>
  readRegistry(project.registry, (db) =>
    db
      .query<{ id: string }, [string, string]>(`
        WITH RECURSIVE pool_threads(root_id, id) AS (
          SELECT thread_id, thread_id FROM orchestration_v2_projection_threads
          WHERE project_id = ? AND deleted_at IS NULL
            AND json_extract(payload_json, '$.branch') LIKE ?
            AND json_extract(payload_json, '$.lineage.parentThreadId') IS NULL
          UNION
          SELECT pool_threads.root_id, subagent.child_thread_id
          FROM orchestration_v2_projection_subagents AS subagent
          JOIN pool_threads ON pool_threads.id = subagent.thread_id
          WHERE subagent.child_thread_id IS NOT NULL
        )
        SELECT DISTINCT pool_threads.root_id AS id FROM pool_threads
        WHERE EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.thread_id = pool_threads.id AND run.completed_at IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_subagents AS subagent
          WHERE subagent.thread_id = pool_threads.id AND subagent.completed_at IS NULL
        )
        ORDER BY id
      `)
      .all(project.id, `${branchPrefix}/%`),
  );
