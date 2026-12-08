/** A failure the pool reports by message. Messages never carry secret values. */
export declare class PoolError extends Error {
    readonly name = "PoolError";
    /** True when the operation may have taken effect before it failed. */
    readonly outcomeUnknown: boolean;
    constructor(message: string, options?: {
        readonly outcomeUnknown?: boolean;
        readonly cause?: unknown;
    });
}
export declare function isPoolError(cause: unknown): cause is PoolError;
export declare function failureReason(cause: unknown): string;
