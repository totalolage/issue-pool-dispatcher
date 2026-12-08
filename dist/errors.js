/** A failure the pool reports by message. Messages never carry secret values. */
export class PoolError extends Error {
    name = "PoolError";
    /** True when the operation may have taken effect before it failed. */
    outcomeUnknown;
    constructor(message, options) {
        super(message, options?.cause === undefined ? undefined : { cause: options.cause });
        this.outcomeUnknown = options?.outcomeUnknown ?? false;
    }
}
export function isPoolError(cause) {
    return cause instanceof Error && cause.name === "PoolError";
}
export function failureReason(cause) {
    return isPoolError(cause) ? cause.message : "Unexpected response or local state error";
}
