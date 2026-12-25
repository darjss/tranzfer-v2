import { confirmedSpeed } from "@tranzfer/upload-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import { JobState } from "../shared/transfers";

interface Running {
  aside: JobState | undefined;
  /** Confirmed by this process, for the speed and to tell progress from none. */
  confirmed: number;
  inFlight: number;
  samples: { at: number; confirmed: number }[];
  /** Confirmed too, but copied, so it says nothing about the speed. */
  skipped: number;
  speed: number;
  state: JobState;
  /** Not where they go yet, but they will be copied there. */
  toCopy: number;
}

const starting = (): Running => ({
  aside: undefined,
  confirmed: 0,
  inFlight: 0,
  samples: [],
  skipped: 0,
  speed: 0,
  state: JobState.cases.Moving.make({ bytesPerSecond: 0, inFlight: 0 }),
  toCopy: 0,
});

const make = Effect.gen(function* makeLive() {
  const jobs = new Map<number, Running>();
  const pulse = yield* Queue.sliding<void>(1);
  const changed = () => {
    Queue.offerUnsafe(pulse, undefined);
  };
  const of = (key: number) => {
    const known = jobs.get(key) ?? starting();
    jobs.set(key, known);
    return known;
  };
  return {
    changed,
    /** Bytes the other end confirmed, or that are safe on this disk. */
    confirmed: (key: number, bytes: number) => {
      const job = of(key);
      job.confirmed += bytes;
      job.speed = confirmedSpeed(job.samples, job.confirmed);
      changed();
    },
    confirmedSoFar: (key: number) => {
      const job = jobs.get(key);
      return job === undefined ? 0 : job.confirmed + job.skipped;
    },
    /** How much of what is left looks like something that can be copied. */
    expectCopies: (key: number, bytes: number) => {
      of(key).toCopy = bytes;
      changed();
    },
    forget: (key: number) => {
      jobs.delete(key);
      changed();
    },
    /** Bytes handed to the network, or taken back with a negative count. */
    inFlight: (key: number, bytes: number) => {
      const job = of(key);
      if (job.samples.length === 0) {
        job.samples.push({ at: Date.now(), confirmed: job.confirmed });
      }
      job.inFlight = Math.max(job.inFlight + bytes, 0);
      changed();
    },
    /** Bytes handed to the network that nobody confirmed yet. */
    onTheirWay: (key: number) => jobs.get(key)?.inFlight ?? 0,
    pulse,
    show: (key: number, state: JobState) => {
      const job = of(key);
      job.state = state;
      if (!JobState.guards.Moving(state)) {
        // The next bytes measure speed afresh.
        job.samples = [];
        job.speed = 0;
      }
      changed();
    },
    /** What it does while no bytes are on their way, until that ends (undefined). */
    showAside: (key: number, aside: JobState | undefined) => {
      const job = of(key);
      job.aside = aside;
      if (aside !== undefined && !JobState.guards.Moving(job.state)) {
        job.state = starting().state;
      }
      changed();
    },
    /** Bytes that are where they go without crossing this connection. */
    skipped: (key: number, bytes: number) => {
      const job = of(key);
      job.skipped += bytes;
      job.toCopy = Math.max(job.toCopy - bytes, 0);
      changed();
    },
    state: (key: number): JobState => {
      const job = jobs.get(key) ?? starting();
      if (!JobState.guards.Moving(job.state)) {
        return job.state;
      }
      return job.inFlight > 0 || job.aside === undefined
        ? JobState.cases.Moving.make({ bytesPerSecond: job.speed, inFlight: job.inFlight })
        : job.aside;
    },
    toCopy: (key: number) => jobs.get(key)?.toCopy ?? 0,
    /** These couldn't be copied after all, so they cross the connection. */
    wontCopy: (key: number, bytes: number) => {
      const job = of(key);
      job.toCopy = Math.max(job.toCopy - bytes, 0);
      changed();
    },
  };
});

/** What running jobs are doing this second. Losing it loses nothing: the rows hold the rest. */
export class Live extends Context.Service<Live, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Live",
) {
  static readonly layer = Layer.effect(Live, make);
}
