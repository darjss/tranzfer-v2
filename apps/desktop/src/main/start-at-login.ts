import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { app } from "electron";
import * as Effect from "effect/Effect";

/** The login entry passes this, so the app starts in the tray without a window. */
const HIDDEN = "--hidden";

export const startedHidden = () =>
  process.argv.includes(HIDDEN) || app.getLoginItemSettings().wasOpenedAtLogin;

// Electron's login items cover macOS and Windows only. Linux desktops read XDG
// autostart entries.
const entry = () =>
  join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "autostart", "tranzfer.desktop");

// An AppImage runs from a mount that changes on every start; APPIMAGE is the
// file the person keeps. Quoted per the Desktop Entry spec, where Exec also
// expands % codes.
const exec = () => {
  const path = (process.env.APPIMAGE ?? process.execPath)
    .replaceAll(/["`$\\]/gu, String.raw`\$&`)
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "%%");
  return `"${path}" ${HIDDEN}`;
};

const writeEntry = async () => {
  await mkdir(join(entry(), ".."), { recursive: true });
  await writeFile(
    entry(),
    `[Desktop Entry]\nType=Application\nName=Tranzfer\nExec=${exec()}\nTerminal=false\n`,
  );
};

/** Null in a dev run, where the login entry would start a bare Electron. */
export const startsAtLogin = Effect.promise(async () => {
  if (!app.isPackaged) {
    return null;
  }
  if (process.platform !== "linux") {
    return app.getLoginItemSettings({ args: [HIDDEN] }).openAtLogin;
  }
  if (!existsSync(entry())) {
    return false;
  }
  // The AppImage may have moved since the entry was written.
  await writeEntry();
  return true;
});

export const setStartAtLogin = (enabled: boolean) =>
  Effect.promise(async () => {
    if (process.platform !== "linux") {
      app.setLoginItemSettings({ args: [HIDDEN], openAtLogin: enabled });
    } else if (enabled) {
      await writeEntry();
    } else {
      await rm(entry(), { force: true });
    }
  });
