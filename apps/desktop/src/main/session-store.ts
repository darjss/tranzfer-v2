import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { app, safeStorage } from "electron";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

class KeychainFailed extends Data.TaggedError("KeychainFailed") {}

const keychain = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ catch: () => new KeychainFailed(), try: run });

const file = () => join(app.getPath("userData"), "session");

// On Linux without a keyring Electron still encrypts, with a key anyone can
// read in Chromium's source. That is not a place for a session.
const available = Effect.suspend(() =>
  process.platform === "linux" &&
  ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend())
    ? Effect.succeed(false)
    : keychain(async () => await safeStorage.isAsyncEncryptionAvailable()),
);

/** The saved session, if there is one this keychain can open. */
export const loadSession = Effect.gen(function* loadSession() {
  if (!(yield* available)) {
    return Option.none<string>();
  }
  return Option.some(
    yield* keychain(
      async () => (await safeStorage.decryptStringAsync(await readFile(file()))).result,
    ),
  );
}).pipe(Effect.catchTag("KeychainFailed", () => Effect.succeed(Option.none<string>())));

/** Saves the session for the next start. False when it stays in memory only. */
export const saveSession = (session: string) =>
  Effect.gen(function* saveSession() {
    if (!(yield* available)) {
      return false;
    }
    yield* keychain(async () => {
      const next = `${file()}.new`;
      await writeFile(next, await safeStorage.encryptStringAsync(session), { mode: 0o600 });
      await rename(next, file());
    });
    return true;
  }).pipe(Effect.catchTag("KeychainFailed", () => Effect.succeed(false)));

export const clearSession = Effect.promise(async () => {
  await rm(file(), { force: true });
});
