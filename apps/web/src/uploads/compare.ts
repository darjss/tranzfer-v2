import { basename } from "@tranzfer/contracts";
import type { SentFile } from "@tranzfer/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import type { ChosenFile } from "./files";
import { verifyInWorker } from "./resume";

/**
 * How a pick differs from what a link held. `changed`: other bytes.
 * `unchecked`: the same size, but storage kept no hash we can compare or the
 * file couldn't be read. `missing`: not picked. `added`: never in the link.
 */
export interface Difference {
  readonly kind: "added" | "changed" | "missing" | "unchecked";
  readonly path: string;
}

// The same path first. A renamed top folder changes every path and a loose
// pick has no folders, so the path below the top and the file name are next.
// Cameras reuse names across cards, so a name counts only while one file on
// each side has it: a wrong guess would put one clip under another's path.
const sameFile: readonly ((path: string, size: number) => string)[] = [
  (path) => path,
  (path) => path.slice(path.indexOf("/") + 1),
  (path, size) => `${size}/${basename(path)}`,
  (path) => basename(path),
];
const pair = <File extends { readonly path: string; readonly size: number }>(
  sent: readonly File[],
  chosen: readonly ChosenFile[],
) => {
  const picks = new Map<string, ChosenFile>();
  let left = chosen;
  for (const key of sameFile) {
    const missing = Arr.groupBy(
      sent.filter(({ path }) => !picks.has(path)),
      ({ path, size }) => key(path, size),
    );
    const found = Arr.groupBy(left, ({ file, path }) => key(path, file.size));
    left = left.filter((pick) => {
      const name = key(pick.path, pick.file.size);
      const [only, ...others] = missing[name] ?? [];
      if (only === undefined || others.length > 0 || found[name]?.length !== 1) {
        return true;
      }
      picks.set(only.path, pick);
      return false;
    });
  }
  return { added: left, pairs: sent.map((file) => ({ file, pick: picks.get(file.path) })) };
};

/**
 * A pick as the next version of a delivery that is still up: files it already
 * had keep their paths. Nothing is hashed here, because the upload checks each
 * byte before it reuses a stored file. Only what the pick leaves out is named.
 */
export const asNextVersion = (
  current: readonly { readonly path: string; readonly size: number }[],
  chosen: readonly ChosenFile[],
) => {
  const { added, pairs } = pair(current, chosen);
  return {
    differences: pairs.flatMap(({ file, pick }): Difference[] =>
      pick === undefined ? [{ kind: "missing", path: file.path }] : [],
    ),
    files: [
      ...pairs.flatMap(({ file, pick }) =>
        pick === undefined ? [] : [{ file: pick.file, path: file.path }],
      ),
      ...added,
    ],
  };
};

/**
 * Compares picked files with what an expired delivery held, every byte of the
 * ones that could be the same. `files` is the pick under the original paths.
 */
export const compareToSent = Effect.fn("Uploads.compareToSent")(function* compareToSent(
  sent: readonly SentFile[],
  chosen: readonly ChosenFile[],
  onChecking: (progress: { readonly checked: number; readonly total: number }) => void,
) {
  const { added, pairs } = pair(sent, chosen);
  const total = pairs.reduce(
    (sum, { file, pick }) => sum + (pick?.file.size === file.size ? file.size : 0),
    0,
  );
  let before = 0;
  const differences: Difference[] = [];
  const files: ChosenFile[] = [];
  for (const { file, pick } of pairs) {
    const { path } = file;
    if (pick === undefined) {
      differences.push({ kind: "missing", path });
      continue;
    }
    files.push({ file: pick.file, path });
    if (pick.file.size !== file.size) {
      differences.push({ kind: "changed", path });
      continue;
    }
    onChecking({ checked: before, total });
    const start = before;
    const same =
      file.etag === null
        ? undefined
        : yield* verifyInWorker({ etag: file.etag, file: pick.file }, (checked) => {
            onChecking({ checked: start + checked, total });
          }).pipe(Effect.orElseSucceed(() => undefined));
    if (same !== true) {
      differences.push({ kind: same === false ? "changed" : "unchecked", path });
    }
    before += file.size;
  }
  for (const pick of added) {
    files.push(pick);
    differences.push({ kind: "added", path: pick.path });
  }
  yield* Effect.annotateCurrentSpan({
    "compare.bytes": total,
    "compare.differences": differences.length,
  });
  return { differences, files };
});
