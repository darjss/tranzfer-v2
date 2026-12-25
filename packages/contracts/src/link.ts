import * as Schema from "effect/Schema";

import { DeliveryId, maxAskNoteLength, VersionChanges } from "./delivery";
import { EmailAddress } from "./interest";

/** A shared link's or file request's credential, `${linkId}.${hmac}`. Only the API mints one. */
export const LinkToken = Schema.String.check(Schema.isNonEmpty()).pipe(Schema.brand("LinkToken"));
export type LinkToken = typeof LinkToken.Type;

/** Proof that the holder typed a link's password. Only the API mints one. */
export const UnlockToken = Schema.String.pipe(Schema.brand("UnlockToken"));
export type UnlockToken = typeof UnlockToken.Type;

/** What anyone holding a link sends: its token, plus the unlock when it has a password. */
export const LinkAccess = Schema.Struct({ token: LinkToken, unlock: Schema.optional(UnlockToken) });
export type LinkAccess = typeof LinkAccess.Type;

export const SharedFile = Schema.Struct({
  /** Storage's hash of every byte, to prove a file already on disk is this one. */
  etag: Schema.NullOr(Schema.String),
  path: Schema.String,
  size: Schema.Int,
  url: Schema.String,
});
export type SharedFile = typeof SharedFile.Type;

/** What a recipient sees. Download URLs never outlive the link. */
export const SharedDelivery = Schema.Struct({
  /** Against the version before; null for the first. */
  changes: Schema.NullOr(VersionChanges),
  /** Changes with every new version, because the files behind the link do. */
  deliveryId: DeliveryId,
  expiresAt: Schema.NullOr(Schema.DateFromString),
  files: Schema.Array(SharedFile),
  note: Schema.String,
  senderName: Schema.String,
  title: Schema.String,
  version: Schema.Int,
});
export type SharedDelivery = typeof SharedDelivery.Type;

/** A download the recipient's browser reports. The server cannot see bytes move, so it only hears this. */
export const DownloadEvent = Schema.Literals(["started", "saved"]);
export type DownloadEvent = typeof DownloadEvent.Type;

/** Unknown, revoked, cancelled and bad-signature links all look the same. */
export class LinkNotFound extends Schema.TaggedError<
  LinkNotFound,
  { readonly brand: unique symbol }
>()("LinkNotFound", {}) {}

export class LinkNotReady extends Schema.TaggedError<
  LinkNotReady,
  { readonly brand: unique symbol }
>()("LinkNotReady", {
  senderName: Schema.String,
  title: Schema.String,
}) {}

export class LinkExpired extends Schema.TaggedError<
  LinkExpired,
  { readonly brand: unique symbol }
>()("LinkExpired", {
  expiredAt: Schema.DateFromString,
  senderName: Schema.String,
  title: Schema.String,
}) {}

export const maxAskerNameLength = 60;

/** Asks an expired link's sender for the files again. Empty text means left out. */
export const LinkAsk = Schema.Struct({
  ...LinkAccess.fields,
  /** Gets one email if the link comes back. Never shown to the sender. */
  email: Schema.NullOr(EmailAddress),
  name: Schema.Trim.check(Schema.isMaxLength(maxAskerNameLength)),
  note: Schema.Trim.check(Schema.isMaxLength(maxAskNoteLength)),
});
export type LinkAsk = typeof LinkAsk.Type;

/**
 * `full` means the delivery holds all the requests it keeps, so this one was
 * not added. `willEmail` is false when no address was given or it wasn't kept.
 */
export const LinkAsked = Schema.Struct({ full: Schema.Boolean, willEmail: Schema.Boolean });
export type LinkAsked = typeof LinkAsked.Type;

/** The link works, or its files are uploading again, so there is nothing to ask for. */
export class LinkNotExpired extends Schema.TaggedError<
  LinkNotExpired,
  { readonly brand: unique symbol }
>()("LinkNotExpired", {}) {}

export const passwordLength = { max: 128, min: 8 } as const;

/** A link password. Spaces count, so the length is the only rule. */
export const LinkPassword = Schema.String.check(
  Schema.isBetweenLength(passwordLength.min, passwordLength.max),
);

/** The link has a password and the request carried no valid unlock. Names the sender, never the files. */
export class LinkLocked extends Schema.TaggedError<LinkLocked, { readonly brand: unique symbol }>()(
  "LinkLocked",
  {
    senderName: Schema.String,
  },
) {}

export class WrongPassword extends Schema.TaggedError<
  WrongPassword,
  { readonly brand: unique symbol }
>()("WrongPassword", {}) {}

/** Proof of a right password, scoped to one link and good until `expiresAt`. */
export const Unlocked = Schema.Struct({
  expiresAt: Schema.DateFromString,
  unlock: UnlockToken,
});
export type Unlocked = typeof Unlocked.Type;
