import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { FromClientEncoded } from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import type { CardReport } from "../shared/cards";
import { EngineRpc, Unreachable } from "../shared/engine-rpc";
import type { ScanProgress } from "../shared/projects";
import type { CannotSend, Scanned } from "../shared/transfers";
import { copyCard } from "./cards/copy-card";
import { disksOf } from "./cards/drives";
import { Downloads } from "./downloads";
import { Folders } from "./folders";
import { Inbox } from "./inbox";
import { JobStore } from "./job-store";
import { Jobs } from "./jobs";
import { Live } from "./live";
import { LocalDatabase } from "./local-database";
import { Pace } from "./pace";
import { scan } from "./projects/scan";
import { Server } from "./server";
import { Session } from "./session";
import { inspect } from "./source";
import { Uploads } from "./uploads";

// main/engine.ts passes these when it forks this process.
const [origin = "", dataDir = "", version = ""] = process.argv.slice(2);

const CARD_REPORT_GAP = "250 millis";
const SCAN_REPORT_GAP = "100 millis";

const Handlers = EngineRpc.toLayer(
  Effect.gen(function* engineHandlers() {
    const downloads = yield* Downloads;
    const folders = yield* Folders;
    const inbox = yield* Inbox;
    const jobs = yield* Jobs;
    const local = yield* LocalDatabase;
    const server = yield* Server;
    const current = yield* Session;
    const uploads = yield* Uploads;
    // One that was just cancelled may still be putting its files away.
    const copying = yield* Semaphore.make(1);
    return EngineRpc.of({
      Act: ({ action, key }) => jobs.act(key, action),
      ActOnFolder: ({ action, key }) => folders.act(key, action),
      AddFolder: ({ connection, kind, path }) => folders.add(kind, path, connection),
      Attend: ({ active }) => inbox.attend(active),
      ChooseItem: ({ choice, folder, items }) => folders.choose(folder, items, choice),
      CopyCard: (input) =>
        // The window shows the newest, so a slow reader skips the rest.
        Stream.callback<typeof CardReport.Type>(
          (queue) =>
            copying
              .withPermit(
                copyCard({
                  ...input,
                  disksOf,
                  tell: (progress) => {
                    Queue.offerUnsafe(queue, progress);
                  },
                }),
              )
              .pipe(
                Effect.tap((result) => Queue.offer(queue, result)),
                Effect.andThen(Queue.end(queue)),
              ),
          { bufferSize: 1, strategy: "sliding" },
        ).pipe(
          Stream.flatMap((report) =>
            Stream.concat(
              Stream.succeed(report),
              Stream.fromEffectDrain(Effect.sleep(CARD_REPORT_GAP)),
            ),
          ),
        ),
      Download: ({ delivery, folder }) =>
        Effect.flatMap(downloads.start(delivery, folder), (key) =>
          key === undefined ? Effect.void : jobs.start(key),
        ),
      Exchange: (input) =>
        Effect.gen(function* exchange() {
          const session = yield* server.exchange(input);
          const principal = yield* server
            .me(session)
            .pipe(Effect.catchTag("Unauthorized", () => Effect.fail(new Unreachable())));
          yield* local.remember(principal);
          yield* current.begin(principal, session);
          return { principal, session };
        }),
      GetLink: ({ key }) => Effect.map(jobs.link(key), (link) => link ?? null),
      Health: () => Effect.succeed({ schemaVersion: local.schemaVersion }),
      Inspect: ({ paths }) =>
        Effect.flatMap(inspect(paths), ({ bytes, files, skipped, title }) =>
          Effect.map(jobs.quote(bytes, files.length), (arrival) => ({
            arrival,
            bytes,
            fileCount: files.length,
            skipped,
            title,
          })),
        ),
      ListPeople: () => Effect.orElseSucceed(inbox.askPeople, () => null),
      Quote: ({ bytes, fileCount }) => jobs.quote(bytes, fileCount),
      Restore: ({ session }) =>
        server.me(session).pipe(
          Effect.tap(local.remember),
          Effect.map((principal) => ({ online: true, principal })),
          Effect.tapErrorTag("Unauthorized", () => Effect.andThen(local.forget, current.end)),
          Effect.catchTag("Unreachable", (error) =>
            Effect.flatMap(
              local.account,
              Option.match({
                onNone: () => Effect.fail(error),
                onSome: (principal) => Effect.succeed({ online: false, principal }),
              }),
            ),
          ),
          Effect.tap(({ principal }) => current.begin(principal, session)),
        ),
      ScanProject: ({ help, paths }) =>
        Stream.callback<ScanProgress | Scanned, CannotSend>(
          (queue) =>
            scan(paths, help, (progress) => {
              Queue.offerUnsafe(queue, progress);
            }).pipe(
              Effect.bind("arrival", ({ bytes, fileCount }) => jobs.quote(bytes, fileCount)),
              Effect.tap((result) => Queue.offer(queue, result)),
              Effect.andThen(Queue.end(queue)),
            ),
          { bufferSize: 1, strategy: "sliding" },
        ).pipe(
          Stream.flatMap((report) =>
            Stream.concat(
              Stream.succeed(report),
              Stream.fromEffectDrain(Effect.sleep(SCAN_REPORT_GAP)),
            ),
          ),
        ),
      Send: ({ neededBy, paths, people, retentionDays }) =>
        Effect.flatMap(
          uploads.send(paths, people, retentionDays, neededBy),
          Option.match({ onNone: () => Effect.void, onSome: jobs.start }),
        ),
      SendListed: ({ files, neededBy, people, retentionDays }) =>
        Effect.flatMap(
          uploads.sendListed(files, people, retentionDays, neededBy),
          Option.match({ onNone: () => Effect.void, onSome: jobs.start }),
        ),
      SetLimits: ({ change }) => jobs.setLimits(change),
      SetNeededBy: ({ at, key }) => jobs.setNeededBy(key, at),
      SetOvernight: ({ on }) => jobs.setOvernight(on),
      SignOut: ({ session }) =>
        server
          .signOut(session)
          .pipe(
            Effect.andThen(jobs.setOvernight(false)),
            Effect.andThen(local.forget),
            Effect.andThen(current.end),
          ),
      Wake: ({ fresh }) => Effect.andThen(inbox.look, jobs.wake(fresh)),
      Watch: () => folders.status,
      Where: ({ key }) => Effect.map(jobs.where(key), (path) => path ?? null),
    });
  }),
);

// One client, main, for as long as this process lives.
const MAIN = 0;

const MainProtocol = Layer.effect(
  RpcServer.Protocol,
  RpcServer.Protocol.make(
    Effect.fnUntraced(function* mainProtocol(writeRequest) {
      const run = yield* FiberSet.makeRuntime();
      process.parentPort.on("message", ({ data }: { data: FromClientEncoded }) => {
        run(writeRequest(MAIN, data));
      });
      return {
        clientIds: Effect.succeed(new Set([MAIN])),
        codecFor: RpcSerialization.json.codecFor,
        disconnects: yield* Queue.make<number>(),
        end: () => Effect.void,
        initialMessage: Effect.succeed(Option.none()),
        send: (_client, response) =>
          Effect.sync(() => {
            process.parentPort.postMessage(response);
          }),
        supportsAck: true,
        supportsNotifications: true,
        supportsSpanPropagation: true,
        supportsTransferables: false,
      };
    }),
  ),
);

const Engine = RpcServer.layer(EngineRpc).pipe(
  Layer.provide([Handlers, MainProtocol]),
  Layer.provide(Folders.layer),
  Layer.provide(Jobs.layer),
  Layer.provide([Downloads.layer, Uploads.layer]),
  Layer.provide([Inbox.layer, Pace.layer]),
  Layer.provide([JobStore.layer, Live.layer, Session.layer]),
  Layer.provide([
    LocalDatabase.layer(join(dataDir, "engine.sqlite")),
    Server.layer(origin, version),
  ]),
  Layer.provide([FetchHttpClient.layer, RpcSerialization.layerJson]),
);

// A failure ends the process, which main reports and answers with a restart.
await Effect.runPromise(Layer.launch(Engine));
