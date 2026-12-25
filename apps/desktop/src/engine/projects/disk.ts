import { opendir, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, normalize, parse, sep } from "node:path";

import { foldName, parseStoredPath } from "./stored-path";
import type { StoredPath } from "./stored-path";

const windows = process.platform === "win32";
// Entries looked at in one search. The person can point at a smaller folder.
const SEARCHED = 200_000;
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
  /** Where it was found, with its folder's symlinks resolved but not its own. */
  readonly spot: string;
}

/**
 * What is on this disk, looked at and never opened. `trusted` are paths the
 * person picked, so a network share among them may be touched.
 */
export const openDisk = async (projectFile: string, trusted: readonly string[]) => {
  const folder = dirname(projectFile);
  const { dev: device } = await stat(folder, { bigint: true });
  const roots = new Set([projectFile, ...trusted].map(pathRoot));
  const listings = new Map<string, Promise<ReadonlyMap<string, string>>>();
  const folders = new Map<string, Promise<string>>();
  let denied = false;
  let stopped = false;

  // On Windows a look at \\server\share sends that server a password hash.
  const touchable = (path: string) =>
    windows ? /^[a-z]:\\/iu.test(path) || roots.has(pathRoot(path)) : !untouchable.test(path);

  const realFolder = (path: string) => {
    const known = folders.get(path) ?? realpath(path);
    folders.set(path, known);
    return known;
  };

  /** The regular file at `path`, or undefined for none, a refusal or anything else. */
  const look = async (path: string): Promise<OnDisk | undefined> => {
    if (!touchable(normalize(path))) {
      return;
    }
    // Adapter edge: Node reports "not there" by throwing.
    try {
      // A mapped Windows drive resolves to its share. It's already signed in.
      const real = await realpath(path);
      const file = await stat(real, { bigint: true });
      return file.isFile()
        ? {
            at: path,
            device: Number(file.dev),
            // As source.ts rounds it, which compares the two when it sends.
            modifiedAt: Math.max(Number(file.mtimeNs / 1_000_000n), 0),
            onlineOnly: file.size > INLINE && file.blocks === 0n,
            real,
            size: Number(file.size),
            spot: join(await realFolder(dirname(path)), basename(path)),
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

  const searches = new Map<
    string,
    Promise<{ cut: boolean; files: ReadonlyMap<string, readonly string[]> }>
  >();
  /** Every file in a folder and below by folded name. Doesn't follow symlinks. */
  const search = (top: string) => {
    const known = searches.get(top);
    if (known !== undefined) {
      return known;
    }
    const read = async () => {
      const files = new Map<string, string[]>();
      const below = [top];
      let seen = 0;
      for (const current of below) {
        // A folder we may not read is skipped, like one that isn't there.
        const entries = stopped
          ? []
          : await readdir(current, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          seen += 1;
          if (seen > SEARCHED) {
            return { cut: true, files };
          }
          const path = join(current, entry.name);
          if (entry.isDirectory()) {
            below.push(path);
          } else if (entry.isFile()) {
            const name = foldName(entry.name);
            files.set(name, [...(files.get(name) ?? []), path]);
          }
        }
      }
      return { cut: false, files };
    };
    const found = read();
    searches.set(top, found);
    return found;
  };

  return {
    device: Number(device),
    folder,
    list,
    look,
    mounted: await mounted(),
    /** Where a stored path points if it was written on this kind of system. */
    native: ({ kind, parts, root }: StoredPath) =>
      windows === (kind !== "posix") ? join(root, sep, ...parts) : undefined,
    /** A path stored relative to the project. Never one with a root of its own. */
    relative: (stored: string) => {
      const path = windows ? stored : stored.replaceAll("\\", "/");
      const own = /^[a-z]:|^[\\/]/iu.test(path) || parseStoredPath(path) !== undefined;
      return own ? undefined : join(folder, path);
    },
    search,
    /** Ends a search that is under way. */
    stop: () => {
      stopped = true;
    },
    wasDenied: () => denied,
  };
};

export type Disk = Awaited<ReturnType<typeof openDisk>>;
