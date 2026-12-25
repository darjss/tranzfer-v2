/**
 * A full path as a project stored it, on whatever system that was. `root` is
 * the drive, share or volume: `D:`, `\\server\share`, `/Volumes/SHOOT_A` or `/`.
 * Undefined for a name, a relative path, a URL or a Windows device path.
 */
export const parseStoredPath = (stored: string) => {
  const path = stored
    .replace(/^\\\\\?\\UNC\\/iu, String.raw`\\`)
    .replace(/^\\\\\?\\(?=[a-z]:)/iu, "");
  if (/^[a-z]:[\\/]/iu.test(path)) {
    const [drive = "", ...rest] = path.split(/[\\/]+/u);
    return { kind: "drive" as const, parts: named(rest), root: drive.toUpperCase() };
  }
  if (/^(?:\\\\|\/\/)[^\\/?.]/u.test(path)) {
    const [, server = "", share = "", ...rest] = path.split(/[\\/]+/u);
    return { kind: "share" as const, parts: named(rest), root: `\\\\${server}\\${share}` };
  }
  if (/^\/[^/]/u.test(path)) {
    const volume = /^\/(?:Volumes|mnt|(?:run\/)?media\/[^/]+)\/[^/]+/u.exec(path)?.[0] ?? "/";
    return {
      kind: "posix" as const,
      parts: named(path.slice(volume.length).split("/")),
      root: volume,
    };
  }
};

export type StoredPath = NonNullable<ReturnType<typeof parseStoredPath>>;

// "." and ".." have no place in a path a program saved, so they can't steer it.
const named = (parts: readonly string[]) =>
  parts.filter((part) => part !== "" && part !== "." && part !== "..");

/** One spelling for names that differ only in case or in how é is encoded. */
export const foldName = (name: string) => name.normalize("NFC").toLowerCase();
