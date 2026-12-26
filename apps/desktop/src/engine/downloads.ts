import type { FileHandle } from "node:fs/promises";
import { basename, dirname } from "node:path";

import { checkFiles } from "@tranzfer/contracts";
import type { DeliveryId, DeliveryRefused, InboxFile } from "@tranzfer/contracts";
import { deviceFailed } from "@tranzfer/upload-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { JobState } from "../shared/transfers";
import { matchesOnThread } from "./hashing";
import { Inbox } from "./inbox";
import { JobStore } from "./job-store";
import type { DownloadFile, JobRow } from "./job-store";
import {
  checkSpace,
  cloneTo,
  copyInto,
  dropPart,
  findFolder,
  finishLanding,
  inOwnFolder,
  isEmpty,
  land,
  landmark,
  enterFolders,
  onDisk,
  openLanded,
  openPart,
  openSaved,
  syncLanding,
  writeFully,
} from "./landing";
import type { Mark } from "./lane";
import { Live } from "./live";
import { Pace } from "./pace";
import { Session } from "./session";
import { answered, Blocked, eachOf, retryQuickly, Stalled } from "./trouble";
import { watched } from "./watched";

/** As many as there are streams (pace.ts). */
const FILES = 3;
// How much a crash may cost: everything up to here is on the disk and in the row.
const CHECKPOINT_BYTES = 64 * 1024 * 1024;
const CHECKPOINT_MS = 5000;

const ended = () => Effect.fail(new Blocked({ file: null, problem: "ended" }));

const disk = <A>(path: string | null, run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    catch: (error) =>
      error instanceof Blocked ? error : new Blocked({ file: path, problem: "unwritable" }),
    try: async (signal) => await onDisk(path, async () => await run(signal)),
  });

/** Reads the file back from the disk and compares it with storage's ETag. */
const verify = async (
  handle: FileHandle,
  size: number,
  etag: string,
  signal: AbortSignal,
  onChecked: (bytes: number) => void = () => undefined,
) => {
  const matches = await matchesOnThread(handle, size, etag, signal, onChecked);
  // An ETag of another shape proves nothing, and says so.
  if (matches === undefined) {
    return "unknown";
  }
  return matches ? "intact" : "corrupt";
};

const make = Effect.gen(function* makeDownloads() {
  const { download: lane } = yield* Pace;
  const inbox = yield* Inbox;
  const live = yield* Live;
  const session = yield* Session;
  const store = yield* JobStore;
  // One copy at a time, so big files don't fight over the disk.
  const copying = yield* Semaphore.make(1);
  // Saved files that turned out to be changed or gone. A job that waits looks
  // again every 30 seconds, and mustn't copy and hash those each time.
  const differing = new Set<string>();
  // Making folders and picking names happen one at a time in the whole engine.
  const naming = yield* Semaphore.make(1);

  const moving = (key: number) =>
    Effect.sync(() => {
      if (!JobState.guards.Moving(live.state(key))) {
        live.show(key, JobState.cases.Moving.make({ bytesPerSecond: 0, inFlight: 0 }));
      }
    });

  const sign = (file: DownloadFile) =>
    session
      .ask((api) => api.SignInboxDownload({ transferId: file.id }))
      .pipe(
        Effect.catchTags({
          DeliveryNotFound: ended,
          RateLimited: () => Effect.fail(new Stalled({ reason: "busy" })),
        }),
      );

  // The sender's list says "downloading" from here. Losing this loses nothing.
  const tellStarted = (file: DownloadFile) =>
    file.bytes === 0
      ? Effect.ignore(
          session.ask((api) => api.ReportInboxDownload({ event: "started", transferId: file.id })),
          { log: "Debug" },
        )
      : Effect.void;

  /** Appends what is missing. Bytes count once they are flushed and the row says so. */
  const receive = Effect.fn("Downloads.receive")(function* receive(
    file: DownloadFile,
    handle: FileHandle,
    folder: string,
    mark: Mark,
  ) {
    const [signed] = yield* Effect.all([sign(file), tellStarted(file)], {
      concurrency: "unbounded",
    });
    yield* moving(file.job);
    const from = file.etag === null ? 0 : file.bytes;
    let at = from;
    let safe = from;
    let safeAt = Date.now();
    const settle = async () => {
      const upTo = at;
      await handle.datasync();
      store.setBytes(file, upTo);
      live.inFlight(file.job, safe - upTo);
      live.confirmed(file.job, upTo - safe);
      lane.confirmed(mark, upTo - safe);
      safe = upTo;
      safeAt = Date.now();
    };
    return yield* watched(async (signal, beat) => {
      // Bytes as stored: a compressed body would not match its ranges.
      const headers = new Headers({ "accept-encoding": "identity" });
      if (from > 0 && file.etag !== null) {
        headers.set("if-match", `"${file.etag}"`);
        headers.set("range", `bytes=${from}-`);
      }
      const response = await fetch(signed.url, { headers, signal });
      beat();
      const etag = response.headers.get("etag")?.replaceAll('"', "") ?? "";
      if (response.status === 412 || (response.status === 206 && etag !== file.etag)) {
        // Storage no longer has the object these bytes came from.
        await response.body?.cancel();
        at = 0;
        safe = 0;
        store.beginBytes(file, etag);
        throw new Stalled({ reason: "busy" });
      }
      const expected =
        response.status === 206
          ? response.headers.get("content-range") === `bytes ${from}-${file.size - 1}/${file.size}`
          : response.headers.get("content-length") === String(file.size);
      const served = response.status === 200 || response.status === 206;
      if (!served || !expected) {
        await response.body?.cancel();
        throw served ? new Stalled({ reason: "refused" }) : answered(response.status);
      }
      await onDisk(file.path, async () => {
        if (response.status === 200) {
          // The whole object, from its start.
          store.beginBytes(file, etag);
          await handle.truncate(0);
          at = 0;
          safe = 0;
        }
      });
      const reader = response.body?.getReader();
      for (;;) {
        const chunk = await reader?.read();
        if (chunk === undefined || chunk.done) {
          break;
        }
        beat();
        const { value } = chunk;
        if (at + value.byteLength > file.size) {
          throw new Stalled({ reason: "refused" });
        }
        // Not reading on is what slows the sender down.
        for (let left = value.byteLength; left > 0;) {
          left -= await lane.take(left, signal);
          beat();
        }
        await onDisk(file.path, async () => {
          await writeFully(handle, value, at);
          // Whoever paused this counts from what was written before.
          signal.throwIfAborted();
          at += value.byteLength;
          live.inFlight(file.job, value.byteLength);
          if (at - safe >= CHECKPOINT_BYTES || Date.now() - safeAt >= CHECKPOINT_MS) {
            await settle();
            await checkSpace(folder, file.size - at, file.path);
          }
        });
      }
      if (at !== file.size) {
        throw new Stalled({ reason: "offline" });
      }
    }).pipe(
      // Keeps what arrived, on a failure and on a pause alike.
      Effect.ensuring(
        Effect.ignore(
          Effect.tryPromise({
            catch: deviceFailed,
            try: async () => {
              try {
                await settle();
              } finally {
                live.inFlight(file.job, safe - at);
              }
            },
          }),
          { log: true },
        ),
      ),
    );
  });

  const current = (file: DownloadFile) =>
    store.downloads(file.job).find(({ id }) => id === file.id) ?? file;

  /** The unfinished file beside its future name. The row has its random name before it exists. */
  const reserve = Effect.fn("Downloads.reserve")(function* reserve(
    find: () => Promise<string>,
    file: DownloadFile,
  ) {
    if (file.temp !== null) {
      return file.temp;
    }
    const folder = yield* naming.withPermit(
      // Looked up for each file: the disk may have gone since the last one.
      disk(file.path, async () => await enterFolders(await find(), file.path)),
    );
    return store.reserve(file, folder);
  });

  const lost = (file: DownloadFile) =>
    Effect.suspend(() => {
      store.restartDownload(file);
      return Effect.fail(new Blocked({ file: file.path, problem: "partGone" }));
    });

  /** A run died while this file was getting its name: finds out whether it did. */
  const recover = Effect.fn("Downloads.recover")(function* recover(file: DownloadFile) {
    const { etag, target, temp } = file;
    if (etag === null || target === null || temp === null) {
      return false;
    }
    if (yield* disk(file.path, async () => await finishLanding(temp, target))) {
      return true;
    }
    // Something may have the new name. It is ours only if it holds the
    // delivery's bytes. An old name still there then stays: after a power cut
    // on FAT the two can share their bytes.
    return yield* disk(file.path, async (signal) => {
      const landed = await openLanded(target);
      try {
        if (
          landed === undefined ||
          (await landed.stat()).size !== file.size ||
          (await verify(landed, file.size, etag, signal)) !== "intact"
        ) {
          return false;
        }
      } finally {
        await landed?.close();
      }
      await syncLanding(target);
      if (file.size === 0) {
        // No bytes to share.
        await dropPart(temp);
      }
      return true;
    });
  });

  // A pause waits for this: the disk can't be stopped between its two names.
  const landFile = (file: DownloadFile, temp: string) =>
    naming
      .withPermit(
        disk(file.path, async () => {
          await land(temp, basename(file.path), (target) => {
            store.setTarget(file, target);
          });
          store.setSaved(file);
        }),
      )
      .pipe(Effect.uninterruptible);

  const closing = (handle: FileHandle | undefined) =>
    Effect.ignore(
      Effect.tryPromise({ catch: deviceFailed, try: async () => await handle?.close() }),
      { log: true },
    );

  /**
   * Fills the unfinished file from one that was saved before, and proves it.
   * Only the copy is hashed: the old file belongs to the person, who may be
   * changing it right now. False when it can't be used.
   */
  const copySaved = Effect.fn("Downloads.copySaved")(function* copySaved(
    file: DownloadFile,
    temp: string,
    path: string,
  ) {
    const saved = yield* Effect.acquireRelease(
      Effect.orElseSucceed(
        Effect.tryPromise({
          catch: deviceFailed,
          try: async () => await openSaved(path, file.size),
        }),
        () => undefined,
      ),
      closing,
    );
    if (saved === undefined) {
      return false;
    }
    live.showAside(file.job, JobState.cases.Copying.make({}));
    // Not interrupted: a clone that ends late would be in the next run's way.
    const cloned = yield* Effect.uninterruptible(
      disk(file.path, async () => await cloneTo(path, temp)),
    );
    const part = yield* Effect.acquireRelease(
      disk(file.path, async () => await openPart(temp, cloned ? file.size : 0)),
      closing,
    );
    if (part === undefined) {
      return false;
    }
    if (!cloned) {
      const whole = yield* Effect.tryPromise({
        catch: (error) =>
          error instanceof Blocked
            ? error
            : new Blocked({ file: file.path, problem: "unwritable" }),
        try: async (signal) =>
          await onDisk(file.path, async () => {
            await checkSpace(dirname(temp), file.size, file.path);
            return await copyInto(saved, part, file.size, signal);
          }),
      });
      if (!whole) {
        return false;
      }
    }
    return yield* disk(file.path, async (signal) => {
      await part.sync();
      const result = await verify(part, file.size, file.listed_etag ?? "", signal, (checked) => {
        live.showAside(file.job, JobState.cases.Comparing.make({ checked, size: file.size }));
      });
      return result === "intact";
    });
  }, Effect.scoped);

  /** Saves a file without downloading it, from one this app saved before. False when none will do. */
  const reuse = Effect.fn("Downloads.reuse")(function* reuse(
    find: () => Promise<string>,
    file: DownloadFile,
    saved: readonly string[],
  ) {
    const temp = yield* reserve(find, file);
    for (const path of saved) {
      const copied = yield* copySaved(file, temp, path).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            live.showAside(file.job, undefined);
          }),
        ),
      );
      if (copied) {
        store.setReused(file);
        live.skipped(file.job, file.size);
        yield* landFile(file, temp);
        return true;
      }
      differing.add(`${file.id} ${path}`);
    }
    live.wontCopy(file.job, file.size);
    return false;
  }, copying.withPermits(1));

  /** Brings one file from wherever its row stands to its final name. */
  const saveFile = (find: () => Promise<string>) =>
    Effect.fn("Downloads.file")(
      function* saveFile(stale: DownloadFile) {
        const file = current(stale);
        const mark = lane.mark();
        if (yield* recover(file)) {
          store.setSaved(file);
          return;
        }
        const temp = yield* reserve(find, file);
        const folder = dirname(temp);
        yield* Effect.scoped(
          Effect.gen(function* fill() {
            const handle = yield* Effect.acquireRelease(
              disk(file.path, async () => await openPart(temp, file.bytes)),
              closing,
            );
            if (handle === undefined) {
              if (file.bytes === 0) {
                // Its folder went away before a byte was in it. Start with a new one.
                store.restartDownload(file);
                return yield* new Stalled({ reason: "busy" });
              }
              return yield* lost(file);
            }
            if (file.etag === null || file.bytes < file.size) {
              yield* disk(file.path, async () => {
                await checkSpace(folder, file.size - file.bytes, file.path);
              });
              yield* receive(file, handle, folder, mark);
            }
            live.show(file.job, JobState.cases.Checking.make({}));
            const result = yield* disk(file.path, async (signal) => {
              await handle.sync();
              return await verify(handle, file.size, current(file).etag ?? "", signal);
            });
            if (result !== "intact") {
              yield* disk(file.path, async () => {
                await dropPart(temp);
              });
              store.restartDownload(file);
              return yield* new Blocked({ file: file.path, problem: result });
            }
          }),
        );
        yield* landFile(file, temp);
        // Checking takes its time as well, and the next file will need it again.
        lane.confirmed(mark, 0);
        yield* moving(file.job);
      },
      (saving, stale) => {
        const { bytes, job, size } = current(stale);
        return lane.stream(job, size - bytes)(saving);
      },
      retryQuickly,
    );

  /** Tells the sender's side a file is safe here. Asked again after a restart until it is answered. */
  const report = (file: DownloadFile) =>
    session
      .ask((api) => api.ReportInboxDownload({ event: "saved", transferId: file.id }))
      .pipe(
        // Cancelled or disconnected since. The file is here all the same.
        Effect.catchTag("DeliveryNotFound", () => Effect.void),
        Effect.tap(() =>
          Effect.sync(() => {
            store.setReported(file);
          }),
        ),
        retryQuickly,
      );

  const listFiles = Effect.fn("Downloads.list")(function* listFiles(job: JobRow, folder: string) {
    const files: readonly InboxFile[] = yield* session
      .ask((api) => api.ListInboxFiles({ deliveryId: job.delivery }))
      .pipe(Effect.catchTag("DeliveryNotFound", ended));
    // The server checked these too, but it is this disk they land on.
    const checked: Effect.Effect<void, DeliveryRefused> = checkFiles(files);
    yield* Effect.mapError(checked, () => new Blocked({ file: null, problem: "unsafe" }));
    if (job.version === 1) {
      store.addDownloads(job.key, files, null);
      return;
    }
    const changes = yield* (
      session
        .ask((api) => api.ListInboxChanges({ deliveryId: job.delivery }))
        // Only words in the window hang on it.
        .pipe(
          Effect.catchTags({
            DeliveryNotFound: () => Effect.succeed(null),
            Stalled: () => Effect.succeed(null),
          }),
        )
    );
    const placed = yield* disk(
      null,
      async () =>
        await inOwnFolder(await findFolder(folder, job.mount), files, job.title, job.version),
    );
    store.addDownloads(
      job.key,
      placed,
      changes === null
        ? null
        : {
            added: changes.added.length,
            changed: changes.changed.length,
            removed: changes.removed.length,
          },
    );
  });

  return {
    /** Deletes what is unfinished. Files that were saved stay. */
    cancel: (job: JobRow) =>
      Effect.forEach(
        store.downloads(job.key).filter(({ state }) => state === "pending"),
        (file) => {
          const { temp } = file;
          // A disk that is out keeps its unfinished file.
          return temp === null
            ? Effect.void
            : recover(file).pipe(
                Effect.flatMap((landed) =>
                  landed
                    ? Effect.void
                    : disk(null, async () => {
                        await dropPart(temp);
                      }),
                ),
                Effect.ignore({ log: true }),
              );
        },
        { discard: true },
      ),

    /** Brings a job from wherever its rows stand to a saved and reported delivery. */
    run: Effect.fn("Downloads.run")(function* run(job: JobRow) {
      const { folder, mount } = job;
      if (folder === null) {
        return yield* new Blocked({ file: null, problem: "unknown" });
      }
      if (store.downloads(job.key).length === 0) {
        yield* listFiles(job, folder);
      }
      const pending = store.downloads(job.key).filter(({ state }) => state === "pending");
      if (pending.length > 0) {
        const find = async () => await findFolder(folder, mount);
        // What is on its way already goes on from there.
        const saved = new Map(
          pending.flatMap((file) => {
            const paths =
              file.etag === null && file.size > 0
                ? store
                    .savedLike(job.account, file)
                    .filter((path) => !differing.has(`${file.id} ${path}`))
                : [];
            return paths.length === 0 ? [] : [[file.id, paths] as const];
          }),
        );
        const missing = pending.filter(({ id }) => !saved.has(id));
        live.expectCopies(
          job.key,
          pending.reduce((total, { id, size }) => total + (saved.has(id) ? size : 0), 0),
        );
        yield* disk(null, async () => {
          const found = await find();
          if (pending.some(({ bytes }) => bytes > 0) && (await isEmpty(found))) {
            throw new Blocked({ file: null, problem: "folderGone" });
          }
          await checkSpace(
            found,
            // A copy may need no room at all, and looks for itself.
            missing.reduce((total, { bytes, size }) => total + size - bytes, 0),
            null,
          );
        });
        const save = saveFile(find);
        // Side by side, so hashing never holds up what has to be downloaded.
        const lanes = [missing, pending.filter(({ id }) => saved.has(id))];
        yield* eachOf(lanes, lanes.length, (files) =>
          eachOf(files, FILES, (file) => {
            const paths = saved.get(file.id);
            return paths === undefined
              ? save(file)
              : Effect.flatMap(reuse(find, file, paths), (kept) =>
                  kept ? Effect.void : save(file),
                );
          }),
        );
      }
      live.show(job.key, JobState.cases.Finishing.make({}));
      yield* eachOf(
        store.downloads(job.key).filter(({ state }) => state === "saved"),
        FILES,
        report,
      );
    }),

    /** Stores a new job for a delivery in the inbox. Undefined when there is none to start. */
    start: Effect.fn("Downloads.start")(function* start(id: DeliveryId, folder: string) {
      const principal = yield* session.principal;
      const delivery = yield* inbox.find(id);
      return Option.isNone(principal) || delivery === undefined
        ? undefined
        : store.addDownload(principal.value.id, delivery, folder);
    }),

    /** A saved file, or the delivery's own folder around it. Null when neither is there now. */
    where: (job: JobRow) =>
      disk(null, async () => {
        const target = store.downloads(job.key).find(({ state }) => state !== "pending")?.target;
        return job.folder === null || target === undefined || target === null
          ? null
          : landmark(await findFolder(job.folder, job.mount), target);
      }).pipe(Effect.orElseSucceed(() => null)),
  };
});

/** Moves files from storage to this computer. Jobs decides when it runs. */
export class Downloads extends Context.Service<Downloads, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Downloads",
) {
  static readonly layer = Layer.effect(Downloads, make);
}
