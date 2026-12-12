/**
 * An in-memory stand-in for T3 Code's workflow runtime, strict about the
 * rules in the t3-workflows skill: unique journal names, `store`/`start`/
 * `runs` only inside `step`, `stop`/`skip` never inside `step`, agents and
 * asks only in the body, strict option names, and results that fit their
 * `Schema` and survive JSON.
 */
import { Cause, Duration, Effect, Exit, Option, Schedule, Schema } from "effect";

// biome-ignore lint/suspicious/noExplicitAny: mirrors the untyped T3 runtime
type Any = any;

class EndRun {
  readonly outcome: "stopped" | "skipped";
  readonly reason: string;
  constructor(outcome: "stopped" | "skipped", reason: string) {
    this.outcome = outcome;
    this.reason = reason;
  }
}

export interface RunScript {
  /** Agent results by step name; receive the agent options. */
  readonly agents?: Record<string, (options: Any) => unknown>;
  readonly failures?: Record<string, string>;
  readonly afterSleep?: (name: string) => void;
  /** Ask answers by name: `{ choice, reason? }`, or `null` for a timeout. */
  readonly asks?: Record<string, { choice: string; reason?: string; answeredBySession?: string } | null>;
}

export interface JournalEntry {
  readonly kind: "step" | "step.try" | "agent" | "ask" | "sleep" | "within" | "title" | "subject";
  readonly name: string;
  readonly options?: Any;
  readonly value?: unknown;
}

export interface RunResult {
  readonly id: string;
  readonly outcome: "completed" | "stopped" | "skipped" | "paused";
  readonly value?: unknown;
  readonly reason?: string;
  readonly journal: ReadonlyArray<JournalEntry>;
  /** Names of steps in order (kind `step`/`step.try`). */
  readonly steps: ReadonlyArray<string>;
}

export interface FakeRun {
  title?: string;
  id: string;
  workflow: string;
  key: string;
  status: string;
  payload: unknown;
  kind?: string;
  detail?: string;
  subject?: unknown;
}

interface RunState {
  readonly id: string;
  readonly workflow: string;
  readonly asks: ReadonlySet<string>;
  readonly names: Set<string>;
  readonly journal: JournalEntry[];
  readonly script: RunScript;
  readonly pools: string[];
  /** Completed results from an earlier attempt of this run, replayed on resume. */
  readonly replay: ReadonlyMap<string, unknown>;
  inStep: number;
}

const agentOptions = new Set([
  "brief", "project", "thread", "returns", "model", "workspace", "runtimeMode",
  "interactionMode", "title", "environment", "issue", "timeout", "quiet",
]);
const askOptions = new Set(["title", "choices", "kind", "data", "links", "timeout"]);
const workflowOptions = new Set(["version", "payload", "returns", "triggers", "resumeAfter", "asks", "concurrency", "onEnd"]);

function strict(kind: string, allowed: ReadonlySet<string>, options: Record<string, unknown>) {
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) throw new Error(`${kind} does not take option ${key}`);
    if (options[key] === undefined) throw new Error(`${kind} option ${key} is undefined`);
  }
}

function jsonSafe(name: string, schema: Any, value: unknown): unknown {
  const encoded = Schema.encodeUnknownSync(schema)(value);
  const text = JSON.stringify(encoded);
  if (text === undefined && encoded !== undefined) throw new Error(`${name}: result is not JSON`);
  return text === undefined ? undefined : JSON.parse(text);
}

export function createFakeT3() {
  const definitions = new Map<string, { options: Any; body: Any }>();
  const versions = new Set<string>();
  const storeData = new Map<string, unknown>();
  const registry: FakeRun[] = [];
  let current: RunState | null = null;
  let counter = 0;

  const run = () => {
    if (current === null) throw new Error("T3 primitive used outside a run");
    return current;
  };
  const claim = (state: RunState, name: string) => {
    if (name.startsWith("@pool:") || name === "onEnd") throw new Error(`reserved name ${name}`);
    if (state.names.has(name)) throw new Error(`duplicate journal name ${name}`);
    state.names.add(name);
  };
  const inStepOnly = <A>(what: string, thunk: () => A) =>
    Effect.suspend(() => {
      if (run().inStep === 0) return Effect.die(new Error(`${what} outside step`));
      return Effect.sync(thunk);
    });
  const bodyOnly = (what: string) => {
    if (run().inStep > 0) throw new Error(`${what} inside step`);
  };

  const runStep = (kind: "step" | "step.try", name: string, options: Any, effect: Any) =>
    Effect.suspend(() => {
      const state = run();
      bodyOnly(kind);
      claim(state, name);
      strict(kind, new Set(["returns", "retry"]), options);
      if (options.returns === undefined) throw new Error(`${name}: returns required`);
      if (state.replay.has(name)) {
        const value = state.replay.get(name);
        state.journal.push({ kind, name, value });
        return Effect.succeed(value);
      }
      state.inStep += 1;
      return (effect as Effect.Effect<unknown, unknown>).pipe(
        Effect.map((value) => jsonSafe(name, options.returns, value)),
        Effect.ensuring(Effect.sync(() => {
          state.inStep -= 1;
        })),
        Effect.tap((value) => Effect.sync(() => state.journal.push({ kind, name, value }))),
      );
    });

  const step = (name: string, options: Any, effect: Any) => runStep("step", name, options, effect);
  step.try = (name: string, options: Any, effect: Any) =>
    runStep("step.try", name, options, effect).pipe(
      Effect.map((value: unknown) => ({ outcome: "done", value })),
      Effect.catchCause((cause: Any) =>
        Effect.sync(() => {
          const reason = String((Cause.squash(cause) as Error)?.message ?? cause);
          run().journal.push({ kind: "step.try", name, value: { outcome: "failed", reason } });
          return { outcome: "failed", reason };
        })
      ),
    );

  const end = (outcome: "stopped" | "skipped") => (reason: string) =>
    Effect.suspend(() => {
      if (run().inStep > 0) return Effect.die(new Error(`${outcome === "stopped" ? "stop" : "skip"} inside step`));
      return Effect.fail(new EndRun(outcome, reason));
    });

  const storeApi = {
    entry: (key: string, schema: Any) => ({
      get: inStepOnly("store.get", () =>
        storeData.has(key) ? Option.some(Schema.decodeUnknownSync(schema)(storeData.get(key))) : Option.none()
      ),
      set: (value: unknown) => inStepOnly("store.set", () => void storeData.set(key, jsonSafe(key, schema, value))),
      delete: inStepOnly("store.delete", () => void storeData.delete(key)),
      update: (f: (current: Any) => unknown) =>
        inStepOnly("store.update", () => {
          const before = storeData.has(key) ? Option.some(storeData.get(key)) : Option.none();
          const next = f(before);
          if (next === undefined) storeData.delete(key);
          else storeData.set(key, jsonSafe(key, schema, next));
          return next === undefined ? Option.none() : Option.some(next);
        }),
    }),
    entries: (prefix: string, schema: Any) =>
      inStepOnly("store.entries", () =>
        [...storeData.keys()].filter((key) => key.startsWith(prefix)).sort().map((key) => ({
          key,
          value: Schema.decodeUnknownSync(schema)(storeData.get(key)),
        }))
      ),
    transaction: (effect: Any) => effect,
  };

  const agent = (name: string, options: Any) =>
      Effect.suspend(() => {
        const state = run();
        bodyOnly("agent");
        claim(state, name);
        strict("agent", agentOptions, options);
        if (options.project === undefined && options.thread === undefined) throw new Error("agent needs project");
        const failure = state.script.failures?.[name];
        if (failure) throw failure;
        const produced = state.replay.has(name) ? state.replay.get(name) : state.script.agents?.[name]?.(options) ?? "done";
        const value = options.returns === undefined ? produced : Schema.decodeUnknownSync(options.returns)(produced);
        state.journal.push({ kind: "agent", name, options, value });
        return Effect.succeed({ value, thread: options.thread ?? { threadId: `thread-${state.id}-${name}` } });
      });
  agent.try = (name: string, options: Any) => agent(name, options).pipe(
    Effect.map((result) => ({ outcome: "done", ...result })),
    Effect.catchCause((cause) => Effect.succeed({ outcome: "failed", reason: String(Cause.squash(cause)), thread: run().script.failures?.[name] ? options.thread ?? { threadId: `thread-${run().id}-${name}` } : undefined })),
  );

  const T3 = {
    workflow: (name: string, options: Any, body: Any) => {
      strict("workflow", workflowOptions, options);
      const id = `${name}@${options.version}`;
      if (versions.has(id)) throw new Error(`${id} defined twice`);
      versions.add(id);
      definitions.set(name, { options, body });
      return { name, version: options.version };
    },
    step,
    agent,
    ask: (name: string, options: Any) =>
      Effect.suspend(() => {
        const state = run();
        bodyOnly("ask");
        claim(state, name);
        strict("ask", askOptions, options);
        if (options.kind !== undefined && !state.asks.has(options.kind)) throw new Error(`ask kind ${options.kind} not declared`);
        JSON.stringify(options.data);
        if (state.pools.length) throw new Error("question holds a pool slot");
        const answer = state.replay.has(name) ? state.replay.get(name) : state.script.asks?.[name] ?? null;
        state.journal.push({ kind: "ask", name, options, value: answer });
        return Effect.succeed(answer === null ? Option.none() : Option.some(answer));
      }),
    sleep: (name: string, duration: string) =>
      Effect.suspend(() => {
        const state = run();
        bodyOnly("sleep");
        claim(state, name);
        if (/^(council|worker)-backoff\//.test(name) && state.pools.length) throw new Error("backoff holds a pool slot");
        state.script.afterSleep?.(name);
        Duration.fromInputUnsafe(duration as Any);
        state.journal.push({ kind: "sleep", name, options: duration });
        return Effect.void;
      }),
    title: (text: string) => Effect.sync(() => void run().journal.push({ kind: "title", name: "title", value: text })),
    subject: (value: unknown) => Effect.sync(() => void run().journal.push({ kind: "subject", name: "subject", value })),
    tags: (_tags: unknown) => Effect.void,
    stop: end("stopped"),
    skip: end("skipped"),
    within: (pool: string, options: { limit: number }, body: Any) =>
      Effect.suspend(() => {
        const state = run();
        bodyOnly("within");
        if (state.pools.includes(pool)) return Effect.die(new Error(`within ${pool} nested in itself`));
        state.journal.push({ kind: "within", name: pool, options });
        state.pools.push(pool);
        return (body as Effect.Effect<unknown>).pipe(Effect.ensuring(Effect.sync(() => void state.pools.pop())));
      }),
    store: storeApi,
    start: (handle: { name: string }, payload: unknown, options: { key: string; subject?: unknown }) =>
      inStepOnly("start", () => {
        if (typeof options?.key !== "string") throw new Error("start needs a key");
        const def = definitions.get(handle.name);
        if (def === undefined) throw new Error(`unknown workflow ${handle.name}`);
        Schema.decodeUnknownSync(def.options.payload)(payload);
        const existing = registry.find((r) => r.workflow === handle.name && r.key === options.key);
        if (existing !== undefined) return { runId: existing.id };
        const id = `run-${++counter}`;
        registry.push({ id, workflow: handle.name, key: options.key, status: "waiting", payload, subject: options.subject });
        return { runId: id };
      }),
    runs: (filter: { workflow?: { name: string } | string; keyPrefix?: string; subject?: string; before?: string; limit?: number; status?: string; kind?: string } = {}) =>
      inStepOnly("runs", () => {
        const workflow = typeof filter.workflow === "string" ? filter.workflow : filter.workflow?.name;
        const offset = filter.before ? registry.findIndex(r => r.id === filter.before) + 1 : 0;
        return registry.slice(offset).filter((r) =>
          (workflow === undefined || r.workflow === workflow) &&
          (filter.keyPrefix === undefined || r.key.startsWith(filter.keyPrefix)) &&
          (filter.subject === undefined || r.subject === filter.subject ||
            (r.subject as { url?: string } | undefined)?.url === filter.subject) &&
          (filter.status === undefined || r.status === filter.status) &&
          (filter.kind === undefined || r.kind === filter.kind)
        ).slice(0, filter.limit ?? 500).map((r) => ({ ...r }));
      }),
    every: (interval: string) => {
      Duration.fromInputUnsafe(interval as Any);
      return { every: interval };
    },
    Tick: Schema.Struct({ scheduledAt: Schema.String }),
  };

  /** Runs a workflow body. Pass `resume` to replay a paused run: its completed steps return their journaled values. */
  async function execute(
    name: string,
    payload: unknown,
    script: RunScript = {},
    resume?: RunResult,
  ): Promise<RunResult> {
    const def = definitions.get(name);
    if (def === undefined) throw new Error(`unknown workflow ${name}`);
    const decoded = Schema.decodeUnknownSync(def.options.payload)(payload);
    const state: RunState = {
      id: resume?.id ?? `run-${++counter}`,
      workflow: name,
      asks: new Set(Object.keys(def.options.asks ?? {})),
      names: new Set(),
      journal: [],
      script,
      pools: [],
      replay: new Map(
        (resume?.journal ?? []).filter((e) => ["step", "agent", "ask"].includes(e.kind)).map((e) => [e.name, e.value] as const),
      ),
      inStep: 0,
    };
    current = state;
    try {
      const exit = await Effect.runPromiseExit(def.body(decoded, { id: state.id }) as Effect.Effect<unknown, unknown>);
      const base = {
        id: state.id,
        journal: state.journal,
        steps: state.journal.filter((e) => e.kind === "step" || e.kind === "step.try").map((e) => e.name),
      };
      if (Exit.isSuccess(exit)) return { ...base, outcome: "completed", value: exit.value };
      const error = Cause.squash(exit.cause);
      if (error instanceof EndRun) return { ...base, outcome: error.outcome, reason: error.reason };
      return { ...base, outcome: "paused", reason: error instanceof Error ? error.message : String(error) };
    } finally {
      current = null;
    }
  }

  return {
    globals: { T3, Effect, Schema, Option, Duration, Schedule },
    definitions,
    registry,
    store: storeData,
    execute,
  };
}
