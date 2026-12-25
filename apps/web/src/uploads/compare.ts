import { basename } from "@tranzfer/contracts";
import type { SentFile } from "@tranzfer/contracts";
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

// The same path first. A loose pick has no folders and a renamed top folder
// changes every path, so the file name is next, preferring an equal size.
const pair = (sent: readonly SentFile[], chosen: readonly ChosenFile[]) => {
  const left = new Set(chosen);
  const take = (match: (pick: ChosenFile) => boolean) => {
    const found = [...left].find((pick) => match(pick));
    if (found !== undefined) {
      left.delete(found);
    }
    return found;
  };
  const exact = sent.map((file) => ({ file, pick: take(({ path }) => path === file.path) }));
  const pairs = exact.map(({ file, pick }) => {
    const named = (candidate: ChosenFile) => candidate.file.name === basename(file.path);
    return {
      file,
      pick:
        pick ??
        take((candidate) => named(candidate) && candidate.file.size === file.size) ??
        take(named),
    };
  });
  return { added: [...left], pairs };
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
