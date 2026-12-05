import * as Effect from "effect/Effect";
import type { IssueTrackerShape } from "./services";
import type { PoolStore } from "./store";
import type { TrackedIssue } from "./types";

const issueMarkers =
  /<!-- (issue-pool-source:[0-9a-f]{64}|issue-pool-fix:[a-z0-9-]+|posthog-(?:log-uuid|error-issue|error-event):[^<>]+) -->/g;

const vercelMarkerPattern = /<!--\s*vercel-comment:([A-Za-z0-9_-]{1,128})\s*-->/g;
const vercelThreadIdPattern = /Vercel Toolbar thread ID:\s*([A-Za-z0-9_-]{1,128})(?![A-Za-z0-9_-])/g;
const vercelCommentLinkPattern =
  /https:\/\/vercel\.com(?:\/[A-Za-z0-9_-]{1,128}){1,4}\/c\/([A-Za-z0-9_-]{1,128})(?![A-Za-z0-9_-])/g;

export function feedbackCommentIds(body: string): Set<string> {
  const ids = new Set<string>();
  for (const pattern of [vercelMarkerPattern, vercelThreadIdPattern, vercelCommentLinkPattern]) {
    for (const match of body.matchAll(pattern)) {
      if (match[1] !== undefined) ids.add(match[1]);
    }
  }
  return ids;
}

export function groupIssues(
  issues: ReadonlyArray<TrackedIssue>,
  sourceGroups: Iterable<ReadonlySet<number>>,
): TrackedIssue[][] {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue] as const));
  const groups = new Map<string, Set<number>>();

  for (const issue of byNumber.values()) {
    const keys = [
      ...Array.from(issue.body.matchAll(issueMarkers), (match) => match[0]),
      ...Array.from(feedbackCommentIds(issue.body), (id) => `vercel:${id}`),
    ];
    for (const key of keys) {
      let members = groups.get(key);
      if (members === undefined) {
        members = new Set();
        groups.set(key, members);
      }
      members.add(issue.number);
    }
  }

  const neighbors = new Map(Array.from(byNumber.keys(), (number) => [number, new Set<number>()]));
  for (const members of [...groups.values(), ...sourceGroups]) {
    const [first, ...rest] = Array.from(members).filter((number) => byNumber.has(number));
    if (first === undefined) continue;
    for (const number of rest) {
      neighbors.get(first)?.add(number);
      neighbors.get(number)?.add(first);
    }
  }

  const seen = new Set<number>();
  const result: TrackedIssue[][] = [];
  for (const first of byNumber.keys()) {
    if (seen.has(first)) continue;
    const members = new Set([first]);
    for (const number of members) {
      seen.add(number);
      for (const neighbor of neighbors.get(number) ?? []) {
        members.add(neighbor);
      }
    }
    result.push(
      Array.from(members, (number) => byNumber.get(number))
        .filter((issue): issue is TrackedIssue => issue !== undefined)
        .sort((left, right) => left.number - right.number),
    );
  }
  return result;
}

export const findCoveredIssues = Effect.fn("IssuePool.findCoveredIssues")(function* (
  groups: ReadonlyArray<ReadonlyArray<TrackedIssue>>,
  store: PoolStore,
  tracker: IssueTrackerShape,
) {
  const covered = new Map<number, TrackedIssue>();
  for (const group of groups) {
    const open = group.filter((issue) => issue.state === "open");
    if (open.length === 0) continue;
    const closed = group
      .filter((issue) => issue.state === "closed" && issue.closedAt !== null)
      .sort((left, right) => Date.parse(right.closedAt ?? "") - Date.parse(left.closedAt ?? ""));
    for (const issue of closed) {
      const siblings = open.filter(
        (candidate) =>
          !covered.has(candidate.number) &&
          Date.parse(candidate.createdAt) <= Date.parse(issue.closedAt ?? ""),
      );
      if (siblings.length === 0) continue;
      const hasWork =
        store.assignment(issue.number)?.threadId != null ||
        issue.assignees.length > 0 ||
        (yield* tracker.hasClosedWork(issue.number));
      if (hasWork) {
        for (const sibling of siblings) covered.set(sibling.number, issue);
      }
    }
  }
  return covered;
});
