import { constants } from "node:fs";
import { link, lstat, open, rename, statfs, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

import { createXXHash64 } from "hash-wasm";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A disk said no. Only its code goes further: the message has a local path in it. */
export class DiskError extends Data.TaggedError("DiskError")<{ readonly code: string }> {}

const decodeCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

export const disk = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    catch: (error) =>
      new DiskError({
        code: Option.match(decodeCode(error), {
          onNone: () => "UNKNOWN",
          onSome: ({ code }) => code,
        }),
      }),
    try: run,
  });

const closing = (handle: FileHandle) =>
  Effect.ignore(
    disk(async () => {
      await handle.close();
    }),
    { log: true },
  );

// Reading past the OS cache. Linux has O_DIRECT. On Windows libuv turns this
// bit into FILE_FLAG_NO_BUFFERING, though Node has no name for it there. macOS
// only has fcntl(F_NOCACHE), which Node can't call. O_NOATIME keeps Linux from
// writing "last read" times to the card, where it lets us.
const WINDOWS_DIRECT = 0x2_00_00_00;
const DIRECT = process.platform === "win32" ? WINDOWS_DIRECT : constants.O_DIRECT;
// Tried in this order, until the file system takes one.
const READ_FLAGS = Match.value(process.platform).pipe(
  Match.when("linux", () => [DIRECT | constants.O_NOATIME, DIRECT, constants.O_NOATIME, 0]),
  Match.when("win32", () => [DIRECT, 0]),
  Match.orElse(() => [0]),
);
// Windows has no such flag. The listing already left links out.
const NO_LINK = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;

// What a file system answers to a flag it doesn't have, or won't let us use.
const REFUSED_FLAG = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EPERM"]);

const openWith = (
  path: string,
  [flags = 0, ...rest]: readonly number[],
): Effect.Effect<{ readonly direct: boolean; readonly handle: FileHandle }, DiskError> =>
  disk(async () => await open(path, constants.O_RDONLY | NO_LINK | flags)).pipe(
    Effect.map((handle) => ({ direct: (flags & DIRECT) !== 0, handle })),
    Effect.catchIf(
      ({ code }) => rest.length > 0 && REFUSED_FLAG.has(code),
      () => openWith(path, rest),
    ),
  );

/** Opens a file for reading only. `direct` means we asked for its bytes past the OS cache. */
export const openForReading = (path: string) =>
  Effect.acquireRelease(openWith(path, READ_FLAGS), ({ handle }) => closing(handle));

/** Makes a file that wasn't there. */
export const openNew = (path: string) =>
  Effect.acquireRelease(
    disk(async () => await open(path, "wx")),
    closing,
  );

// ext, XFS, F2FS, FAT, exFAT and ntfs3 hand a direct read to the drive. FUSE
// (ntfs-3g included), network disks, tmpfs, btrfs and ZFS can take the flag and
// still answer from memory.
const READS_DIRECTLY = new Set([
  0xef_53, 0x58_46_53_42, 0xf2_f5_20_10, 0x4d_44, 0x20_11_ba_b0, 0x73_66_74_6e,
]);
const FAT = 0x4d_44;
const FAT_LARGEST_FILE = 2 ** 32 - 1;

export const describeVolume = (path: string) =>
  Effect.map(
    disk(async () => await statfs(path)),
    ({ bavail, blocks, bsize, type }) => ({
      block: bsize,
      // Some network disks report no size at all.
      free: blocks > 0 ? bavail * bsize : Number.POSITIVE_INFINITY,
      largestFile: type === FAT ? FAT_LARGEST_FILE : Number.POSITIVE_INFINITY,
      // Windows gives no type here.
      readsDirectly: process.platform === "win32" || READS_DIRECTLY.has(type),
    }),
  );

const EIGHT_MIB_OF_PAGES = 128;

// A direct read needs memory aligned to the drive's sectors. Node can't ask for
// that, but WebAssembly memory always starts on a page.
const alignedBuffer = () =>
  new Uint8Array(new WebAssembly.Memory({ initial: EIGHT_MIB_OF_PAGES }).buffer);

/** What reading one file at a time takes: a hash, and two buffers to swap. */
export const freshLane = Effect.promise(async () => ({
  buffers: [alignedBuffer(), alignedBuffer()] as const,
  hash: await createXXHash64(),
}));
export type Lane = Effect.Success<typeof freshLane>;

const fill = Effect.fnUntraced(function* fill(
  handle: FileHandle,
  buffer: Uint8Array,
  at: number,
  size: number,
) {
  const wanted = Math.min(buffer.length, size - at);
  let filled = 0;
  while (filled < wanted) {
    // Asks for the whole buffer, because a direct read has to end on a sector.
    const { bytesRead } = yield* disk(
      async () => await handle.read(buffer, filled, buffer.length - filled, at + filled),
    );
    if (bytesRead === 0) {
      return yield* new DiskError({ code: "SHORT" });
    }
    filled += bytesRead;
  }
  return buffer.subarray(0, wanted);
});

/** Reads a file once, start to end, and gives its xxh64. The next piece loads while `use` has this one. */
export const readThrough = Effect.fnUntraced(function* readThrough<E, R>(
  handle: FileHandle,
  size: number,
  { buffers: [first, second], hash }: Lane,
  use: (bytes: Uint8Array, at: number) => Effect.Effect<void, E, R>,
) {
  hash.init();
  let at = 0;
  let spare = second;
  let bytes = yield* fill(handle, first, at, size);
  while (bytes.length > 0) {
    const [current, start] = [bytes, at];
    at += current.length;
    [bytes] = yield* Effect.all(
      [
        fill(handle, spare, at, size),
        Effect.suspend(() => {
          hash.update(current);
          return use(current, start);
        }),
      ],
      { concurrency: 2 },
    );
    spare = spare === second ? first : second;
  }
  return hash.digest();
});

export const writeFully = Effect.fnUntraced(function* writeFully(
  handle: FileHandle,
  bytes: Uint8Array,
  at: number,
) {
  let written = 0;
  while (written < bytes.length) {
    const { bytesWritten } = yield* disk(
      async () => await handle.write(bytes, written, bytes.length - written, at + written),
    );
    written += bytesWritten;
  }
});

/** Waits until the drive has the file. On macOS Node asks for F_FULLFSYNC here. */
export const sync = (handle: FileHandle) =>
  disk(async () => {
    await handle.sync();
  });

export const syncFolder = Effect.fnUntraced(function* syncFolder(folder: string) {
  // Windows has no handle for a folder and writes its entries through.
  if (process.platform === "win32") {
    return;
  }
  const handle = yield* Effect.acquireRelease(
    disk(async () => await open(folder, "r")),
    closing,
  );
  yield* sync(handle);
}, Effect.scoped);

/**
 * Waits until the drive has a file as it is now. A file synced before a rename
 * needs it again after: FAT keeps a file's size and place next to its name, so a
 * drive pulled out after the rename held every name with nothing in it.
 */
export const syncFile = Effect.fnUntraced(function* syncFile(path: string) {
  // Windows only syncs a handle that may write.
  const handle = yield* Effect.acquireRelease(
    disk(async () => await open(path, "r+")),
    closing,
  );
  yield* sync(handle);
}, Effect.scoped);

/** Writes a small file that wasn't there. */
export const writeNew = Effect.fnUntraced(function* writeNew(path: string, text: string) {
  const handle = yield* openNew(path);
  yield* writeFully(handle, Buffer.from(text), 0);
  yield* sync(handle);
}, Effect.scoped);

export const isThere = (path: string) =>
  disk(async () => await lstat(path)).pipe(
    Effect.as(true),
    Effect.catchIf(
      ({ code }) => code === "ENOENT",
      () => Effect.succeed(false),
    ),
  );

/**
 * Gives a finished file its real name, unless something has it. A hard link
 * can't replace a file. FAT and exFAT have none, so there it is a look and then
 * a rename, inside a folder only this app writes to.
 */
export const land = Effect.fnUntraced(function* land(temp: string, target: string) {
  const linked = yield* disk(async () => {
    await link(temp, target);
  }).pipe(
    Effect.as(true),
    Effect.catchIf(
      ({ code }) => code !== "EEXIST",
      () => Effect.succeed(false),
    ),
  );
  if (!linked && (yield* isThere(target))) {
    return yield* new DiskError({ code: "EEXIST" });
  }
  yield* disk(async () => {
    await (linked ? unlink(temp) : rename(temp, target));
  });
  if (!linked) {
    // The old name has to leave the drive first. FAT can hold both after a power
    // cut, and then deleting the leftover would free the finished file's bytes.
    yield* syncFolder(dirname(temp));
    yield* syncFile(target);
  }
  return yield* syncFolder(dirname(target));
});
