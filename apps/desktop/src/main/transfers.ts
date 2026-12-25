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
import type { LimitChange } from "../shared/pace";
import type { EngineStatus, JobAction } from "../shared/transfers";
import { AccountHolder } from "./account";
import { Engine } from "./engine";
import { View } from "./view";
import { isOurs } from "./window";

const ONLINE_CHECK = "5 seconds";

/** The OS's own dialog for files or folders. Empty when somebody closed it. */
export const askPaths = (options: Electron.OpenDialogOptions) =>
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
    /** Whether somebody is looking at the window. */
    readonly attend: (active: boolean) => Effect.Effect<void>;
    readonly choose: (what: "files" | "folders") => Effect.Effect<void>;
    readonly copyLink: (key: number) => Effect.Effect<void>;
    /** Asks for a folder and saves the delivery into it. */
    readonly download: (delivery: DeliveryId) => Effect.Effect<void>;
    readonly dropDraft: Effect.Effect<void>;
    readonly reveal: (key: number) => Effect.Effect<void>;
    readonly send: (
      people: readonly ConnectionId[],
      retentionDays: RetentionDays,
      neededBy: number | null,
    ) => Effect.Effect<void>;
    readonly setLimits: (change: LimitChange) => Effect.Effect<void>;
    readonly setNeededBy: (key: number, at: number | null) => Effect.Effect<void>;
    readonly setOvernight: (on: boolean) => Effect.Effect<void>;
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

      const report = Effect.fnUntraced(function* report({
        inbox,
        jobs,
        pace,
        signedIn,
      }: EngineStatus) {
        const { account: now, inbox: known } = yield* view.get;
        if (!signedIn && Account.guards.SignedIn(now)) {
          // A new engine without the session, or the server ended it. Either
          // way the account check hands it over or signs this app out.
          yield* account.recheck;
          return;
        }
        // A restarted engine hasn't asked yet; what this app knew still holds.
        yield* view.update({ inbox: inbox ?? (signedIn ? known : null), jobs, pace });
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
        const onBattery = powerMonitor.isOnBatteryPower();
        if (onBattery !== (yield* view.get).onBattery) {
          yield* view.update({ onBattery });
        }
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
        attend: (active) => tell((client) => client.Attend({ active })),
        choose: (what) =>
          Effect.flatMap(
            askPaths({
              properties: [what === "files" ? "openFile" : "openDirectory", "multiSelections"],
              title: what === "files" ? "Choose files to send" : "Choose folders to send",
            }),
            pick,
          ),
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
            const [folder] = yield* askPaths({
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
        send: (chosen, retentionDays, neededBy) =>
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
              .call((client) => client.Send({ neededBy, paths, people, retentionDays }))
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
        setLimits: (change) => tell((client) => client.SetLimits({ change })),
        setNeededBy: (key, at) => tell((client) => client.SetNeededBy({ at, key })),
        setOvernight: (on) => tell((client) => client.SetOvernight({ on })),
        wake,
      });
    }),
  );
}
