import { partCount, partSize } from "@tranzfer/contracts";
import type { InboxDelivery, UserId } from "@tranzfer/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { LimitChange } from "../shared/pace";
import { JobState } from "../shared/transfers";
import type { Job, JobAction, Problem, Way } from "../shared/transfers";
import { Downloads } from "./downloads";
import { Inbox } from "./inbox";
import { JobStore } from "./job-store";
import type { JobRow } from "./job-store";
import { nameOf } from "./landing";
import { Live } from "./live";
import { Pace } from "./pace";
import { Session } from "./session";
import { Uploads } from "./uploads";

const LONGEST_WAIT = Duration.seconds(30);
/** A limit counts by the hour or the day. */
const RATE_WAIT = Duration.minutes(5);
/** How many refusals in a row, each with a fresh signature, are an answer. */
const REFUSALS = 5;
/** At most two reports a second, however fast parts land. */
const REPORT_GAP = "500 millis";
const LISTED_DONE = 10;
/** Time passes for a job that is paused or stuck, too. */
const LOOK_AGAIN = "15 seconds";
/** An estimate wobbles by about this much. Being late starts beyond it and ends at none. */
const WOBBLE = 0.1;
const LEAST_WOBBLE_MS = 5 * 60_000;
/** Less than this sooner is not worth offering. */
const WORTHWHILE_MS = 60_000;

/** What decides when a job is done: how much is left, and whose turn it is. */
interface Queued extends Pick<JobRow, "key" | "kind" | "rank"> {
  readonly left: number;
  /** How many requests or files that is, each on a stream of its own. */
  readonly pieces: number;
}

/** Adds up numbers of which none counts for more than `most`, without going through them each time. */
const cappedSum = (numbers: readonly number[]) => {
  const sorted = Float64Array.from(numbers).sort();
  const sums = new Float64Array(sorted.length + 1);
  for (const [index, value] of sorted.entries()) {
    sums[index + 1] = (sums[index] ?? 0) + value;
  }
  return (most: number) => {
    let low = 0;
    let high = sorted.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if ((sorted[middle] ?? 0) <= most) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return (sums[low] ?? 0) + (low === sorted.length ? 0 : (sorted.length - low) * most);
  };
};

const isLate = (job: JobRow, arrival: number | null) => {
  const { late, needed_by: by } = job;
  const now = Date.now();
  if (by === null || now >= by) {
    return by !== null;
  }
  if (arrival === null) {
    return late === 1;
  }
  const wobble = Math.max((arrival - now) * WOBBLE, LEAST_WOBBLE_MS);
  return arrival > by + (late === 1 ? 0 : wobble);
};

// These can solve themselves: the disk comes back, the file is moved back. The
// row says why it waits, and looking again is cheap.
const passing: ReadonlySet<Problem> = new Set([
  "diskFull",
  "folderGone",
  "missing",
  "unreadable",
  "unwritable",
]);

const make = Effect.gen(function* makeJobs() {
  const downloads = yield* Downloads;
  const inbox = yield* Inbox;
  const live = yield* Live;
  const pace = yield* Pace;
  const session = yield* Session;
  const store = yield* JobStore;
  const uploads = yield* Uploads;
  const fibers = yield* FiberMap.make<number>();
  // Starting, stopping and acting on jobs never overlap, so a job never has
  // two runs and an action never meets a half-started one.
  const turn = yield* Semaphore.make(1);

  const attempt = (job: JobRow) => {
    const { cancel, run } = job.kind === "upload" ? uploads : downloads;
    return job.state === "cancelling"
      ? Effect.andThen(
          cancel(job),
          Effect.sync(() => {
            store.remove(job.key);
          }),
        )
      : Effect.andThen(
          run(job),
          Effect.sync(() => {
            store.setState(job.key, "done");
          }),
        );
  };

  // One job until it is done, cancelled or needs a person. Waiting for the
  // network is not failing, so nothing here counts those attempts.
  const supervise = (key: number, account: UserId) =>
    Effect.gen(function* supervise() {
      let misses = 0;
      let refusals = 0;
      for (;;) {
        const job = store.job(key, account);
        if (job === undefined) {
          return;
        }
        const before = live.confirmedSoFar(key);
        const result = yield* Effect.result(attempt(job));
        if (Result.isSuccess(result)) {
          return;
        }
        const trouble = result.failure;
        if (Predicate.isTagged(trouble, "SessionEnded")) {
          return;
        }
        if (live.confirmedSoFar(key) > before) {
          misses = 0;
          refusals = 0;
        }
        if (Predicate.isTagged(trouble, "Blocked")) {
          const { file, problem } = trouble;
          if (!passing.has(problem)) {
            store.stop(key, problem, file);
            return;
          }
          live.show(key, JobState.cases.Stopped.make({ file, problem }));
          yield* Effect.sleep(LONGEST_WAIT);
          continue;
        }
        if (trouble.reason === "refused") {
          refusals += 1;
          if (refusals >= REFUSALS) {
            store.stop(key, "refused", null);
            return;
          }
        } else {
          live.show(key, JobState.cases.Waiting.make({ reason: trouble.reason }));
        }
        yield* Effect.sleep(
          trouble.reason === "rate"
            ? RATE_WAIT
            : Duration.min(Duration.seconds(2 ** misses), LONGEST_WAIT),
        );
        misses += 1;
      }
    }).pipe(
      // A state this app doesn't understand: keep the rows, stop, say so. Only
      // the kind of failure is logged, because messages carry paths. If even
      // the row can't be written, the engine ends and main restarts it.
      Effect.catchDefect((defect) =>
        Effect.andThen(
          Effect.logError(
            "a job stopped on a defect",
            Cause.prettyErrors(Cause.die(defect))[0]?.name,
          ),
          Effect.sync(() => {
            store.stop(key, "unknown", null);
          }),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          live.forget(key);
        }),
      ),
    );

  /** Starts or restarts a job from its rows, once its last run has let go. */
  const start = (key: number, account: UserId) =>
    Effect.andThen(
      FiberMap.remove(fibers, key),
      FiberMap.run(fibers, key, supervise(key, account)),
    );

  const startAll = (account: UserId) =>
    Effect.forEach(
      store.jobs(account).filter(({ state }) => state === "active" || state === "cancelling"),
      ({ key }) => start(key, account),
      { discard: true },
    );

  // Jobs belong to an account. When it leaves, its jobs stop where they stand,
  // and nobody else sees or continues them.
  yield* session.changes.pipe(
    Stream.map(Option.map(({ principal }) => principal.id)),
    Stream.changes,
    Stream.runForEach((account) =>
      turn.withPermit(
        Effect.gen(function* follow() {
          yield* FiberMap.clear(fibers);
          if (Option.isSome(account)) {
            yield* startAll(account.value);
          }
          live.changed();
        }),
      ),
    ),
    Effect.forkScoped,
  );

  yield* Effect.flatMap(session.principal, (principal) =>
    Effect.sync(() => {
      if (
        Option.isSome(principal) &&
        store.jobs(principal.value.id).some(({ state }) => state !== "done")
      ) {
        // The hours of a limit may have begun or ended.
        pace.changed();
        live.changed();
      }
    }),
  ).pipe(Effect.delay(LOOK_AGAIN), Effect.forever, Effect.forkScoped);

  const stateOf = (job: JobRow): JobState => {
    switch (job.state) {
      case "active": {
        return live.state(job.key);
      }
      case "cancelling": {
        return JobState.cases.Cancelling.make({});
      }
      case "done": {
        return JobState.cases.Done.make({});
      }
      case "paused": {
        return JobState.cases.Paused.make({});
      }
      case "stopped": {
        return JobState.cases.Stopped.make({
          file: job.problem_file,
          problem: job.problem ?? "unknown",
        });
      }
    }
  };

  /** Bytes that left and nobody confirmed yet. */
  const onTheirWay = (kind: Job["kind"], key: number) =>
    Math.min(live.onTheirWay(key), pace[kind].onTheirWay(key));

  const count = ({ job, totals }: ReturnType<typeof store.totals>[number]) => {
    const { key, kind, rank } = job;
    // What is copied crosses no connection, so nobody waits for it here.
    const unconfirmed = Math.max(totals.bytes - totals.confirmed - live.toCopy(key), 0);
    const files = totals.fileCount - totals.filesDone;
    const queued: Queued = {
      key,
      kind,
      left: Math.max(unconfirmed - onTheirWay(kind, key), 0),
      pieces: kind === "upload" ? Math.max(files, partCount(unconfirmed)) : files,
      rank,
    };
    return { job, queued, totals };
  };

  // Adding up jobs reads all their parts, so a report does it once.
  const added = (jobs: readonly JobRow[]) => store.totals(jobs).map(count);

  /** Jobs that are paused or stuck take nobody's turn. */
  const queueOf = (jobs: readonly ReturnType<typeof count>[]) =>
    jobs.flatMap(({ job, queued }) =>
      job.state === "active" && !JobState.guards.Stopped(live.state(job.key)) ? [queued] : [],
    );

  /** One direction as a report finds it. Each job is held against it, so it is worked out once. */
  const lineOf = (kind: Job["kind"], jobs: readonly Queued[], queue: readonly Queued[]) => {
    const lane = pace[kind];
    const here = queue.filter((job) => job.kind === kind);
    return {
      all: here.reduce((total, { left }) => total + left, 0),
      keys: new Set(here.map(({ key }) => key)),
      /** The few that have streams, and what is still to come of the parts on them. */
      moving: here.flatMap((job) => {
        const held = lane.held(job.key);
        const parts = Math.max(held * partSize(job.left) - onTheirWay(kind, job.key), 0);
        return held === 0 ? [] : [{ ...job, held, parts }];
      }),
      ranks: Map.groupBy(here, ({ rank }) => rank)
        .entries()
        .map(([rank, ranked]) => ({ capped: cappedSum(ranked.map(({ left }) => left)), rank }))
        .toArray(),
      streams: lane.streams(),
      untilFree: lane.untilFree(),
      waits: lane.waits(jobs.flatMap((job) => (job.kind === kind ? [job.key] : []))),
    };
  };

  /** The bytes that go through before a job is done: its own and those of others on the way. */
  const workFor = (job: Queued, line: ReturnType<typeof lineOf>, rank = job.rank) => {
    if (job.left === 0) {
      return 0;
    }
    const others = line.moving.filter(({ key }) => key !== job.key);
    const held = pace[job.kind].held(job.key);
    const streams = Math.max(held, 1);
    // With every piece on a stream it gets no more of them, however many others have.
    const isLast = job.pieces <= streams;
    // Side by side they move the same amount, until the smaller one is through.
    const most = job.left / (isLast ? streams : 1);
    let ahead = 0;
    let beside = 0;
    for (const { capped, rank: theirs } of line.ranks) {
      if (theirs > rank) {
        ahead += capped(Infinity);
      } else if (isLast || theirs === rank) {
        beside += capped(most);
      }
    }
    const isQueued = line.keys.has(job.key);
    if (isQueued && (isLast || job.rank === rank)) {
      beside -= most;
    }
    if (isLast) {
      for (const other of others) {
        if (other.rank <= rank) {
          beside += Math.min(other.left, most * other.held) - Math.min(other.left, most);
        }
      }
      beside = Math.min(beside, most * Math.max(line.streams - streams, 0));
    } else {
      // Going first doesn't stop the parts of others that are on their way.
      for (const other of others) {
        ahead += other.rank < rank ? Math.min(other.left, job.left, other.parts) : 0;
      }
    }
    const first = rank === job.rank ? (line.waits.get(job.key) ?? 0) : line.untilFree;
    return Math.min(
      Math.max(ahead, held > 0 ? 0 : first) + job.left + beside,
      line.all + (isQueued ? 0 : job.left),
    );
  };

  /** What gets a late job done sooner, of the things a person can do here. */
  const waysFor = (
    job: Queued,
    line: ReturnType<typeof lineOf>,
    work: number,
    arrival: number,
  ): readonly Way[] => {
    const helps = (sooner: number | null) => sooner === null || sooner < arrival - WORTHWHILE_MS;
    const ahead = workFor(job, line, Infinity);
    const first = pace.arrival(job.kind, ahead);
    const unlimited = pace.arrival(job.kind, work, false);
    return [
      ...(work > ahead && helps(first) ? [{ arrival: first, how: "first" } as const] : []),
      ...(pace.isLimited(job.kind) && helps(unlimited)
        ? [{ arrival: unlimited, how: "unlimited" } as const]
        : []),
    ];
  };

  const summary = (
    { job, queued, totals }: ReturnType<typeof count>,
    line: ReturnType<typeof lineOf>,
  ): Job => {
    const over = job.state === "done" || job.state === "cancelling";
    const work = over ? 0 : workFor(queued, line);
    const arrival = over ? null : pace.arrival(job.kind, work);
    const late = over ? job.late === 1 : isLate(job, arrival);
    const newlyLate = late && job.late === 0;
    if (late !== (job.late === 1)) {
      store.setLate(job.key, late);
    }
    return {
      ...totals,
      arrival,
      changes: job.changes,
      folder: job.folder === null ? null : nameOf(job.folder),
      key: job.key,
      kind: job.kind,
      late,
      neededBy: job.needed_by,
      newlyLate,
      people: job.sender === null ? job.people.map(({ name }) => name) : [job.sender],
      state: stateOf(job),
      title: job.title,
      version: job.version,
      ways:
        arrival !== null && job.needed_by !== null && arrival > job.needed_by
          ? waysFor(queued, line, work, arrival)
          : [],
    };
  };

  // Newest first. Everything unfinished shows; finished ones only lately.
  const status = Effect.gen(function* status() {
    const principal = yield* session.principal;
    const rows = Option.match(principal, { onNone: () => [], onSome: ({ id }) => store.jobs(id) });
    let done = 0;
    const listed = rows.filter((job) => job.state !== "done" || (done += 1) <= LISTED_DONE);
    const counted = added(listed);
    const queue = queueOf(counted);
    const asked = counted.map(({ queued }) => queued);
    const lines = {
      download: lineOf("download", asked, queue),
      upload: lineOf("upload", asked, queue),
    };
    // A delivery that is a job here has its own row already.
    const taken = new Set(
      listed.flatMap(({ delivery, kind }) => (kind === "download" ? [delivery] : [])),
    );
    const lands = (delivery: InboxDelivery) =>
      delivery.status === "ready" &&
      Option.isSome(principal) &&
      store.landing(principal.value.id, delivery) !== undefined;
    const waiting = Option.map((yield* inbox.latest).deliveries, (deliveries) =>
      deliveries.map((delivery) => ({
        bytes: delivery.totalBytes,
        expiresAt: delivery.expiresAt === null ? null : delivery.expiresAt.getTime(),
        fileCount: delivery.fileCount,
        filesSaved: delivery.filesSaved,
        id: delivery.id,
        ready: delivery.status === "ready",
        sender: delivery.senderName,
        // One that lands by itself has its job in a moment.
        taken: taken.has(delivery.id) || lands(delivery),
        title: delivery.title,
        version: delivery.version,
      })),
    );
    return {
      inbox: Option.getOrNull(waiting),
      jobs: counted.map((job) => summary(job, lines[job.job.kind])),
      pace: pace.settings(),
      signedIn: Option.isSome(principal),
    };
  });

  /** Runs with a job of whoever is signed in. Anyone else's reads as none. */
  const withJob = <A, E>(key: number, use: (job: JobRow) => Effect.Effect<A, E>) =>
    Effect.flatMap(session.principal, (principal) => {
      const job = Option.isSome(principal) ? store.job(key, principal.value.id) : undefined;
      return job === undefined ? Effect.void : use(job);
    });

  return {
    act: (key: number, action: JobAction) =>
      withJob(key, (job) =>
        Effect.gen(function* act() {
          if (action === "pause") {
            if (job.state === "active") {
              yield* FiberMap.remove(fibers, key);
              // The run may have ended first.
              if (store.job(key, job.account)?.state === "active") {
                store.setState(key, "paused");
              }
            }
          } else if (action === "first") {
            store.putFirst(key);
            pace.changed();
          } else if (action === "cancel") {
            yield* FiberMap.remove(fibers, key);
            // A finished delivery leaves this list; it stays with its people.
            if (store.job(key, job.account)?.state === "done") {
              store.remove(key);
            } else {
              store.cancel(key, "offered");
              yield* start(key, job.account);
            }
            // A whole object storage changed can't be replaced, only cancelled.
            // A download that arrived damaged can be fetched again.
          } else if (
            job.state !== "done" &&
            job.state !== "cancelling" &&
            (job.kind === "download" || job.problem !== "corrupt")
          ) {
            if (action === "retry") {
              store.restartGone(key);
            }
            store.setState(key, "active");
            yield* start(key, job.account);
          }
          live.changed();
        }).pipe(turn.withPermits(1)),
      ),
    link: (key: number) => withJob(key, (job) => Effect.succeed(job.link)),
    /** When an upload of this size would be done if it began now. */
    quote: Effect.fn("Jobs.quote")(function* quote(bytes: number, files: number) {
      const principal = yield* session.principal;
      const jobs = Option.match(principal, {
        onNone: () => [],
        onSome: ({ id }) => store.jobs(id),
      });
      const queue = queueOf(added(jobs.filter(({ state }) => state === "active")));
      const draft: Queued = {
        key: 0,
        kind: "upload",
        left: bytes,
        pieces: Math.max(files, partCount(bytes)),
        rank: 0,
      };
      return pace.arrival("upload", workFor(draft, lineOf("upload", [draft], queue)));
    }),
    /**
     * Ends an upload whose source changed on the way, so its item in the send
     * folder waits again and goes as a new delivery. One whose files all arrived
     * first stays: its people have it already.
     */
    recall: (key: number) =>
      withJob(key, (job) =>
        Effect.gen(function* recall() {
          yield* FiberMap.remove(fibers, key);
          if (store.totals([job]).some(({ totals }) => totals.filesDone < totals.fileCount)) {
            store.cancel(key, "waiting");
          }
          if (store.job(key, job.account)?.state !== "done") {
            yield* start(key, job.account);
          }
          live.changed();
        }).pipe(turn.withPermits(1)),
      ),
    setLimits: (change: LimitChange) =>
      Effect.sync(() => {
        pace.setLimits(change);
        live.changed();
      }),
    setNeededBy: (key: number, at: number | null) =>
      withJob(key, (job) =>
        Effect.sync(() => {
          if (job.kind === "upload") {
            store.setNeededBy(key, at);
            live.changed();
          }
        }),
      ),
    setOvernight: (on: boolean) =>
      Effect.sync(() => {
        pace.setOvernight(on);
        live.changed();
      }),
    /** Runs a job that was just stored. */
    start: (key: number) => withJob(key, (job) => turn.withPermit(start(key, job.account))),
    /** How everything stands, now and after each change. One reader: main. */
    status: Stream.concat(
      Stream.fromEffect(status),
      Stream.fromQueue(live.pulse).pipe(
        Stream.flatMap(() =>
          Stream.concat(
            Stream.fromEffect(status),
            Stream.fromEffectDrain(Effect.sleep(REPORT_GAP)),
          ),
        ),
      ),
    ),
    /**
     * Looks again now instead of at the next try. After a sleep every open
     * connection is suspect, so `fresh` restarts what is moving too.
     */
    wake: (fresh: boolean) =>
      Effect.flatMap(
        session.principal,
        Option.match({
          onNone: () => Effect.void,
          onSome: ({ id }) =>
            turn.withPermit(
              Effect.forEach(
                store
                  .jobs(id)
                  .filter(
                    ({ key, state }) =>
                      (state === "active" || state === "cancelling") &&
                      (fresh || JobState.isAnyOf(["Stopped", "Waiting"])(live.state(key))),
                  ),
                ({ key }) => start(key, id),
                { discard: true },
              ),
            ),
        }),
      ),
    /** Where a download landed, for the file manager. */
    where: (key: number) => withJob(key, downloads.where),
  };
});

/** Runs every job of the signed-in account and says how each one stands. */
export class Jobs extends Context.Service<Jobs, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Jobs",
) {
  static readonly layer = Layer.effect(Jobs, make);
}
