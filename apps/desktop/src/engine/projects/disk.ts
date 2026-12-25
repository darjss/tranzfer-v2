import { opendir, readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, normalize, parse, sep } from "node:path";

import { foldName, parseStoredPath } from "./stored-path";
import type { StoredPath } from "./stored-path";

const windows = process.platform === "win32";
const SEARCHED = 50_000;
const FOLDER = 200_000;
// Smaller files can live inside a file system's own records and take no blocks.
const INLINE = 4096;

// Looking here can block, mount something or talk to hardware.
const untouchable = /^\/(?:dev|proc|sys|net|Network)(?:\/|$)/u;

const pathRoot = (path: string) => foldName(parse(path).root);

export interface OnDisk {
  /** Where the bytes really are, after symlinks. */
  readonly real: string;
  readonly at: string;
  readonly device: number;
  readonly modifiedAt: number;
  readonly onlineOnly: boolean;
  readonly size: number;
}

/** What is on this disk, looked at and never opened. */
export const openDisk = async (projectFile: string) => {
  const folder = dirname(projectFile);
  const { dev: device } = await stat(folder);
  const listings = new Map<string, Promise<ReadonlyMap<string, string>>>();
  let denied = false;

  // On Windows a look at \\server\share sends that server a password hash.
  const touchable = (path: string) =>
    windows
      ? /^[a-z]:\\/iu.test(path) || pathRoot(path) === pathRoot(projectFile)
      : !untouchable.test(path);

  /** The regular file at `path`, or undefined for none, a refusal or anything else. */
  const look = async (path: string): Promise<OnDisk | undefined> => {
    if (!touchable(normalize(path))) {
      return;
    }
    // Adapter edge: Node reports "not there" by throwing.
    try {
      // A mapped Windows drive resolves to its share. It's already signed in.
      const real = await realpath(path);
      const file = await stat(real);
      return file.isFile()
        ? {
            at: path,
            device: file.dev,
            modifiedAt: Math.trunc(file.mtimeMs),
            onlineOnly: file.size > INLINE && file.blocks === 0,
            real,
            size: file.size,
          }
        : undefined;
    } catch (error) {
      if (error instanceof Error && "code" in error) {
        denied ||= error.code === "EACCES" || error.code === "EPERM";
      }
    }
  };

  /** Names in a folder by their folded form, the first FOLDER of them. */
  const list = (path: string) => {
    const known = listings.get(path);
    if (known !== undefined) {
      return known;
    }
    const read = async () => {
      const names = new Map<string, string>();
      if (!touchable(normalize(path))) {
        return names;
      }
      try {
        for await (const entry of await opendir(path)) {
          names.set(foldName(entry.name), entry.name);
          if (names.size === FOLDER) {
            break;
          }
        }
      } catch {
        return names;
      }
      return names;
    };
    const listing = read();
    listings.set(path, listing);
    return listing;
  };

  /** Mounted drives, to look for a path whose drive has another name now. */
  const mounted = async () => {
    if (windows) {
      return Array.from({ length: 24 }, (_, letter) => `${String.fromCodePoint(67 + letter)}:\\`);
    }
    const parents =
      process.platform === "darwin"
        ? ["/Volumes"]
        : ["/mnt", ...[...(await list("/media")).values()].map((user) => `/media/${user}`)];
    const names = await Promise.all(
      parents.map(async (parent) =>
        [...(await list(parent)).values()].map((name) => join(parent, name)),
      ),
    );
    return names.flat();
  };

  let search: Promise<{ cut: boolean; files: ReadonlyMap<string, readonly string[]> }> | undefined;
  /** Every file in the project's folder by folded name. Doesn't follow symlinks. */
  const beside = () => {
    search ??= (async () => {
      const files = new Map<string, string[]>();
      const folders = [folder];
      let seen = 0;
      for (const current of folders) {
        // A folder we may not read is skipped, like one that isn't there.
        const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          seen += 1;
          if (seen > SEARCHED) {
            return { cut: true, files };
          }
          const path = join(current, entry.name);
          if (entry.isDirectory()) {
            folders.push(path);
          } else if (entry.isFile()) {
            const name = foldName(entry.name);
            files.set(name, [...(files.get(name) ?? []), path]);
          }
        }
      }
      return { cut: false, files };
    })();
    return search;
  };

  return {
    beside,
    folder,
    list,
    look,
    mounted: await mounted(),
    /** Where a stored path points if it was written on this kind of system. */
    native: ({ kind, parts, root }: StoredPath) =>
      windows === (kind !== "posix") ? join(root, sep, ...parts) : undefined,
    place: ({ device: found, real }: OnDisk) => {
      if (real.startsWith(folder + sep)) {
        return "project" as const;
      }
      return found === device ? ("drive" as const) : ("elsewhere" as const);
    },
    /** A path stored relative to the project. Never one with a root of its own. */
    relative: (stored: string) => {
      const path = windows ? stored : stored.replaceAll("\\", "/");
      const own = /^[a-z]:|^[\\/]/iu.test(path) || parseStoredPath(path) !== undefined;
      return own ? undefined : join(folder, path);
    },
    wasDenied: () => denied,
  };
};

export type Disk = Awaited<ReturnType<typeof openDisk>>;
