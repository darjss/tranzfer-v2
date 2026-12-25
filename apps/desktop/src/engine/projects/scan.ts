import { realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, parse } from "node:path";

import { checkFiles, maxFiles } from "@tranzfer/contracts";
import { deliveryTitle } from "@tranzfer/upload-core";
import * as Effect from "effect/Effect";

import type {
  MissingFile,
  ProjectExtra,
  ProjectFile,
  ProjectHelp,
  ScanProgress,
} from "../../shared/projects";
import { CannotSend } from "../../shared/transfers";
import { find } from "../source";
import type { OnDisk } from "./disk";
import { readProject } from "./index";
import type { ReadProject } from "./index";
import { isIn, isShared, layOut, unique } from "./layout";
import { keyOf, kindOf, nameOf } from "./locate";
import { foldName } from "./stored-path";
import type { UnreadableProject } from "./unreadable-project";

/** Rows the window gets of a list that could have a hundred thousand. */
const ROWS = 200;

type Used = ReadProject["files"][number];

// A RED clip has a folder to itself, so the folder that counts is around it.
const folderOf = ({ real }: OnDisk) => {
  const folder = dirname(real);
  return foldName(extname(folder)) === ".rdc" ? dirname(folder) : folder;
};

/**
 * Says for a file whether sending it needs a yes. The project may come from
 * someone who wants a file from this computer, so what it names proves nothing.
 */
const doubts = (folder: string, used: readonly Used[], lookIn: readonly string[]) => {
  const media = new Map<string, Set<string>>();
  for (const { found } of used) {
    if (found !== undefined && kindOf(found.file) === "media") {
      const at = folderOf(found.file);
      media.set(at, (media.get(at) ?? new Set()).add(found.file.real));
    }
  }
  // A project saved right in a home folder doesn't make all of it the project's.
  const isOwn = (path: string) =>
    isShared(folder) ? dirname(path) === folder : isIn(path, folder);
  const isKnown = (file: OnDisk) =>
    isOwn(file.real) ||
    lookIn.some((picked) => isIn(file.real, picked)) ||
    (media.get(folderOf(file))?.size ?? 0) > 1;
  return {
    isOwn,
    of: (file: OnDisk) => {
      const kind = kindOf(file);
      if (kind !== "media") {
        return kind;
      }
      return isKnown(file) ? null : "elsewhere";
    },
  };
};

const byFolder = (projects: readonly ReadProject[]) =>
  Map.groupBy(projects, ({ project }) => project.folder).values();

/** What the projects of one folder need, laid out together so they share it. */
const listProjects = (
  projects: readonly ReadProject[],
  taken: Set<string>,
  lookIn: readonly string[],
) => {
  const [first] = projects;
  if (first === undefined) {
    return [];
  }
  const used = projects.flatMap(({ files }) => files);
  const { folder } = first.project;
  const doubt = doubts(folder, used, lookIn);
  const listed = new Map<
    string,
    Omit<ProjectFile, "path"> & Pick<OnDisk, "device" | "spot"> & { atRelative: boolean }
  >();
  const add = (
    file: OnDisk,
    {
      ask,
      atRelative,
      moved,
      of,
      role,
    }: Pick<ProjectFile, "ask" | "moved" | "of" | "role"> & { atRelative: boolean },
  ) => {
    // Two clips of one file, or a project that is also in another one.
    if (!listed.has(file.spot)) {
      const { device, modifiedAt, onlineOnly, real, size, spot } = file;
      listed.set(spot, {
        ask,
        atRelative,
        device,
        modifiedAt,
        moved,
        of,
        onlineOnly,
        outside: !doubt.isOwn(real),
        role,
        size,
        source: real,
        spot,
      });
    }
  };
  for (const { project } of projects) {
    add(project.file, {
      ask: null,
      atRelative: true,
      moved: false,
      of: project.file.real,
      role: "project",
    });
  }
  for (const { found, role, status } of used) {
    if (found !== undefined) {
      const { atRelative, file, parts } = found;
      // Picking a file by hand is a yes to where it is. Not to what a link of
      // that name leads to, because only the link was in sight.
      const doubted = doubt.of(file);
      const isPicked = status === "chosen" && file.real === file.spot;
      const ask = isPicked && doubted === "elsewhere" ? null : doubted;
      add(file, { ask, atRelative, moved: status === "moved", of: file.real, role });
      for (const part of parts) {
        // A link among the parts can lead to anything.
        const isBeside = dirname(part.real) === dirname(file.real);
        add(part, {
          ask: isBeside ? ask : "other",
          atRelative,
          moved: false,
          of: isBeside ? file.real : part.real,
          role: "companion",
        });
      }
    }
  }
  const top = unique(parse(first.project.file.spot).name, taken);
  taken.add(foldName(top));
  const files = [...listed.values()];
  const places = layOut(top, { device: first.device, folder }, files);
  return files.map(({ atRelative: _atRelative, device: _device, spot, ...file }) => ({
    ...file,
    path: places.get(spot) ?? `${top}/${basename(spot)}`,
  }));
};

const missingFrom = (projects: readonly ReadProject[]) => {
  const missing = new Map<string, MissingFile>();
  for (const { files, project } of projects) {
    for (const { candidates, embedded, found, offline, stored, title } of files) {
      if (found === undefined || found.framesMissing > 0) {
        const { framesMissing: frames } = found ?? { framesMissing: 0 };
        const key = keyOf(project.folder, stored);
        const name = nameOf(stored) || title;
        missing.set(key, { candidates, embedded, frames, key, name, offline, stored });
      }
    }
  }
  return [...missing.values()];
};

const extrasOf = (projects: readonly ReadProject[]) => {
  const extras = new Map<string, ProjectExtra>();
  for (const { kind, name } of projects.flatMap(({ extras: some }) => some)) {
    // Bars, mattes and titles are made by Premiere wherever the project opens.
    if (kind !== "generated") {
      extras.set(`${kind} ${name}`, { kind, name });
    }
  }
  return [...extras.values()].slice(0, ROWS);
};

/** Files that were picked along with the projects, unless a project has them already. */
const alongside = async (paths: readonly string[], have: ReadonlySet<string>) => {
  const { files, skipped } = await find(paths);
  const picked: ProjectFile[] = [];
  for (const { path, source: at } of files) {
    const source = await realpath(at);
    if (!have.has(source)) {
      const { blocks, mtimeNs, size } = await stat(source, { bigint: true });
      picked.push({
        ask: null,
        modifiedAt: Math.max(Number(mtimeNs / 1_000_000n), 0),
        moved: false,
        of: source,
        onlineOnly: size > 4096n && blocks === 0n,
        outside: false,
        path,
        role: "picked",
        size: Number(size),
        source,
      });
    }
  }
  return { picked, skipped };
};

const isPremiere = (path: string) => foldName(extname(path)) === ".prproj";

/** What sending the picked projects with everything they use would take. */
export const scan = Effect.fn("Projects.scan")(function* scan(
  paths: readonly string[],
  help: ProjectHelp,
  tell: (progress: ScanProgress) => void,
) {
  const unreadable: { name: string; reason: UnreadableProject["reason"] }[] = [];
  const others = paths.filter((path) => !isPremiere(path));
  const projects = yield* Effect.forEach(paths.filter(isPremiere), (path) =>
    readProject(path, help, tell).pipe(
      Effect.map((project) => [project]),
      Effect.catchTag("UnreadableProject", ({ reason }) =>
        Effect.sync(() => {
          unreadable.push({ name: basename(path), reason });
          others.push(path);
          return [];
        }),
      ),
    ),
  );
  const read = projects.flat();
  const taken = new Set(others.map((path) => foldName(basename(path))));
  const listed = [...byFolder(read)].flatMap((some) => listProjects(some, taken, help.lookIn));
  const { picked, skipped } = yield* Effect.tryPromise({
    catch: () => new CannotSend({ reason: "unreadable" }),
    try: () => alongside(others, new Set(listed.map(({ source }) => source))),
  });
  const files = [...listed, ...picked];
  if (files.length === 0) {
    return yield* new CannotSend({ reason: "empty" });
  }

  const sure = files.filter(({ ask }) => ask === null);
  // Too many with everything asked about is too many: a yes must not be cut short.
  const refusal = yield* checkFiles(files.length > maxFiles ? files : sure).pipe(
    Effect.as(null),
    Effect.catchTag("DeliveryRefused", ({ reason }) => Effect.succeed(reason)),
  );
  const used = read.flatMap((project) => project.files);
  const missing = missingFrom(read);
  return {
    bytes: sure.reduce((total, { size }) => total + size, 0),
    fileCount: sure.length,
    project: {
      cards: used
        .flatMap(({ found, stored }) => (found?.card === undefined ? [] : nameOf(stored)))
        .slice(0, ROWS),
      denied: read.some(({ denied }) => denied),
      extras: extrasOf(read),
      files: files.slice(0, maxFiles + 1),
      missing: missing.slice(0, ROWS),
      missingCount: missing.length,
      names: read.map(({ project }) => basename(project.file.spot)),
      refusal,
      searchCut: read.some(({ searchCut }) => searchCut),
      unreadable,
    },
    skipped,
    title: deliveryTitle(sure),
  };
});
