import * as Schema from "effect/Schema";

export const ConnectionId = Schema.String.pipe(Schema.brand("ConnectionId"));
export type ConnectionId = typeof ConnectionId.Type;

/**
 * Where a connection stands for the caller. `incoming`: they asked, and the
 * caller can accept. `invited`: the caller asked and has no answer; being
 * blocked reads the same. `blocked`: the caller blocked them.
 */
export const ConnectionStatus = Schema.Literals(["incoming", "connected", "invited", "blocked"]);
export type ConnectionStatus = typeof ConnectionStatus.Type;

/** The other person, as the caller may see them. */
export const Connection = Schema.Struct({
  email: Schema.String,
  id: ConnectionId,
  /** Null when `invited` or `blocked`: a name would say the address has an account. */
  name: Schema.NullOr(Schema.String),
  status: ConnectionStatus,
});
export type Connection = typeof Connection.Type;

/**
 * The caller can't send this invite, whoever it is for. `self`: it is their
 * own address. `unverified`: their own address isn't verified.
 */
export class InviteRefused extends Schema.TaggedError<
  InviteRefused,
  { readonly brand: unique symbol }
>()("InviteRefused", {
  reason: Schema.Literals(["self", "unverified"]),
}) {}

/** The caller has no open invite with this id. Its sender may have withdrawn it. */
export class InviteNotFound extends Schema.TaggedError<
  InviteNotFound,
  { readonly brand: unique symbol }
>()("InviteNotFound", {}) {}

/**
 * A new delivery names someone the caller isn't connected to, so nothing was
 * created. It never says who ended the connection, or that they blocked.
 */
export class RecipientNotConnected extends Schema.TaggedError<
  RecipientNotConnected,
  { readonly brand: unique symbol }
>()("RecipientNotConnected", {}) {}
