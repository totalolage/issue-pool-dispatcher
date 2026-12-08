/** A failure the pool reports by message. Messages never carry secret values. */
export class PoolError extends Error {
  readonly name = "PoolError";
  /** True when the operation may have taken effect before it failed. */
  readonly outcomeUnknown: boolean;

  constructor(message: string, options?: { readonly outcomeUnknown?: boolean; readonly cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.outcomeUnknown = options?.outcomeUnknown ?? false;
  }
}

export function isPoolError(cause: unknown): cause is PoolError {
  return cause instanceof Error && cause.name === "PoolError";
}

export function failureReason(cause: unknown): string {
  return isPoolError(cause) ? cause.message : "Unexpected response or local state error";
}
