import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  stat,
  statfs,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, parse } from "node:path";

import { maxNameBytes } from "@tranzfer/contracts";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Problem } from "../shared/transfers";
import { Blocked } from "./trouble";

// The folder a person picked to receive files in. Every name in here came from
// somebody else, so nothing is overwritten and nothing leaves the folder.

/** What downloads leave free on the disk for everything else on it. */
const RESERVE = 100_000_000;

const Failure = Schema.Struct({ code: Schema.String });
const codeOf = Schema.decodeUnknownOption(Failure);

const problemOf = Match.type<string>().pipe(
  Match.withReturnType<Problem>(),
  Match.whenOr("EDQUOT", "ENOSPC", () => "diskFull"),
  // FAT stops at 4 GiB.
  Match.when("EFBIG", () => "tooBig"),
  // A disk that was pulled out reports any of these.
  Match.whenOr("EIO", "ENODEV", "ENOENT", "ENOTDIR", "ENXIO", () => "folderGone"),
  Match.orElse(() => "unwritable"),
);

/** Runs one step on the disk. What goes wrong there is for a person to solve, not for a retry. */
export const onDisk = async <A>(path: string | null, run: () => Promise<A>) => {
  // The adapter edge. The error's message has a local path in it, so only its
  // code goes further.
  try {
    return await run();
  } catch (error) {
    if (error instanceof Blocked) {
      throw error;
    }
    throw new Blocked({
      file: path,
      problem: Option.match(codeOf(error), {
        onNone: () => "unwritable",
        onSome: ({ code }) => problemOf(code),
      }),
    });
  }
};

const isCode = (...codes: readonly string[]) =>
  Schema.is(Schema.Struct({ code: Schema.Literals(codes) }));
const isMissing = isCode("ENOENT", "ENOTDIR");
const isTaken = isCode("EEXIST");
// exFAT, FAT and some network disks have no hard links, and each says so its own way.
const hasNoLinks = isCode(
  "EACCES",
  "EISDIR",
  "EMLINK",
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
  "UNKNOWN",
);

const unlessMissing = async <A>(run: Promise<A>) => {
  try {
    return await run;
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }
    throw error;
  }
};

// Windows opens a device for these names, with or without an extension.
const DEVICE =
  /^(?:aux|con|conin\$|conout\$|nul|prn|(?:com|lpt)[\d\u00B9\u00B2\u00B3])(?:$|[ .:])/iu;

/** A sender's name as this system can hold it. The contract already refused paths and controls. */
export const localName = (name: string, platform: NodeJS.Platform = process.platform) => {
  if (platform !== "win32") {
    return name;
  }
  // Windows drops a trailing dot or space, and a colon opens a hidden stream.
  const safe = name.replaceAll(/[<>:"|?*]/gu, "_").replace(/[ .]$/u, "_");
  return DEVICE.test(safe) ? `_${safe}` : safe;
};

/** The name with its tail, cut before the tail to a length every disk takes. */
const fit = (name: string, tail: string) => {
  const letters = Array.from(new Intl.Segmenter().segment(name), ({ segment }) => segment);
  while (Buffer.byteLength(letters.join("") + tail) > maxNameBytes) {
    letters.pop();
  }
  return letters.join("") + tail;
};

/** `clip.mov`, `clip (2).mov`. */
const numbered = (name: string, copy: number) => {
  const { ext, name: stem } = parse(name);
  const kept = Buffer.byteLength(ext) > maxNameBytes / 2 ? "" : ext;
  return fit(kept === ext ? stem : name, `${copy === 1 ? "" : ` (${copy})`}${kept}`);
};

// macOS and Windows treat these spellings as one file, and a folder made here
// may end up there.
const spelling = (name: string) => name.normalize("NFC").toLowerCase();

const syncFolder = async (folder: string) => {
  // Windows has no handle for a folder and writes its entries through.
  if (process.platform === "win32") {
    return;
  }
  const handle = await open(folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

/** Where the disk that holds this folder is mounted. */
export const mountOf = async (folder: string) => {
  const { dev } = await stat(folder);
  let at = folder;
  while (dirname(at) !== at && (await stat(dirname(at))).dev === dev) {
    at = dirname(at);
  }
  return at;
};

/**
 * The picked folder's real path. It is never created here: a missing one is a
 * disk that is out. So is one on another `mount` than when it was picked: a disk
 * can leave an empty folder of the same name behind.
 */
export const findFolder = async (folder: string, mount: string | null) => {
  const real = await realpath(folder);
  if (!(await stat(real)).isDirectory() || (mount !== null && (await mountOf(real)) !== mount)) {
    throw new Blocked({ file: null, problem: "folderGone" });
  }
  return real;
};

/**
 * Makes a new folder in `root` for a version's files, `Wedding (version 2)`, and
 * puts them in it under the names their sender gave them. Among files that were
 * there before, a changed clip would be called `clip (2).mov`, and a project
 * would open the old one.
 */
export const inOwnFolder = async <A extends { readonly path: string }>(
  root: string,
  files: readonly A[],
  title: string,
  version: number,
) => {
  const top = files[0]?.path.split("/")[0] ?? "";
  const shared = files.every(({ path }) => path.startsWith(`${top}/`));
  // A title may hold what a folder's name may not.
  const name = (shared ? top : title).replaceAll(/[/\\\p{Cc}\p{Bidi_Control}]/gu, "_");
  for (let copy = 1; ; copy += 1) {
    const tail = ` (version ${version})${copy === 1 ? "" : ` (${copy})`}`;
    const folder = localName(fit(name, tail));
    try {
      await mkdir(join(root, folder));
    } catch (error) {
      if (isTaken(error)) {
        continue;
      }
      throw error;
    }
    await syncFolder(root);
    return files.map((file) => ({
      ...file,
      path: `${folder}/${shared ? file.path.slice(top.length + 1) : file.path}`,
    }));
  }
};

/** An empty folder where files should be is the mount point of a disk that is out. */
export const isEmpty = async (folder: string) => (await readdir(folder)).length === 0;

/** Refuses when `needed` more bytes wouldn't leave the disk room to breathe. */
export const checkSpace = async (folder: string, needed: number, path: string | null) => {
  const { bavail, blocks, bsize } = await statfs(folder);
  // Some network disks report no size at all.
  if (blocks > 0 && bavail * bsize < needed + RESERVE) {
    throw new Blocked({ file: path, problem: "diskFull" });
  }
};

/**
 * The folder for `path` inside `root`, made where it is missing. Only real
 * folders are entered: a file or a link of that name could lead anywhere, so
 * the delivery gets a folder of its own beside it. One caller at a time.
 */
export const enterFolders = async (root: string, path: string) => {
  let at = root;
  for (const segment of path.split("/").slice(0, -1)) {
    const inside = at;
    for (let copy = 1; at === inside; copy += 1) {
      const candidate = join(inside, numbered(localName(segment), copy));
      const found = await unlessMissing(lstat(candidate));
      if (found === undefined) {
        await mkdir(candidate);
        await syncFolder(inside);
        at = candidate;
      } else if (found.isDirectory()) {
        at = candidate;
      }
    }
  }
  return at;
};

const FOLLOW_NO_LINK = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;

/**
 * Puts a renamed file on the disk under its new name. FAT keeps the size and
 * the place of the bytes in the name's own entry, so the sync from before the
 * rename doesn't cover the new one. The old name goes first: with both on the
 * disk, they share their bytes and deleting one ruins the other.
 */
export const syncLanding = async (target: string) => {
  const folder = dirname(target);
  await syncFolder(folder);
  // Windows flushes only what is open for writing.
  const handle = await open(target, constants.O_RDWR | FOLLOW_NO_LINK);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncFolder(folder);
};

/** The unfinished file, cut back to the bytes known to be on the disk. Undefined when they aren't there. */
export const openPart = async (temp: string, bytes: number) => {
  const create = bytes === 0 ? constants.O_CREAT : 0;
  const handle = await unlessMissing(open(temp, constants.O_RDWR | FOLLOW_NO_LINK | create, 0o666));
  if (handle === undefined) {
    return;
  }
  if ((await handle.stat()).size < bytes) {
    await handle.close();
    return;
  }
  await handle.truncate(bytes);
  return handle;
};

/** Opens a landed file to check it, never to change it. */
export const openLanded = async (target: string) =>
  await unlessMissing(open(target, constants.O_RDONLY | FOLLOW_NO_LINK));

export const writeFully = async (handle: FileHandle, bytes: Uint8Array, at: number) => {
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      written,
      bytes.byteLength - written,
      at + written,
    );
    written += bytesWritten;
  }
};

/** A file that was saved before, to copy from. Undefined when it isn't there in that size. */
export const openSaved = async (path: string, size: number) => {
  const found = await unlessMissing(lstat(path));
  // Opening a pipe would wait forever.
  return found?.isFile() === true && found.size === size ? await openLanded(path) : undefined;
};

/**
 * Copies a saved file to `temp` without using room for it: the disk keeps the
 * bytes once until either file changes. False where the disk can't, and on any
 * other trouble, which copying byte for byte then names.
 */
export const cloneTo = async (saved: string, temp: string) => {
  await dropPart(temp);
  try {
    await copyFile(saved, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
    // It has the old file's mode, and a read-only one couldn't be flushed.
    await chmod(temp, 0o644);
    return true;
  } catch {
    return false;
  }
};

const COPY_CHUNK = 8 * 1024 * 1024;

/** Copies a saved file byte for byte. False when it ended early or can't be read. */
export const copyInto = async (
  saved: FileHandle,
  part: FileHandle,
  size: number,
  signal: AbortSignal,
) => {
  const chunk = new Uint8Array(COPY_CHUNK);
  for (let at = 0; at < size;) {
    signal.throwIfAborted();
    let read = 0;
    // Trouble with the old file only means it can't be used.
    try {
      ({ bytesRead: read } = await saved.read(chunk, 0, Math.min(COPY_CHUNK, size - at), at));
    } catch {
      return false;
    }
    if (read === 0) {
      return false;
    }
    await writeFully(part, chunk.subarray(0, read), at);
    at += read;
  }
  return true;
};

/** Gives `temp` the name `target`, safely on the disk, unless something has it. Never replaces a file. */
const claim = async (temp: string, target: string) => {
  try {
    await link(temp, target);
  } catch (error) {
    if (isTaken(error)) {
      return false;
    }
    if (!hasNoLinks(error)) {
      throw error;
    }
    // Without links an empty file holds the name for the rename to replace.
    // Dying between the two leaves that empty file, and the next run lands
    // beside it.
    try {
      await (await open(target, "wx")).close();
    } catch (failure) {
      if (isTaken(failure)) {
        return false;
      }
      throw failure;
    }
    await rename(temp, target);
    await syncLanding(target);
    return true;
  }
  await unlink(temp);
  await syncFolder(dirname(target));
  return true;
};

/**
 * Moves a finished file to its name, or the first free ` (2)` of it. `record`
 * runs before each try, so a run that dies in between knows where to look. One
 * caller at a time, so two deliveries never pick the same name.
 */
export const land = async (temp: string, name: string, record: (target: string) => void) => {
  const folder = dirname(temp);
  const taken = new Set((await readdir(folder)).map(spelling));
  for (let copy = 1; ; copy += 1) {
    const candidate = numbered(localName(name), copy);
    if (!taken.has(spelling(candidate))) {
      const target = join(folder, candidate);
      record(target);
      if (await claim(temp, target)) {
        return;
      }
    }
  }
};

/** Finishes a landing that died after the file got its name and before it lost the old one. */
export const finishLanding = async (temp: string, target: string) => {
  const [from, to] = [await unlessMissing(lstat(temp)), await unlessMissing(lstat(target))];
  // Only a real link may lose a name. FAT has none and makes its inode numbers
  // up, so there two equal ones can be a rename that a power cut left half done.
  if (
    from === undefined ||
    to === undefined ||
    from.nlink < 2 ||
    from.ino !== to.ino ||
    from.dev !== to.dev
  ) {
    return false;
  }
  await unlink(temp);
  await syncFolder(dirname(target));
  return true;
};

/** Deletes an unfinished file this app made. */
export const dropPart = async (temp: string) => {
  await unlessMissing(unlink(temp));
};

/** What to point at in the file manager: the file, or the delivery's own folder around it. */
export const landmark = (root: string, target: string) => {
  let at = target;
  while (dirname(at) !== root && dirname(at) !== at) {
    at = dirname(at);
  }
  return dirname(at) === root ? at : target;
};

export const nameOf = (folder: string) => basename(folder) || folder;
