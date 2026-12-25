import { execFile } from "node:child_process";
import { join } from "node:path";

import { app, Menu, powerMonitor, Tray } from "electron";
import type { BrowserWindow } from "electron";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { SNAPSHOT } from "../shared/channels";
import { AccountHolder } from "./account";
import { startedHidden, startsAtLogin } from "./start-at-login";
import { View } from "./view";
import { createWindow } from "./window";

const asset = (name: string) => join(app.getAppPath(), "assets", name);
const trayImage = asset(process.platform === "darwin" ? "trayTemplate.png" : "tray.png");

// Electron makes a Linux tray icon whether or not anything draws it. The
// desktop's StatusNotifier service knows; no answer means nobody does.
const trayHost = Effect.callback<boolean>((resume) => {
  if (process.platform !== "linux") {
    resume(Effect.succeed(true));
    return;
  }
  execFile(
    "dbus-send",
    [
      "--session",
      "--print-reply=literal",
      "--reply-timeout=2000",
      "--dest=org.kde.StatusNotifierWatcher",
      "/StatusNotifierWatcher",
      "org.freedesktop.DBus.Properties.Get",
      "string:org.kde.StatusNotifierWatcher",
      "string:IsStatusNotifierHostRegistered",
    ],
    { timeout: 3000 },
    (_error, stdout) => {
      resume(Effect.succeed(stdout.includes("boolean true")));
    },
  );
});

/** The window and the tray icon, and how the app stays reachable without one. */
export class Shell extends Context.Service<
  Shell,
  { readonly open: Effect.Effect<void>; readonly push: Effect.Effect<void> }
>()("tranzfer/desktop/Shell") {
  static readonly layer = Layer.effect(
    Shell,
    Effect.gen(function* shell() {
      const account = yield* AccountHolder;
      const view = yield* View;
      const run = yield* FiberSet.makeRuntime();
      let quitting = false;
      let tray: Tray | undefined;
      let window: BrowserWindow | undefined;

      app.on("before-quit", () => {
        quitting = true;
      });

      // The icon exists only while something draws it. One made before the
      // desktop's tray is up never appears, so it is made again later.
      const refreshTray = Effect.gen(function* refreshTray() {
        const drawn = yield* trayHost;
        if (drawn && tray === undefined) {
          tray = new Tray(trayImage);
          tray.setToolTip("Tranzfer");
          tray.setContextMenu(
            Menu.buildFromTemplate([
              { click: () => run(open), label: "Open Tranzfer" },
              { type: "separator" },
              {
                click: () => {
                  app.quit();
                },
                label: "Quit Tranzfer",
              },
            ]),
          );
          tray.on("click", () => run(open));
        } else if (!drawn && tray !== undefined) {
          tray.destroy();
          tray = undefined;
        }
        yield* view.update({ tray: drawn });
        return drawn;
      });

      const push = Effect.flatMap(view.get, (snapshot) =>
        Effect.sync(() => {
          window?.webContents.send(SNAPSHOT, snapshot);
        }),
      );

      const ensureWindow = Effect.sync(() => {
        if (window !== undefined) {
          return window;
        }
        const created = createWindow(asset("icon.png"));
        window = created;
        created.on("close", (event) => {
          if (quitting) {
            return;
          }
          event.preventDefault();
          run(
            Effect.map(refreshTray, (drawn) => {
              if (drawn) {
                created.hide();
              } else {
                created.minimize();
              }
            }),
          );
        });
        created.on("closed", () => {
          window = undefined;
        });
        created.on("focus", () => run(account.recheck));
        // A crashed page can't recover itself; the next open makes a new one.
        created.webContents.on("render-process-gone", () => {
          created.destroy();
        });
        return created;
      });

      const open: Effect.Effect<void> = Effect.gen(function* open() {
        const shown = yield* ensureWindow;
        if (shown.isMinimized()) {
          shown.restore();
        }
        shown.show();
        shown.focus();
        yield* refreshTray;
      });

      app.on("second-instance", () => run(open));
      app.on("activate", () => run(open));
      // The app outlives its window, wherever it went.
      app.on("window-all-closed", () => undefined);
      powerMonitor.on("resume", () => run(account.recheck));

      yield* Stream.runForEach(view.changes, () => push).pipe(Effect.forkScoped);
      yield* view.update({ startAtLogin: yield* startsAtLogin });

      if (startedHidden()) {
        // At login the desktop may draw its tray after we start. With no tray in
        // 30 seconds, a minimized window is the way in.
        yield* refreshTray.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("5 seconds"),
            times: 6,
            until: (drawn) => drawn,
          }),
          Effect.andThen(
            Effect.suspend(() =>
              tray === undefined
                ? Effect.map(ensureWindow, (made) => {
                    made.minimize();
                  })
                : Effect.void,
            ),
          ),
          Effect.forkScoped,
        );
      } else {
        yield* Effect.forkScoped(open);
      }

      return Shell.of({ open, push });
    }),
  );
}
