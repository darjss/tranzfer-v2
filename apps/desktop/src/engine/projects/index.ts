import { open, realpath, stat } from "node:fs/promises";
import { basename } from "node:path";

import * as Effect from "effect/Effect";

import type { ProjectHelp, ScanProgress } from "../../shared/projects";
import { openDisk } from "./disk";
import { companions, keyOf, locate } from "./locate";
import { readPremiere } from "./premiere";
import type { Reference } from "./premiere";
import { UnreadableProject } from "./unreadable-project";

const PROJECT_BYTES = 1024 ** 3;
// A drive that doesn't answer holds a disk thread for as long as it likes. Two
// at a time leaves the rest to the transfers.
const LOOKS = 2;

const unreadable = (cause: unknown) => {
  if (cause instanceof UnreadableProject) {
    return cause;
  }
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  // Everything else is zlib refusing the bytes or the disk failing under us.
  return new UnreadableProject({ reason: code === "ENOENT" ? "not-found" : "damaged" });
};

const readProjectFile = Effect.fn("Projects.readProjectFile")(function* readProjectFile(
  path: string,
  tell: (progress: ScanProgress) => void,
) {
  // Looked at first, because opening a pipe waits for whoever writes to it.
  const { isFile, size } = yield* Effect.tryPromise({
    catch: unreadable,
    try: async () => {
      const stats = await stat(path);
      return { isFile: stats.isFile(), size: stats.size };
    },
  });
  if (!isFile) {
    return yield* new UnreadableProject({ reason: "not-premiere" });
  }
  if (size > PROJECT_BYTES) {
    return yield* new UnreadableProject({ reason: "too-large" });
  }
  const file = yield* Effect.acquireRelease(
    Effect.tryPromise({ catch: unreadable, try: () => open(path) }),
    (handle) => Effect.promise(() => handle.close()),
  );
  return yield* Effect.tryPromise({
    catch: unreadable,
    try: (signal) =>
      readPremiere(file, signal, (done) => {
        tell({ done, name: basename(path), step: "reading", total: size });
      }),
  });
}, Effect.scoped);

/**
 * Every file a Premiere project uses and where it is on this computer. Sends
 * nothing and opens nothing but the project. README.md says what can go wrong.
 */
export const readProject = Effect.fn("Projects.read")(function* readProject(
  path: string,
  { chosen, lookIn }: ProjectHelp,
  tell: (progress: ScanProgress) => void,
) {
  const { build, extras, references, version } = yield* readProjectFile(path, tell);
  const at = yield* Effect.tryPromise({ catch: unreadable, try: () => realpath(path) });
  const disk = yield* Effect.acquireRelease(
    Effect.tryPromise({
      catch: unreadable,
      try: () => openDisk(at, [...lookIn, ...chosen.map((choice) => choice.path)]),
    }),
    ({ stop }) => Effect.sync(stop),
  );
  const file = yield* Effect.promise(() => disk.look(at));
  if (file === undefined) {
    return yield* new UnreadableProject({ reason: "not-found" });
  }

  let done = 0;
  const located = yield* Effect.forEach(
    references,
    (reference) =>
      Effect.promise(async () => {
        const wanted = keyOf(disk.folder, reference.stored);
        const choice = chosen.find(({ key }) => key === wanted);
        const byHand = choice === undefined ? undefined : await disk.look(choice.path);
        const place =
          byHand === undefined
            ? await locate(disk, reference, lookIn)
            : { candidates: [], file: byHand, status: "chosen" as const };
        done += 1;
        tell({ done, name: basename(at), step: "looking", total: references.length });
        return { place, reference };
      }),
    { concurrency: LOOKS },
  );
  // Two clips on one file means at least one of them is a guess.
  const claims = new Map<string, Set<Reference>>();
  for (const { place, reference } of located) {
    if (place.file !== undefined) {
      const claim = claims.get(place.file.real) ?? new Set();
      claims.set(place.file.real, claim.add(reference));
    }
  }

  const files = yield* Effect.forEach(
    located,
    ({ place, reference }) =>
      Effect.promise(async () => {
        const { file: hit, status } = place;
        if (hit === undefined) {
          return { ...reference, candidates: place.candidates, found: undefined, status };
        }
        if (status === "moved" && (claims.get(hit.real)?.size ?? 0) > 1) {
          return {
            ...reference,
            candidates: [hit.at],
            found: undefined,
            status: "ambiguous" as const,
          };
        }
        const found = {
          ...(await companions(disk, reference, hit)),
          /** The project's own relative path leads to it. */
          atRelative: [...reference.relative].some((path) => {
            const local = disk.relative(path);
            return local === hit.at || local === hit.spot;
          }),
          file: hit,
        };
        return { ...reference, candidates: [], found, status };
      }),
    { concurrency: LOOKS },
  );

  return {
    /** Some folder or file refused a look, so a missing file may be there. */
    denied: disk.wasDenied(),
    device: disk.device,
    extras,
    files,
    project: { build, file, folder: disk.folder, version },
    searchCut: located.some(({ place }) => "searchCut" in place && place.searchCut),
  };
}, Effect.scoped);
export type ReadProject = Effect.Success<ReturnType<typeof readProject>>;
