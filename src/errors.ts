import * as Schema from "effect/Schema";

export class PoolError extends Schema.TaggedError<PoolError, { readonly brand: unique symbol }>()(
  "PoolError",
  { message: Schema.String, outcomeUnknown: Schema.optionalKey(Schema.Literal(true)) },
) {}

export function failureReason(cause: unknown): string {
  return Schema.is(PoolError)(cause) ? cause.message : "Unexpected response or local state error";
}
