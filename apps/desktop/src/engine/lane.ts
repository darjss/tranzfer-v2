import * as Effect from "effect/Effect";

import type { JobRow } from "./job-store";
import { limiterOf } from "./limiter";

/** One slow or fast minute weighs about a fifth. A lasting change is three quarters of it in six. */
const HALF_LIFE_MS = 3 * 60_000;
/** Less than this much moving is not enough to promise anything on. */
const ENOUGH_MS = 20_000;
/** A remembered speed counts as a minute of moving, so today's own soon outweighs it. */
const REMEMBERED_MS = 60_000;
const SAVE_EVERY_MS = 10_000;

interface Place {
  /** What a stream had moved when this one began, and the time it was charged. */
  at: { each: number; shared: number };
  go: (() => void) | undefined;
  readonly job: number;
  /** In bytes, of the one request or file it is for. */
  readonly size: number;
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
  const running = new Set<Place>();
  let turns = 0;
  // Streams side by side move about the same, so one number says it for all.
  let each = 0;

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
    each += count / Math.max(running.size, 1);
  });

  const charge = () => {
    const now = performance.now();
    if (running.size > 0) {
      shared += (now - sharedAt) / running.size;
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
  const pick = (
    line: readonly Place[],
    ranks: ReadonlyMap<number, number>,
    having: ReadonlyMap<number, number>,
  ) => {
    const [next] = line.toSorted(
      (one, other) =>
        (ranks.get(other.job) ?? 0) - (ranks.get(one.job) ?? 0) ||
        (having.get(one.job) ?? 0) - (having.get(other.job) ?? 0) ||
        (served.get(one.job) ?? 0) - (served.get(other.job) ?? 0),
    );
    return next;
  };
  const fill = () => {
    while (running.size < options.streams()) {
      const place = pick(waiting, options.ranks(), held);
      if (place === undefined) {
        return;
      }
      waiting.splice(waiting.indexOf(place), 1);
      charge();
      if (running.size === 0) {
        hush();
      }
      place.at = { each, shared };
      running.add(place);
      turns += 1;
      held.set(place.job, (held.get(place.job) ?? 0) + 1);
      served.set(place.job, turns);
      place.go?.();
    }
  };
  const leave = (place: Place) => {
    if (running.has(place)) {
      charge();
      running.delete(place);
      held.set(place.job, (held.get(place.job) ?? 1) - 1);
    } else if (waiting.includes(place)) {
      waiting.splice(waiting.indexOf(place), 1);
    }
    fill();
  };

  /** Bytes per second with no limit. Null until enough was measured. */
  const line = () => {
    // Checking what is here already takes time and moves nothing.
    if (ms < ENOUGH_MS || bytes === 0) {
      return null;
    }
    const quiet = performance.now() - quietSince;
    const limited = limiter.waited() - quietWaited > quiet / 2;
    // Bytes that were only sent never raise the speed. But when they are slow
    // too, waiting for a part to land before saying so is a false promise.
    return running.size > 0 && !limited
      ? Math.min(bytes / ms, (bytes + moved) / (ms + quiet)) * 1000
      : (bytes / ms) * 1000;
  };
  // Buffers on the way take megabytes at once. So what was sent counts only as
  // far as the line can have carried it by now.
  const movedBy = ({ at, size }: Place) => {
    charge();
    const carried = ((shared - at.shared) * (line() ?? Infinity)) / 1000;
    return Math.min(each - at.each, carried, size);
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
        if (ms >= ENOUGH_MS && bytes > 0 && now - savedAt >= SAVE_EVERY_MS) {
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
    line,
    mark: (): Mark => {
      charge();
      return { at: performance.now(), shared, waited: limiter.waited() };
    },
    /** What a job's streams moved since each began. */
    onTheirWay: (job: number) =>
      [...running]
        .filter((place) => place.job === job)
        .reduce((total, place) => total + movedBy(place), 0),
    /** Runs one request, or one file, of this many bytes on a stream of this lane. */
    stream:
      (job: number, size: number) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          const place: Place = { at: { each: 0, shared: 0 }, go: undefined, job, size };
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
    streams: options.streams,
    take: limiter.take,
    /** How many bytes go through before this job has a stream: nobody gives theirs up halfway. */
    wait: ({ key, rank }: Pick<JobRow, "key" | "rank">) => {
      if ((held.get(key) ?? 0) > 0) {
        return 0;
      }
      const mine: Place = { at: { each, shared }, go: undefined, job: key, size: 0 };
      const line = [...waiting.filter(({ job }) => job !== key), mine];
      const ranks = new Map([...options.ranks(), [key, rank]]);
      const having = new Map(held);
      const ends = [...running].map((place) => ({
        end: place.size - movedBy(place),
        job: place.job,
      }));
      let now = 0;
      let total = 0;
      for (;;) {
        if (ends.length < options.streams()) {
          const next = pick(line, ranks, having);
          if (next === undefined || next === mine) {
            return total;
          }
          line.splice(line.indexOf(next), 1);
          having.set(next.job, (having.get(next.job) ?? 0) + 1);
          ends.push({ end: now + next.size, job: next.job });
        } else {
          ends.sort((one, other) => other.end - one.end);
          const first = ends.pop();
          if (first === undefined) {
            return total;
          }
          total += (first.end - now) * (ends.length + 1);
          now = first.end;
          having.set(first.job, (having.get(first.job) ?? 1) - 1);
        }
      }
    },
  };
};
