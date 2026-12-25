import { Api } from "@tranzfer/contracts";
import type { DesktopExchange } from "@tranzfer/contracts";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as RpcClient from "effect/rpc/RpcClient";

import { SignInRefused, Unreachable } from "../shared/engine-rpc";

const patience = Effect.timeoutOrElse({
  duration: "20 seconds",
  orElse: () => Effect.fail(new Unreachable()),
});

const unreachable = () => Effect.fail(new Unreachable());

/** Tranzfer over HTTP. `/rpc` takes the same session cookie a browser sends. */
export class Server extends Context.Service<Server>()("tranzfer/desktop/Server", {
  make: Effect.fnUntraced(function* makeServer(origin: string, version: string) {
    const http = (yield* HttpClient.HttpClient).pipe(
      HttpClient.mapRequest(
        HttpClientRequest.setHeader("user-agent", `Tranzfer/${version} (${process.platform})`),
      ),
    );
    const protocol = yield* RpcClient.makeProtocolHttp(
      HttpClient.mapRequest(http, HttpClientRequest.setUrl(`${origin}/rpc`)),
    );
    const api = yield* RpcClient.make(Api).pipe(
      Effect.provideService(RpcClient.Protocol, protocol),
    );
    const auth = (path: string) => HttpClientRequest.post(`${origin}/api/auth/${path}`);

    return {
      /** Every call needs the session; `Session.ask` adds it. */
      api,
      exchange: Effect.fn("Server.exchange")(
        function* exchange(input: DesktopExchange) {
          const response = yield* http.execute(
            auth("desktop/token").pipe(HttpClientRequest.bodyJsonUnsafe(input)),
          );
          if (response.status === 400) {
            return yield* new SignInRefused();
          }
          // Not the session_data cookie beside it: that one skips the server's
          // session lookup, so a revoked session would keep working from here.
          const session = Arr.findFirst(response.cookies.cookies, ({ name }) =>
            name.endsWith(".session_token"),
          );
          return yield* Option.match(session, {
            onNone: unreachable,
            onSome: ({ name, valueEncoded }) => Effect.succeed(`${name}=${valueEncoded}`),
          });
        },
        Effect.catchTag("HttpClientError", unreachable),
        patience,
      ),
      me: (session: string) =>
        api.GetMe().pipe(
          RpcClient.withHeaders({ cookie: session }),
          Effect.catchTags({
            AuthenticationUnavailable: unreachable,
            RpcClientError: unreachable,
          }),
          Effect.catchDefect(unreachable),
          patience,
        ),
      signOut: Effect.fn("Server.signOut")(
        function* signOut(session: string) {
          const response = yield* http.execute(
            auth("sign-out").pipe(
              HttpClientRequest.bodyJsonUnsafe({}),
              // Better Auth refuses a cookie without its own origin beside it.
              HttpClientRequest.setHeaders({ cookie: session, origin }),
            ),
          );
          if (response.status !== 200) {
            return yield* new Unreachable();
          }
        },
        Effect.catchTag("HttpClientError", unreachable),
        patience,
      ),
    };
  }),
}) {
  static readonly layer = (origin: string, version: string) =>
    Layer.effect(Server, Server.make(origin, version));
}
