import { ConnectionId } from "@tranzfer/contracts";
import * as Schema from "effect/Schema";

import { CannotSend } from "./transfers";

/** `send`: what is put in it goes to the person. `land`: what they send is saved in it. */
export const FolderKind = Schema.Literals(["land", "send"]);
export type FolderKind = typeof FolderKind.Type;

export const FolderState = Schema.TaggedUnion({
  /** The two aren't connected any more. It stays paused until the person resumes it. */
  Disconnected: {},
  /** Its disk is out, or it was moved or deleted. Continues by itself. */
  Missing: {},
  Paused: {},
  Watching: {},
});
export type FolderState = typeof FolderState.Type;

/** Where something in a send folder stands while it isn't a job. */
export const FolderItemState = Schema.TaggedUnion({
  /** It was sent, and it isn't what was sent any more. */
  Changed: {},
  /** Nobody chose yet: it was here first, or its delivery was cancelled. */
  Offered: {},
  /** Quiet long enough, but Tranzfer couldn't be asked whether the person is still connected. */
  Offline: {},
  /** It can't be sent as it is. It goes once that changes. */
  Refused: { reason: CannotSend.fields.reason },
  /** Not still for long enough yet. */
  Settling: {},
});
export type FolderItemState = typeof FolderItemState.Type;

export const FolderItem = Schema.Struct({
  key: Schema.Int,
  name: Schema.String,
  state: FolderItemState,
});
export type FolderItem = typeof FolderItem.Type;

export const Folder = Schema.Struct({
  connection: ConnectionId,
  /** The first hundred that aren't sent, those a person has to choose about first. */
  items: Schema.Array(FolderItem),
  key: Schema.Int,
  kind: FolderKind,
  /** How many more there are like `items`. */
  more: Schema.Int,
  /** The folder's own name. Its path stays in the engine. */
  name: Schema.String,
  person: Schema.String,
  sent: Schema.Int,
  state: FolderState,
});
export type Folder = typeof Folder.Type;

export const FolderAction = Schema.Literals(["pause", "remove", "resume"]);
export type FolderAction = typeof FolderAction.Type;

export const FolderChoice = Schema.Literals(["leave", "send"]);
export type FolderChoice = typeof FolderChoice.Type;

/**
 * Why a picked folder can't be used.
 *
 * - `disconnected`: the person isn't connected any more
 * - `disk`: it is a whole disk, which can't be told from another disk in its place
 * - `offline`: Tranzfer couldn't be asked
 * - `overlap`: it is inside another folder here, or around one, so files could
 *   go to somebody they aren't for
 * - `unreadable`: it can't be opened
 */
export class CannotUseFolder extends Schema.TaggedError<
  CannotUseFolder,
  { readonly brand: unique symbol }
>()("CannotUseFolder", {
  reason: Schema.Literals(["disconnected", "disk", "offline", "overlap", "unreadable"]),
}) {}
