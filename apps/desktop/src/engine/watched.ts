import * as Effect from "effect/Effect";

import { Blocked, Stalled } from "./trouble";

/** A request without a byte either way for this long is on a dead connection. */
const STALL_MS = 120_000;

/**
 * Runs one storage request, `beat` marking each sign of life. A connection that
 * died while the computer slept never reports it, but the clock has moved on.
 * A failure is the network's unless the request threw its own trouble.
 */
export const watched = <A>(run: (signal: AbortSignal, beat: () => void) => Promise<A>) =>
  Effect.suspend(() => {
    let last = Date.now();
    const stalled = Effect.sleep("10 seconds").pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Date.now() - last > STALL_MS
            ? Effect.fail(new Stalled({ reason: "offline" }))
            : Effect.void,
        ),
      ),
      Effect.forever,
    );
    return Effect.raceFirst(
      Effect.tryPromise({
        catch: (error) =>
          error instanceof Blocked || error instanceof Stalled
            ? error
            : new Stalled({ reason: "offline" }),
        try: async (signal) =>
          await run(signal, () => {
            last = Date.now();
          }),
      }),
      stalled,
    );
  });
