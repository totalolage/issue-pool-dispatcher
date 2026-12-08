import type { SignalCollector } from "../types.ts";
export interface PostHogCollectorOptions {
    readonly name?: string;
    readonly host: string;
    readonly projectId: string;
    readonly serviceNames: ReadonlyArray<string>;
    readonly environment?: string;
    readonly lookbackDays?: number;
    readonly severityLevels?: ReadonlyArray<"error" | "fatal">;
    readonly titlePrefix?: string;
    readonly includeLogs?: boolean;
    readonly includeErrorTracking?: boolean;
    readonly filterTestAccounts?: boolean;
}
export declare function posthogCollector(options: PostHogCollectorOptions): SignalCollector;
