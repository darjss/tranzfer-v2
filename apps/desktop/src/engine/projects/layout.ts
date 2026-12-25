import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";

import type { OnDisk } from "./disk";
import { foldName } from "./stored-path";

// Premiere finds a moved project's media by its path from the project, and
// newer versions search the project's folder and the one above it. So whatever
// is close to the project keeps its place around it, and everything else goes
// into a folder beside the project. README.md has the evidence.

/** How many folders above the project media may sit and keep its place. */
const CLIMB = 2;
/** The same where only a search can find it, because no relative path leads there. */
const SEARCHED = 1;
const LINKED = "Linked media";

// Every other path here has its symlinks resolved, so this one has to match.
const home = existsSync(homedir()) ? realpathSync(homedir()) : homedir();

/** Whether `path` is `folder` or somewhere in it. */
export const isIn = (path: string, folder: string) =>
  path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** A folder that holds more than one person's or one job's things. */
export const isShared = (folder: string) =>
  isIn(home, folder) || dirname(folder) === folder || dirname(folder) === dirname(home);

const below = (path: string, folder: string) =>
  relative(folder, path)
    .split(sep)
    .filter((name) => name !== "");

const common = (folders: readonly string[]) =>
  folders.reduce((one, other) => {
    let shared = one;
    while (!isIn(other, shared) && dirname(shared) !== shared) {
      shared = dirname(shared);
    }
    return shared;
  });

/** `name`, or `name (2)` when a folder of that name is there already. */
export const unique = (name: string, used: ReadonlySet<string>) => {
  let free = name;
  for (let copy = 2; used.has(foldName(free)); copy += 1) {
    free = `${name} (${copy})`;
  }
  return free;
};

/**
 * The folders to keep whole, whose names go along and nothing above them: the
 * one folder everything is in, or the ones where the files' paths part.
 */
const roots = (folders: readonly string[]): readonly string[] => {
  const [first] = folders;
  if (first === undefined) {
    return [];
  }
  const shared = common(folders);
  if (!isShared(shared)) {
    return folders.includes(shared)
      ? [shared]
      : folders.map((folder) => join(shared, below(folder, shared)[0] ?? ""));
  }
  const inside = Map.groupBy(folders, (folder) => below(folder, shared)[0]);
  return [...inside].flatMap(([name, some]) => (name === undefined ? [shared] : roots(some)));
};

type Placed = Pick<OnDisk, "device" | "spot"> & { readonly atRelative: boolean };

/**
 * Where each file goes in the delivery, by its place on this computer. Never a
 * path from the root of a drive, nor the name of anyone's home folder.
 */
export const layOut = (
  top: string,
  project: { readonly device: number; readonly folder: string },
  files: readonly Placed[],
) => {
  const places = new Map<string, string>();
  const around = (file: Placed) => {
    const shared = common([project.folder, dirname(file.spot)]);
    // The home folder itself will do: its name stays here.
    const keeps =
      isIn(file.spot, project.folder) ||
      (file.device === project.device &&
        isIn(file.spot, shared) &&
        (shared === home || !isIn(home, shared)) &&
        below(project.folder, shared).length <= (file.atRelative ? CLIMB : SEARCHED));
    return keeps ? shared : undefined;
  };
  const near = files.flatMap((file) => around(file) ?? []);
  const root = common([project.folder, ...near]);
  for (const file of files) {
    if (around(file) !== undefined) {
      places.set(file.spot, [top, ...below(file.spot, root)].join("/"));
    }
  }

  const inProject = [top, ...below(project.folder, root)];
  const linked = unique(
    LINKED,
    new Set([...places.values()].map((path) => foldName(path.split("/")[inProject.length] ?? ""))),
  );
  const used = new Set<string>();
  const far = files.filter(({ spot }) => !places.has(spot));
  for (const some of Map.groupBy(far, ({ device }) => device).values()) {
    const folders = some.map(({ spot }) => dirname(spot));
    for (const folder of new Set(roots(folders))) {
      const name = unique(isShared(folder) ? "Files" : basename(folder), used);
      used.add(foldName(name));
      for (const { spot } of some) {
        // One root never lies in another, except in a shared folder, which
        // stands for the files directly in it.
        const isOwn = isShared(folder) ? dirname(spot) === folder : isIn(spot, folder);
        if (isOwn) {
          places.set(spot, [...inProject, linked, name, ...below(spot, folder)].join("/"));
        }
      }
    }
  }
  return places;
};
