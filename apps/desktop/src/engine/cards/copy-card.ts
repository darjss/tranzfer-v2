import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { CardProgress, CardResult, DriveCount, Problem } from "../../shared/cards";
import {
  describeVolume,
  disk,
  DiskError,
  isThere,
  land,
  freshLane,
  openForReading,
  openNew,
  readThrough,
  sync,
  syncFile,
  syncFolder,
  writeFully,
  writeNew,
} from "./disk";
import type { Lane } from "./disk";
import {
  changesBetween,
  fingerprintOf,
  isSameStamp,
  list,
  stampOf,
  systemFolderOf,
} from "./listing";
import type { ListedFile, Listing } from "./listing";
import { keepManifest } from "./manifest";
import type { HashedFile } from "./manifest";
import { judge } from "./verdict";

// Copies a camera card and checks the copies, so the card can be formatted.
//
// The card is only ever opened for reading. It is read once to write every
// copy, and then a second time, while each copy is read back from its drive. A
// file counts when that second read, the copy and the first read all agree. The
// second read is there because a reader or cable that garbled the first would
// otherwise give copies that match each other and not the card. What no check
// here can find is a card or reader that gives the same wrong bytes twice.
//
// Starting again after a crash trusts nothing it finds: a file already in the
// copy is only spared the writing, never the checking.

/** Our own folder on each destination, next to the copy: half-written files, and which copy is whose. */
const WORK = ".tranzfer-cards";
const NAME_FILE = "folder";

// What a copy's own file system says about one file. Anything else is about the
// drive, and stops that copy.
const ABOUT_THE_FILE = new Map<string, Problem["what"]>([
  ["EEXIST", "taken"],
  ["EFBIG", "tooBig"],
  ["EILSEQ", "nameRefused"],
  ["EINVAL", "nameRefused"],
  ["ENAMETOOLONG", "nameRefused"],
]);
const ABOUT_THE_DRIVE = new Map<string, Problem["what"]>([
  ["EACCES", "readOnly"],
  ["EDQUOT", "noRoom"],
  ["ENOSPC", "noRoom"],
  ["EPERM", "readOnly"],
  ["EROFS", "readOnly"],
]);

/** What went wrong, by path. The first trouble with a path is the cause of any later one. */
type Problems = Map<string | null, Problem["what"]>;

const blame = (problems: Problems, path: string | null, what: Problem["what"]) => {
  if (!problems.has(path)) {
    problems.set(path, what);
  }
};

/** How many names of one kind of trouble leave the engine. A failing drive has thousands. */
const NAMED = 20;

const listProblems = (problems: Problems): Problem[] =>
  Array.from(
    Map.groupBy(problems, ([, what]) => what),
    ([what, all]) => ({
      count: all.length,
      paths: all.flatMap(([path]) => (path === null ? [] : [path])).slice(0, NAMED),
      what,
    }),
  );

// What the OS does to its own folders on the card. Anything else in there, such
// as two reads that differ, says something about the card or its reader.
const SYSTEM_DID_IT = new Set<Problem["what"]>(["appeared", "changed", "unreadable", "vanished"]);

interface Copy {
  readonly destination: string;
  readonly disks: readonly string[];
  folder: string | null;
  /** What was already there when this run began. */
  held: ReadonlyMap<string, number>;
  isStopped: boolean;
  readonly lane: Lane;
  largestFile: number;
  readonly matching: Set<string>;
  readonly problems: Problems;
  readDirectly: boolean;
  volume: bigint;
  work: string;
}

const stop = (copy: Copy, what: Problem["what"]) => {
  copy.isStopped = true;
  blame(copy.problems, null, what);
};

// One copy's trouble is written down on that copy, and the others go on.
const onCopy = <A, R>(copy: Copy, path: string | null, run: Effect.Effect<A, DiskError, R>) =>
  Effect.map(Effect.result(run), (result) => {
    if (Result.isFailure(result)) {
      const { code } = result.failure;
      const what = ABOUT_THE_FILE.get(code);
      if (path !== null && what !== undefined) {
        blame(copy.problems, path, what);
      } else {
        stop(copy, ABOUT_THE_DRIVE.get(code) ?? "stopped");
      }
    }
    return result;
  });

const going = (copies: readonly Copy[]) => copies.filter((copy) => !copy.isStopped);

const each = <A, B, E, R>(items: readonly A[], run: (item: A) => Effect.Effect<B, E, R>) =>
  Effect.forEach(items, run, { concurrency: "unbounded" });

const volumeOf = (path: string) =>
  Effect.map(
    disk(async () => await stat(path, { bigint: true })),
    ({ dev }) => dev,
  );

// A drive that was pulled out leaves its mount point behind, as a plain folder
// on the system disk.
const checkVolume = Effect.fnUntraced(function* checkVolume(copy: Copy, handle: FileHandle) {
  const { dev } = yield* disk(async () => await handle.stat({ bigint: true }));
  if (dev !== copy.volume) {
    return yield* new DiskError({ code: "ENODEV" });
  }
});

/** The folder an earlier run made for this very card, or a new one no other card or person has. */
const claimFolder = Effect.fnUntraced(function* claimFolder(
  destination: string,
  work: string,
  name: string,
) {
  const nameFile = join(work, NAME_FILE);
  if (yield* isThere(nameFile)) {
    const earlier = yield* disk(async () => await readFile(nameFile, "utf-8"));
    if (earlier !== "" && (yield* isThere(join(destination, earlier)))) {
      return earlier;
    }
    yield* disk(async () => {
      await rm(nameFile);
    });
  }
  for (let copy = 1; ; copy += 1) {
    const candidate = copy === 1 ? name : `${name} (${copy})`;
    const folder = join(destination, candidate);
    const isOurs = yield* disk(async () => {
      await mkdir(folder);
    }).pipe(
      Effect.as(true),
      Effect.catchIf(
        ({ code }) => code === "EEXIST",
        // An empty one is what a run that died right here leaves behind.
        () =>
          disk(async () => (await readdir(folder)).length === 0).pipe(
            Effect.catchIf(
              ({ code }) => code === "ENOTDIR",
              () => Effect.succeed(false),
            ),
          ),
      ),
    );
    if (isOurs) {
      yield* writeNew(join(work, "folder.new"), candidate);
      yield* disk(async () => {
        await rename(join(work, "folder.new"), nameFile);
      });
      yield* syncFile(nameFile);
      yield* Effect.forEach([work, dirname(work), destination], syncFolder);
      return candidate;
    }
  }
});

const prepare = Effect.fn("Cards.prepare")(function* prepare(
  copy: Copy,
  card: Listing,
  name: string,
) {
  const parent = join(copy.destination, WORK);
  const work = join(parent, fingerprintOf(card));
  yield* disk(async () => {
    await mkdir(work, { recursive: true });
  });
  // Everything but the name is a leftover of a run that died.
  for (const left of yield* disk(async () => await readdir(work))) {
    if (left !== NAME_FILE) {
      yield* disk(async () => {
        await rm(join(work, left), { recursive: true });
      });
    }
  }
  const folder = join(copy.destination, yield* claimFolder(copy.destination, work, name));
  const found = yield* list(folder);
  copy.folder = folder;
  copy.held = new Map(found.files.map(({ path, size }) => [path, size]));
  copy.work = work;

  const { block, free, largestFile, readsDirectly } = yield* describeVolume(folder);
  copy.largestFile = largestFile;
  copy.readDirectly = readsDirectly;
  let needed = card.folders.length * block;
  for (const { path, size } of card.files) {
    if (!copy.held.has(path) && size <= largestFile) {
      needed += Math.ceil(size / block) * block;
    }
  }
  if (needed > free) {
    return yield* new DiskError({ code: "ENOSPC" });
  }
});

const makeFolders = Effect.fnUntraced(function* makeFolders(
  copy: Copy,
  folders: Listing["folders"],
) {
  for (const path of folders) {
    const target = join(copy.folder ?? "", path);
    const above = copy.problems.get(dirname(path));
    if (above !== undefined) {
      blame(copy.problems, path, above);
    } else if (!copy.isStopped) {
      yield* disk(async () => {
        await mkdir(target);
      }).pipe(
        Effect.catchIf(
          ({ code }) => code === "EEXIST",
          (error) =>
            Effect.flatMap(
              disk(async () => await lstat(target)),
              (stats) => (stats.isDirectory() ? Effect.void : Effect.fail(error)),
            ),
        ),
        (run) => onCopy(copy, path, run),
      );
    }
  }
});

/** Reads one file off the card into every copy that lacks it, and gives the hash of what it read. */
const copyFile = Effect.fnUntraced(function* copyFile(
  root: string,
  file: ListedFile,
  copies: readonly Copy[],
  lane: Lane,
  tell: (at: number) => void,
) {
  const source = yield* openForReading(join(root, file.path));
  const isUntouched = Effect.map(
    disk(async () => await source.handle.stat({ bigint: true })),
    (stats) => isSameStamp(file, stampOf(stats)),
  );
  if (!(yield* isUntouched)) {
    return;
  }
  const parts = (yield* each(copies, (copy) => {
    const temp = join(copy.work, `${crypto.randomUUID()}.part`);
    return Effect.gen(function* openPart() {
      yield* Effect.addFinalizer(() =>
        Effect.ignore(
          disk(async () => {
            await rm(temp, { force: true });
          }),
          { log: true },
        ),
      );
      const handle = yield* openNew(temp);
      yield* checkVolume(copy, handle);
      return { copy, handle, temp };
    }).pipe((run) => onCopy(copy, file.path, run));
  })).flatMap((part) => (Result.isSuccess(part) ? [part.success] : []));

  let writing = parts;
  const first = yield* readThrough(source.handle, file.size, lane, (bytes, at) =>
    Effect.gen(function* writeAll() {
      tell(at);
      const written = yield* each(writing, (part) =>
        onCopy(part.copy, file.path, writeFully(part.handle, bytes, at)),
      );
      writing = writing.filter((_, index) => {
        const result = written[index];
        return result !== undefined && Result.isSuccess(result);
      });
    }),
  );
  if (!(yield* isUntouched)) {
    return;
  }
  yield* each(writing, ({ copy, handle, temp }) =>
    Effect.gen(function* finish() {
      const seconds = Number(file.modifiedNs / 1000n) / 1_000_000;
      // Some network disks refuse this. The bytes matter more than the time.
      yield* Effect.ignore(
        disk(async () => {
          await handle.utimes(seconds, seconds);
        }),
        { log: true },
      );
      yield* sync(handle);
      yield* disk(async () => {
        await handle.close();
      });
      yield* land(temp, join(copy.folder ?? "", file.path));
    }).pipe((run) => onCopy(copy, file.path, run)),
  );
  return first;
}, Effect.scoped);

/** Reads a file once more and gives its hash. Undefined when it isn't the file we listed. */
const hashAgain = Effect.fnUntraced(function* hashAgain(
  path: string,
  lane: Lane,
  isRight: (handle: FileHandle) => Effect.Effect<boolean, DiskError>,
  size: number,
  tell: (at: number) => void,
) {
  const { direct, handle } = yield* openForReading(path);
  if (!(yield* isRight(handle))) {
    return { direct, xxh64: undefined };
  }
  return {
    direct,
    xxh64: yield* readThrough(handle, size, lane, (_bytes, at) =>
      Effect.sync(() => {
        tell(at);
      }),
    ),
  };
}, Effect.scoped);

/**
 * Copies everything on a card into each destination and says whether the card
 * can be formatted. It never fails: whatever goes wrong is in the answer.
 *
 * `disksOf` names the physical disks a path is on, empty when it can't tell.
 * `tell` hears how far it is.
 */
export const copyCard = Effect.fn("Cards.copyCard")(function* copyCard(input: {
  readonly card: string;
  readonly destinations: readonly string[];
  readonly disksOf: (path: string) => Effect.Effect<readonly string[]>;
  readonly drivesWanted: DriveCount;
  readonly tell: (progress: CardProgress) => void;
}) {
  input.tell({ bytes: 0, done: 0, step: "looking" });
  const problems: Problems = new Map();
  const lane = yield* freshLane;
  const copies = yield* Effect.forEach(input.destinations, (destination) =>
    Effect.map(Effect.all([freshLane, input.disksOf(destination)]), ([own, disks]): Copy => ({
      destination,
      disks,
      folder: null,
      held: new Map(),
      isStopped: false,
      lane: own,
      largestFile: 0,
      matching: new Set(),
      problems: new Map(),
      readDirectly: false,
      volume: -1n,
      work: "",
    })),
  );

  const card = yield* Effect.result(
    Effect.gen(function* findCard() {
      const root = yield* disk(async () => await realpath(input.card));
      return { root, volume: yield* volumeOf(root), ...(yield* describeVolume(root)) };
    }),
  );
  // A path that isn't there lists as unreadable, which is never safe.
  const root = Result.isSuccess(card) ? card.success.root : input.card;
  const listing = yield* list(root);
  let cardReadDirectly = Result.isSuccess(card) && card.success.readsDirectly;
  const cardDisks = yield* input.disksOf(root);

  const seen = new Set<string>();
  yield* Effect.forEach(copies, (copy) =>
    Effect.gen(function* start() {
      // Never made here: a missing destination is a drive that is out.
      const { dev, ino } = yield* disk(async () => await stat(copy.destination, { bigint: true }));
      copy.volume = dev;
      const key = `${dev}:${ino}`;
      if (Result.isSuccess(card) && dev === card.success.volume) {
        // Writing here could be writing to the card.
        stop(copy, "onCard");
      } else if (seen.has(key)) {
        stop(copy, "sameFolder");
      } else if (listing.files.length > 0) {
        seen.add(key);
        yield* prepare(copy, listing, basename(root) || "Card");
      }
    }).pipe((run) => onCopy(copy, null, run)),
  );

  yield* each(going(copies), (copy) => makeFolders(copy, listing.folders));
  yield* each(going(copies), (copy) =>
    onCopy(
      copy,
      null,
      Effect.forEach(
        [".", ...listing.folders.filter((path) => !copy.problems.has(path)), ".."],
        (path) => syncFolder(join(copy.folder ?? "", path)),
      ),
    ),
  );

  const bytes = listing.files.reduce((total, { size }) => total + size, 0);
  const firstReads = new Map<string, string>();
  let done = 0;
  for (const file of listing.files) {
    const from = done;
    done += file.size;
    const tell = (at: number) => {
      input.tell({ bytes, done: from + at, step: "copying" });
    };
    tell(0);
    const lacking: Copy[] = [];
    for (const copy of going(copies)) {
      const held = copy.held.get(file.path);
      // A folder this drive wouldn't make takes what is in it along.
      const above = copy.problems.get(dirname(file.path));
      if (above !== undefined) {
        blame(copy.problems, file.path, above);
      } else if (held !== undefined && held !== file.size) {
        blame(copy.problems, file.path, "taken");
      } else if (held === undefined && file.size > copy.largestFile) {
        blame(copy.problems, file.path, "tooBig");
      } else if (held === undefined) {
        lacking.push(copy);
      } else {
        // The run that wrote it may have died before the drive had its name.
        yield* onCopy(copy, file.path, syncFile(join(copy.folder ?? "", file.path)));
      }
    }
    if (lacking.length > 0) {
      const first = yield* Effect.result(copyFile(root, file, lacking, lane, tell));
      if (Result.isFailure(first)) {
        blame(problems, file.path, "unreadable");
      } else if (first.success === undefined) {
        blame(problems, file.path, "changed");
      } else {
        firstReads.set(file.path, first.success);
      }
    }
  }

  const hashed: HashedFile[] = [];
  done = 0;
  for (const file of listing.files) {
    const from = done;
    done += file.size;
    const tell = (at: number) => {
      input.tell({ bytes, done: from + at, step: "checking" });
    };
    tell(0);
    const [again, ...readBacks] = yield* Effect.all(
      [
        hashAgain(
          join(root, file.path),
          lane,
          (handle) =>
            Effect.map(
              disk(async () => await handle.stat({ bigint: true })),
              (stats) => isSameStamp(file, stampOf(stats)),
            ),
          file.size,
          tell,
        ).pipe(Effect.result),
        ...going(copies).map((copy) =>
          hashAgain(
            join(copy.folder ?? "", file.path),
            copy.lane,
            (handle) =>
              Effect.andThen(
                checkVolume(copy, handle),
                Effect.map(
                  disk(async () => await handle.stat()),
                  ({ size }) => size === file.size,
                ),
              ),
            file.size,
            () => undefined,
          ).pipe(
            Effect.result,
            Effect.map((result) => ({ copy, result })),
          ),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const xxh64 = Result.isSuccess(again) ? again.success.xxh64 : undefined;
    const first = firstReads.get(file.path);
    if (Result.isFailure(again)) {
      blame(problems, file.path, "unreadable");
    } else {
      cardReadDirectly &&= again.success.direct;
    }
    if (Result.isSuccess(again) && xxh64 === undefined) {
      blame(problems, file.path, "changed");
    }
    if (xxh64 !== undefined) {
      hashed.push({ ...file, xxh64 });
      if (first !== undefined && first !== xxh64) {
        blame(problems, file.path, "readDifferently");
      }
    }
    for (const { copy, result } of readBacks) {
      if (Result.isFailure(result)) {
        const what = result.failure.code === "ENOENT" ? "missing" : "unreadable";
        blame(copy.problems, file.path, what);
      } else {
        copy.readDirectly &&= result.success.direct;
        if (xxh64 !== undefined && result.success.xxh64 === xxh64) {
          copy.matching.add(file.path);
        } else if (xxh64 !== undefined) {
          blame(copy.problems, file.path, "differs");
        }
      }
    }
  }

  input.tell({ bytes, done: bytes, step: "finishing" });
  // Opening a file finds it under other spellings too. Only the drive's own
  // list shows that every name is there as the card has it.
  yield* each(going(copies), (copy) =>
    Effect.gen(function* checkNames() {
      const found = yield* list(copy.folder ?? "");
      const names = new Set([...found.files.map(({ path }) => path), ...found.folders]);
      for (const path of [...listing.files.map((file) => file.path), ...listing.folders]) {
        if (!names.has(path)) {
          blame(copy.problems, path, "missing");
        }
      }
    }),
  );
  const after = yield* list(root);
  for (const { path, what } of [...listing.problems, ...changesBetween(listing, after)]) {
    blame(problems, path, what);
  }

  // The OS may lock or change its own folders, and that is no reason to keep a
  // card. What that left uncopied is named instead.
  const folders = new Set([...listing.folders, ...after.folders]);
  const isSystems = (path: string | null): path is string =>
    path !== null && folders.has(systemFolderOf(path) ?? "");
  const aside = new Set<string | null>();
  for (const [path, what] of problems) {
    if (isSystems(path) && SYSTEM_DID_IT.has(what)) {
      aside.add(path);
      problems.delete(path);
    }
  }
  for (const copy of copies) {
    for (const [path, what] of copy.problems) {
      // An earlier run copied it, and the OS changed it on the card since.
      if (isSystems(path) && copy.held.has(path) && (what === "taken" || what === "differs")) {
        aside.add(path);
      }
      // Never written, because the card didn't give it.
      if (what === "missing" && problems.has(path)) {
        copy.problems.delete(path);
      }
    }
  }
  for (const path of aside) {
    for (const copy of copies) {
      copy.problems.delete(path);
    }
  }
  const wanted = listing.files.flatMap(({ path }) => (aside.has(path) ? [] : [path]));
  const proven = hashed.filter(({ path }) => !aside.has(path));

  const at = yield* Clock.currentTimeMillis;
  const isCardProven = problems.size === 0 && proven.length === wanted.length;
  yield* each(
    copies.filter((copy) => isCardProven && copy.problems.size === 0 && proven.length > 0),
    (copy) =>
      Effect.gen(function* manifest() {
        const kept = yield* keepManifest({
          at: new Date(at),
          files: proven,
          folder: copy.folder ?? "",
          folders: listing.folders,
          lane: copy.lane,
          work: copy.work,
        });
        if (!kept) {
          blame(copy.problems, null, "badManifest");
        }
      }).pipe((run) => onCopy(copy, null, run)),
  );

  return {
    at,
    copies: copies.map(({ destination, folder, problems: found }) => ({
      destination,
      folder,
      problems: listProblems(found),
    })),
    leftOut: [...new Set(Array.from(aside, (path) => systemFolderOf(path ?? "") ?? ""))].toSorted(),
    verdict: judge({
      card: {
        disks: cardDisks,
        files: wanted.every((path) => systemFolderOf(path) !== undefined) ? 0 : wanted.length,
        problems: listProblems(problems),
        readDirectly: cardReadDirectly,
      },
      copies: copies.map((copy) => ({
        disks: copy.disks,
        matching: wanted.filter((path) => copy.matching.has(path)).length,
        problems: listProblems(copy.problems),
        readDirectly: copy.readDirectly,
        volume: copy.volume,
      })),
      wanted: input.drivesWanted,
    }),
  } satisfies CardResult;
});
