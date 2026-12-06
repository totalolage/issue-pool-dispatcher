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
bunx issue-pool systemd --write ~/.config/systemd/user
```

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
