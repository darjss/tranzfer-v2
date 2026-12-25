import { DesktopExchange, Principal, Unauthorized } from "@tranzfer/contracts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

/** The server turned the one-time code down. */
export class SignInRefused extends Schema.TaggedError<
  SignInRefused,
  { readonly brand: unique symbol }
>()("SignInRefused", {}) {}

/** Tranzfer didn't answer, or answered with a failure of its own. */
export class Unreachable extends Schema.TaggedError<
  Unreachable,
  { readonly brand: unique symbol }
>()("Unreachable", {}) {}

// The session cookie, `name=value`. Main keeps it and hands it over per call,
// so an engine that restarts has nothing to recover.
const Session = Schema.String;

/** What main asks the engine process. Both ends decode with these schemas. */
export class EngineRpc extends RpcGroup.make(
  Rpc.make("Health", { success: Schema.Struct({ schemaVersion: Schema.Int }) }),
  Rpc.make("Exchange", {
    error: Schema.Union([SignInRefused, Unreachable]),
    payload: DesktopExchange,
    success: Schema.Struct({ principal: Principal, session: Session }),
  }),
  // Who the session belongs to. Offline, it is who this computer last saw.
  Rpc.make("Restore", {
    error: Schema.Union([Unauthorized, Unreachable]),
    payload: Schema.Struct({ session: Session }),
    success: Schema.Struct({ online: Schema.Boolean, principal: Principal }),
  }),
  // Succeeds only once the server has revoked the session.
  Rpc.make("SignOut", { error: Unreachable, payload: Schema.Struct({ session: Session }) }),
) {}
