import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

import { DesktopCode, DesktopSignIn } from "@tranzfer/contracts";
import type { DesktopExchange } from "@tranzfer/contracts";
import { shell } from "electron";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { Notice } from "../shared/snapshot";

/** The sign-in ended without a session. `notice` picks what the window says. */
export class SignInEnded extends Data.TaggedError("SignInEnded")<{ readonly notice: Notice }> {}

const secret = () => randomBytes(32).toString("base64url");

const same = (left: string, right: string) => {
  const [a, b] = [Buffer.from(left), Buffer.from(right)];
  return a.length === b.length && timingSafeEqual(a, b);
};

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }));

// The browser's one visit to the listener: a code, or none when the person
// cancelled. The response stays open until the app knows how it ended.
interface Visit {
  readonly code: Option.Option<string>;
  readonly response: ServerResponse;
}

const visitFrom = (request: IncomingMessage, response: ServerResponse, state: string) => {
  const host = `127.0.0.1:${request.socket.localPort}`;
  const url = URL.parse(request.url ?? "", `http://${host}`);
  // Another site can point a name at 127.0.0.1, so the Host header has to match.
  if (request.method !== "GET" || request.headers.host !== host || url?.pathname !== "/callback") {
    return Option.none<Visit>();
  }
  const query = Object.fromEntries(url.searchParams);
  if (!same(query.state ?? "", state)) {
    return Option.none<Visit>();
  }
  const code = Option.map(Schema.decodeUnknownOption(DesktopCode)(query), (found) => found.code);
  return Option.isSome(code) || query.error === "cancelled"
    ? Option.some<Visit>({ code, response })
    : Option.none<Visit>();
};

// Port 0 takes any free port, so another program's listener is never in the way.
const listen = (state: string, visited: Deferred.Deferred<Visit>) =>
  Effect.acquireRelease(
    Effect.callback<Server, SignInEnded>((resume) => {
      const server = createServer((request, response) => {
        const visit = visitFrom(request, response, state);
        if (Option.isNone(visit) || !Deferred.doneUnsafe(visited, Effect.succeed(visit.value))) {
          response.writeHead(404).end();
        }
      });
      server.once("error", () => {
        resume(Effect.fail(new SignInEnded({ notice: "listener" })));
      });
      server.listen(0, "127.0.0.1", () => {
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );

/**
 * Signs in through the system browser. The verifier stays in this process, the
 * code is worth nothing without it, and the browser ends on a page of ours
 * whose address has no code in it.
 */
export const signIn = Effect.fn("signIn")(function* signIn<A, E>(options: {
  readonly exchange: (input: DesktopExchange) => Effect.Effect<A, E>;
  readonly opened: (reopen: Effect.Effect<void, SignInEnded>) => Effect.Effect<void>;
  readonly origin: string;
}) {
  const verifier = secret();
  const state = secret();
  const visited = yield* Deferred.make<Visit>();
  const server = yield* listen(state, visited);

  const request = yield* Schema.encodeEffect(DesktopSignIn)({
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    port: decodeAddress(server.address()).port,
    state,
  }).pipe(Effect.orDie);
  const page = `${options.origin}/desktop/connect?${new URLSearchParams(request).toString()}`;
  const open = Effect.tryPromise({
    catch: () => new SignInEnded({ notice: "browser" }),
    try: async () => {
      await shell.openExternal(page);
    },
  });
  yield* open;
  yield* options.opened(open);

  const { code, response } = yield* Deferred.await(visited).pipe(
    Effect.timeoutOrElse({
      duration: "10 minutes",
      orElse: () => Effect.fail(new SignInEnded({ notice: "timedOut" })),
    }),
  );
  const finish = (result: "cancelled" | "failed" | "signed-in") =>
    Effect.callback<void>((resume) => {
      // The person may have closed the tab already, and "close" won't come again.
      if (response.destroyed) {
        resume(Effect.void);
        return;
      }
      response.once("close", () => {
        resume(Effect.void);
      });
      response
        .writeHead(302, {
          "cache-control": "no-store",
          connection: "close",
          location: `${options.origin}/desktop/connect?result=${result}`,
          "referrer-policy": "no-referrer",
        })
        .end();
    });

  if (Option.isNone(code)) {
    yield* finish("cancelled");
    return yield* new SignInEnded({ notice: "cancelled" });
  }
  const exit = yield* Effect.exit(options.exchange({ code: code.value, verifier }));
  yield* finish(Exit.isSuccess(exit) ? "signed-in" : "failed");
  return yield* exit;
}, Effect.scoped);
