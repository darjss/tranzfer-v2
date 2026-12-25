import { open, realpath } from "node:fs/promises";

import * as Effect from "effect/Effect";

import { openDisk } from "./disk";
import { describe, locate } from "./locate";
import { readPremiere } from "./premiere";
import type { Reference } from "./premiere";
import { UnreadableProject } from "./unreadable-project";

const PROJECT_BYTES = 1024 ** 3;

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
) {
  const file = yield* Effect.acquireRelease(
    Effect.tryPromise({ catch: unreadable, try: () => open(path) }),
    (handle) => Effect.promise(() => handle.close()),
  );
  const stats = yield* Effect.tryPromise({ catch: unreadable, try: () => file.stat() });
  if (!stats.isFile()) {
    return yield* new UnreadableProject({ reason: "not-premiere" });
  }
  if (stats.size > PROJECT_BYTES) {
    return yield* new UnreadableProject({ reason: "too-large" });
  }
  const contents = yield* Effect.tryPromise({
    catch: unreadable,
    try: (signal) => readPremiere(file, signal),
  });
  return { ...contents, size: stats.size };
}, Effect.scoped);

/**
 * Every file a Premiere project uses and where it is on this computer. Sends
 * nothing and opens nothing but the project. README.md says what can go wrong.
 */
export const readProject = Effect.fn("Projects.read")(function* readProject(path: string) {
  const { build, extras, references, size, version } = yield* readProjectFile(path);
  const at = yield* Effect.tryPromise({ catch: unreadable, try: () => realpath(path) });
  const disk = yield* Effect.tryPromise({ catch: unreadable, try: () => openDisk(at) });

  const located = yield* Effect.forEach(
    references,
    (reference) =>
      Effect.promise(async () => ({ place: await locate(disk, reference), reference })),
    { concurrency: 16 },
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
        const { embedded, frames, offline, role, stored, title } = reference;
        const { candidates, file, status } = place;
        const known = { embedded, frames, offline, role, stored, title };
        if (file === undefined) {
          return {
            ...known,
            candidates,
            searchCut: "searchCut" in place && place.searchCut,
            status,
          };
        }
        if (status === "moved" && (claims.get(file.real)?.size ?? 0) > 1) {
          return {
            ...known,
            candidates: [file.at],
            searchCut: false,
            status: "ambiguous" as const,
          };
        }
        const found = {
          at: file.at,
          modifiedAt: file.modifiedAt,
          onlineOnly: file.onlineOnly,
          real: file.real,
          size: file.size,
          ...(await describe(disk, reference, file)),
        };
        return { ...known, candidates, found, searchCut: false, status };
      }),
    { concurrency: 16 },
  );

  return {
    /** Some folder or file refused a look, so a missing file may be there. */
    denied: disk.wasDenied(),
    extras,
    files,
    project: { at, build, size, version },
  };
});
