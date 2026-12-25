import { basename } from "@tranzfer/contracts";
import type {
  DeliveryId,
  DownloadEvent,
  InboxFile,
  LinkAccess,
  SharedFile,
} from "@tranzfer/contracts";
import { deviceFailed } from "@tranzfer/upload-core";
import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import { createStore, get, set } from "idb-keyval";
import type { UseStore } from "idb-keyval";

import { verifyInWorker } from "../uploads/resume";
import { ApiClient } from "../api/client";
import type { ApiError } from "../api/errors";
import {
  MAX_TRANSPORT_RETRIES,
  retryTransport,
  transportSchedule,
  untilOnline,
} from "../api/retry";

// The parts of the File System Access API a save touches. A picked folder
// satisfies them; so does the in-memory folder the tests use.
export interface Writable {
  readonly close: () => Promise<void>;
  readonly seek: (position: number) => Promise<void>;
  readonly write: (data: ArrayBufferView) => Promise<void>;
}
export interface SavedFile {
  readonly createWritable: (options: { keepExistingData: boolean }) => Promise<Writable>;
  readonly getFile: () => Promise<Blob>;
}
export interface Folder {
  readonly getDirectoryHandle: (name: string, options: { create: true }) => Promise<Folder>;
  readonly getFileHandle: (name: string, options: { create: true }) => Promise<SavedFile>;
  readonly isSameEntry: (other: Folder) => Promise<boolean>;
  readonly name: string;
}

declare global {
  interface Window {
    // Chromium only. Safari and Firefox don't have it, hence optional.
    showDirectoryPicker?: (options: {
      id: string;
      mode: "readwrite";
      startIn: "downloads";
    }) => Promise<Folder>;
  }
}

/** A save stops on its own only after network retries run out, or when the disk refuses. */
export class SaveStopped extends Data.TaggedError("SaveStopped")<{
  readonly cause: unknown;
  readonly path: string;
  readonly reason: "changed" | "disk" | "network";
}> {}

const disk = <A>(path: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new SaveStopped({ cause, path, reason: "disk" }),
    try: run,
  });

const network = <A>(path: string, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    catch: (cause) => new SaveStopped({ cause, path, reason: "network" }),
    try: run,
  });

// Chromium writes into a swap file and replaces the real file only on
// close(), so a reload loses everything since the last close. Reopening with
// keepExistingData copies the saved part into a fresh swap file, so commits
// wait until the unsaved part is as big as the saved one: a reload loses at
// most half the file, and the copying adds up to less than one file size.
const CHECKPOINT = 256 * 1024 * 1024;
const PARALLEL_FILES = 3;

const parent = (path: string) => path.split("/").slice(0, -1).join("/");

// One at a time, so parallel files never race to create the same folder.
const makeFolders = Effect.fn("SaveFolder.folders")(function* makeFolders(
  root: Folder,
  paths: readonly string[],
) {
  const folders = new Map<string, Folder>([["", root]]);
  for (const path of paths) {
    let at = root;
    let key = "";
    for (const segment of parent(path).split("/").filter(Boolean)) {
      key = key === "" ? segment : `${key}/${segment}`;
      const inside = at;
      at =
        folders.get(key) ??
        (yield* disk(path, async () => await inside.getDirectoryHandle(segment, { create: true })));
      folders.set(key, at);
    }
  }
  return folders;
});

// Which names a delivery's files got in the folder it was last saved to. Size
// alone can't tell its half-saved file from another delivery's file of the same
// name, so only a name listed here is ever resumed or written over.
export interface Remembered {
  readonly names: ReadonlyMap<string, string>;
  readonly root: Folder;
}

// Created on first use: this module also loads during SSR, without IndexedDB.
let store: UseStore | undefined;
const idb = () => (store ??= createStore("tranzfer-saves", "folders"));

// Best effort. Without the record a second save makes copies, never a mix-up.
const recall = (key: string, root: Folder) =>
  Effect.tryPromise({
    catch: deviceFailed,
    try: async () => {
      const found = await get<Remembered>(key, idb());
      return found !== undefined && (await root.isSameEntry(found.root)) ? found.names : undefined;
    },
  }).pipe(
    Effect.catch((error) => Effect.logWarning("save folder recall failed", error)),
    Effect.map((names) => names ?? new Map<string, string>()),
  );

const numbered = (path: string, copy: number) => {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return `${path.slice(0, -name.length)}${stem} (${copy})${name.slice(stem.length)}`;
};

// macOS and Windows treat these spellings as one file.
const spelling = (path: string) => path.normalize("NFC").toLowerCase();

/** What a save has done so far. */
export interface SaveProgress {
  readonly bytes: number;
  readonly current: string;
  readonly files: number;
  /** Files the folder already held, byte for byte. */
  readonly kept: number;
  /** A file saved under a new name, because its own holds something else. Empty when none was. */
  readonly renamed: string;
}

interface Named {
  /** Null when storage kept no hash. */
  readonly etag: string | null;
  readonly path: string;
  readonly size: number;
}

/**
 * Gives every file a name in the folder, and remembers it before any byte is
 * written. A name is free when it holds nothing, or when every byte in it is
 * proven to be this file's: then there is nothing to download. That file isn't
 * this delivery's to write, so it is not remembered and stays untouched.
 */
const nameFiles = Effect.fn("SaveFolder.names")(function* nameFiles(
  root: Folder,
  folders: ReadonlyMap<string, Folder>,
  key: string,
  files: readonly Named[],
  report: (progress: SaveProgress) => void,
) {
  const before = yield* recall(key, root);
  const found = { bytes: 0, kept: 0, renamed: "" };
  const names = new Map<string, string>();
  const targets: SavedFile[] = [];
  const taken = new Set([...before.values()].map(spelling));
  for (const { etag, path, size } of files) {
    const folder = folders.get(parent(path)) ?? root;
    const open = (name: string) =>
      disk(path, async () => await folder.getFileHandle(basename(name), { create: true }));
    let name = before.get(path);
    let target = name === undefined ? undefined : yield* open(name);
    let kept = false;
    for (let copy = 1; name === undefined || target === undefined; copy += 1) {
      const candidate = copy === 1 ? path : numbered(path, copy);
      if (!taken.has(spelling(candidate))) {
        const opened = yield* open(candidate);
        const file = yield* disk(path, async () => await opened.getFile());
        kept =
          file.size > 0 &&
          file.size === size &&
          etag !== null &&
          (yield* verifyInWorker({ etag, file }, (checked) => {
            report({
              ...found,
              bytes: found.bytes + checked,
              current: `Already in the folder, checking ${path}`,
              files: found.kept,
            });
          }).pipe(Effect.orElseSucceed(() => undefined))) === true;
        // Empty is a name nobody used, or a save that stopped before its first commit.
        if (kept || file.size === 0) {
          name = candidate;
          target = opened;
        }
      }
    }
    taken.add(spelling(name));
    targets.push(target);
    if (kept) {
      found.kept += 1;
      found.bytes += size;
    } else {
      names.set(path, name);
    }
    if (name !== path) {
      found.renamed = name;
    }
  }
  yield* Effect.tryPromise({
    catch: deviceFailed,
    try: async () => {
      await set(key, { names, root } satisfies Remembered, idb());
    },
  }).pipe(Effect.catch((error) => Effect.logWarning("save folder remember failed", error)));
  return { kept: found.kept, renamed: found.renamed, targets };
});

/**
 * Brings one file on disk up to its full size. What this delivery already saved counts:
 * a full-size file is skipped, a shorter one continues with a Range request.
 * Whatever arrived before a failure is committed, so the retry carries on.
 */
const writeFile = Effect.fn("SaveFolder.write")(function* writeFile(
  target: SavedFile,
  file: { readonly path: string; readonly size: number },
  sign: Effect.Effect<string, ApiError>,
  onDisk: (bytes: number) => void,
) {
  let have = (yield* disk(file.path, async () => await target.getFile())).size;
  onDisk(have);
  if (have === file.size) {
    return have;
  }
  const resume = have > 0 && have < file.size;
  const url = yield* sign;
  const response = yield* network(
    file.path,
    async (signal) =>
      await fetch(url, { headers: resume ? { range: `bytes=${have}-` } : {}, signal }),
  );
  if (response.status !== 200 && !(resume && response.status === 206)) {
    // An expired signature (403) or a purged object (404) included: the retry
    // signs a fresh URL or says why it can't.
    return yield* new SaveStopped({
      cause: new Error(`Storage answered ${response.status}`),
      path: file.path,
      reason: "network",
    });
  }
  // A 200 is the whole file again, so it overwrites from the start.
  if (response.status === 200) {
    have = 0;
    onDisk(0);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return yield* new SaveStopped({
      cause: new Error("Storage sent no body"),
      path: file.path,
      reason: "network",
    });
  }
  let writable = yield* disk(
    file.path,
    async () => await target.createWritable({ keepExistingData: have > 0 }),
  );
  let saved = have;
  return yield* Effect.gen(function* stream() {
    if (have > 0) {
      const from = have;
      yield* disk(file.path, async () => {
        await writable.seek(from);
      });
    }
    for (;;) {
      const chunk = yield* network(file.path, async () => await reader.read());
      if (chunk.done) {
        break;
      }
      // workers-types gives fetch bodies `any` chunks; browsers send bytes.
      const bytes: unknown = chunk.value;
      if (!ArrayBuffer.isView(bytes)) {
        return yield* new SaveStopped({
          cause: new Error("Storage sent something other than bytes"),
          path: file.path,
          reason: "network",
        });
      }
      const out = writable;
      yield* disk(file.path, async () => {
        await out.write(bytes);
      });
      have += bytes.byteLength;
      onDisk(have);
      if (have - saved >= Math.max(CHECKPOINT, saved)) {
        yield* disk(file.path, async () => {
          await out.close();
        });
        saved = have;
        const next = yield* disk(
          file.path,
          async () => await target.createWritable({ keepExistingData: true }),
        );
        const from = have;
        yield* disk(file.path, async () => {
          await next.seek(from);
        });
        writable = next;
      }
    }
    if (have !== file.size) {
      return yield* new SaveStopped({
        cause: new Error(`Got ${have} of ${file.size} bytes`),
        path: file.path,
        reason: "network",
      });
    }
    yield* disk(file.path, async () => {
      await writable.close();
    });
    return have;
  }).pipe(
    // Commit what arrived, on failure and on interruption alike. A writable
    // that already failed rejects close() and keeps its last commit.
    Effect.onError(() =>
      Effect.promise(async () => {
        await Promise.allSettled([reader.cancel(), writable.close()]);
      }),
    ),
  );
});

// A signing limit clears within its window, like in retryTransport.
const isTransient = (error: { readonly _tag: string }) =>
  Predicate.isTagged(error, "RpcClientError") ||
  Predicate.isTagged(error, "RateLimited") ||
  (error instanceof SaveStopped && error.reason === "network");

/** A delivery in the signed-in person's inbox, or the one a shared link served when the page opened. */
export interface SaveAccess {
  readonly deliveryId: DeliveryId;
  readonly link?: LinkAccess;
}

interface Source<File> {
  readonly files: Effect.Effect<readonly File[], ApiError | SaveStopped>;
  /** Runs after a failed attempt, before the next one. */
  readonly renew: Effect.Effect<unknown, ApiError | SaveStopped>;
  readonly report: (file: File, event: DownloadEvent) => Effect.Effect<void, ApiError>;
  /** A URL to start an attempt with. */
  readonly sign: (file: File) => Effect.Effect<string, ApiError>;
}

// Opening a link signs every file at once, so all attempts share those URLs
// until one fails. A new version takes the link over and its files differ, so a
// save never carries on across that.
const fromLink = (
  api: ApiClient["Service"],
  link: LinkAccess,
  deliveryId: DeliveryId,
): Source<SharedFile> => {
  const urls = new Map<string, string>();
  const open = api.OpenLink(link).pipe(
    Effect.flatMap((shared) => {
      if (shared.deliveryId !== deliveryId) {
        return new SaveStopped({ cause: undefined, path: "", reason: "changed" });
      }
      for (const file of shared.files) {
        urls.set(file.path, file.url);
      }
      return Effect.succeed(shared.files);
    }),
  );
  return {
    files: open,
    renew: open,
    report: ({ path }, event) => api.ReportDownload({ deliveryId, event, path, ...link }),
    sign: (file) => Effect.sync(() => urls.get(file.path) ?? file.url),
  };
};

// The inbox signs one file at a time, so every attempt gets a fresh URL.
const fromInbox = (api: ApiClient["Service"], deliveryId: DeliveryId): Source<InboxFile> => ({
  files: api.ListInboxFiles({ deliveryId }),
  renew: Effect.void,
  report: ({ id }, event) => api.ReportInboxDownload({ event, transferId: id }),
  sign: ({ id }) => Effect.map(api.SignInboxDownload({ transferId: id }), ({ url }) => url),
});

const saveFrom = Effect.fn("SaveFolder.save")(function* saveFrom<File extends Named>(
  root: Folder,
  deliveryId: DeliveryId,
  source: Source<File>,
  report: (progress: SaveProgress) => void,
) {
  const files = yield* retryTransport(source.files);
  const paths = files.map((file) => file.path);
  const folders = yield* makeFolders(root, paths);
  const { kept, renamed, targets } = yield* nameFiles(root, folders, deliveryId, files, report);

  const progress = { bytes: 0, current: "", files: 0, kept, renamed };
  let shownAt = 0;
  const show = (now: boolean) => {
    if (now || Date.now() - shownAt >= 250) {
      shownAt = Date.now();
      report({ ...progress });
    }
  };

  // Tells the sender, and never holds the save up: a lost report only leaves
  // the sender's count low, and picking the same folder again reports it anew.
  const tell = (file: File, event: DownloadEvent) =>
    source.report(file, event).pipe(Effect.ignore({ log: true }), Effect.forkDetach);

  const saveOne = Effect.fn("SaveFolder.file")(function* saveOne(file: File, target: SavedFile) {
    progress.current = file.path;
    show(true);
    yield* tell(file, "started");
    let counted = 0;
    const onDisk = (bytes: number) => {
      progress.bytes += bytes - counted;
      counted = bytes;
      show(false);
    };
    yield* writeFile(target, file, source.sign(file), onDisk).pipe(
      Effect.tapError((error) =>
        isTransient(error) ? untilOnline.pipe(Effect.andThen(source.renew)) : Effect.void,
      ),
      Effect.retry({
        schedule: transportSchedule,
        times: MAX_TRANSPORT_RETRIES,
        while: isTransient,
      }),
    );
    yield* tell(file, "saved");
    progress.files += 1;
    show(true);
  });

  yield* Effect.forEach(Arr.zip(files, targets), ([file, target]) => saveOne(file, target), {
    concurrency: PARALLEL_FILES,
    discard: true,
  });
});

/**
 * Saves every file of a delivery into a picked folder, recreating its
 * subfolders. Picking the same folder again after a reload carries on, and
 * files it holds from an earlier version aren't downloaded again.
 */
export const saveFolder = (
  root: Folder,
  access: SaveAccess,
  report: (progress: SaveProgress) => void,
) =>
  ApiClient.use((api) =>
    access.link === undefined
      ? saveFrom(root, access.deliveryId, fromInbox(api, access.deliveryId), report)
      : saveFrom(root, access.deliveryId, fromLink(api, access.link, access.deliveryId), report),
  );
