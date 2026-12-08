/**
 * Deterministic intake and dispatch planners over issue snapshots. Loaded by
 * T3 Code workflows under Node's type stripping: erasable TypeScript only.
 */
import { createHash } from "node:crypto";
import { defaultSuppressionMarkers, resolveLabels } from "./types.js";
const defaultMaxIssuesPerPass = 3;
const legacyMarkerLimit = 20;
const issueMarkers = /<!-- (issue-pool-source:[0-9a-f]{64}|issue-pool-fix:[a-z0-9-]+|posthog-(?:log-uuid|error-issue|error-event):[^<>]+) -->/g;
const ownedByPoolMarker = /<!-- (?:issue-pool-source:[0-9a-f]{64}|posthog-(?:log-uuid|error-issue|error-event|manual-issue):[^<>]+) -->/;
const vercelMarkerPattern = /<!--\s*vercel-comment:([A-Za-z0-9_-]{1,128})\s*-->/g;
const vercelThreadIdPattern = /Vercel Toolbar thread ID:\s*([A-Za-z0-9_-]{1,128})(?![A-Za-z0-9_-])/g;
const vercelCommentLinkPattern = /https:\/\/vercel\.com(?:\/[A-Za-z0-9_-]{1,128}){1,4}\/c\/([A-Za-z0-9_-]{1,128})(?![A-Za-z0-9_-])/g;
const vercelKeyPrefix = "vercel:comment:";
export function sourceMarker(key) {
    return `<!-- issue-pool-source:${createHash("sha256").update(key).digest("hex")} -->`;
}
/** Vercel Toolbar comment IDs referenced by an issue body. */
export function feedbackCommentIds(body) {
    const ids = new Set();
    for (const pattern of [vercelMarkerPattern, vercelThreadIdPattern, vercelCommentLinkPattern]) {
        for (const match of body.matchAll(pattern)) {
            if (match[1] !== undefined)
                ids.add(match[1]);
        }
    }
    return ids;
}
function matchesSignal(issue, signal) {
    if (issue.body.includes(sourceMarker(signal.key)))
        return true;
    if (signal.source === "vercel") {
        return signal.key.startsWith(vercelKeyPrefix) &&
            feedbackCommentIds(issue.body).has(signal.key.slice(vercelKeyPrefix.length));
    }
    return (signal.legacyMarkers ?? []).some((marker) => issue.body.includes(marker));
}
/** Connected components of issues sharing a body marker, a Vercel comment ID, or a source link. */
export function groupIssues(issues, links) {
    const byNumber = new Map(issues.toSorted((left, right) => left.number - right.number).map((issue) => [issue.number, issue]));
    const shared = new Map();
    for (const issue of byNumber.values()) {
        const keys = [
            ...Array.from(issue.body.matchAll(issueMarkers), (match) => match[0]),
            ...Array.from(feedbackCommentIds(issue.body), (id) => `vercel:${id}`),
        ];
        for (const key of keys) {
            const members = shared.get(key) ?? new Set();
            members.add(issue.number);
            shared.set(key, members);
        }
    }
    const neighbors = new Map(Array.from(byNumber.keys(), (number) => [number, new Set()]));
    for (const members of [...shared.values(), ...Object.values(links)]) {
        const [first, ...rest] = Array.from(members).filter((number) => byNumber.has(number));
        if (first === undefined)
            continue;
        for (const number of rest) {
            neighbors.get(first)?.add(number);
            neighbors.get(number)?.add(first);
        }
    }
    const seen = new Set();
    const groups = [];
    for (const first of byNumber.keys()) {
        if (seen.has(first))
            continue;
        const members = new Set([first]);
        for (const number of members) {
            seen.add(number);
            for (const neighbor of neighbors.get(number) ?? [])
                members.add(neighbor);
        }
        groups.push(Array.from(members, (number) => byNumber.get(number))
            .filter((issue) => issue !== undefined)
            .sort((left, right) => left.number - right.number));
    }
    return groups;
}
/**
 * Open issues covered by a closed sibling that saw work (a merged closing PR,
 * an assignee, or the claim label) after they were created, mapped to it.
 */
export async function findCoveredIssues(groups, tracker) {
    const covered = new Map();
    for (const group of groups) {
        const open = group.filter((issue) => issue.state === "open");
        if (open.length === 0)
            continue;
        const closed = group
            .filter((issue) => issue.state === "closed" && issue.closedAt !== null)
            .sort((left, right) => Date.parse(right.closedAt ?? "") - Date.parse(left.closedAt ?? ""));
        for (const issue of closed) {
            const siblings = open.filter((candidate) => !covered.has(candidate.number) &&
                Date.parse(candidate.createdAt) <= Date.parse(issue.closedAt ?? ""));
            if (siblings.length === 0)
                continue;
            const hasWork = issue.claimed || issue.assignees.length > 0 || await tracker.hasClosedWork(issue.number);
            if (hasWork) {
                for (const sibling of siblings)
                    covered.set(sibling.number, issue);
            }
        }
    }
    return covered;
}
function addLink(links, key, number) {
    const current = links[key] ?? [];
    if (!current.includes(number))
        links[key] = [...current, number].sort((left, right) => left - right);
}
function copyLinks(links) {
    const copy = {};
    for (const [key, numbers] of Object.entries(links))
        copy[key] = [...numbers];
    return copy;
}
export async function planIntake(input) {
    const { signals, issues, config, tracker } = input;
    const labels = resolveLabels(config);
    const maxIssuesPerPass = config.intake?.maxIssuesPerPass ?? defaultMaxIssuesPerPass;
    const suppressionMarkers = config.intake?.suppressionMarkers ?? defaultSuppressionMarkers;
    const links = copyLinks(input.links);
    const ordered = signals.toSorted((left, right) => Number(right.priority === "high") - Number(left.priority === "high") ||
        left.observedAt.localeCompare(right.observedAt) ||
        left.key.localeCompare(right.key));
    const seen = new Set();
    const reports = [];
    for (const signal of ordered) {
        if (seen.has(signal.key))
            continue;
        seen.add(signal.key);
        const linked = new Set(links[signal.key] ?? []);
        const matching = issues.filter((issue) => linked.has(issue.number) || matchesSignal(issue, signal));
        for (const issue of matching)
            addLink(links, signal.key, issue.number);
        reports.push({ signal, matching });
    }
    const covered = await findCoveredIssues(groupIssues(issues, links), tracker);
    const needsIssue = async (matching, signal) => {
        if (signal.source === "vercel")
            return matching.length === 0;
        for (const issue of matching) {
            if (issue.state !== "closed" ||
                issue.closedAt === null ||
                Date.parse(signal.observedAt) <= Date.parse(issue.closedAt) ||
                suppressionMarkers.some((marker) => issue.body.includes(marker)) ||
                await tracker.suppressesRecurrence(issue.number)) {
                return false;
            }
        }
        return true;
    };
    const actions = [];
    const deferred = [];
    let filed = 0;
    for (const { signal, matching: original } of reports) {
        // Duplicates of a closed issue that saw work stand in for that issue.
        const matching = original.map((issue) => covered.get(issue.number) ?? issue);
        const appendEvidence = signal.appendEvidence ?? [];
        const open = matching.find((issue) => issue.state === "open");
        if (open !== undefined) {
            for (const evidence of appendEvidence) {
                if (!open.body.includes(evidence.marker)) {
                    actions.push({ kind: "append", key: signal.key, issue: open.number, evidence });
                }
            }
        }
        if (!(await needsIssue(matching, signal)))
            continue;
        if (filed >= maxIssuesPerPass) {
            deferred.push(signal.key);
            continue;
        }
        filed += 1;
        const body = [
            signal.evidence,
            ...appendEvidence.map((item) => `${item.body}\n${item.marker}`),
            sourceMarker(signal.key),
            ...(signal.legacyMarkers ?? []).slice(-legacyMarkerLimit),
        ].join("\n\n");
        actions.push({
            kind: "file",
            key: signal.key,
            title: signal.title,
            body,
            labels: labels.intakePool === null ? [] : [labels.intakePool],
            previous: Math.max(0, ...matching.map((issue) => issue.number)),
        });
    }
    return { actions, links, deferred };
}
export async function planDispatch(input) {
    const { issues, links, config, tracker } = input;
    const approvalEnabled = config.approval !== undefined;
    const enrolledBySource = new Set(Object.values(links).flat());
    const groups = groupIssues(issues, links);
    const covered = await findCoveredIssues(groups, tracker);
    const candidates = [];
    const blocked = [];
    const duplicateGroups = [];
    for (const group of groups) {
        const open = group.filter((issue) => issue.state === "open");
        const eligible = open.filter((issue) => !covered.has(issue.number));
        const canonical = (approvalEnabled ? eligible.find((issue) => issue.approval) : undefined) ??
            eligible.find((issue) => issue.enrolledByLabel || ownedByPoolMarker.test(issue.body) || enrolledBySource.has(issue.number));
        if (canonical === undefined)
            continue;
        if (group.length > 1)
            duplicateGroups.push(group.map((issue) => issue.number));
        // Work on any open duplicate (claimed or assigned) owns the whole group.
        if (open.some((issue) => issue.claimed || issue.assignees.length > 0))
            continue;
        let isBlocked = open.some((issue) => issue.blockedBy > 0);
        for (const sibling of open) {
            if (isBlocked)
                break;
            if (sibling.number !== canonical.number)
                isBlocked = await tracker.hasOpenBlockers(sibling.number);
        }
        if (isBlocked) {
            blocked.push(canonical.number);
            continue;
        }
        candidates.push({
            number: canonical.number,
            title: canonical.title,
            url: canonical.url,
            kind: canonical.approval ? "approval" : "worker",
            priority: canonical.priority,
            enrolledBySource: enrolledBySource.has(canonical.number),
        });
    }
    candidates.sort((left, right) => Number(right.priority) - Number(left.priority) || left.number - right.number);
    blocked.sort((left, right) => left - right);
    return { candidates, blocked, duplicateGroups };
}
