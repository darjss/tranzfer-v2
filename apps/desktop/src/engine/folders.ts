import { watch as watchFiles } from "node:fs";
import { readdir } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

import { checkFiles } from "@tranzfer/contracts";
import type { ConnectionId, DeliveryRefused, UserId } from "@tranzfer/contracts";
import { deliveryTitle } from "@tranzfer/upload-core";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { CannotUseFolder, FolderItemState, FolderState } from "../shared/folders";
import type { Folder, FolderAction, FolderChoice, FolderKind } from "../shared/folders";
import { CannotSend } from "../shared/transfers";
import { Inbox } from "./inbox";
import { JobStore } from "./job-store";
import type { FolderItemRow, FolderRow } from "./job-store";
import { Jobs } from "./jobs";
import { findFolder, mountOf, nameOf } from "./landing";
import { Live } from "./live";
import { Session } from "./session";
import { identify, inodeOf, isLeftOut, isMissing, printOf, stampOf, survey } from "./source";

/** Between two looks at something that may still be changing. */
const LOOK_MS = 5000;
/** Between two looks at a folder, or at something on its way. */
const IDLE_MS = 30_000;
/** Between two looks at something that was sent. */
const SENT_MS = 300_000;
// Something is whole once nothing in it moved for this long, and for three
// times the longest pause it made before. An export can rest for minutes.
const QUIET_MS = 30_000;
const LONGEST_QUIET_MS = 900_000;
const FINGERPRINTS = 4;
const LISTED = 100;

interface Seen {
  readonly at: number;
  /** The longest it was quiet before it changed after all. */
  readonly longest: number;
  readonly pulse: string;
  readonly quiet: number;
}

const isWithin = (inner: string, outer: string) => {
  const path = relative(outer, inner);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

/**
 * What lands in a send folder would go on to somebody else, and so would one
 * send folder inside another. The same folder may go to two people.
 */
const clashes = (kind: FolderKind, path: string, other: FolderRow) =>
  !(kind === other.kind && (kind === "land" || path === other.path)) &&
  (isWithin(path, other.path) || isWithin(other.path, path));

// An event only ends a wait early. Network disks send none, and others lose
// some, so nothing depends on one.
const nudged = (folder: string) =>
  Effect.callback<void>((resume) => {
    // The adapter edge: a folder that can't be watched is still looked at in time.
    try {
      const watcher = watchFiles(folder, { persistent: false }, () => {
        resume(Effect.void);
      });
      watcher.on("error", () => {
        watcher.close();
      });
      return Effect.sync(() => {
        watcher.close();
      });
    } catch {
      return Effect.void;
    }
  });

const make = Effect.gen(function* makeFolders() {
  const inbox = yield* Inbox;
  const jobs = yield* Jobs;
  const live = yield* Live;
  const session = yield* Session;
  const store = yield* JobStore;
  const fibers = yield* FiberMap.make<number>();
  // By item. Losing these means waiting for quiet again, never sending early.
  const seen = new Map<number, Seen>();
  const absentSince = new Map<number, number>();
  const states = new Map<number, FolderItemState>();
  const missing = new Set<number>();

  const show = (item: FolderItemRow, state: FolderItemState) => {
    states.set(item.key, state);
    live.changed();
  };

  const forget = ({ key }: FolderItemRow) => {
    seen.delete(key);
    absentSince.delete(key);
    states.delete(key);
  };

  /** Notes one look, `gap` after the last, and says whether it was quiet for long enough. */
  const isWhole = ({ key }: FolderItemRow, pulse: string, gap: number) => {
    const now = Date.now();
    const before = seen.get(key) ?? { at: now, longest: 0, pulse, quiet: 0 };
    // While the computer slept, nobody looked and the copy slept too.
    const passed = Math.min(Math.max(now - before.at, 0), 2 * gap);
    const quiet = before.quiet + passed;
    const same = before.pulse === pulse;
    const longest = same ? before.longest : Math.max(before.longest, quiet);
    seen.set(key, { at: now, longest, pulse, quiet: same ? quiet : 0 });
    return same && quiet >= Math.min(Math.max(3 * longest, QUIET_MS), LONGEST_QUIET_MS);
  };

  const look = (folder: FolderRow, item: FolderItemRow) =>
    Effect.tryPromise({
      catch: (error) => (isMissing(error) ? "changing" : "unreadable"),
      try: async () => await survey(folder.path, item.name),
    });

  const disconnect = (folder: FolderRow) =>
    Effect.sync(() => {
      store.setFolderState(folder.key, "disconnected");
      live.changed();
    });

  /** Sends an item once it is whole. Until its row and its job are stored, it only waits. */
  const settle = Effect.fn("Folders.settle")(
    function* settle(folder: FolderRow, item: FolderItemRow, present: ReadonlySet<string>) {
      const found = yield* look(folder, item);
      const moved = seen.get(item.key)?.pulse !== found.pulse;
      if (!isWhole(item, found.pulse, LOOK_MS)) {
        // What it was refused for holds until something in it changes.
        if (moved) {
          show(item, FolderItemState.cases.Settling.make({}));
        }
        return;
      }
      if (found.files.length === 0) {
        return yield* new CannotSend({ reason: "empty" });
      }
      if (item.stamp === found.stamp) {
        store.setItemState(item.key, "sent");
        return;
      }
      const checked: Effect.Effect<void, DeliveryRefused> = checkFiles(found.files);
      yield* Effect.mapError(checked, ({ reason }) => new CannotSend({ reason }));
      const people = yield* inbox.askPeople;
      if (!people.some(({ id }) => id === folder.connection)) {
        yield* disconnect(folder);
        return;
      }
      const files = yield* Effect.forEach(found.files, identify, { concurrency: FINGERPRINTS });
      // Opening a file asks a network disk again, which may have told an old
      // story until now.
      const { pulse } = yield* look(folder, item);
      if (pulse !== found.pulse || stampOf(files) !== found.stamp) {
        isWhole(item, pulse, LOOK_MS);
        return;
      }
      // Something that was sent and has another name now isn't new.
      const print = printOf(files);
      const renamed = store
        .items(folder.key)
        .find(
          ({ name, state, ...was }) =>
            was.print === print &&
            was.stamp === found.stamp &&
            (state === "gone" || state === "sent") &&
            !present.has(name),
        );
      if (renamed !== undefined) {
        const job = renamed.job === null ? undefined : store.job(renamed.job, folder.account);
        if (job === undefined || job.state === "done") {
          store.renameItem(renamed, item);
          live.changed();
        } else {
          // It reads from the old name. This one is sent once that delivery ended.
          yield* jobs.recall(job.key);
        }
        return;
      }
      yield* Effect.suspend(() => {
        const sent = { print, stamp: found.stamp };
        const job = store.sendItem(folder, item, sent, deliveryTitle(files), files);
        return job === undefined ? Effect.void : jobs.start(job);
      }).pipe(Effect.uninterruptible);
    },
    (settling, _folder, item) => {
      // Asked again after another quiet while.
      const hold = (state: FolderItemState) =>
        Effect.sync(() => {
          const now = seen.get(item.key);
          if (now !== undefined) {
            seen.set(item.key, { ...now, quiet: 0 });
          }
          show(item, state);
        });
      return settling.pipe(
        Effect.catchTags({
          CannotSend: ({ reason }) => hold(FolderItemState.cases.Refused.make({ reason })),
          SessionEnded: () => Effect.void,
          Stalled: () => hold(FolderItemState.cases.Offline.make({})),
        }),
        Effect.catch((trouble) =>
          hold(
            trouble === "unreadable"
              ? FolderItemState.cases.Refused.make({ reason: trouble })
              : FolderItemState.cases.Settling.make({}),
          ),
        ),
      );
    },
  );

  /** Something that was sent is still what was sent, or its delivery ends or a person hears of it. */
  const follow = Effect.fn("Folders.follow")(
    function* follow(folder: FolderRow, item: FolderItemRow) {
      const job = item.job === null ? undefined : store.job(item.job, folder.account);
      if (job?.problem === "changed") {
        yield* jobs.recall(job.key);
        return;
      }
      const over = job === undefined || job.state === "done";
      const gap = over ? SENT_MS : IDLE_MS;
      if ((!over && job.state !== "active") || Date.now() - (seen.get(item.key)?.at ?? 0) < gap) {
        return;
      }
      const found = yield* look(folder, item);
      isWhole(item, found.pulse, gap);
      if (found.stamp === item.stamp) {
        return;
      }
      if (over) {
        // Someone edited it. How long it rested before says nothing about that.
        forget(item);
        store.setItemState(item.key, "offered");
        live.changed();
      } else {
        yield* jobs.recall(job.key);
      }
    },
    Effect.catch(() => Effect.void),
  );

  /** An item that left the folder. Nothing is cancelled or deleted for it. */
  const leave = (folder: FolderRow, item: FolderItemRow) => {
    const now = Date.now();
    const since = absentSince.get(item.key) ?? now;
    absentSince.set(item.key, since);
    const job = item.job === null ? undefined : store.job(item.job, folder.account);
    // Its delivery says the files are missing, and continues when they are back.
    const unfinished = job !== undefined && job.state !== "done";
    if (item.state === "gone" || unfinished || now - since < QUIET_MS) {
      return;
    }
    forget(item);
    if (item.stamp === null) {
      store.removeItem(item.key);
    } else {
      store.setItemState(item.key, "gone");
    }
    live.changed();
  };

  const pass = Effect.fn("Folders.pass")(function* pass(
    folder: FolderRow,
    names: readonly string[],
  ) {
    const present = new Set(names);
    const items = store.items(folder.key);
    const known = new Set(items.map(({ name }) => name));
    const undecided = items.filter(
      ({ name, state }) => !present.has(name) && (state === "left" || state === "offered"),
    );
    for (const name of names) {
      if (!known.has(name)) {
        const inode = yield* Effect.promise(async () => await inodeOf(folder.path, name));
        const renamed = undecided.find((item) => inode !== null && item.inode === inode);
        if (renamed === undefined) {
          store.noticeItem(folder.key, name, inode);
        } else {
          store.offerAs(renamed.key, name);
        }
        live.changed();
      }
    }
    for (const item of store.items(folder.key).filter(({ name }) => !present.has(name))) {
      leave(folder, item);
    }
    for (const item of store.items(folder.key).filter(({ name }) => present.has(name))) {
      absentSince.delete(item.key);
      if (item.state === "gone") {
        store.setItemState(item.key, "waiting");
      } else if (item.state === "waiting") {
        yield* settle(folder, item, present);
      } else if (item.state === "sent") {
        yield* follow(folder, item);
      }
    }
  });

  /** One folder for as long as it is active. A folder that isn't there is a pause, never an empty one. */
  const watch = (key: number, account: UserId) =>
    Effect.gen(function* watch() {
      for (;;) {
        const folder = store.folder(key, account);
        if (folder === undefined || folder.state !== "active") {
          return;
        }
        const names = yield* Effect.option(
          Effect.tryPromise({
            catch: () => "missing" as const,
            try: async () => {
              const listed = await readdir(folder.path);
              // After the listing: a disk that left before it left an empty folder.
              await findFolder(folder.path, folder.mount);
              return listed.filter((name) => !isLeftOut(name));
            },
          }),
        );
        if (Option.isNone(names) !== missing.has(key)) {
          if (Option.isNone(names)) {
            missing.add(key);
          } else {
            missing.delete(key);
          }
          live.changed();
        }
        if (folder.kind === "send") {
          if (Option.isSome(names)) {
            yield* pass(folder, names.value);
          } else {
            store.items(key).forEach(forget);
          }
        }
        if (store.openItems(key).some(({ state }) => state === "waiting")) {
          yield* Effect.sleep(LOOK_MS);
        } else {
          yield* Effect.sleep("1 second");
          yield* Effect.raceFirst(Effect.sleep(IDLE_MS), nudged(folder.path));
        }
      }
    }).pipe(
      // As for a job: only the kind of failure is logged. The rows still hold.
      Effect.catchDefect((defect) =>
        Effect.andThen(
          Effect.logError(
            "a folder stopped on a defect",
            Cause.prettyErrors(Cause.die(defect))[0]?.name,
          ),
          Effect.sleep(IDLE_MS),
        ),
      ),
      Effect.repeat({
        while: () => store.folder(key, account)?.state === "active",
      }),
    );

  const start = (key: number, account: UserId) => FiberMap.run(fibers, key, watch(key, account));
  const startAll = (account: UserId) =>
    Effect.forEach(
      store.folders(account).filter(({ state }) => state === "active"),
      ({ key }) => start(key, account),
      { discard: true },
    );

  // Folders belong to an account, like jobs.
  yield* session.changes.pipe(
    Stream.map(Option.map(({ principal }) => principal.id)),
    Stream.changes,
    Stream.runForEach((account) =>
      Effect.gen(function* change() {
        yield* FiberMap.clear(fibers);
        if (Option.isSome(account)) {
          yield* startAll(account.value);
        }
      }),
    ),
    Effect.forkScoped,
  );

  // Each poll says who is still connected and what came for a landing folder.
  yield* inbox.changes.pipe(
    Stream.runForEach(({ deliveries, people }) =>
      Effect.gen(function* arrive() {
        const principal = yield* session.principal;
        if (Option.isNone(principal)) {
          return;
        }
        const { id: account } = principal.value;
        const lostIn = (connected: Option.Option<readonly { readonly id: ConnectionId }[]>) =>
          Option.match(connected, {
            onNone: () => [],
            onSome: (list) =>
              store
                .folders(account)
                .filter(
                  ({ connection, state }) =>
                    state === "active" && !list.some(({ id }) => id === connection),
                ),
          });
        // Asked again, because the poll may be older than the folder.
        if (lostIn(people).length > 0) {
          yield* Effect.forEach(lostIn(yield* Effect.option(inbox.askPeople)), disconnect, {
            discard: true,
          });
        }
        for (const delivery of Option.getOrElse(deliveries, () => [])) {
          const folder = delivery.status === "ready" ? store.landing(account, delivery) : undefined;
          const job = folder === undefined ? undefined : store.land(folder, delivery);
          if (job !== undefined) {
            yield* jobs.start(job);
          }
        }
      }),
    ),
    Effect.forkScoped,
  );

  const stateOf = ({ key, state }: FolderRow): FolderState => {
    switch (state) {
      case "active":
        return missing.has(key)
          ? FolderState.cases.Missing.make({})
          : FolderState.cases.Watching.make({});
      case "disconnected":
        return FolderState.cases.Disconnected.make({});
      case "paused":
        return FolderState.cases.Paused.make({});
    }
  };

  const summary = (folder: FolderRow): Folder => {
    const open = store.openItems(folder.key);
    return {
      connection: folder.connection,
      items: open.slice(0, LISTED).map(({ key, name, stamp, state }) => ({
        key,
        name,
        state:
          state === "waiting"
            ? (states.get(key) ?? FolderItemState.cases.Settling.make({}))
            : stamp === null
              ? FolderItemState.cases.Offered.make({})
              : FolderItemState.cases.Changed.make({}),
      })),
      key: folder.key,
      kind: folder.kind,
      more: Math.max(open.length - LISTED, 0),
      name: nameOf(folder.path),
      person: folder.person,
      sent: store.sentCount(folder.key),
      state: stateOf(folder),
    };
  };

  /**
   * Whether something goes on by itself: a job, or an item of a send folder that
   * will be one. What waits for a person or for a disk doesn't.
   */
  const isBusy = (account: UserId) =>
    store.jobs(account).some(({ state }) => state === "active" || state === "cancelling") ||
    store
      .folders(account)
      .filter(({ key, kind, state }) => kind === "send" && state === "active" && !missing.has(key))
      .flatMap(({ key }) => store.items(key))
      .some(({ job, key, state }) => {
        if (state === "waiting") {
          const shown = states.get(key);
          return shown === undefined || !FolderItemState.guards.Refused(shown);
        }
        // It changed on the way, and is sent again once it is still.
        return state === "sent" && job !== null && store.job(job, account)?.problem === "changed";
      });

  /** Runs with a folder of whoever is signed in. Anyone else's reads as none. */
  const withFolder = <A, E>(key: number, use: (folder: FolderRow) => Effect.Effect<A, E>) =>
    Effect.flatMap(session.principal, (principal) => {
      const folder = Option.isSome(principal) ? store.folder(key, principal.value.id) : undefined;
      return folder === undefined ? Effect.void : Effect.asVoid(use(folder));
    });

  return {
    act: (key: number, action: FolderAction) =>
      withFolder(key, ({ account, state }) =>
        Effect.gen(function* act() {
          if (action === "resume") {
            store.setFolderState(key, "active");
            yield* start(key, account);
            // What came for it in the meantime, and whether they are connected.
            yield* inbox.look;
          } else {
            yield* FiberMap.remove(fibers, key);
            if (action === "remove") {
              store.items(key).forEach(forget);
              store.removeFolder(key);
            } else if (state === "active") {
              store.setFolderState(key, "paused");
            }
          }
          live.changed();
        }),
      ),
    /** Stores a rule for a folder a person picked, once Tranzfer says the two are connected. */
    add: Effect.fn("Folders.add")(function* add(
      kind: FolderKind,
      picked: string,
      connection: ConnectionId,
    ) {
      const refused = (reason: CannotUseFolder["reason"]) => new CannotUseFolder({ reason });
      const principal = yield* session.principal;
      if (Option.isNone(principal)) {
        return yield* refused("offline");
      }
      const { id: account } = principal.value;
      const place = yield* Effect.tryPromise({
        catch: () => refused("unreadable"),
        try: async () => {
          const path = await findFolder(picked, null);
          const names = (await readdir(path)).filter((name) => !isLeftOut(name));
          const items = await Promise.all(
            names.map(async (name) => ({ inode: await inodeOf(path, name), name })),
          );
          return { items, mount: await mountOf(path), path };
        },
      });
      // Another disk in the same place would be taken for this one, and sent.
      if (place.mount === place.path) {
        return yield* refused("disk");
      }
      if (store.everyFolder().some((other) => clashes(kind, place.path, other))) {
        return yield* refused("overlap");
      }
      const [people, deliveries] = yield* Effect.all([
        inbox.askPeople,
        session.ask((api) => api.ListInbox()),
      ]).pipe(Effect.mapError(() => refused("offline")));
      const person = people.find(({ id }) => id === connection);
      if (person === undefined) {
        return yield* refused("disconnected");
      }
      if (kind === "send") {
        store.addSendFolder(account, place, person, place.items);
      } else {
        const times = deliveries.map(({ createdAt }) => createdAt.getTime());
        store.setLandFolder(account, place, person, Math.max(0, ...times));
      }
      yield* startAll(account);
      live.changed();
    }),
    /** What a person decided about these items. */
    choose: (key: number, items: readonly number[], choice: FolderChoice) =>
      withFolder(key, ({ account, state }) =>
        Effect.gen(function* choose() {
          for (const open of store.openItems(key)) {
            if (open.state === "offered" && items.includes(open.key)) {
              store.setItemState(open.key, choice === "send" ? "waiting" : "left");
            }
          }
          if (state === "active") {
            yield* start(key, account);
          }
          live.changed();
        }),
      ),
    /** What `Jobs.status` says, and how the folders stand beside it. */
    status: Stream.mapEffect(jobs.status, (status) =>
      Effect.gen(function* withFolders() {
        const principal = yield* session.principal;
        const { people } = yield* inbox.latest;
        // An overnight run is over when nothing is left that goes on by itself.
        const over =
          status.pace.overnight && Option.isSome(principal) && !isBusy(principal.value.id);
        if (over) {
          yield* jobs.setOvernight(false);
        }
        return {
          ...status,
          folders: Option.match(principal, {
            onNone: () => [],
            onSome: ({ id }) => store.folders(id).map(summary),
          }),
          pace: over ? { ...status.pace, overnight: false } : status.pace,
          people: Option.getOrNull(people),
        };
      }),
    ),
  };
});

/** Sends what is put in a person's send folders, and saves what comes for their landing folders. */
export class Folders extends Context.Service<Folders, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Folders",
) {
  static readonly layer = Layer.effect(Folders, make);
}
