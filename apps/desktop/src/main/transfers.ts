import { app, BrowserWindow, clipboard, dialog, ipcMain, net, powerMonitor, shell } from "electron";
import type { ConnectionId, DeliveryId, RetentionDays } from "@tranzfer/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type { RpcClientError } from "effect/rpc/RpcClientError";

import { DROPPED } from "../shared/channels";
import { Account } from "../shared/snapshot";
import { Draft } from "../shared/transfers";
import type { EngineStatus } from "../shared/engine-rpc";
import type { FolderAction, FolderChoice, FolderKind } from "../shared/folders";
import type { JobAction } from "../shared/transfers";
import { AccountHolder } from "./account";
import { Engine } from "./engine";
import { View } from "./view";
import { isOurs } from "./window";

const ONLINE_CHECK = "5 seconds";

const ask = (options: Electron.OpenDialogOptions) =>
  Effect.promise(async () => {
    const [window] = BrowserWindow.getAllWindows();
    const { filePaths } =
      window === undefined
        ? await dialog.showOpenDialog(options)
        : await dialog.showOpenDialog(window, options);
    return filePaths;
  });

const decodePaths = Schema.decodeUnknownOption(Schema.Array(Schema.String));

/** What the window and the OS ask of the engine's transfers, and what they show. */
export class Transfers extends Context.Service<
  Transfers,
  {
    readonly act: (key: number, action: JobAction) => Effect.Effect<void>;
    readonly actOnFolder: (key: number, action: FolderAction) => Effect.Effect<void>;
    /** Asks for a folder to send from, or to save this person's deliveries in. */
    readonly addFolder: (kind: FolderKind, connection: ConnectionId) => Effect.Effect<void>;
    /** Whether somebody is looking at the window. */
    readonly attend: (active: boolean) => Effect.Effect<void>;
    readonly choose: (what: "files" | "folders") => Effect.Effect<void>;
    /** Sends or leaves something a send folder offers; all of it when `item` is null. */
    readonly chooseItem: (
      folder: number,
      item: number | null,
      choice: FolderChoice,
    ) => Effect.Effect<void>;
    readonly copyLink: (key: number) => Effect.Effect<void>;
    /** Asks for a folder and saves the delivery into it. */
    readonly download: (delivery: DeliveryId) => Effect.Effect<void>;
    readonly dropDraft: Effect.Effect<void>;
    readonly reveal: (key: number) => Effect.Effect<void>;
    readonly send: (
      people: readonly ConnectionId[],
      retentionDays: RetentionDays,
    ) => Effect.Effect<void>;
    /** Looks again now. `fresh` also replaces connections that may be dead. */
    readonly wake: (fresh: boolean) => Effect.Effect<void>;
  }
>()("tranzfer/desktop/Transfers") {
  static readonly layer = Layer.effect(
    Transfers,
    Effect.gen(function* transfers() {
      const account = yield* AccountHolder;
      const engine = yield* Engine;
      const view = yield* View;
      const run = yield* FiberSet.makeRuntime();
      const reading = yield* FiberHandle.make();
      const picked = yield* Ref.make<readonly string[]>([]);

      const report = Effect.fnUntraced(function* report(status: EngineStatus) {
        const { folders, inbox, jobs, people, signedIn } = status;
        const { account: now, inbox: known, people: met } = yield* view.get;
        if (!signedIn && Account.guards.SignedIn(now)) {
          // A new engine without the session, or the server ended it. Either
          // way the account check hands it over or signs this app out.
          yield* account.recheck;
          return;
        }
        // A restarted engine hasn't asked yet; what this app knew still holds.
        yield* view.update({
          folders,
          inbox: inbox ?? (signedIn ? known : null),
          jobs,
          people: people ?? (signedIn ? met : null),
        });
      });
      yield* engine
        .call((client) => Stream.runForEach(client.Watch(), report))
        .pipe(
          // `call` waits for the next engine.
          Effect.ignore({ log: "Debug" }),
          Effect.repeat(Schedule.spaced("1 second")),
          Effect.forkScoped,
        );

      // An engine that is down has nothing to wake or act on, and its next
      // start looks at every job anyway.
      const tell = (ask: Parameters<typeof engine.call<void, RpcClientError>>[0]) =>
        Effect.ignore(engine.call(ask), { log: "Debug" });
      const wake = (fresh: boolean) => tell((client) => client.Wake({ fresh }));

      powerMonitor.on("resume", () => run(wake(true)));
      const online = yield* Ref.make(net.isOnline());
      yield* Effect.gen(function* watchNetwork() {
        const is = net.isOnline();
        if (is && !(yield* Ref.getAndSet(online, is))) {
          yield* wake(true);
        }
        yield* Ref.set(online, is);
      }).pipe(Effect.repeat(Schedule.spaced(ONLINE_CHECK)), Effect.forkScoped);

      const read = (paths: readonly string[]) =>
        Effect.gen(function* read() {
          yield* Ref.set(picked, paths);
          yield* view.update({ draft: Draft.cases.Reading.make({}) });
          const [sum, people] = yield* engine.call((client) =>
            Effect.all([client.Inspect({ paths }), client.ListPeople()], {
              concurrency: "unbounded",
            }),
          );
          yield* view.update({
            draft: Draft.cases.Ready.make({ ...sum, people, sending: false }),
          });
        }).pipe(
          Effect.catchTag("CannotSend", ({ reason }) =>
            view.update({ draft: Draft.cases.Refused.make({ reason }) }),
          ),
          Effect.catch(() => view.update({ draft: null })),
        );
      const pick = (paths: readonly string[]) =>
        Effect.flatMap(view.get, ({ account: now }) =>
          Account.guards.SignedIn(now) && paths.length > 0
            ? Effect.asVoid(FiberHandle.run(reading, read(paths)))
            : Effect.void,
        );

      ipcMain.on(DROPPED, (event, message) => {
        const paths = isOurs(event.senderFrame) ? decodePaths(message) : Option.none();
        if (Option.isSome(paths)) {
          run(pick(paths.value));
        }
      });

      return Transfers.of({
        act: (key, action) => tell((client) => client.Act({ action, key })),
        actOnFolder: (key, action) => tell((client) => client.ActOnFolder({ action, key })),
        addFolder: (kind, connection) =>
          Effect.gen(function* addFolder() {
            yield* view.update({ folderRefusal: null });
            const [path] = yield* ask({
              buttonLabel: "Use this folder",
              properties: ["openDirectory", "createDirectory"],
              title: kind === "send" ? "Choose a folder to send from" : "Choose where files land",
            });
            if (path !== undefined) {
              yield* tell((client) =>
                Effect.catchTag(
                  client.AddFolder({ connection, kind, path }),
                  "CannotUseFolder",
                  (no) => view.update({ folderRefusal: no.reason }),
                ),
              );
            }
          }),
        attend: (active) => tell((client) => client.Attend({ active })),
        choose: (what) =>
          Effect.flatMap(
            ask({
              properties: [what === "files" ? "openFile" : "openDirectory", "multiSelections"],
              title: what === "files" ? "Choose files to send" : "Choose folders to send",
            }),
            pick,
          ),
        chooseItem: (folder, item, choice) =>
          tell((client) => client.ChooseItem({ choice, folder, item })),
        copyLink: (key) =>
          engine
            .call((client) => client.GetLink({ key }))
            .pipe(
              Effect.flatMap((link) =>
                Effect.promise(async () => {
                  if (link !== null) {
                    await clipboard.writeText(link);
                  }
                }),
              ),
              Effect.ignore({ log: "Debug" }),
            ),
        download: (delivery) =>
          Effect.gen(function* download() {
            const [folder] = yield* ask({
              buttonLabel: "Save here",
              defaultPath: app.getPath("downloads"),
              properties: ["openDirectory", "createDirectory"],
              title: "Choose where to save it",
            });
            if (folder !== undefined) {
              yield* tell((client) => client.Download({ delivery, folder }));
            }
          }),
        dropDraft: Effect.andThen(FiberHandle.clear(reading), view.update({ draft: null })),
        // Shows the file, never opens it: what it does is up to who sent it.
        reveal: (key) =>
          tell((client) =>
            Effect.map(client.Where({ key }), (path) => {
              if (path !== null) {
                shell.showItemInFolder(path);
              }
            }),
          ),
        send: (chosen, retentionDays) =>
          Effect.gen(function* send() {
            const { draft } = yield* view.get;
            if (draft === null || !Draft.guards.Ready(draft) || draft.sending) {
              return;
            }
            const paths = yield* Ref.get(picked);
            const sending = { ...draft, sending: true };
            yield* view.update({ draft: sending });
            // Other files may be dropped while this one is on its way to the
            // engine. The form is theirs from then on.
            const settle = (next: Draft | null) =>
              Effect.flatMap(view.get, (now) =>
                now.draft === sending ? view.update({ draft: next }) : Effect.void,
              );
            const people = (draft.people ?? []).filter(({ id }) => chosen.includes(id));
            yield* engine
              .call((client) => client.Send({ paths, people, retentionDays }))
              .pipe(
                Effect.andThen(settle(null)),
                Effect.catchTag("CannotSend", ({ reason }) =>
                  settle(Draft.cases.Refused.make({ reason })),
                ),
                // The engine died before it answered. The list shows whether
                // it had stored the job; sending again is the person's call.
                Effect.catch(() => settle(draft)),
              );
          }),
        wake,
      });
    }),
  );
}
