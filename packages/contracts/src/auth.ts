import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as RpcMiddleware from "effect/rpc/RpcMiddleware";

export const UserId = Schema.String.pipe(Schema.brand("UserId"));
export type UserId = typeof UserId.Type;

export const Principal = Schema.Struct({
  email: Schema.String,
  id: UserId,
  image: Schema.NullOr(Schema.String),
  name: Schema.String,
});
export type Principal = typeof Principal.Type;

export class Unauthorized extends Schema.TaggedError<
  Unauthorized,
  { readonly brand: unique symbol }
>()("Unauthorized", {}) {}

/** The session store failed, so whether the caller is signed in is unknown. */
export class AuthenticationUnavailable extends Schema.TaggedError<
  AuthenticationUnavailable,
  { readonly brand: unique symbol }
>()("AuthenticationUnavailable", {}) {}

export class CurrentPrincipal extends Context.Service<CurrentPrincipal, Principal>()(
  "tranzfer/CurrentPrincipal",
) {}

export class Authenticated extends RpcMiddleware.Service<
  Authenticated,
  { provides: CurrentPrincipal; requires: HttpServerRequest.HttpServerRequest }
>()("tranzfer/Authenticated", {
  error: Schema.Union([Unauthorized, AuthenticationUnavailable]),
  requiredForClient: false,
}) {}
