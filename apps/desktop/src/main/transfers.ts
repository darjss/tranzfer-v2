import { dirname } from "node:path";

import { app, BrowserWindow, clipboard, dialog, ipcMain, net, powerMonitor, shell } from "electron";
import type { ConnectionId, DeliveryId } from "@tranzfer/contracts";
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
import { agreed, ScanProgress } from "../shared/projects";
import type { ProjectHelp } from "../shared/projects";
import { Account } from "../shared/snapshot";
import type { Intent } from "../shared/snapshot";
import { Draft } from "../shared/transfers";
import type { LimitChange } from "../shared/pace";
import type { EngineStatus } from "../shared/engine-rpc";
import type { FolderAction, FolderChoice, FolderKind } from "../shared/folders";
import type { CannotSend, JobAction, Scanned } from "../shared/transfers";
import { AccountHolder } from "./account";
import { Engine } from "./engine";
import { View } from "./view";
import { isOurs } from "./window";

const ONLINE_CHECK = "5 seconds";
/** A promise in an open form ages, and a limit or another job can change it. */
const QUOTE_AGAIN = "5 seconds";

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

const isProgress = Schema.is(ScanProgress);
const isPremiere = (path: string) => /\.prproj$/iu.test(path);
const isResolve = (path: string) => /\.drp$/iu.test(path);
const noHelp: ProjectHelp = { chosen: [], lookIn: [] };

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
    /** Sends or leaves something a send folder offers. */
    readonly chooseItem: (
      folder: number,
      items: readonly number[],
      choice: FolderChoice,
    ) => Effect.Effect<void>;
    readonly copyLink: (key: number) => Effect.Effect<void>;
    /** Asks for a folder and saves the delivery into it. */
    readonly download: (delivery: DeliveryId) => Effect.Effect<void>;
    readonly dropDraft: Effect.Effect<void>;
    /** Asks which file a missing one is. */
    readonly locateFile: (key: string) => Effect.Effect<void>;
    /** Asks for a folder and searches it for what the project misses. */
    readonly locateInFolder: Effect.Effect<void>;
    readonly reveal: (key: number) => Effect.Effect<void>;
    readonly send: (intent: typeof Intent.cases.Send.Type) => Effect.Effect<void>;
    readonly setLimits: (change: LimitChange) => Effect.Effect<void>;
    readonly setNeededBy: (key: number, at: number | null) => Effect.Effect<void>;
    readonly setOvernight: (on: boolean) => Effect.Effect<void>;
    readonly useCandidate: (key: string, path: string) => Effect.Effect<void>;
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
      const picked = yield* Ref.make<{ help: ProjectHelp; paths: readonly string[] }>({
        help: noHelp,
        paths: [],
      });

      const report = Effect.fnUntraced(function* report(status: EngineStatus) {
        const { busy, folders, inbox, jobs, pace, people, signedIn } = status;
        const { account: now, inbox: known, people: met } = yield* view.get;
        if (!signedIn && Account.guards.SignedIn(now)) {
          // A new engine without the session, or the server ended it. Either
          // way the account check hands it over or signs this app out.
          yield* account.recheck;
          return;
        }
        // A restarted engine hasn't asked yet; what this app knew still holds.
        yield* view.update({
          busy,
          folders,
          inbox: inbox ?? (signedIn ? known : null),
          jobs,
          pace,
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
        const onBattery = powerMonitor.isOnBatteryPower();
        if (onBattery !== (yield* view.get).onBattery) {
          yield* view.update({ onBattery });
        }
      }).pipe(Effect.repeat(Schedule.spaced(ONLINE_CHECK)), Effect.forkScoped);

      const scanning = (paths: readonly string[], help: ProjectHelp) =>
        engine.call((client) =>
          client.ScanProject({ help, paths }).pipe(
            Stream.runFoldEffect(
              () => Option.none<Scanned>(),
              (last, report) =>
                isProgress(report)
                  ? Effect.gen(function* showProgress() {
                      const { draft } = yield* view.get;
                      yield* view.update({
                        draft:
                          draft !== null && Draft.guards.Ready(draft)
                            ? { ...draft, looking: report }
                            : Draft.cases.Reading.make({ progress: report }),
                      });
                      return last;
                    })
                  : Effect.succeed(Option.some(report)),
            ),
            Effect.flatMap(Effect.fromOption),
          ),
        );
      const looking = (paths: readonly string[], help: ProjectHelp) =>
        paths.some(isPremiere)
          ? scanning(paths, help)
          : Effect.map(
              engine.call((client) => client.Inspect({ paths })),
              (sum) => ({ ...sum, project: null }),
            );
      const read = (
        paths: readonly string[],
        help: ProjectHelp,
        trouble: CannotSend["reason"] | null,
      ) =>
        Effect.gen(function* read() {
          yield* Ref.set(picked, { help, paths });
          const [sum, people] = yield* Effect.all(
            [looking(paths, help), engine.call((client) => client.ListPeople())],
            { concurrency: "unbounded" },
          );
          yield* view.update({
            draft: Draft.cases.Ready.make({
              ...sum,
              looking: null,
              people,
              resolve: paths.some(isResolve),
              sending: false,
              trouble,
            }),
          });
        }).pipe(
          Effect.catchTag("CannotSend", ({ reason }) =>
            view.update({ draft: Draft.cases.Refused.make({ reason }) }),
          ),
          Effect.catch(() => view.update({ draft: null })),
        );
      const isSettled = (draft: Draft | null): draft is typeof Draft.cases.Ready.Type =>
        draft !== null && Draft.guards.Ready(draft) && !draft.sending && draft.looking === null;
      yield* Effect.gen(function* quoteAgain() {
        const { draft } = yield* view.get;
        if (isSettled(draft)) {
          const { bytes, fileCount } = draft;
          const arrival = yield* engine.call((client) => client.Quote({ bytes, fileCount }));
          if ((yield* view.get).draft === draft) {
            yield* view.update({ draft: { ...draft, arrival } });
          }
        }
      }).pipe(
        Effect.ignore({ log: "Debug" }),
        Effect.repeat(Schedule.spaced(QUOTE_AGAIN)),
        Effect.forkScoped,
      );
      // The form stays while a project is looked at again, with what was ticked in it.
      const readAgain = (change: (help: ProjectHelp) => ProjectHelp) =>
        Effect.gen(function* readAgain() {
          const { draft } = yield* view.get;
          if (draft === null || !Draft.guards.Ready(draft) || draft.sending) {
            return;
          }
          const { help, paths } = yield* Ref.get(picked);
          yield* FiberHandle.run(reading, read(paths, change(help), null));
        });
      const useFile = (key: string, path: string) =>
        readAgain(({ chosen, lookIn }) => ({
          chosen: [...chosen.filter((choice) => choice.key !== key), { key, path }],
          lookIn,
        }));
      const missing = (key: string) =>
        Effect.map(view.get, ({ draft }) =>
          draft !== null && Draft.guards.Ready(draft)
            ? draft.project?.missing.find((file) => file.key === key)
            : undefined,
        );
      const pick = (paths: readonly string[]) =>
        Effect.flatMap(view.get, ({ account: now }) =>
          Account.guards.SignedIn(now) && paths.length > 0
            ? Effect.andThen(
                view.update({ draft: Draft.cases.Reading.make({ progress: null }) }),
                Effect.asVoid(FiberHandle.run(reading, read(paths, noHelp, null))),
              )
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
            const [path] = yield* askPaths({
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
            askPaths({
              properties: [what === "files" ? "openFile" : "openDirectory", "multiSelections"],
              title: what === "files" ? "Choose files to send" : "Choose folders to send",
            }),
            pick,
          ),
        chooseItem: (folder, items, choice) =>
          tell((client) => client.ChooseItem({ choice, folder, items })),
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
        locateFile: (key) =>
          Effect.gen(function* locateFile() {
            const file = yield* missing(key);
            if (file === undefined) {
              return;
            }
            const [near] = file.candidates;
            const [path] = yield* askPaths({
              buttonLabel: "Use this file",
              defaultPath: near === undefined ? app.getPath("home") : dirname(near),
              properties: ["openFile"],
              title: `Where is ${file.name}?`,
            });
            if (path !== undefined) {
              yield* useFile(key, path);
            }
          }),
        locateInFolder: Effect.gen(function* locateInFolder() {
          const [folder] = yield* askPaths({
            buttonLabel: "Look in here",
            properties: ["openDirectory"],
            title: "Choose the folder or drive with the missing files",
          });
          if (folder !== undefined) {
            yield* readAgain(({ chosen, lookIn }) => ({
              chosen,
              lookIn: [...new Set([...lookIn, folder])],
            }));
          }
        }),
        // Shows the file, never opens it: what it does is up to who sent it.
        reveal: (key) =>
          tell((client) =>
            Effect.map(client.Where({ key }), (path) => {
              if (path !== null) {
                shell.showItemInFolder(path);
              }
            }),
          ),
        send: ({ approved, neededBy, onlyProject, people: chosen, retentionDays }) =>
          Effect.gen(function* send() {
            const { draft } = yield* view.get;
            if (!isSettled(draft)) {
              return;
            }
            const { help, paths } = yield* Ref.get(picked);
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
              .call((client) =>
                draft.project === null
                  ? client.Send({ neededBy, paths, people, retentionDays })
                  : client.SendListed({
                      files: agreed(draft.project.files, approved, onlyProject),
                      neededBy,
                      people,
                      retentionDays,
                    }),
              )
              .pipe(
                Effect.andThen(settle(null)),
                Effect.catchTag("CannotSend", ({ reason }) =>
                  draft.project === null
                    ? settle(Draft.cases.Refused.make({ reason }))
                    : // The list no longer holds, so it is made again.
                      Effect.flatMap(view.get, (now) =>
                        now.draft === sending
                          ? Effect.asVoid(FiberHandle.run(reading, read(paths, help, reason)))
                          : Effect.void,
                      ),
                ),
                // The engine died before it answered. The list shows whether
                // it had stored the job; sending again is the person's call.
                Effect.catch(() => settle(draft)),
              );
          }),
        setLimits: (change) => tell((client) => client.SetLimits({ change })),
        setNeededBy: (key, at) => tell((client) => client.SetNeededBy({ at, key })),
        setOvernight: (on) => tell((client) => client.SetOvernight({ on })),
        // The window can only name a file it was shown.
        useCandidate: (key, path) =>
          Effect.flatMap(missing(key), (file) =>
            file?.candidates.includes(path) === true ? useFile(key, path) : Effect.void,
          ),
        wake,
      });
    }),
  );
}
