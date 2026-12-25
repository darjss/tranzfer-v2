import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import { Attempts } from "./attempts";
import { Billing } from "./billing";
import { Emails } from "./emails";
import { pruneSignups } from "./infrastructure/auth";
import { Interest } from "./interest";
import { purgeEnded } from "./purge";
import { Transfers } from "./transfers";

// One step's failure must not cancel the others; the next run retries it.
// Interruption (isolate shutdown) still propagates. The cause can carry SQL
// parameters, so only the step and the error's name are logged.
const isolated = <R>(step: string, effect: Effect.Effect<number, never, R>) =>
  effect.pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => {
        const error = Cause.squash(cause);
        return Effect.logError("sweep step failed", {
          error: error instanceof Error ? error.name : "unknown",
          step,
        }).pipe(Effect.as(0));
      },
    ),
  );

/** Background upkeep the requests can't be trusted to finish. Every step is idempotent. */
export const sweep = Effect.gen(function* sweep() {
  const transfers = yield* Transfers;
  const billing = yield* Billing;
  const emails = yield* Emails;
  const interest = yield* Interest;
  const attempts = yield* Attempts;
  const [recovered, purged, reconciled, announced, lost, asked, pruned, prunedAttempts] =
    yield* Effect.all(
      [
        isolated("recoverFinalizing", transfers.recoverFinalizing),
        isolated("purgeEnded", purgeEnded),
        isolated("reconcileStale", billing.reconcileStale),
        isolated("sendOpenings", interest.sendOpenings),
        isolated("failLost", emails.failLost),
        isolated("sendBack", emails.sendBack),
        isolated("pruneSignups", pruneSignups),
        isolated("pruneAttempts", attempts.prune),
      ],
      { concurrency: 4 },
    );
  if (recovered + purged + reconciled + announced + lost + asked + pruned + prunedAttempts > 0) {
    yield* Effect.logInfo("sweep", {
      announced,
      asked,
      lost,
      pruned,
      prunedAttempts,
      purged,
      reconciled,
      recovered,
    });
  }
}).pipe(Effect.withSpan("sweep"));
