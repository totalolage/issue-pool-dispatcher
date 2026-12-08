export interface RenderWorkflowOptions {
    /** Absolute path of the pool's `issue-pool.config.ts`. */
    readonly configPath: string;
    /** Absolute project folder; defaults to the config's folder. */
    readonly projectRoot?: string | undefined;
    /** Absolute path of the Node entry (`dist/index.js`) that exports `registerPoolWorkflows`. */
    readonly dispatcherEntry: string;
}
/** Where T3 Code loads workflow files from: `T3CODE_WORKFLOWS`, else `<T3 home>/workflows`. */
export declare function defaultWorkflowsDir(env?: Readonly<Record<string, string | undefined>>): string;
/**
 * The Node entry of `issue-pool-dispatcher` as the config's project resolves
 * it (`node_modules` walking up from `fromDir`), so the workflow file and the
 * config share one copy. Falls back to this package's own `dist/index.js`.
 * Node cannot strip types under `node_modules`, so the entry must be built JS.
 */
export declare function resolveDispatcherEntry(fromDir: string): string;
/**
 * Renders a minimal `~/.t3/workflows/<name>.ts`: it imports the pool config
 * and `registerPoolWorkflows` by absolute URL and registers the workflows
 * with T3's injected globals. It imports nothing from `effect`.
 */
export declare function renderWorkflowFile(options: RenderWorkflowOptions): string;
