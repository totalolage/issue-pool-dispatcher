import type { SignalCollector } from "../types.ts";
export interface VercelCollectorOptions {
    readonly name?: string;
    readonly fetchScript: string;
    readonly directory: string;
    readonly titlePrefix?: string;
}
export declare function vercelCollector(options: VercelCollectorOptions): SignalCollector;
