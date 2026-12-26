import { ConnectionId, DeliveryId, RetentionDays } from "@tranzfer/contracts";
import * as Schema from "effect/Schema";

import { CardDesk, DriveCount } from "./cards";
import { CannotUseFolder, Folder, FolderAction, FolderChoice, FolderKind } from "./folders";
import { LimitChange, Pace } from "./pace";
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
  /** Something goes on by itself, so a night's work can be asked for. */
  busy: Schema.Boolean,
  cards: CardDesk,
  /** Picked and not sent yet. */
  draft: Schema.NullOr(Draft),
  engine: Schema.Literals(["starting", "running", "restarting"]),
  /** Why the last picked folder wasn't taken. */
  folderRefusal: Schema.NullOr(CannotUseFolder.fields.reason),
  folders: Schema.Array(Folder),
  /** Null until Tranzfer first answered. */
  inbox: Schema.NullOr(Schema.Array(Arrival)),
  jobs: Schema.Array(Job),
  onBattery: Schema.Boolean,
  /** Null until the engine first answered. */
  pace: Schema.NullOr(Pace),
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
  /** Asks for a folder to copy the card into, or several. */
  AddDestination: {},
  /** Main asks which folder. The window can't name one. */
  AddFolder: { connection: ConnectionId, kind: FolderKind },
  CancelSignIn: {},
  /** Linux and Windows can't pick files and folders in one dialog. */
  Choose: { what: Schema.Literals(["files", "folders"]) },
  /** Asks for the card. */
  ChooseCard: {},
  /** What a person decided about the items they saw. */
  ChooseItem: { choice: FolderChoice, folder: Schema.Int, items: Schema.Array(Schema.Int) },
  /** Copies the card into every folder that was picked. */
  CopyCard: { drivesWanted: DriveCount },
  CopyLink: { key: Schema.Int },
  /** Asks where to save it first. */
  Download: { delivery: DeliveryId },
  DropDraft: {},
  /** Asks which file a missing one is. */
  LocateFile: { key: Schema.String },
  /** Asks for a folder to search for everything a project misses. */
  LocateInFolder: {},
  /** Puts a card's result away and keeps what was picked, for the next copy. */
  PutCardAway: {},
  Quit: {},
  /** The window has its listener on and wants the current snapshot. */
  Ready: {},
  RemoveDestination: { path: Schema.String },
  /** Shows a finished download in the file manager. Nothing is ever opened. */
  Reveal: { key: Schema.Int },
  /** `approved`: the `source` of files that needed a yes. `onlyProject` leaves its media here. */
  Send: {
    approved: Schema.Array(Schema.String),
    neededBy: Schema.NullOr(Schema.Int),
    onlyProject: Schema.Boolean,
    people: Schema.Array(ConnectionId),
    retentionDays: RetentionDays,
  },
  SetLimits: { change: LimitChange },
  SetNeededBy: { at: Schema.NullOr(Schema.Int), key: Schema.Int },
  SetOvernight: { on: Schema.Boolean },
  SetStartAtLogin: { enabled: Schema.Boolean },
  SignIn: {},
  SignOut: {},
  StopCard: {},
  /** Takes one of the files a missing one could be. */
  UseCandidate: { key: Schema.String, path: Schema.String },
});
export type Intent = typeof Intent.Type;
