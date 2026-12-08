import type { AppendEvidence, SignalCollector } from "../types.ts";
export interface GitHubActionAnnotation {
    readonly title: string;
    readonly annotation_level: string;
    readonly message: string;
}
export interface ParsedActionAnnotation {
    readonly key: string;
    readonly title: string;
    readonly evidence: string;
    readonly priority?: "high" | "normal";
}
export interface GitHubActionsCollectorOptions {
    readonly name?: string;
    readonly workflow: string;
    readonly jobName: string;
    readonly branch?: string;
    readonly event?: string;
    readonly lookbackDays?: number;
    readonly requireBotActor?: boolean;
    readonly annotationTitle: string;
    readonly parseAnnotation: (annotation: GitHubActionAnnotation) => ParsedActionAnnotation | null | undefined;
    readonly formatRunEvidence?: (runUrl: string) => AppendEvidence;
}
export declare const githubActionsBotId = 41898282;
export declare function githubActionsCollector(options: GitHubActionsCollectorOptions): SignalCollector;
