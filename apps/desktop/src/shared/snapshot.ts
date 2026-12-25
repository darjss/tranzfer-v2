import { ConnectionId, DeliveryId, RetentionDays } from "@tranzfer/contracts";
import * as Schema from "effect/Schema";

import { CannotUseFolder, Folder, FolderAction, FolderChoice, FolderKind } from "./folders";
import { Arrival, Draft, Job, JobAction, Person } from "./transfers";

/** Why the app is signed out, when it isn't simply that nobody signed in. */
export const Notice = Schema.Literals([
  "browser",
  "cancelled",
  "expired",
  "listener",
  "refused",
  "timedOut",
  "unreachable",
]);
export type Notice = typeof Notice.Type;

export const Account = Schema.TaggedUnion({
  /** A saved session is being read or checked. */
  Checking: {},
  SignedIn: {
    email: Schema.String,
    name: Schema.String,
    /** Tranzfer answered the last check. When false, the name comes from this computer. */
    online: Schema.Boolean,
    /** The session is in the OS keychain. When false, quitting the app signs it out. */
    saved: Schema.Boolean,
    signOutFailed: Schema.Boolean,
  },
  SignedOut: { notice: Schema.NullOr(Notice) },
  /** There is a session, but neither Tranzfer nor this computer can say whose. */
  Unreachable: {},
  /** The system browser has the sign-in page open. */
  Waiting: {},
});
export type Account = typeof Account.Type;

/** Everything the window shows. Main sends a whole one on every change. */
export const Snapshot = Schema.Struct({
  account: Account,
  /** Picked and not sent yet. */
  draft: Schema.NullOr(Draft),
  engine: Schema.Literals(["starting", "running", "restarting"]),
  /** Why the last picked folder wasn't taken. */
  folderRefusal: Schema.NullOr(CannotUseFolder.fields.reason),
  folders: Schema.Array(Folder),
  /** Null until Tranzfer first answered. */
  inbox: Schema.NullOr(Schema.Array(Arrival)),
  jobs: Schema.Array(Job),
  /** Who this account is connected to. Null until Tranzfer said. */
  people: Schema.NullOr(Schema.Array(Person)),
  /** The server's host, when it isn't production. */
  server: Schema.NullOr(Schema.String),
  /** Null where this build can't register itself, such as a dev run. */
  startAtLogin: Schema.NullOr(Schema.Boolean),
  /** False on a Linux desktop without a tray, where closing minimizes instead. */
  tray: Schema.Boolean,
});
export type Snapshot = typeof Snapshot.Type;

/** Everything the window can ask for. */
export const Intent = Schema.TaggedUnion({
  Act: { action: JobAction, key: Schema.Int },
  ActOnFolder: { action: FolderAction, key: Schema.Int },
  /** Main asks which folder. The window can't name one. */
  AddFolder: { connection: ConnectionId, kind: FolderKind },
  CancelSignIn: {},
  /** Linux and Windows can't pick files and folders in one dialog. */
  Choose: { what: Schema.Literals(["files", "folders"]) },
  /** Null means everything the folder offers. */
  ChooseItem: { choice: FolderChoice, folder: Schema.Int, item: Schema.NullOr(Schema.Int) },
  CopyLink: { key: Schema.Int },
  /** Asks where to save it first. */
  Download: { delivery: DeliveryId },
  DropDraft: {},
  Quit: {},
  /** The window has its listener on and wants the current snapshot. */
  Ready: {},
  /** Shows a finished download in the file manager. Nothing is ever opened. */
  Reveal: { key: Schema.Int },
  Send: { people: Schema.Array(ConnectionId), retentionDays: RetentionDays },
  SetStartAtLogin: { enabled: Schema.Boolean },
  SignIn: {},
  SignOut: {},
});
export type Intent = typeof Intent.Type;
