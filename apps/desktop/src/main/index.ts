import { join } from "node:path";

import { app, dialog, ipcMain, Menu } from "electron";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { INTENT } from "../shared/channels";
import { CardStage } from "../shared/cards";
import { Account, Intent } from "../shared/snapshot";
import { AccountHolder } from "./account";
import { Cards } from "./cards";
import { Engine } from "./engine";
import { Shell } from "./shell";
import { setStartAtLogin, startsAtLogin } from "./start-at-login";
import { Transfers } from "./transfers";
import { View } from "./view";
import { isOurs, lockDown, registerScheme } from "./window";

const PRODUCTION = "https://tranzfer.app";

// vite.config.ts writes the server the build was made for. Only a dev run reads
// the environment: a packaged app that did would send its session anywhere.
const { origin, host } = new URL(
  app.isPackaged ? BUILD_SERVER : (process.env.TRANZFER_SERVER ?? BUILD_SERVER),
);
const production = origin === PRODUCTION;

// Another server gets its own folder, so neither its session, its database nor
// the single-instance lock mixes with production's.
if (!production) {
  app.setPath("userData", join(app.getPath("appData"), `Tranzfer ${host.replaceAll(":", "-")}`));
}

const decodeIntent = Schema.decodeUnknownOption(Intent);

const Intents = Layer.effectDiscard(
  Effect.gen(function* intents() {
    const account = yield* AccountHolder;
    const cards = yield* Cards;
    const shell = yield* Shell;
    const transfers = yield* Transfers;
    const view = yield* View;
    const run = yield* FiberSet.makeRuntime();

    const answer = Intent.match({
      Act: ({ action, key }) => transfers.act(key, action),
      ActOnFolder: ({ action, key }) => transfers.actOnFolder(key, action),
      AddDestination: () => cards.addDestination,
      AddFolder: ({ connection, kind }) => transfers.addFolder(kind, connection),
      CancelSignIn: () => account.cancelSignIn,
      Choose: ({ what }) => transfers.choose(what),
      ChooseCard: () => cards.choose,
      ChooseItem: ({ choice, folder, items }) => transfers.chooseItem(folder, items, choice),
      CopyCard: ({ drivesWanted }) => cards.copy(drivesWanted),
      CopyLink: ({ key }) => transfers.copyLink(key),
      Download: ({ delivery }) => transfers.download(delivery),
      DropDraft: () => transfers.dropDraft,
      LocateFile: ({ key }) => transfers.locateFile(key),
      LocateInFolder: () => transfers.locateInFolder,
      PutCardAway: () => cards.putAway,
      Quit: () =>
        Effect.sync(() => {
          app.quit();
        }),
      Ready: () => shell.push,
      RemoveDestination: ({ path }) => cards.removeDestination(path),
      Reveal: ({ key }) => transfers.reveal(key),
      Send: transfers.send,
      SetLimits: ({ change }) => transfers.setLimits(change),
      SetNeededBy: ({ at, key }) => transfers.setNeededBy(key, at),
      SetOvernight: ({ on }) => transfers.setOvernight(on),
      SetStartAtLogin: ({ enabled }) =>
        Effect.gen(function* changeStartAtLogin() {
          yield* setStartAtLogin(enabled);
          yield* view.update({ startAtLogin: yield* startsAtLogin });
        }),
      SignIn: () => account.signIn,
      SignOut: () => account.signOut,
      StopCard: () => cards.stop,
      UseCandidate: ({ key, path }) => transfers.useCandidate(key, path),
    });
    ipcMain.on(INTENT, (event, message) => {
      const intent = isOurs(event.senderFrame) ? decodeIntent(message) : Option.none();
      if (Option.isSome(intent)) {
        run(answer(intent.value));
      }
    });
  }),
);

const Main = Intents.pipe(
  Layer.provideMerge(Shell.layer),
  Layer.provideMerge([Cards.layer, Transfers.layer]),
  Layer.provideMerge(AccountHolder.layer(origin)),
  Layer.provideMerge(Engine.layer(origin)),
  Layer.provideMerge(
    View.layer({
      account: Account.cases.Checking.make({}),
      busy: false,
      cards: {
        card: null,
        destinations: [],
        stage: CardStage.cases.Choosing.make({ stopped: false }),
      },
      draft: null,
      engine: "starting",
      folderRefusal: null,
      folders: [],
      inbox: null,
      jobs: [],
      onBattery: false,
      pace: null,
      people: null,
      server: production ? null : host,
      startAtLogin: null,
      tray: true,
    }),
  ),
);

// electron-builder's AppImage launcher adds --no-sandbox by itself where the
// system denies user namespaces, as Ubuntu does by default since 24.04. Rather
// than run unprotected without a word, the app says what works there.
const launchedUnsandboxed =
  process.env.APPIMAGE !== undefined && app.commandLine.hasSwitch("no-sandbox");

registerScheme();
if (app.requestSingleInstanceLock()) {
  // Quitting ends the process, and Chromium ends the engine with it. SQLite's
  // log makes that safe at any point.
  void app.whenReady().then(() => {
    if (launchedUnsandboxed) {
      dialog.showErrorBox(
        "Tranzfer can't start safely from this file",
        "This system doesn't let an AppImage use the browser sandbox that protects you. Install the .deb package instead, which sets it up.",
      );
      app.exit(1);
      return;
    }
    // macOS needs its menu for Quit and Copy; elsewhere a bare window has none.
    if (process.platform !== "darwin") {
      Menu.setApplicationMenu(null);
    }
    lockDown();
    Effect.runFork(Layer.launch(Main));
  });
} else {
  // The running instance hears "second-instance" and shows its window.
  app.quit();
}
