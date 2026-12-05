import { createHash } from "node:crypto";
import type { ApprovalTokens } from "./types";

export const defaultSuppressionMarkers = [
  "<!-- issue-pool:triage-non-actionable -->",
  "<!-- posthog-agent:triage-non-actionable -->",
] as const;

export function sourceMarker(key: string): string {
  return `<!-- issue-pool-source:${createHash("sha256").update(key).digest("hex")} -->`;
}

export function approvalTokens(repoId: number, issue: number, eventId: number): ApprovalTokens {
  const key = `${repoId}/${issue}/${eventId}`;
  return {
    councilConsensus: `ISSUE_POOL_COUNCIL_CONSENSUS ${key}`,
    humanApproval: `ISSUE_POOL_HUMAN_APPROVAL ${key}`,
    humanApproved: `ISSUE_POOL_HUMAN_APPROVED ${key}`,
  };
}

export function wrapWorkerBrief(repoId: number, issue: number, body: string): string {
  return `<!-- issue-pool-envelope:worker repo=${repoId} issue=${issue} -->\n\n${body}`;
}

export function wrapApprovalBrief(
  repoId: number,
  issue: number,
  eventId: number,
  body: string,
): string {
  return `<!-- issue-pool-envelope:approval repo=${repoId} issue=${issue} event=${eventId} -->\n\n${body}`;
}

const envelopePattern =
  /^<!-- issue-pool-envelope:(worker|approval) repo=(\d+) issue=(\d+)(?: event=(\d+))? -->/;

const legacyKvitBitPattern =
  /^(?:\$full-send|<!-- issue-pool-approval-brief -->)\n\n(?:<!-- issue-pool-repository-id:(\d+) -->\n\n)?Own https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+) /;

const legacyDeskohubPattern =
  /^\$full-send\n\nOwn https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+) /;

export interface ParsedBriefEnvelope {
  readonly repoId?: number | undefined;
  readonly issue: number;
  readonly eventId?: number | undefined;
}

export function parseBriefEnvelope(text: string): ParsedBriefEnvelope | null {
  const modern = envelopePattern.exec(text);
  if (modern !== null) {
    const repoId = Number(modern[2]);
    const issue = Number(modern[3]);
    const eventId = modern[4] !== undefined ? Number(modern[4]) : undefined;
    return { repoId, issue, eventId };
  }

  const kvitbit = legacyKvitBitPattern.exec(text);
  if (kvitbit !== null) {
    const repoId = kvitbit[1] !== undefined ? Number(kvitbit[1]) : undefined;
    const issue = Number(kvitbit[2]);
    return { repoId, issue };
  }

  const deskohub = legacyDeskohubPattern.exec(text);
  if (deskohub !== null) {
    return { issue: Number(deskohub[1]) };
  }

  return null;
}

export function workerBranchName(prefix: string, issue: number): string {
  return `${prefix}/issue-${issue}`;
}

export function approvalBranchName(prefix: string, issue: number, eventId: number): string {
  return `${prefix}/approval-${issue}-${eventId}`;
}

export function branchForSlot(prefix: string, issue: number, approval: number | null): string {
  return approval !== null
    ? approvalBranchName(prefix, issue, approval)
    : workerBranchName(prefix, issue);
}
