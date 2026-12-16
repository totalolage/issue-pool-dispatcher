import type { IssueTracker } from "./tracker.ts";
import type { Command, PoolConfig } from "./types.ts";
/** Body markers that enroll an issue for intake pools without a pool label. */
export declare const poolMarkerPattern: RegExp;
export declare function isGitHubRepositorySlug(value: string): boolean;
export declare function repositoryPullNumber(repo: string, url: string): number | null;
export interface TrackerActor {
    readonly id: number;
    readonly login: string;
    readonly type: string;
}
export declare function createIssueTracker(options: {
    readonly config: PoolConfig;
    readonly run: Command;
    /** The dispatcher's own GitHub identity; its comments count as trusted. */
    readonly actor: TrackerActor | null;
}): IssueTracker;
