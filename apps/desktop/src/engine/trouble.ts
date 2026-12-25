import { isTransientUploadError, uploadFailed } from "@tranzfer/upload-core";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";

import type { Problem } from "../shared/transfers";

/**
 * Trying again may do. `offline` and `busy` last as long as they last, and
 * `rate` until older deliveries are out of the window the limit counts in;
 * `refused` is an answer, so only a few in a row are asked for again.
 */
export class Stalled extends Data.TaggedError("Stalled")<{
  readonly reason: "busy" | "offline" | "rate" | "refused";
}> {}

/** Trying again won't do: a person has to change something first. */
export class Blocked extends Data.TaggedError("Blocked")<{
  readonly file: string | null;
  readonly problem: Problem;
}> {}

/** Nobody is signed in, or the server no longer takes the session. */
export class SessionEnded extends Data.TaggedError("SessionEnded") {}

export type Trouble = Blocked | SessionEnded | Stalled;

/** A storage answer other than the wanted one, by the rules the web uses. */
export const answered = (status: number) =>
  // A fresh signature was used, so a 403 is a refusal and not an expiry.
  new Stalled({ reason: isTransientUploadError(uploadFailed({ status }), 1) ? "busy" : "refused" });

/** One request's own quick retries. After them the job waits and starts over from the rows. */
export const retryQuickly = <A, R>(request: Effect.Effect<A, Trouble, R>) =>
  Effect.retry(request, {
    schedule: Schedule.exponential("1 second"),
    times: 4,
    while: (trouble) =>
      Predicate.isTagged(trouble, "Stalled") &&
      (trouble.reason === "busy" || trouble.reason === "offline"),
  });

const worst = (troubles: readonly Trouble[]) =>
  troubles.find(Predicate.isTagged("SessionEnded")) ??
  troubles.find(Predicate.isTagged("Stalled")) ??
  troubles[0];

/**
 * Runs items side by side. A blocked one leaves the rest alone. After any other
 * trouble nothing new starts, but what is already moving may finish, so its
 * bytes count. Fails with the trouble most worth acting on.
 */
export const eachOf = <A, R>(
  items: readonly A[],
  concurrency: number,
  run: (item: A) => Effect.Effect<void, Trouble, R>,
) =>
  Effect.gen(function* eachOf() {
    const halted = yield* Ref.make(false);
    const results = yield* Effect.forEach(
      items,
      (item) =>
        Effect.flatMap(Ref.get(halted), (skip) =>
          skip
            ? Effect.void
            : run(item).pipe(
                Effect.tapError((trouble) =>
                  Predicate.isTagged(trouble, "Blocked") ? Effect.void : Ref.set(halted, true),
                ),
              ),
        ).pipe(Effect.result),
      { concurrency },
    );
    const trouble = worst(results.filter(Result.isFailure).map(({ failure }) => failure));
    if (trouble !== undefined) {
      return yield* trouble;
    }
  });
