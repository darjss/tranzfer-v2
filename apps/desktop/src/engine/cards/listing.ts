import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import * as Effect from "effect/Effect";

import { disk } from "./disk";
import type { Problem } from "./verdict";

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
 * with one more clip on it.
 */
export const fingerprintOf = ({ files, folders }: Listing) => {
  const lines = files.map(({ modifiedNs, path, size }) => [path, size, modifiedNs.toString()]);
  return createHash("sha256")
    .update(JSON.stringify([lines, folders]))
    .digest("hex")
    .slice(0, 32);
};
