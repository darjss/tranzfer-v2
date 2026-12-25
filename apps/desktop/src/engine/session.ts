import { AuthenticationUnavailable, StorageUnavailable, Unauthorized } from "@tranzfer/contracts";
import type { Principal } from "@tranzfer/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as RpcClient from "effect/rpc/RpcClient";
import { RpcClientError } from "effect/rpc/RpcClientError";

import { Server } from "./server";
import { SessionEnded, Stalled } from "./trouble";

// What any call can end with besides its own answer.
const Transport = Schema.Union([
  AuthenticationUnavailable,
  RpcClientError,
  StorageUnavailable,
  Unauthorized,
]);
type Transport = typeof Transport.Type;

const isOffline = Schema.is(
  Schema.Struct({ reason: Schema.Struct({ kind: Schema.Literal("TransportError") }) }),
);

const make = Effect.gen(function* makeSession() {
  const server = yield* Server;
  const held = yield* SubscriptionRef.make(
    Option.none<{ readonly principal: Principal; readonly session: string }>(),
  );

  const end = SubscriptionRef.set(held, Option.none());

  return {
    /**
     * Calls Tranzfer as whoever is signed in now. A refused session ends for
     * the whole engine, which is how main learns of it.
     */
    ask: <A, E>(
      request: (api: Server["Service"]["api"]) => Effect.Effect<A, E | Transport>,
      patience: Duration.Input = "20 seconds",
    ) =>
      Effect.gen(function* ask() {
        const current = yield* SubscriptionRef.get(held);
        if (Option.isNone(current)) {
          return yield* new SessionEnded();
        }
        const { session } = current.value;
        return yield* request(server.api).pipe(
          RpcClient.withHeaders({ cookie: session }),
          Effect.timeoutOrElse({
            duration: patience,
            orElse: () => Effect.fail(new Stalled({ reason: "offline" })),
          }),
          // An answer this client can't read, such as a gateway's error page.
          Effect.catchDefect(() => Effect.fail(new Stalled({ reason: "busy" }))),
          Effect.catchIf(Schema.is(Transport), (error) =>
            Effect.gen(function* explain() {
              if (Predicate.isTagged(error, "Unauthorized")) {
                // Unless main handed over a newer session while this one asked.
                yield* SubscriptionRef.update(held, (now) =>
                  now === current ? Option.none() : now,
                );
                return yield* new SessionEnded();
              }
              return yield* new Stalled({ reason: isOffline(error) ? "offline" : "busy" });
            }),
          ),
        );
      }),
    begin: (principal: Principal, session: string) =>
      SubscriptionRef.set(held, Option.some({ principal, session })),
    changes: SubscriptionRef.changes(held),
    end,
    principal: Effect.map(
      SubscriptionRef.get(held),
      Option.map(({ principal }) => principal),
    ),
  };
});

/**
 * The session main handed over, in memory only. An engine that restarts has
 * none until main restores it.
 */
export class Session extends Context.Service<Session, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Session",
) {
  static readonly layer = Layer.effect(Session, make);
}
