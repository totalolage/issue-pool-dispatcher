# issue-pool-dispatcher

Runs a GitHub issue pool as durable [T3 Code workflows](https://t3.codes): it files issues from deterministic signal collectors, routes `approval-needed` issues through an agent decision and, when needed, a human question, and hands enrolled issues to worker agents in isolated worktrees, with a concurrency limit and a host resource guard.

Version 0.2 replaces the systemd timer, `flock`, `pool.sqlite`, T3 SQLite scraping, sentinel tokens and brief envelopes of 0.1. T3's workflow engine now holds all state: step journals, run keys, `store`, typed agent results and `ask`.

## How it works

`registerPoolWorkflows` registers three workflows per pool, named after `workflow.name`:

| Workflow | Started by | Does |
| --- | --- | --- |
| `<name>-intake` | `every(workflow.schedule)` (default 5 minutes), `concurrency: 1` | Verifies repository identity and git origin, runs each collector in its own `step`, files or updates issues (at most `maxIssuesPerPass` new issues per pass), then starts approval and worker runs in priority order up to the free agent capacity. A busy host starts nothing. Ends as `skipped` ("no new work") when it filed, appended and started nothing and nothing failed. Its steps never pause the run: a failed collector, filing or comment is reported in the result and tagged `collector-failed` / `intake-failed`, and a failed identity check or dispatch plan stops the pass, so a GitHub outage cannot leave the single intake place held by a paused run. |
| `<name>-approval` | intake, key `issue/<n>/approval/<labeled event id>/<intake run id>/` | Inside the agent pool: host admission, a live re-check, then `limitedAgent(T3, run).try("decide")` returning a typed verdict. A Council consensus with a decision is recorded on the issue and the labels move `approval-needed` → `planned`. Human decisions open one workflow question. Council outages enter bounded retries and technical recovery. |
| `<name>-worker` | intake, key `issue/<n>/worker/<intake run id>/` | Inside the agent pool: host admission (a few short durable sleeps between re-checks), a live availability re-check, the claim label, then `limitedAgent(T3, run).try("work")` in a `{ type: "worktree", baseRef: "origin/<baseBranch>", startFromOrigin: true }` workspace linked to the issue. The worker submits `{ status, summary, pullRequests }` when it is finished; until then it ends waiting turns without submitting (`quiet` 45 minutes, `timeout` 24 hours by default), so its pool place covers the whole job. |

Rules the workflows follow:

- Every GitHub call, host reading, `store`, `start` and `runs` call runs inside a `step`. Each step makes at most one external change, and the changes are idempotent: labels are added or removed only if needed, comments carry a marker that the step checks before posting, and a filing step records the issue in `store` and finds an issue it already created when retried.
- Worker and approval-decision agents share one pool, `within("<name>:agents", { limit: maxWorkers })`. An approval waiting on its human question has left the pool. The intake starts at most as many runs as there are free places, so a queued run never jumps ahead of a higher-priority issue.
- Set `admission.maxDispatchesPerRound: 1` to start at most one new worker or approval run per pool per intake pass. This positive integer limits new starts independently of `maxWorkers`. Skipped candidates use no budget. Omit it to fill all free places.
- To pause new work in one pool, set `issue-pool/<name>/paused-until` to an ISO 8601 time with a time zone: `t3 workflow store set issue-pool/<name>/paused-until '"2027-01-01T09:00:00Z"'`. Until then the intake still files issues but starts no approval or worker runs, and ends as `skipped` ("new work paused until …"). Runs that already started go on. Starts resume by themselves at that time. Delete the key to resume earlier. A value that is not a date starts nothing and stops each intake with that reason.
- The intake never starts a second run for an issue that already has a running, waiting or paused run. An approval request is the latest `labeled` event of the approval label. Once a run decides it (Council release, approve, reject, defer or question timeout), the run records that in `store` and the request is not asked again until someone removes and re-adds the label. A run that stops before deciding, for example because the host stayed busy, leaves the request open for a later pass.
- Workflow files load under Node's type stripping and import nothing from `effect`. `registerPoolWorkflows(globals, config, options)` takes T3's injected `{ T3, Effect, Schema, Option, Duration, Schedule }`.

### Recovery in workflow version 2

A worker must report a finished disposition and the issue must be closed on GitHub. Closed issues lose the pool claim and retain their closure timestamp in `store` so duplicate detection survives label cleanup. For an open issue the workflow releases capacity. When no decision, overlapping PR wait or safe retry applies, it asks whether to release the issue for a new worker or keep it reserved for manual follow-up. Check existing branches, PRs and sessions before releasing it. The latter ends the run as stopped. Use `t3 workflow questions --kind recovery` to find pending decisions.

### Quota and cut-off handling in workflow version 8 (`limitedAgent`)

Every worker launch, worker resume and approval `decide` call runs through t3-workflows' `limitedAgent(T3, run).try(...)` with `delegates: true`, injected through `options.limitedAgent`. The package never imports t3-workflows itself; the workflow file wires it in:

```ts
import config from "file:///home/dev/Projects/app/issue-pool.config.ts";
import { registerPoolWorkflows } from "file:///home/dev/Projects/app/node_modules/issue-pool-dispatcher/dist/index.js";
import { limitedAgent } from "./lib/agent-limits-v1.ts";

registerPoolWorkflows({ T3, Effect, Schema, Option, Duration, Schedule }, config, {
  projectRoot: "/home/dev/Projects/app",
  limitedAgent,
});
```

- **Explicit models required.** `registerPoolWorkflows` refuses to register unless `options.limitedAgent` is a function and both `worker.model` and (when approval is configured) `approval.model` name an explicit `{ instanceId, model }`.
- **No shared holds.** IPD keeps no provider cooldown state and neither reads nor deletes any existing `issue-pool/cooldown/` keys. `limitedAgent` waits before starting when quota is low, network is down, host load is high or admission is disarmed; on a usage limit it settles the limited thread, sleeps until reset and continues the same thread; on a transient cut-off it continues up to `cuts` times (default 3). Approval decisions set `cuts: 0`, because the approval run retries them on its own schedule.
- **Pool slot and claim during quota waits.** A run waiting for quota inside `limitedAgent` keeps its place in `within("<name>:agents", { limit: maxWorkers })` and its issue claim. That is intentional: all agents of a pool share the same model. Other free places in the same pool still dispatch normally.
- **Checks after a wait.** A wait can outlast the checks made before it. After any wait `limitedAgent` calls the pool's `recheck` right before the turn starts. It repeats host admission, including the launch gap and free disk, and waits until the host has room. Then it repeats the live issue, claim and approval checks. If the issue changed before any work began, no agent starts and the run stops and releases its own claim. When a limit cut off work already under way, only ownership counts, because the worker may have an open PR it has not reported yet: the issue must be open, unassigned, not awaiting approval and still carry this run's claim. If a person took the issue or it awaits approval, the run asks through `recover` and gives the reason. If the claim was replaced, the run pauses so that a person can verify who owns the issue.
- **Permission mode.** `limitedAgent` starts new threads in `auto` mode, not in the project's default. Set `worker.runtimeMode` and `approval.runtimeMode` when a pool needs another one, such as `"full-access"`.
- **Failures and `receipt.state: "unknown"`.** A failed `limitedAgent` result routes to `recover` (or `recover-approval`). When `receipt.state` is `"unknown"`, a turn may still be running in the thread; the recovery prompt warns to check the thread before releasing or retrying, and approval stops without starting a competing thread.
- **`providerExhausted` compatibility.** `WorkerResult.providerExhausted` stays in the schema for existing briefs and delegated-provider reports. It creates no hold and routes a blocked worker straight to `recover`.
- **Old runs keep their pinned artifact.** Keep the original workflow module paths, definitions and config for unfinished v1 through v7 runs while registering v8 from a separate artifact.

### Approval questions in workflow version 3

Use **Workflows → Needs you** in T3. The decision brief instructs the agent to leave a visible session notice before submitting a verdict. The workflow creates the question after submission and a live request check. On T3 0.1.16 the inbox owns the controls. A completed agent thread can show zero pending chat requests. A failed agent may leave no message or thread. The inbox still shows the recovery question with the issue link.

- **Policy** (`human-approval`, kind `approval`). Approve releases the stated scope. Reject comments and stops. Defer and timeout leave labels unchanged. A new approval label event is needed to reconsider. The workflow requires a T3 app session stamp for a decision. A chat reply, a model result claiming consent or a CLI signal cannot approve. The stamp identifies a client session, not an individual. Grant app access only to trusted reviewers.
- **Technical** (`recover-approval`, kind `approval-recovery`). Council failures retry after 5 and 30 minutes. Each attempt rechecks admission, capacity and the label event. Usage limits are waited out inside `limitedAgent` without consuming a retry or opening a recovery question. Sleeping runs and open questions retain issue ownership without occupying an agent slot. After the last failure, repair the service and check provider settings before choosing **retry** to return the same request to intake. **Hold** parks it until a new label event. Neither choice releases work or posts a decision. Recovery stays open until answered or cancelled. Withdrawing it or supplying an unverified recovery answer parks the event.
- **Custom clients** can project the same open question into its session. Match the environment, run ID and question name, verify the associated agent thread, and use `request.data.ipd` with `version: 3`, `runId`, `threadId` (nullable), `issueUrl` and the pinned approval label `event`. Read `request.data.body`, `request.links` and `request.choices`. Submit through the authenticated `workflowsAnswer` RPC with `runId`, `name`, `choice` and optional `reason`. Refresh on conflict or close. Never create a second prompt or forward an answer through an agent.

### Automatic worker recovery in workflow version 4

Set `worker.autoRecover: true` to opt in. A blocked worker can explicitly report `retryReason` of `ci`, `preview` or `rebase` with `providerExhausted: false`. A check that the worker restarted and that is still running counts too. The workflow continues the original T3 thread and checkout after 10 minutes and then 30 minutes. For `ci` and `preview` it tries again after 2, 6 and 12 hours, because an outage can last that long. It retains the claim but releases pool capacity during the delay. If the host is busy, the run waits and uses the next attempt. A retry must pass host admission, live eligibility, the same claim label event and PR checks. Only one matching open closing or worker-branch PR reported by that worker is allowed. A per-issue lock serializes acquisition. Every label write attempt checks live eligibility and the recorded history before claiming. The dispatcher records the pre-claim history and verifies the next claim event belongs to its GitHub identity. It rechecks duplicate-group eligibility and ownership by run key and issue URL before continuing. A custom tracker needs `workerClaimBoundary`, `workerClaimEvent` and support for `isAvailable` with `resume`.

Transiently cut-off turns are continued directly by `limitedAgent`. Once `limitedAgent` returns a failure, the run goes to **Workflows → Needs you** (`recover`) without an extra crash probe. Interrupted, cancelled, ambiguous or human-dependent work never triggers automatic continuation. A missing or replaced claim pauses reconciliation for inspection. Check paused runs before resuming. Never restore an old claim over a new owner's work.

### Finished workers and continuing by hand

A release pipeline or other automation can close an issue after its worker has finished. When a worker reports `completed` and the issue is still open, the run checks it every 15 minutes for the first hour and hourly for five more hours. Closure ends the run. If the issue is still open after that, the run asks through `recover`.

For a worker that reported back, `recover` also offers **Continue this worker in its own thread**. Use it once whatever stopped the worker is fixed, for example an outage. The run keeps its claim, waits for a free host and repeats the ownership checks. A failed check pauses the run with its reason. The choice grants no other permission. **Release** suits an issue without an open PR, because the intake skips an issue whose PR is still open.

### Worker decisions in workflow version 5

When the worker needs a decision, it submits `needs-human` immediately. Include a precise `question`, two to five distinct short `choices` (or an empty array for written input), a `recommendation`, `summary` and `pullRequests`. Leave a notice directing the user to **Workflows → Needs you**. Avoid a second prompt in chat. Reserve `blocked` for technical failures.

A `worker-decision` question offers the worker's choices, a written answer through the Reason field, and a pause that retains ownership. A summary-only report still supports a written answer. The wait releases capacity. Only a choice stamped by the T3 app can continue the original thread. The answer and note stay in T3. The workflow rechecks admission, current enrollment, competing work, PRs and the original claim. An unsafe gate pauses with the answer saved. Withdrawal or an unverified response never authorizes work. A custom tracker without claim history, a missing thread, or multiple or cross-repository PRs require manual follow-up. The prompt says when the answer can only be recorded.

This path is independent of automatic technical retries. With a known GitHub identity, v5 verifies claim history even when automatic technical retries are off. A replaced claim pauses the worker instead of being reacquired. Ambient tokens without access to `/user` can still dispatch without automatic continuation when no configured identity, trusted author list or automatic recovery requires that lookup. Custom clients should render `request.data.body`, `choices` and `choiceDetails`, honor `requireReason` and answer through the authenticated app. Use `data.ipd` for the worker thread and issue binding.

### Waiting for overlapping work in workflow version 6

A base branch that moves is routine in every pool, whatever `autoRecover` says. A worker that cannot finish because of it reports `retryReason: "base-moved"` with `blocked` or `not-actionable`, and goes straight back to its own thread, up to three times. After that a blocked worker asks a person, without technical retries on top, and a `not-actionable` verdict sets the issue aside as described below.

A busy host never counts as a failed return or technical retry. The launch waits and keeps its place in the schedule.

A `not-actionable` verdict on an issue that stays open asks nobody. The worker checks its verdict once more. If it stands, the run keeps the claim and sets the issue aside: it checks hourly and returns to the worker when the issue changes, or after a day if only the base branch moved. After three such returns it waits at least a day each time. It ends when the issue closes or somebody removes the claim label.

Every pool can wait for another owner’s PR, including pools without technical retries. Report `blocked`, `providerExhausted: false`, and `waitForPullRequest` with that PR’s canonical GitHub URL in the configured repository. Omit `retryReason`. List only your own linked work in `pullRequests`. A mention in prose never starts a wait. Use `needs-human` for actual decisions.

The worker retains its claim and releases its agent slot. IPD checks the issue, claim and PR every 15 minutes for the first hour and hourly thereafter while open. Independent issue closure ends the wait. After merge or closure, IPD checks admission, ownership, eligibility and PR state again. The original thread verifies what landed and handles remaining work under its existing permissions. A PR merge alone never closes an issue. The same PR cannot trigger repeated continuations. A tracker needs claim history and `pullRequestState` for this path. Failed lookups retry and then pause for inspection.

### Upgrading and recovering old questions

1. Keep the original module paths, definitions and config for unfinished v1 through v7 runs. Register v8 under the same workflow names from a separate artifact. Leave the version unset or use a fresh version of at least 8. T3 uses the highest version for new triggers. Old runs replay against their original definitions. An old worker recovery prompt cannot answer a scope question. Before requeueing, verify the original claim, idle thread, clean checkout and absence of conflicting work or existing PRs. Keep ambiguous cases with their owner.
2. Keep project policy and Council procedure in `approval.brief`. Remove legacy output instructions and directions to escalate Council outages for human authorization. Confirm the new definitions loaded before touching old waits.
3. Inspect `t3 workflow questions --kind approval`, `t3 workflow show <run>`, the current approval label event and the issue history. Leave genuine human questions for the reviewer. For an **unanswered, technical-only** old wait with the same pending event and no decision or partial release, cancel that specific run with `t3 workflow cancel <run> --reason "Retry technical failure under v3"`. Verify cancellation and that the event is unsettled before letting normal intake retry. Do not signal a decision or withdraw the old question. Withdrawal follows the old timeout path and settles the event.
4. For a settled event, a changed request or partial effects, reconcile the issue and run first. Manual approval runs pin the current label event before launching an agent and stop if no event exists. A temporary dependency can pause a release without discarding the decision. Rejections still apply to the same blocked request. An `asking` entry reserves a question even for a run with a custom key. Cancelling a v3 question leaves that reservation in place, so use a new label event after reconciliation. An `applying` entry under `issue-pool/<name>/approval/<issue>/<event>` reserves an in-progress write. Resume its paused owner after fixing the failure. If a fresh review is intended after reconciliation, remove and re-add the approval label. Never clear a decision record to force release. Retire old registrations only after their runs end.

### Approval verdict

The decide agent must submit this structure (the library appends a short guide to your approval brief):

```ts
{
  classification: "agent-decision" | "human-required";
  outcome: "council-consensus" | "human-required" | "council-unavailable";
  summary: string;
  decision: string;        // agreed decision and scope; empty unless council-consensus
  recommendation: string;
  options: string[];
  risks: string[];
  approvalRequired: string; // what the human must approve
  councilInput: string;
}
```

Only `agent-decision` + `council-consensus` with a non-empty `decision` and `councilInput` skips the human. Before any release the run re-checks that the issue still awaits approval for the same labeled event. The issue gets a `<!-- issue-pool-council {...} -->` comment. A human approval adds `<!-- issue-pool-human {...} -->` and a rejection adds `<!-- issue-pool-human-rejected {...} -->`. Use `human-required` for both fields when human authority or substantive dissent requires review. Use `agent-decision` with `council-unavailable` for technical failures, with a sanitized diagnostic in `councilInput`. The legacy combination `agent-decision` with `human-required` also enters technical retries.

## Configuration

`issue-pool.config.ts` in the consuming repository:

```ts
import { definePool, githubActionsCollector, posthogCollector } from "issue-pool-dispatcher";

export default definePool({
  repo: "Acme/app",
  expectedRepoId: 123,                 // optional identity checks, all fail closed
  expectedOwnerId: 456,
  expectedOwnerType: "Organization",
  reporterId: 789,                     // author every filed issue must have (the GitHub App bot)
  trustedAuthors: [41711263, 789],     // only these authors' issues and comments count; unset = everyone
  labels: ["issue-pool", "planned", "approval-needed"],
  priorityLabels: ["dependency-security"], // priority issues first, then ascending issue number
  claimLabel: "pool:claimed",          // default; also claimLabelColor, claimLabelDescription
  baseBranch: "main",                  // default
  branchPrefix: "issue-pool",          // default; brief context `branch` = issue-pool/issue-<n>
  envFile: "/home/dev/.config/issue-pool/issue-pool.env", // KEY=VALUE lines for gh and collectors
  extraPath: ["%h/.npm-global/bin"],   // prepended to PATH; ~/ and %h/ expand to $HOME
  workflow: { name: "acme-pool", schedule: "5 minutes" },
  intake: {
    maxIssuesPerPass: 3,
    poolLabel: "issue-pool",
    suppressionMarkers: ["<!-- issue-pool:triage-non-actionable -->"],
    collectors: [
      posthogCollector({ host: "https://eu.posthog.com", projectId: "1", serviceNames: ["web"] }),
      githubActionsCollector({ workflow: "e2e.yml", jobName: "test", annotationTitle: "Case failed", parseAnnotation }),
    ],
  },
  approval: {
    label: "approval-needed",          // default
    releasedLabel: "planned",          // default
    humanName: "Filip",
    timeout: "7 days",                 // how long the human question stays open (default)
    brief: ({ repo, issue, url, humanName }) => `Decide ${url} ...`,
    agentTimeout: "4 hours",           // per decide-agent attempt (default); quiet defaults to 45 minutes
    model: { instanceId: "codex", model: "gpt-6.3-astra" }, // required by limitedAgent
    // runtimeMode, interactionMode, quiet: passed through to limitedAgent
  },
  worker: {
    title: ({ issue }) => `Acme issue #${issue}`,
    brief: ({ repo, issue, title, url, branch }) => `$full-send\n\nOwn ${url} ...`,
    model: { instanceId: "codex", model: "gpt-6.3-astra" }, // required by limitedAgent
    // runtimeMode, interactionMode, timeout (default "24 hours"), quiet (default "45 minutes")
  },
  admission: {
    maxWorkers: 2,        // agents at once (workers + approval decisions)
    minMemoryMiB: 8192,   // /proc/meminfo MemAvailable
    maxLoadPercent: 75,   // 1-minute loadavg / availableParallelism * 100
    minDiskMiB: 30720,    // statfs(diskPath) bavail * bsize
    diskPath: "~/.t3",    // default: $T3CODE_HOME or ~/.t3
    retryDelay: "2 minutes",
    maxRetries: 2,        // re-checks before the run stops; the next intake pass tries again
    minLaunchGapSeconds: 120, // host-wide gap between agent launches (store), so readings include the last one
  },                      // or `admission: false` to skip the host guard (maxWorkers stays 2)
});
```

The config is loaded by Node inside T3 Code, so it must be Node-loadable ESM: the package must be `"type": "module"`, and relative imports need explicit extensions (`./errors.ts`, not `./errors`). `issue-pool workflow install` checks this before installing anything.

### GitHub auth

`gh` runs with the environment from `envFile`. When that file sets `ISSUE_POOL_GITHUB_APP_ID` and `ISSUE_POOL_GITHUB_APP_PRIVATE_KEY_FILE` (or `..._PRIVATE_KEY`, and optionally `ISSUE_POOL_GITHUB_INSTALLATION_ID`), each step mints a GitHub App installation token. The token is cached until 10 minutes before it expires, and only `gh` receives it as `GH_TOKEN`. Without those variables, `gh` uses the ambient login. App variables never reach child processes.

### Collectors

Collectors are plain objects `{ name, collect(ctx): Promise<Signal[]> }`, and each one runs in its own `step.try`. A failing collector is reported in the run result and does not block the others.

- `posthogCollector({ host, projectId, serviceNames, environment?, lookbackDays?, severityLevels?, titlePrefix?, includeLogs?, includeErrorTracking?, filterTestAccounts?, name? })` runs `posthog-cli api call`.
- `vercelCollector({ fetchScript, directory, titlePrefix?, name? })` runs `bash <fetchScript> <directory>`, and files an issue only when no issue matches the comment.
- `githubActionsCollector({ workflow, jobName, annotationTitle, parseAnnotation, formatRunEvidence?, branch?, event?, lookbackDays?, requireBotActor?, name? })` reads failed-run annotations through `gh`.

Signals match existing issues by `<!-- issue-pool-source:<sha256> -->`, by links kept in `store`, by Vercel comment ids and by `legacyMarkers`. An open match receives any unseen `appendEvidence` as one comment per marker.

## CLI

```sh
issue-pool workflow render  [--config <file>] [--project <dir>] [--dispatcher <dist/index.js>]
issue-pool workflow install [--config <file>] [--project <dir>] [--dispatcher <dist/index.js>] [--dir <dir>] [--no-check]
```

- `render` prints the workflow file for a pool.
- `install` loads the rendered file under plain Node with stand-in T3 globals (`dist/check-loader.js`). It refuses to install if loading fails, if anything imports `effect` or `bun:*`, or if no workflow registers. Otherwise it writes `<dir>/<workflow.name>.ts` atomically. The default dir is `$T3CODE_WORKFLOWS`, else `$T3CODE_HOME/workflows`, else `~/.t3/workflows`.

Run it from the consuming repository (for example `bunx issue-pool workflow install`). The generated file is minimal:

```ts
import config from "file:///home/dev/Projects/app/issue-pool.config.ts";
import { registerPoolWorkflows } from "file:///home/dev/Projects/app/node_modules/issue-pool-dispatcher/dist/index.js";
import { limitedAgent } from "./lib/agent-limits-v1.ts";

registerPoolWorkflows({ T3, Effect, Schema, Option, Duration, Schedule }, config, {
  projectRoot: "/home/dev/Projects/app",
  limitedAgent,
});
```

It imports the project's installed copy of the package through its built `dist/index.js`, because Node does not strip types under `node_modules`. T3 reloads workflow files when they change, but not the modules they import. After editing the config or upgrading the package, restart the T3 Code server.

See [Upgrading and recovering old questions](#upgrading-and-recovering-old-questions) for version changes.

## Cutover from 0.1 (systemd)

1. In the consuming repo, bump `issue-pool-dispatcher` and update `issue-pool.config.ts`:
   - add `workflow: { name }` and move `systemd.environmentFile` → `envFile` and `systemd.extraPath` → `extraPath`; delete `systemd`;
   - delete `approval.parkedLabel`, `approval.maxRetries`, `approval.minCouncilMembers`, `approval.trustedHumanActorIds` and `worker.orphanNotice`/`orphanGraceMs`;
   - rewrite the approval brief: no `tokens` or sentinel lines; the agent returns the verdict structure above, and the human answers T3's question, not the thread;
   - remove the `nudgeDispatcher` text from briefs (runs start from T3, no timer to nudge);
   - make relative imports explicit (`.ts`).
2. Turn on Settings → Labs → Workflows in T3 Code if `t3 workflow list` says workflows are off.
3. `issue-pool workflow install` from the repo, then check `t3 workflow list` (and the Workflows page) shows the three workflows with no loader errors.
4. Clear any `awaiting-approval` labels: parked issues keep `approval-needed`. Their next labeled event (re-add the label) starts a fresh approval run.
5. Disable the legacy timer: `systemctl --user disable --now <pool>-issue-pool.timer`.

Rollback: cancel the pool's unfinished runs (`t3 workflow list`, then `t3 workflow cancel <run>`; T3 rejects removing a version that still has unfinished runs), delete `~/.t3/workflows/<name>.ts`, remove the claim label from issues whose worker you cancelled, pin the consumer back to the 0.1 commit, and `systemctl --user enable --now <pool>-issue-pool.timer`. The 0.1 state database is untouched by 0.2, and GitHub labels and markers are compatible both ways.

## Development

```sh
bun install
bun test            # unit tests, the fake-T3 workflow tests, and the Node loader end-to-end test
bunx tsc --noEmit
bun run build       # regenerate dist/ (committed; a test fails when it is stale)
```

`tests/support/fake-t3.ts` is a strict in-memory T3 runtime. It enforces unique journal names, `store`/`start`/`runs` only inside steps, `stop`/`skip` only in the body, strict option names and JSON-safe results, and can resume a paused run by replaying its journal.
