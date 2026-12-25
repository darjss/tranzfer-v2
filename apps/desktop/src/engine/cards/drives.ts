import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import * as Effect from "effect/Effect";

import { disk, isThere } from "./disk";
import type { DiskError } from "./disk";

const CANNOT_TELL: readonly string[] = [];

// `block` is a disk or partition in sysfs. A volume over other disks (LVM,
// RAID, encryption) lists them under `slaves`.
const disksUnder = (block: string): Effect.Effect<readonly string[], DiskError> =>
  Effect.gen(function* walkDown() {
    if (yield* isThere(join(block, "partition"))) {
      return yield* disksUnder(dirname(block));
    }
    const slaves = yield* disk(async () => await readdir(join(block, "slaves")));
    if (slaves.length === 0) {
      // The device behind the disk, so two namespaces of one SSD are one drive.
      // A loop or network block device has none, and fails here.
      return [yield* disk(async () => await realpath(join(block, "device")))];
    }
    const under = yield* Effect.forEach(slaves, (name) =>
      Effect.flatMap(
        disk(async () => await realpath(join("/sys/class/block", name))),
        disksUnder,
      ),
    );
    return under.flat();
  });

/**
 * The physical disks a path is on, as far as the OS can see: two disks in one
 * USB case, or on one virtual machine host, look the way the case or the host
 * presents them. Empty means we can't tell, and then the path never counts as a
 * separate drive. That is every network disk, tmpfs, btrfs and ZFS, and for now
 * everything on macOS and Windows.
 */
export const disksOf = (path: string) =>
  Effect.gen(function* disksOf() {
    const { dev } = yield* disk(async () => await stat(path, { bigint: true }));
    const major = ((dev >> 8n) & 0xf_ffn) | ((dev >> 32n) & ~0xf_ffn);
    const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
    const block = yield* disk(async () => await realpath(`/sys/dev/block/${major}:${minor}`));
    return yield* disksUnder(block);
  }).pipe(Effect.catchTag("DiskError", () => Effect.succeed(CANNOT_TELL)));
