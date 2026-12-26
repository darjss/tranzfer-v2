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
  /** What a stream had moved when this one began, and the time it was charged. */
  at: { each: number; shared: number };
  go: (() => void) | undefined;
  readonly job: number;
  /** In bytes, of the one request or file it is for. */
  readonly size: number;
}

/** What decides whose turn it is. */
interface Standing {
  held: number;
  readonly rank: number;
  served: number;
}

/** A job in line, as `waits` plays its turns ahead. */
interface InLine extends Standing {
  readonly job: number;
  /** Of the requests or files it still wants a stream for. */
  readonly sizes: number[];
}

/** First whoever was put first, then the job with the fewest streams, then the one whose last turn is longest ago. */
const byTurn = (one: Standing, other: Standing) =>
  other.rank - one.rank || one.held - other.held || one.served - other.served;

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

  const standing = (job: number, ranks: ReadonlyMap<number, number>): Standing => ({
    held: held.get(job) ?? 0,
    rank: ranks.get(job) ?? 0,
    served: served.get(job) ?? 0,
  });
  const pick = () => {
    const ranks = options.ranks();
    let best: { place: Place; stands: Standing } | undefined;
    for (const place of waiting) {
      const stands = standing(place.job, ranks);
      if (best === undefined || byTurn(stands, best.stands) < 0) {
        best = { place, stands };
      }
    }
    return best?.place;
  };
  const fill = () => {
    while (running.size < options.streams()) {
      const place = pick();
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

  /** Plays ahead what the streams have now, and what is begun on them after that. */
  const goThrough = () => {
    const streams = Math.max(options.streams(), 1);
    const ends = [...running].map((place) => ({
      end: place.size - movedBy(place),
      job: place.job,
    }));
    let now = 0;
    let total = 0;
    return {
      begin: (job: number, size: number) => {
        ends.push({ end: now + size, job });
      },
      total: () => total,
      /** Goes on until a stream is free, and says whose ended on the way. */
      untilFree: () => {
        const ended: number[] = [];
        ends.sort((one, other) => one.end - other.end);
        while (ends.length >= streams) {
          for (const { end, job } of ends.splice(0, 1)) {
            total += (end - now) * (ends.length + 1);
            now = end;
            ended.push(job);
          }
        }
        return ended;
      },
    };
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
    /** How many bytes go through before any stream is free. */
    untilFree: () => {
      const ahead = goThrough();
      ahead.untilFree();
      return ahead.total();
    },
    /**
     * How many bytes go through before each of these jobs has a stream: nobody
     * gives theirs up halfway. One walk down the line answers for all of them,
     * because each report asks for every job and a folder makes hundreds.
     */
    waits: (jobs: readonly number[]) => {
      const waits = new Map<number, number>();
      const ranks = options.ranks();
      const inLine = new Map<number, InLine>();
      const join = (job: number) => {
        const known = inLine.get(job) ?? { ...standing(job, ranks), job, sizes: [] };
        inLine.set(job, known);
        return known;
      };
      for (const { job, size } of waiting) {
        join(job).sizes.push(size);
      }
      const asked = new Set(jobs.filter((job) => (held.get(job) ?? 0) === 0));
      for (const job of asked) {
        join(job);
      }
      const line = [...inLine.values()].toSorted(byTurn);
      const stand = (one: InLine) => {
        const behind = line.findIndex((other) => byTurn(one, other) < 0);
        line.splice(behind === -1 ? line.length : behind, 0, one);
      };
      const ahead = goThrough();
      let turn = turns;
      while (asked.size > 0) {
        for (const job of ahead.untilFree()) {
          const one = inLine.get(job);
          if (one !== undefined) {
            one.held -= 1;
            if (one.sizes.length > 0) {
              line.splice(line.indexOf(one), 1);
              stand(one);
            }
          }
        }
        const one = line.shift();
        if (one === undefined) {
          break;
        }
        if (asked.delete(one.job)) {
          waits.set(one.job, ahead.total());
        }
        const size = one.sizes.shift();
        if (size !== undefined) {
          ahead.begin(one.job, size);
          turn += 1;
          one.held += 1;
          one.served = turn;
          if (one.sizes.length > 0) {
            stand(one);
          }
        }
      }
      return waits;
    },
  };
};
