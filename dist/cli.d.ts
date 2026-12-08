import type { PoolConfig } from "./types.ts";
export interface CliIo {
    readonly stdout: (text: string) => void;
    readonly stderr: (text: string) => void;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
}
export declare function loadConfig(configPath: string): Promise<PoolConfig>;
/** Runs the Node loader check on a rendered workflow file. */
export declare function checkWithNode(file: string): Promise<{
    ok: boolean;
    output: string;
}>;
export declare function runCli(argv: ReadonlyArray<string>, io?: CliIo): Promise<number>;
export declare function main(): Promise<void>;
