import * as Schema from "effect/Schema";

/**
 * No list, because a partial one would look complete. `unsupported` is a file
 * we recognize and don't read, such as a Resolve export.
 */
export class UnreadableProject extends Schema.TaggedError<
  UnreadableProject,
  { readonly brand: unique symbol }
>()("UnreadableProject", {
  reason: Schema.Literals(["damaged", "not-found", "not-premiere", "too-large", "unsupported"]),
}) {}
