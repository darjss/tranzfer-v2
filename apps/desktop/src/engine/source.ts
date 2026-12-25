import { createHash } from "node:crypto";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

import { checkFiles, maxFiles, TransferId } from "@tranzfer/contracts";
import type { DeliveryRefused } from "@tranzfer/contracts";
import { deliveryTitle, deviceFailed, fingerprint, isSkipped } from "@tranzfer/upload-core";
import type { FileSource } from "@tranzfer/upload-core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ListedFile } from "../shared/projects";
import { CannotSend } from "../shared/transfers";
import type { Problem } from "../shared/transfers";
import type { NewUploadFile } from "./job-store";
import { Blocked, Stalled } from "./trouble";

// The person's own files. Everything here opens them for reading only.

const CHUNK = 1024 * 1024;

export const isMissing = Schema.is(Schema.Struct({ code: Schema.Literals(["ENOENT", "ENOTDIR"]) }));

const readFully = async (handle: FileHandle, start: number, end: number) => {
  const bytes = new Uint8Array(end - start);
  let filled = 0;
  while (filled < bytes.length) {
    const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, start + filled);
    if (bytesRead === 0) {
      throw new Error("The file ended early");
    }
    filled += bytesRead;
  }
  return bytes.buffer;
};

/** An open file as upload-core reads one. */
const sourceOf = (handle: FileHandle, size: number): FileSource => ({
  size,
  slice: (start, end) => ({ arrayBuffer: async () => await readFully(handle, start, end) }),
});

const NS_PER_MS = 1_000_000n;
const modified = (mtimeNs: bigint) => Math.max(Number(mtimeNs / NS_PER_MS), 0);

// One look at the file, so its parts can't disagree. The stamp changes when
// anything touches the file, the change time included.
const look = async (handle: FileHandle) => {
  const { ctimeNs, ino, mtimeNs, size } = await handle.stat({ bigint: true });
  return {
    modifiedAt: modified(mtimeNs),
    size: Number(size),
    stamp: [ino, size, mtimeNs, ctimeNs].join(":"),
  };
};

/** A source file held open, as upload-core reads it, with its identity when it was opened. */
export const openSource = Effect.fn("Source.open")(
  function* openSource(path: string) {
    const handle = yield* Effect.acquireRelease(
      Effect.tryPromise({ catch: deviceFailed, try: async () => await open(path, "r") }),
      (held) =>
        Effect.ignore(
          Effect.tryPromise({ catch: deviceFailed, try: async () => await held.close() }),
          { log: true },
        ),
    );
    const { modifiedAt, size, stamp } = yield* Effect.tryPromise({
      catch: deviceFailed,
      try: async () => await look(handle),
    });
    return {
      file: sourceOf(handle, size),
      handle,
      modifiedAt,
      stamp,
      untouched: async () => (await look(handle)).stamp === stamp,
    };
  },
  // The error's message has the path in it, and paths stay out of logs.
  Effect.mapError(({ cause }): Problem => (isMissing(cause) ? "missing" : "unreadable")),
);
export type Source = Effect.Success<ReturnType<typeof openSource>>;

/**
 * Bytes `start` to `end` as a request body, one chunk in memory at a time. The
 * last chunk leaves only if nothing touched the file since it was opened, so
 * storage never completes a request that mixes two versions of it. `allow`
 * says how many of the bytes asked for may go now, once some may.
 */
export const bodyOf = (
  source: Source,
  path: string,
  range: { readonly end: number; readonly start: number },
  allow: (most: number) => Promise<number>,
  onRead: (bytes: number) => void,
) => {
  const md5 = createHash("md5");
  let at = range.start;
  let trouble: Blocked | Stalled | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull: async (controller) => {
        if (at >= range.end) {
          controller.close();
          return;
        }
        const allowed = await allow(Math.min(CHUNK, range.end - at));
        // The adapter edge: a throw here is all fetch hears, and it can't say
        // whether the disk or the network failed.
        try {
          const bytes = new Uint8Array(await source.file.slice(at, at + allowed).arrayBuffer());
          at += bytes.byteLength;
          if (at >= range.end && !(await source.untouched())) {
            // The next attempt looks at the file again and says what changed.
            trouble = new Stalled({ reason: "busy" });
            throw trouble;
          }
          md5.update(bytes);
          onRead(bytes.byteLength);
          controller.enqueue(bytes);
        } catch (error) {
          trouble ??= new Blocked({ file: path, problem: "unreadable" });
          throw error;
        }
      },
    },
    { highWaterMark: 0 },
  );
  return { md5, stream, trouble: () => trouble };
};

interface Found {
  readonly bytes: number;
  readonly files: { readonly path: string; readonly source: string }[];
  readonly skipped: number;
}

/** Every file under the picked paths. A folder keeps its own name in front. */
export const find = async (paths: readonly string[]): Promise<Found> => {
  const files: Found["files"] = [];
  let bytes = 0;
  let skipped = 0;
  const visit = async (folder: string, inside: string) => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const source = join(folder, entry.name);
      const path = `${inside}/${entry.name}`;
      // One over the cap is enough to refuse, however big the folder is.
      if (files.length > maxFiles) {
        return;
      }
      if (isSkipped(entry.name)) {
        continue;
      }
      if (entry.isDirectory()) {
        await visit(source, path);
      } else if (entry.isFile()) {
        files.push({ path, source });
        bytes += (await stat(source)).size;
      } else {
        // A link can lead anywhere, back up this tree included.
        skipped += 1;
      }
    }
  };
  for (const picked of paths) {
    const source = resolve(picked);
    const details = await stat(source);
    if (details.isDirectory()) {
      await visit(source, basename(source));
    } else if (details.isFile()) {
      files.push({ path: basename(source), source });
      bytes += details.size;
    } else {
      skipped += 1;
    }
  }
  return { bytes, files, skipped };
};

/** What the picked paths would send, or why they can't be. */
export const inspect = Effect.fn("Source.inspect")(function* inspect(paths: readonly string[]) {
  const found = yield* Effect.tryPromise({
    catch: () => new CannotSend({ reason: "unreadable" }),
    try: async () => await find(paths),
  });
  if (found.files.length === 0) {
    return yield* new CannotSend({ reason: "empty" });
  }
  const checked: Effect.Effect<void, DeliveryRefused> = checkFiles(found.files);
  yield* Effect.mapError(checked, ({ reason }) => new CannotSend({ reason }));
  return { ...found, title: deliveryTitle(found.files) };
});

// Unfinished downloads and what programs and systems keep for themselves.
const UNFINISHED =
  /^(?:\.|~\$)|~$|^(?:desktop\.ini|lost\+found|\$recycle\.bin|system volume information)$|\.(?:!qb|!ut|aria2|bc!|crdownload|download|filepart|opdownload|part|partial|temp|tmp)$/iu;

/** Names a send folder never sends: hidden, temporary and partly downloaded files. */
export const isLeftOut = (name: string) => isSkipped(name) || UNFINISHED.test(name);

const digest = (lines: readonly string[]) =>
  createHash("sha256").update(lines.toSorted().join("\n")).digest("hex");

/** What tells one version of these files from another. The name they are all under doesn't count. */
export const stampOf = (
  files: readonly { readonly modifiedAt: number; readonly path: string; readonly size: number }[],
) =>
  digest(
    files.map(({ modifiedAt, path, size }) =>
      [path.split("/").slice(1).join("/"), size, modifiedAt].join("\0"),
    ),
  );

/** What is in these files, whatever the name they are all under and their dates. */
export const printOf = (files: readonly NewUploadFile[]) =>
  digest(
    files.map(({ fingerprint: { sha256 }, path, size }) =>
      [path.split("/").slice(1).join("/"), size, sha256].join("\0"),
    ),
  );

/** What stays the same when something in a send folder gets another name. Not every disk has it. */
export const inodeOf = async (folder: string, item: string) => {
  try {
    const { ino } = await lstat(join(folder, item), { bigint: true });
    return ino === 0n ? null : String(ino);
  } catch {
    return null;
  }
};

/**
 * One item of a send folder as it is this moment. `pulse` differs whenever
 * anything in it was touched, and counts what is left out too: a copy often
 * grows under a temporary name first.
 */
export const survey = async (folder: string, item: string) => {
  const files: { modifiedAt: number; path: string; size: number; source: string }[] = [];
  const seen: string[] = [];
  const visit = async (source: string, path: string, name: string) => {
    const details = await lstat(source, { bigint: true });
    const { ctimeNs, mtimeNs, size } = details;
    seen.push([path, size, mtimeNs, ctimeNs].join("\0"));
    if (isLeftOut(name)) {
      return;
    }
    if (details.isDirectory()) {
      for (const inside of await readdir(source)) {
        // One over the cap is enough to refuse, however big the folder is.
        if (files.length <= maxFiles && !isSkipped(inside)) {
          await visit(join(source, inside), `${path}/${inside}`, inside);
        }
      }
    } else if (details.isFile()) {
      files.push({ modifiedAt: modified(mtimeNs), path, size: Number(size), source });
    }
  };
  await visit(join(folder, item), item, item);
  return { files, pulse: digest(seen), stamp: stampOf(files) };
};

/** Fixes a file's identity and picks its transfer id. */
export const identify = ({ path, source }: Found["files"][number]) =>
  Effect.gen(function* identify() {
    const opened = yield* openSource(source);
    const print = yield* fingerprint(opened.file);
    if (!(yield* Effect.tryPromise({ catch: deviceFailed, try: opened.untouched }))) {
      return yield* new CannotSend({ reason: "unreadable" });
    }
    return {
      fingerprint: print,
      id: TransferId.make(crypto.randomUUID()),
      modifiedAt: opened.modifiedAt,
      path,
      size: opened.file.size,
      source,
    } satisfies NewUploadFile;
  }).pipe(
    Effect.scoped,
    Effect.mapError(() => new CannotSend({ reason: "unreadable" })),
  );

/** The same for a file somebody agreed to send, which it still has to be. */
export const identifyListed = Effect.fn("Source.identifyListed")(
  function* identifyListed(file: ListedFile) {
    const real = yield* Effect.tryPromise({
      catch: deviceFailed,
      try: async () => await realpath(file.source),
    });
    const found = yield* identify(file);
    if (real !== file.source || found.size !== file.size || found.modifiedAt !== file.modifiedAt) {
      return yield* new CannotSend({ reason: "changed" });
    }
    return found;
  },
  Effect.mapError(() => new CannotSend({ reason: "changed" })),
);
