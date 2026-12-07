<img src="assets/icon.svg" width="64" height="64" alt="">

# issue-pool-dispatcher

Autonomous GitHub issue-pool dispatcher for T3 Code workers, built on Bun and Effect TS.

## Install

Add as a git dependency in your repository:

```bash
bun add github:totalolage/issue-pool-dispatcher
```

## Quick start

Create `issue-pool.config.ts` at the root of your repository:

```ts
import {
  definePool,
  githubActionsCollector,
  posthogCollector,
  vercelCollector,
} from "issue-pool-dispatcher";

export default definePool({
  repo: "Owner/Repo",
  labels: ["visual-feedback", "alert", "planned"],
  priorityLabels: ["dependency-security"],
  approval: {
    humanName: "Filip",
    brief: ({ repo, issue, tokens }) =>
      `Own https://github.com/${repo.full_name}/issues/${issue} for a decision brief only.\n\n` +
      `Council consensus marker: ${tokens.councilConsensus}\n` +
      `Human approval marker: ${tokens.humanApproval}\n` +
      `Human approved marker: ${tokens.humanApproved}`,
  },
  worker: {
    title: ({ issue }) => `Repo issue #${issue}`,
    brief: ({ repo, issue }) =>
      `$full-send\n\nOwn https://github.com/${repo.full_name}/issues/${issue} through delivery.`,
  },
  systemd: {
    serviceName: "repo-issue-pool",
    onCalendar: "*-*-* *:00/5:00",
  },
});
```

The dispatcher wraps every worker and approval brief with a hidden protocol envelope (`<!-- issue-pool-envelope:... -->`) so thread matching and approval verification stay intact while your repository owns all prompt prose.

## CLI commands

```bash
# Dry-run (default, no mutations)
bunx issue-pool run --state ~/.local/state/repo-issue-pool/pool.sqlite

# Apply pass (acquires <state>.lock, claims issues, launches T3 workers)
bunx issue-pool run --apply --state ~/.local/state/repo-issue-pool/pool.sqlite

# Authorize a parked approval event manually
bunx issue-pool approve 123456 --apply --state ~/.local/state/repo-issue-pool/pool.sqlite

# Inspect SQLite reservations, parked approvals, orphans, and active T3 workers
bunx issue-pool status --state ~/.local/state/repo-issue-pool/pool.sqlite

# Render or write systemd user service and timer units
bunx issue-pool systemd --write ~/.config/systemd/user [--environment-file /absolute/path]
```

## GitHub authentication

The dispatcher can act as a dedicated GitHub App. Set these variables:

| Variable | Value |
| --- | --- |
| `ISSUE_POOL_GITHUB_APP_ID` | The App ID |
| `ISSUE_POOL_GITHUB_INSTALLATION_ID` | Optional. The installation ID to use. When unset, the dispatcher looks it up for the configured repository. |
| `ISSUE_POOL_GITHUB_APP_PRIVATE_KEY_FILE` | Path to the App's PEM key. The dispatcher refuses a key file that group or other users can read. |
| `ISSUE_POOL_GITHUB_APP_PRIVATE_KEY` | The PEM itself, as an alternative to the file. Literal `\n` escapes are accepted. |

Set the App ID and exactly one of the two key variables. On each pass the dispatcher signs an App JWT, finds the installation, mints a short-lived installation token, gives it only to `gh`, and acts as the App's bot user (`<slug>[bot]`). If you set `reporterId`, set it to that bot's user ID. If the App ID or the key is missing while any App variable is set, the pass fails and names the missing ones.

Without `ISSUE_POOL_GITHUB_INSTALLATION_ID`, the dispatcher calls `GET /repos/{owner}/{repo}/installation` with the App JWT for the configured `repo` (or `--repo`). One App installed on several repositories can then share one environment file: each pool finds its own installation. If the App is not installed on the repository, the pass fails and says so. Set `ISSUE_POOL_GITHUB_INSTALLATION_ID` only to pin a specific installation; the lookup is then skipped. The dispatcher never writes the token or the key to logs, errors, or GitHub comments.

Keep the variables in a systemd environment file owned by the service user with mode 0600. Point the unit at it with `systemd.environmentFile` in the config or `issue-pool systemd --environment-file /absolute/path`. The unit fails to start if the file is missing. Never put these values in `issue-pool.config.ts`.

When none of the App variables is set, the dispatcher falls back to `GH_TOKEN` or your existing `gh auth login`. Use this for local development.

## Approval labels and trusted human overrides

With `approval` configured, an issue labeled `approval-needed` gets an approval worker before any implementation worker. The worker either reaches council consensus, which releases the issue to `planned`, or asks for a human decision, which parks the issue under `awaiting-approval`. The dispatcher removes `approval-needed` itself only after it has a verified handoff. Any other removal fails closed with `Approval label removed without a verified handoff`.

A trusted human can also approve directly in the GitHub UI by removing `approval-needed`. List their GitHub user IDs in `approval.trustedHumanActorIds`:

```ts
approval: {
  trustedHumanActorIds: [41711263],
  brief: ...,
},
```

On the next `--apply` pass, the dispatcher reads the issue's label events. If the latest `approval-needed` request was removed afterwards by a listed ID, it:

1. posts an audit comment on the issue with the request event, the removal event, and the actor ID (the comment carries a hidden marker, so a retry does not post it twice);
2. removes `awaiting-approval` if the issue was parked;
3. sends the approval worker's T3 thread a cancellation note, if a thread exists (see the limitation below);
4. records the override in SQLite (`approval_manual_override`), which counts as an authorized handoff from then on;
5. dispatches the issue in the same pass if it is otherwise eligible.

This works whether no approval worker has started yet, the worker is still running, or the issue is parked. A duplicate sibling whose approval was overridden no longer blocks its group. Re-adding `approval-needed` creates a new label event, which goes through the approval gate again. A dry run lists planned overrides under `manualOverrides` and changes nothing.

A removal by anyone else, by a deleted account, or by a bot still fails closed. So does any removal when `trustedHumanActorIds` is empty or unset. Only a removal of the latest `approval-needed` request counts, and only if GitHub reports the actor as a `User`. The override also retires approval workers of older requests on the same issue.

Overrides apply to removals made before you enable `trustedHumanActorIds`, too. Before the first `--apply` pass with a new list, run a dry run and check `manualOverrides` in its output.

The installed `t3` CLI can start, message, list and show threads, but it cannot interrupt a run, archive a thread, or settle it. The dispatcher therefore cancels an approval worker by sending its thread a marked cancellation note with `t3 thread send`. If the worker is in the middle of a turn, that turn is not stopped: the note runs as its next turn, so the worker may finish its current step first. If the worker is idle, the note starts one short turn in which it is told to stop, cancel its subagents, and confirm. The note is sent once per approval brief. Missing, deleted, and archived threads are skipped, and the dispatcher never writes to T3's database. T3 settles the thread on its own once it goes idle. The override has already removed the worker's assignment, so a late result from that thread cannot release or park the issue.

### Actor separation

The override is only sound if the dispatcher and the trusted humans are different GitHub identities. The dispatcher also removes `approval-needed` when it releases an issue, and GitHub records the authenticated account as the actor. If the dispatcher used a trusted human's token, its own removals would look like that human's.

For this reason the pass refuses to run when the dispatcher's authenticated actor ID is in `trustedHumanActorIds`, or when that ID cannot be resolved. Run the dispatcher as a GitHub App, as described above. The same rule applies to workers: any T3 worker or tool that can touch approval labels must not use a trusted human's token either. GitHub records the same actor for a removal made in the UI and one made with that human's `gh` login, so the dispatcher cannot tell them apart.

### Example: KvitBit

`~/.t3/projects/invoicarr/issue-pool.config.ts`:

```ts
export default definePool({
  repo: "KvitBit/KvitBit",
  // ...labels, worker, intake
  approval: {
    trustedHumanActorIds: [41711263], // totalolage
    brief: ...,
  },
  systemd: {
    serviceName: "kvitbit-issue-pool",
    environmentFile: "/home/dev/.config/issue-pool/issue-pool.env",
  },
});
```

The `Issue Pool` App (slug `issue-pool`, bot `issue-pool[bot]`) is installed on `KvitBit/KvitBit` and on other repositories. Every pool uses the same environment file, `/home/dev/.config/issue-pool/issue-pool.env` (mode 0600), with no installation ID:

```ini
ISSUE_POOL_GITHUB_APP_ID=6101604
ISSUE_POOL_GITHUB_APP_PRIVATE_KEY_FILE=/home/dev/.config/issue-pool/issue-pool-app.pem
```

The dispatcher looks up the installation for `KvitBit/KvitBit` on each pass.

`issue-pool systemd --write ~/.config/systemd/user` then writes `~/.config/systemd/user/kvitbit-issue-pool.service`:

```ini
[Service]
Type=oneshot
WorkingDirectory=%h/.t3/projects/invoicarr
Environment=PATH=%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=/home/dev/.config/issue-pool/issue-pool.env
StateDirectory=kvitbit-issue-pool
UMask=0077
ExecStart=/usr/bin/flock -n "%S/kvitbit-issue-pool/pass.lock" %h/.bun/bin/bun x issue-pool run --apply --config "issue-pool.config.ts" --state "%S/kvitbit-issue-pool/pool.sqlite" --project "%h/.t3/projects/invoicarr"
TimeoutStartSec=10min
```

Run `systemctl --user daemon-reload` after writing the unit. Issues #343, #344, and #345 had `approval-needed` removed by hand and currently fail closed. Once the dispatcher runs as the App with this config, the first apply pass reconciles each one whose latest removal was made by totalolage (41711263). One removed by anyone else keeps failing closed.

## GitHub issue dependencies

The pool defers new workers and approval retries while a GitHub **Blocked by** dependency is open. An open blocker on any open issue in a duplicate group defers the group's canonical candidate. The pass output lists these candidates under `blockedIssues`.

After the last blocker closes, the issue can dispatch on the next pass if it meets the other eligibility checks. Workers already running can finish, and the pool still recovers interrupted starts.

## Launch admission

Before starting a worker or retrying an approval, the dispatcher checks available memory, load per CPU, disk space on the worktree volume, and the pool's active worker count. Each admitted attempt reserves memory and load in a shared SQLite ledger. Later passes and other pools use the same ledger even before a worker appears in T3 or its resource use shows up in host metrics. Admission checks the configured floors against current measurements adjusted for existing reservations before adding the incoming worker's estimate. The disk threshold still uses the measured free space on the pool's own worktree volume.

A failed launch releases its reservation when the dispatcher knows the launch did not start. If T3 may have accepted the launch but its result was lost, the dispatcher keeps the reservation until it expires. A confirmed launch holds its resource reservation for the ramp-up window, including after T3 reports the thread. The reservation also counts toward the pool's worker limit until T3 first reports the worker. The admission log shows measured and adjusted resources, the active reservation count, and any thresholds that blocked the launch.

| `admission` option | CLI flag | Default |
| --- | --- | --- |
| `reservationMemoryMiB` | `--reservation-memory-mib` | 2048 MiB per launch |
| `reservationLoadPercent` | `--reservation-load-percent` | 15 percentage points of load per CPU per launch |
| `reservationTtlSeconds` | `--reservation-ttl-seconds` | 300 seconds |
| `reservationPath` | `--reservation-path` | `~/.local/state/issue-pool-dispatcher/launches.sqlite` |

The default path is shared by CLI and systemd user services running under the same account. If you override it, use the same absolute path on a local filesystem for pools that should share host capacity. Pending attempts reserve capacity for at least 180 seconds to cover claim and launch commands. Immediately before dispatch, the dispatcher checks that the reservation is still live and holds an advisory lock through worker setup, launch, and confirmation. If the dispatcher exits during launch, the reservation can expire after the remaining lease. Confirmation starts the configured ramp-up window. Set `admission: false` to disable host admission and reservations.

## Built-in signal collectors

Enable signal intake by setting `intake.collectors` in `definePool`:

- `posthogCollector({ host, projectId, serviceNames, ... })` collects production error/fatal logs (with adaptive time-window splitting) and Error Tracking issues.
- `vercelCollector({ fetchScript, directory, ... })` collects unresolved Vercel Toolbar comment threads.
- `githubActionsCollector({ workflow, jobName, annotationTitle, parseAnnotation, ... })` collects failing check-run annotations and attaches new failed run URLs to open issues.
- Custom collectors implement the `SignalCollector` interface (`{ name, collect }`).

## Effect service seams

The package exports typed Effect services (`IssueTracker`, `WorkerRunner`, `AdmissionControl`, `CommandRunner`) alongside `runPass`, `runPool`, `PoolStore`, `createGitHubTracker`, `createT3Runner`, and `createAdmissionControl`.
