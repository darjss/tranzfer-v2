import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { FromClientEncoded } from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { EngineRpc, Unreachable } from "../shared/engine-rpc";
import { LocalDatabase } from "./local-database";
import { Server } from "./server";

// main/engine.ts passes these when it forks this process.
const [origin = "", dataDir = "", version = ""] = process.argv.slice(2);

const Handlers = EngineRpc.toLayer(
  Effect.gen(function* engineHandlers() {
    const local = yield* LocalDatabase;
    const server = yield* Server;
    return EngineRpc.of({
      Exchange: (input) =>
        Effect.gen(function* exchange() {
          const session = yield* server.exchange(input);
          const principal = yield* server
            .me(session)
            .pipe(Effect.catchTag("Unauthorized", () => Effect.fail(new Unreachable())));
          yield* local.remember(principal);
          return { principal, session };
        }),
      Health: () => Effect.succeed({ schemaVersion: local.schemaVersion }),
      Restore: ({ session }) =>
        server.me(session).pipe(
          Effect.tap(local.remember),
          Effect.map((principal) => ({ online: true, principal })),
          Effect.tapErrorTag("Unauthorized", () => local.forget),
          Effect.catchTag("Unreachable", (error) =>
            Effect.flatMap(
              local.account,
              Option.match({
                onNone: () => Effect.fail(error),
                onSome: (principal) => Effect.succeed({ online: false, principal }),
              }),
            ),
          ),
        ),
      SignOut: ({ session }) => Effect.andThen(server.signOut(session), local.forget),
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
  Layer.provide([
    LocalDatabase.layer(join(dataDir, "engine.sqlite")),
    Server.layer(origin, version),
  ]),
  Layer.provide([FetchHttpClient.layer, RpcSerialization.layerJson]),
);

// A failure ends the process, which main reports and answers with a restart.
await Effect.runPromise(Layer.launch(Engine));
