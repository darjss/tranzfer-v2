import { basename, dirname, extname, join } from "node:path";

import type { Disk, OnDisk } from "./disk";
import type { Reference } from "./premiere";
import { foldName, parseStoredPath } from "./stored-path";

const FRAMES = 1_000_000;

const projects = new Set([".aegraphic", ".aep", ".aepx", ".mogrt", ".prproj"]);
// Pictures, sound, LUTs, captions and fonts. A type that isn't here only costs a question.
const mediaTypes = new Set(
  `3dl 3gp aac ac3 ai aif aiff ari arx avi avif bmp braw cin crm csp cube dng dpx dv eps exr flac gif hdr
  heic heif itx jpeg jpg look lut m2t m2ts m2v m4a m4v mcc mkv mov mp3 mp4 mpeg mpg mts mxf nev ogg
  opus otf png psb psd r3d scc srt stl svg tga tif tiff ts ttc ttf ttml vob vtt wav webm webp wma
  wmv`
    .split(/\s+/u)
    .map((extension) => `.${extension}`),
);
/** What a file is by its name, after symlinks. Nothing is opened to find out. */
export const kindOf = ({ real }: OnDisk) => {
  const extension = foldName(extname(real));
  if (projects.has(extension)) {
    return "project" as const;
  }
  return mediaTypes.has(extension) ? ("media" as const) : ("other" as const);
};

const sidecars = [".xmp", ".sidecar", ".rmd", ".xml", "m01.xml", ".cpi", ".bim", ".ppn", ".smi"];

const uniqueFiles = (files: readonly (OnDisk | undefined)[]) => {
  const unique = new Map<string, OnDisk>();
  for (const file of files) {
    if (file !== undefined && !unique.has(file.real)) {
      unique.set(file.real, file);
    }
  }
  return [...unique.values()];
};

const lookAll = async (disk: Disk, paths: readonly (string | undefined)[]) => {
  const files: (OnDisk | undefined)[] = [];
  for (const path of new Set(paths)) {
    files.push(path === undefined ? undefined : await disk.look(path));
  }
  return uniqueFiles(files);
};

const sameTail = (path: string, parts: readonly string[]) => {
  const own = path.split(/[\\/]/u).toReversed();
  const stored = parts.toReversed();
  const differs = stored.findIndex((part, at) => foldName(part) !== foldName(own[at] ?? ""));
  return differs === -1 ? stored.length : differs;
};

/** The file's own name in a path as the project stores it. */
export const nameOf = (stored: string) =>
  parseStoredPath(stored)?.parts.at(-1) ?? stored.split(/[\\/]/u).at(-1) ?? "";

/**
 * Names a stored file among those of several projects. A relative path means
 * another file in another folder.
 */
export const keyOf = (folder: string, stored: string) =>
  parseStoredPath(stored) === undefined ? `${folder}\n${stored}` : stored;

/**
 * Finds one stored file, trying the surest place first and stopping at a hit.
 * `lookIn` are folders the person pointed at, where the name alone will do.
 */
export const locate = async (
  disk: Disk,
  { other, relative, stored }: Reference,
  lookIn: readonly string[],
) => {
  const full = [stored, ...other].flatMap((path) => parseStoredPath(path) ?? []);
  const name = nameOf(stored);
  const found = (hits: readonly OnDisk[]) => {
    const [hit] = hits;
    if (hit === undefined) {
      return;
    }
    const sure = hits.length === 1 && foldName(basename(hit.at)) === foldName(name);
    return sure
      ? { candidates: [], file: hit, status: "moved" as const }
      : {
          candidates: hits.map(({ at }) => at),
          file: undefined,
          status: "ambiguous" as const,
        };
  };

  const [native, ...recorded] = full.map((path) => disk.native(path));
  const exact = await lookAll(disk, [native, native?.normalize("NFC"), native?.normalize("NFD")]);
  if (exact[0] !== undefined) {
    return { candidates: [], file: exact[0], status: "found" as const };
  }
  const nearby =
    found(await lookAll(disk, recorded)) ??
    found(
      await lookAll(
        disk,
        [...relative].map((path) => disk.relative(path)),
      ),
    ) ??
    found(
      await lookAll(
        disk,
        // One name at a drive's root says too little to call it the same file.
        full
          .filter(({ parts }) => parts.length > 1)
          .flatMap(({ kind, parts, root }) => [
            ...disk.mounted.map((drive) => join(drive, ...parts)),
            // A Mac mounts \\server\share as /Volumes/share.
            ...(kind === "share"
              ? disk.mounted
                  .filter((drive) => foldName(root).endsWith(`\\${foldName(basename(drive))}`))
                  .map((drive) => join(drive, ...parts))
              : []),
          ]),
      ),
    );
  if (nearby !== undefined) {
    return nearby;
  }

  let searchCut = false;
  for (const folder of [...lookIn, disk.folder]) {
    const { cut, files } = await disk.search(folder);
    searchCut ||= cut;
    const scored = (files.get(foldName(name)) ?? []).map((path) => ({
      path,
      // Right beside the project is as good as a matching folder name.
      tail: Math.max(sameTail(path, full[0]?.parts ?? []), dirname(path) === disk.folder ? 2 : 0),
    }));
    const best = Math.max(0, ...scored.map(({ tail }) => tail));
    const hits = await lookAll(
      disk,
      scored.filter(({ tail }) => tail === best).map(({ path }) => path),
    );
    const match = found(hits);
    if (match !== undefined) {
      return best > 1 || lookIn.includes(folder)
        ? match
        : {
            ...match,
            candidates: hits.map(({ at }) => at),
            file: undefined,
            status: "ambiguous" as const,
          };
    }
  }
  return { candidates: [], file: undefined, searchCut, status: "missing" as const };
};

/** The card folder a clip sits in, when its clips can continue in other files. */
const cardOf = (path: string) => {
  const names = path.split(/[\\/]/u);
  const at = names.findIndex((name) => /^(?:AVCHD|BDMV|BPAV|CONTENTS|M4ROOT|XDROOT)$/iu.test(name));
  return at === -1 ? undefined : names.slice(0, at + 1).join(path.includes("\\") ? "\\" : "/");
};

const framesOf = async (disk: Disk, first: string, count: number) => {
  const [, prefix, digits = "", extension] = /^(.*?)(\d+)(\.[^.]+)$/u.exec(basename(first)) ?? [];
  const names = await disk.list(dirname(first));
  const wanted = Array.from({ length: Math.min(count, FRAMES) - 1 }, (_, at) => {
    const number = String(Number(digits) + at + 1).padStart(digits.length, "0");
    return names.get(foldName(`${prefix}${number}${extension}`));
  });
  return wanted.filter((name) => name !== undefined);
};

const companionsOf = async (disk: Disk, path: string) => {
  const names = await disk.list(dirname(path));
  const own = foldName(basename(path));
  if (foldName(dirname(path)).endsWith(".rdc")) {
    return [...names].flatMap(([folded, name]) => (folded === own ? [] : [name]));
  }
  const stem = foldName(basename(path, extname(path)));
  // Outside its folder, a RED clip is reel_001.R3D, reel_002.R3D and reel.RMD.
  const reel = own.endsWith(".r3d") ? stem.replace(/_\d{3}$/u, "") : stem;
  return [...names].flatMap(([folded, name]) => {
    const isPart = own.endsWith(".r3d") && /^_\d{3}\.r3d$/u.test(folded.slice(reel.length));
    const isSidecar = sidecars.some((end) => folded === stem + end || folded === reel + end);
    return folded !== own && ((folded.startsWith(reel) && isPart) || isSidecar) ? [name] : [];
  });
};

/** What has to travel with a found file. */
export const companions = async (disk: Disk, { frames }: Reference, file: OnDisk) => {
  const folder = dirname(file.at);
  const names =
    frames === undefined
      ? await companionsOf(disk, file.at)
      : await framesOf(disk, file.at, frames);
  const parts = await lookAll(
    disk,
    names.map((name) => join(folder, name)),
  );
  return {
    card: cardOf(file.at),
    framesMissing: frames === undefined ? 0 : Math.max(0, frames - 1 - parts.length),
    parts,
  };
};
