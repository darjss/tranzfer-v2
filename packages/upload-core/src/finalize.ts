import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";

// R2 can take a moment to make a completed multipart object visible to HEAD,
// so finalize retries NotUploaded with backoff; any other failure is final.
export const retryWhileNotUploaded = <A, E extends { readonly _tag: string }, R>(
  finalize: Effect.Effect<A, E, R>,
) =>
  finalize.pipe(
    Effect.retry({
      schedule: Schedule.exponential("800 millis"),
      times: 3,
      while: Predicate.isTagged("NotUploaded"),
    }),
  );
