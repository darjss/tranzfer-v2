import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import * as Effect from "effect/Effect";

import type { Problem as Trouble } from "../../shared/cards";
import { disk } from "./disk";

/** One thing that went wrong. No path means the whole folder. */
interface Problem {
  readonly path: string | null;
  readonly what: Trouble["what"];
}

// What macOS and Windows keep at the top of a card for themselves. They may lock
// these and change them at any time, and a camera never writes there.
export const SYSTEM_FOLDERS = [
  "$RECYCLE.BIN",
  ".DocumentRevisions-V100",
  ".Spotlight-V100",
  ".TemporaryItems",
  ".Trashes",
  ".fseventsd",
  "System Volume Information",
];

/** The system folder a path is in, or is. The name only counts at the top of the card. */
export const systemFolderOf = (path: string) =>
  SYSTEM_FOLDERS.find((name) => path === name || path.startsWith(`${name}/`));

interface Stamp {
  /** Moves when anything touches the file, even something that puts the old time back. */
  readonly changedNs: bigint;
  readonly modifiedNs: bigint;
  readonly size: number;
}

export interface ListedFile extends Stamp {
  readonly path: string;
}

export interface Listing {
  readonly files: readonly ListedFile[];
  readonly folders: readonly string[];
  readonly problems: readonly Problem[];
}

export const stampOf = (stats: {
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly size: bigint;
}): Stamp => ({
  changedNs: stats.ctimeNs,
  modifiedNs: stats.mtimeNs,
  size: Number(stats.size),
});

export const isSameStamp = (a: Stamp, b: Stamp) =>
  a.size === b.size && a.modifiedNs === b.modifiedNs && a.changedNs === b.changedNs;

/**
 * Everything under a folder, hidden files and empty folders included. A link or
 * a device is a problem and not a file: a link can lead off the card.
 */
export const list = Effect.fn("Cards.list")(function* list(root: string) {
  const files: ListedFile[] = [];
  const folders: string[] = [];
  const problems: Problem[] = [];
  const unreadable = (path: string | null) =>
    Effect.sync(() => {
      problems.push({ path, what: "unreadable" });
    });
  const pending: (string | null)[] = [null];
  for (const folder of pending) {
    yield* Effect.gen(function* listFolder() {
      const entries = yield* disk(
        async () => await readdir(join(root, folder ?? ""), { withFileTypes: true }),
      );
      for (const entry of entries) {
        const path = folder === null ? entry.name : `${folder}/${entry.name}`;
        if (entry.isDirectory()) {
          folders.push(path);
          pending.push(path);
        } else if (entry.isFile()) {
          yield* disk(async () => await lstat(join(root, path), { bigint: true })).pipe(
            Effect.map((stats) => {
              files.push({ ...stampOf(stats), path });
            }),
            Effect.catchTag("DiskError", () => unreadable(path)),
          );
        } else {
          problems.push({ path, what: "notAFile" });
        }
      }
    }).pipe(Effect.catchTag("DiskError", () => unreadable(folder)));
  }
  return {
    files: files.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
    folders: folders.toSorted(),
    problems,
  } satisfies Listing;
});

/** What happened to the card between two looks at it. */
export const changesBetween = (before: Listing, after: Listing) => {
  const problems: Problem[] = [];
  const left = new Map(after.files.map((file) => [file.path, file]));
  for (const file of before.files) {
    const now = left.get(file.path);
    left.delete(file.path);
    if (now === undefined) {
      problems.push({ path: file.path, what: "vanished" });
    } else if (!isSameStamp(file, now)) {
      problems.push({ path: file.path, what: "changed" });
    }
  }
  const [foldersBefore, foldersAfter] = [new Set(before.folders), new Set(after.folders)];
  for (const path of foldersBefore.difference(foldersAfter)) {
    problems.push({ path, what: "vanished" });
  }
  for (const path of [...left.keys(), ...foldersAfter.difference(foldersBefore)]) {
    problems.push({ path, what: "appeared" });
  }
  return [...problems, ...after.problems];
};

/**
 * Names one card in one state, so an interrupted copy is only picked up by the
 * card it came from. Two cards called "Untitled" differ, and so does a card
 * with one more clip on it. System folders change when a card is only connected.
 */
export const fingerprintOf = ({ files, folders }: Listing) => {
  const lines = files.flatMap(({ modifiedNs, path, size }) =>
    systemFolderOf(path) === undefined ? [[path, size, modifiedNs.toString()]] : [],
  );
  const named = folders.filter((path) => systemFolderOf(path) === undefined);
  return createHash("sha256")
    .update(JSON.stringify([lines, named]))
    .digest("hex")
    .slice(0, 32);
};
