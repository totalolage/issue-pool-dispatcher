export interface LoaderReport {
    readonly ok: boolean;
    readonly mode: "effect" | "stub";
    readonly workflows: ReadonlyArray<{
        readonly name: string;
        readonly version: unknown;
        readonly triggers: number;
        readonly concurrency?: unknown;
        readonly asks?: ReadonlyArray<string>;
    }>;
    readonly forbiddenImports: ReadonlyArray<string>;
    readonly error?: string;
}
export declare function checkWorkflowFile(file: string): Promise<LoaderReport>;
