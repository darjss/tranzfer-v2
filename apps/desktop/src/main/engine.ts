import { join } from "node:path";

import { app, utilityProcess } from "electron";
import type { UtilityProcess } from "electron";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import type { FromServerEncoded } from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { EngineRpc } from "../shared/engine-rpc";
import { View } from "./view";

/** The engine process ended while it was starting or had a call to answer. */
export class EngineDown extends Data.TaggedError("EngineDown")<{ readonly code: number }> {}

type Client = RpcClient.FromGroup<typeof EngineRpc, RpcClientError>;

const FIRST_RESTART_MS = 500;
const LONGEST_RESTART_MS = 30_000;
/**
 * Node waits for every disk on four threads. A card going to slow drives holds
 * one for each, and with all four taken the transfers stood still.
 */
const DISK_THREADS = "16";
/** An engine that lived this long starts the backoff over. */
const STABLE = Duration.minutes(1);

const childProtocol = (child: UtilityProcess) =>
  RpcClient.Protocol.make(
    Effect.fnUntraced(function* engineProtocol(writeResponse) {
      const run = yield* FiberSet.makeRuntime();
      // Not the protocol's own `clientIds`: a client joins that a tick after its
      // first request, and the engine can answer sooner. Effect holds a response
      // to a client it doesn't know yet.
      const asked = new Set<number>();
      child.on("message", (message: FromServerEncoded) => {
        run(Effect.forEach(asked, (client) => writeResponse(client, message), { discard: true }));
      });
      return {
        codecFor: RpcSerialization.json.codecFor,
        send: (client, request) =>
          Effect.sync(() => {
            asked.add(client);
            child.postMessage(request);
          }),
        supportsAck: true,
        supportsTransferables: false,
      };
    }),
  );

/** Keeps the engine process running and carries calls to it. */
export class Engine extends Context.Service<
  Engine,
  {
    /** Waits for a running engine. Fails if that one ends before it answers. */
    readonly call: <A, E>(
      ask: (client: Client) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | EngineDown>;
  }
>()("tranzfer/desktop/Engine") {
  static readonly layer = (origin: string) =>
    Layer.effect(
      Engine,
      Effect.gen(function* engine() {
        const view = yield* View;
        const running = yield* SubscriptionRef.make(
          Option.none<{ client: Client; ended: Deferred.Deferred<never, EngineDown> }>(),
        );

        // One process, from fork to exit.
        const life = Effect.scoped(
          Effect.gen(function* life() {
            const ended = yield* Deferred.make<never, EngineDown>();
            const child = yield* Effect.acquireRelease(
              Effect.sync(() =>
                utilityProcess.fork(
                  join(import.meta.dirname, "../engine/index.mjs"),
                  [origin, app.getPath("userData"), app.getVersion()],
                  {
                    env: { ...process.env, UV_THREADPOOL_SIZE: DISK_THREADS },
                    serviceName: "Tranzfer engine",
                  },
                ),
              ),
              (forked) =>
                Effect.sync(() => {
                  forked.kill();
                }),
            );
            child.once("exit", (code) => {
              Deferred.doneUnsafe(ended, Effect.fail(new EngineDown({ code })));
            });
            const client = yield* RpcClient.make(EngineRpc).pipe(
              Effect.provideServiceEffect(RpcClient.Protocol, childProtocol(child)),
            );
            yield* client
              .Health()
              .pipe(Effect.timeout("15 seconds"), Effect.raceFirst(Deferred.await(ended)));
            yield* SubscriptionRef.set(running, Option.some({ client, ended }));
            yield* view.update({ engine: "running" });
            return yield* Deferred.await(ended);
          }),
        ).pipe(Effect.ensuring(SubscriptionRef.set(running, Option.none())));

        const quickEnds = yield* Ref.make(0);
        yield* Effect.gen(function* supervise() {
          const [lived, exit] = yield* Effect.timed(Effect.exit(life));
          const streak = Duration.isGreaterThan(lived, STABLE) ? 0 : yield* Ref.get(quickEnds);
          const wait = Math.min(FIRST_RESTART_MS * 2 ** streak, LONGEST_RESTART_MS);
          yield* Ref.set(quickEnds, streak + 1);
          yield* view.update({ engine: "restarting" });
          yield* Effect.logWarning(`engine ended; restarting in ${wait} ms`, exit);
          yield* Effect.sleep(wait);
        }).pipe(Effect.forever, Effect.forkScoped);

        return Engine.of({
          call: (ask) =>
            SubscriptionRef.changes(running).pipe(
              Stream.filter(Option.isSome),
              Stream.runHead,
              // The ref outlives every caller, so its changes never end.
              Effect.flatMap(Effect.fromOption),
              Effect.orDie,
              Effect.flatMap(({ value: { client, ended } }) =>
                Effect.raceFirst(
                  // A client that goes down with its engine interrupts its calls,
                  // often before `ended` is heard. Taken as it is, that would end
                  // the caller for good instead of telling it to ask again.
                  Effect.catchCauseIf(ask(client), Cause.hasInterruptsOnly, () =>
                    Deferred.await(ended),
                  ),
                  Deferred.await(ended),
                ),
              ),
            ),
        });
      }),
    );
}
