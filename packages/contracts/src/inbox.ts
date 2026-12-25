import * as Schema from "effect/Schema";

import { ConnectionId } from "./connection";
import { DeliveryId, TransferId } from "./delivery";

/** The most deliveries one inbox read returns, newest first. */
export const maxInbox = 100;

/**
 * A delivery someone sent the caller by name. `open`: still uploading, so
 * nothing in it can be listed or signed yet. Ended deliveries aren't returned.
 * All versions of a delivery are one entry: the newest that is ready.
 */
export const InboxDelivery = Schema.Struct({
  /** The connection it came through, as `Connection.id`. */
  connectionId: ConnectionId,
  createdAt: Schema.DateFromString,
  /** Null while `open`. */
  expiresAt: Schema.NullOr(Schema.DateFromString),
  fileCount: Schema.Int,
  /** Files the caller's own clients reported saved. All of them means received. */
  filesSaved: Schema.Int,
  id: DeliveryId,
  note: Schema.String,
  senderEmail: Schema.String,
  senderName: Schema.String,
  status: Schema.Literals(["open", "ready"]),
  title: Schema.String,
  totalBytes: Schema.Int,
  version: Schema.Int,
});
export type InboxDelivery = typeof InboxDelivery.Type;

export const InboxFile = Schema.Struct({
  /** Storage's hash of every byte, to prove a file already on disk is this one. */
  etag: Schema.NullOr(Schema.String),
  id: TransferId,
  path: Schema.String,
  /** One of the caller's own clients reported the whole file saved. */
  saved: Schema.Boolean,
  size: Schema.Int,
});
export type InboxFile = typeof InboxFile.Type;
