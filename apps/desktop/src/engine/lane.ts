import * as Effect from "effect/Effect";

import { limiterOf } from "./limiter";

/** One slow or fast minute weighs about a fifth. A lasting change is three quarters of it in six. */
const HALF_LIFE_MS = 3 * 60_000;
/** Less than this much moving is not enough to promise anything on. */
const ENOUGH_MS = 20_000;
/** A remembered speed counts as a minute of moving, so today's own soon outweighs it. */
const REMEMBERED_MS = 60_000;
const SAVE_EVERY_MS = 10_000;

interface Place {
  go: (() => void) | undefined;
  holding: boolean;
  readonly job: number;
}

/** Where a stream stood when its bytes last counted. */
export interface Mark {
  at: number;
  shared: number;
  waited: number;
}

/**
 * One direction, sending or receiving: its streams, its limit and how fast its
 * line is. Jobs take turns at the streams, and `ranks` says who goes first.
 */
export const laneOf = (options: {
  /** In bytes per second. Null is no limit. */
  readonly limit: () => number | null;
  readonly ranks: () => ReadonlyMap<number, number>;
  readonly remembered: number | null;
  readonly save: (bytesPerSecond: number) => void;
  readonly streams: () => number;
}) => {
  const waiting: Place[] = [];
  const held = new Map<number, number>();
  const served = new Map<number, number>();
  let holding = 0;
  let turns = 0;

  // Six parts side by side each see a sixth of the line, and the first to land
  // says nothing about the other five. So a stream is charged only its share of
  // the time, and all charges add up to the clock.
  let shared = 0;
  let sharedAt = 0;
  // Confirmed bytes and the time they took, with old ones fading.
  let bytes = ((options.remembered ?? 0) * REMEMBERED_MS) / 1000;
  let ms = options.remembered === null ? 0 : REMEMBERED_MS;
  let savedAt = 0;
  // Since the last confirmation, or since the first stream after a pause.
  let quietSince = 0;
  let quietWaited = 0;
  let moved = 0;
  // The highest limit the line was last seen to fill, in bytes per second.
  let filled = 0;

  const limiter = limiterOf(options.limit, (count) => {
    moved += count;
  });

  const charge = () => {
    const now = performance.now();
    if (holding > 0) {
      shared += (now - sharedAt) / holding;
    }
    sharedAt = now;
  };
  const hush = () => {
    quietSince = performance.now();
    quietWaited = limiter.waited();
    moved = 0;
  };

  // First whoever was put first, then the job with the fewest streams, then the
  // one whose last turn is longest ago.
  const pick = () => {
    const ranks = options.ranks();
    const [next] = waiting.toSorted(
      (one, other) =>
        (ranks.get(other.job) ?? 0) - (ranks.get(one.job) ?? 0) ||
        (held.get(one.job) ?? 0) - (held.get(other.job) ?? 0) ||
        (served.get(one.job) ?? 0) - (served.get(other.job) ?? 0),
    );
    return next;
  };
  const fill = () => {
    while (holding < options.streams()) {
      const place = pick();
      if (place === undefined) {
        return;
      }
      waiting.splice(waiting.indexOf(place), 1);
      charge();
      if (holding === 0) {
        hush();
      }
      holding += 1;
      turns += 1;
      place.holding = true;
      held.set(place.job, (held.get(place.job) ?? 0) + 1);
      served.set(place.job, turns);
      place.go?.();
    }
  };
  const leave = (place: Place) => {
    if (place.holding) {
      charge();
      holding -= 1;
      held.set(place.job, (held.get(place.job) ?? 1) - 1);
    } else if (waiting.includes(place)) {
      waiting.splice(waiting.indexOf(place), 1);
    }
    fill();
  };

  return {
    /** The limit or the order changed. */
    changed: () => {
      limiter.changed();
      fill();
    },
    /** Counts bytes the other end confirmed, or that are safe on this disk. */
    confirmed: (mark: Mark, count: number) => {
      charge();
      const now = performance.now();
      const cost = shared - mark.shared;
      const limit = options.limit();
      if (limit !== null && limiter.waited() - mark.waited > (now - mark.at) / 2) {
        // This was the limit's speed. All it says of the line is "at least".
        filled = limit;
        bytes = Math.max(bytes, (limit * ms) / 1000);
      } else {
        const fade = 2 ** (-cost / HALF_LIFE_MS);
        bytes = bytes * fade + count;
        ms = ms * fade + cost;
        filled = 0;
        if (ms >= ENOUGH_MS && now - savedAt >= SAVE_EVERY_MS) {
          options.save((bytes / ms) * 1000);
          savedAt = now;
        }
      }
      mark.at = now;
      mark.shared = shared;
      mark.waited = limiter.waited();
      hush();
    },
    filled: () => filled,
    /** How many streams a job has. */
    held: (job: number) => held.get(job) ?? 0,
    /** Whether this job has a stream, or could get one at once. */
    isServed: (job: number) => (held.get(job) ?? 0) > 0 || holding < options.streams(),
    /** Bytes per second with no limit. Null until enough was measured. */
    line: () => {
      if (ms < ENOUGH_MS) {
        return null;
      }
      const quiet = performance.now() - quietSince;
      const limited = limiter.waited() - quietWaited > quiet / 2;
      // Bytes that were only sent never raise the speed. But when they are slow
      // too, waiting for a part to land before saying so is a false promise.
      return holding > 0 && !limited
        ? Math.min(bytes / ms, (bytes + moved) / (ms + quiet)) * 1000
        : (bytes / ms) * 1000;
    },
    mark: (): Mark => {
      charge();
      return { at: performance.now(), shared, waited: limiter.waited() };
    },
    /** When what is confirmed was last true. Counting from now would put the end off between parts. */
    since: () => Date.now() - (holding > 0 ? performance.now() - quietSince : 0),
    /** Runs one request, or one file, on a stream of this lane. */
    stream:
      (job: number) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          const place: Place = { go: undefined, holding: false, job };
          return Effect.callback<void>((resume) => {
            place.go = () => {
              resume(Effect.void);
            };
            waiting.push(place);
            fill();
          }).pipe(
            Effect.andThen(effect),
            // Around the wait too, so a pause at any moment gives the stream back.
            Effect.ensuring(
              Effect.sync(() => {
                leave(place);
              }),
            ),
          );
        }),
    take: limiter.take,
  };
};
