import {
  ConnectionId,
  DeliveryId,
  DesktopExchange,
  Principal,
  RetentionDays,
  Unauthorized,
} from "@tranzfer/contracts";
import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { CardReport, DriveCount } from "./cards";
import { CannotUseFolder, Folder, FolderAction, FolderChoice, FolderKind } from "./folders";
import { LimitChange, Pace } from "./pace";
import { ListedFile, ProjectHelp, ScanProgress } from "./projects";
import { Arrival, CannotSend, Job, JobAction, Person, Picked, Scanned } from "./transfers";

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

// The session cookie, `name=value`. Main keeps it; the engine holds the one it
// was last handed, in memory only. After a restart it has none and says so
// (`EngineStatus.signedIn`), and main restores it again.
const Session = Schema.String;

/** What the engine reports, at most twice a second. */
export const EngineStatus = Schema.Struct({
  /** Something goes on by itself, which is what an overnight run waits for. */
  busy: Schema.Boolean,
  folders: Schema.Array(Folder),
  /** Null until this session's first answer. */
  inbox: Schema.NullOr(Schema.Array(Arrival)),
  jobs: Schema.Array(Job),
  pace: Pace,
  /** Who this account is connected to. Null until it was asked. */
  people: Schema.NullOr(Schema.Array(Person)),
  /** False until main hands over a session, and again once the server refused it. */
  signedIn: Schema.Boolean,
});
export type EngineStatus = typeof EngineStatus.Type;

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
  // How every job stands, now and after each change.
  Rpc.make("Watch", { stream: true, success: EngineStatus }),
  // What picked files and folders would send. Nothing is stored or sent.
  Rpc.make("Inspect", {
    error: CannotSend,
    payload: Schema.Struct({ paths: Schema.Array(Schema.String) }),
    success: Picked,
  }),
  // The same with a Premiere project among them: everything it uses, and where
  // that is. Reports how far it is and ends with the result.
  Rpc.make("ScanProject", {
    error: CannotSend,
    payload: Schema.Struct({ help: ProjectHelp, paths: Schema.Array(Schema.String) }),
    stream: true,
    success: Schema.Union([ScanProgress, Scanned]),
  }),
  // When files somebody picked would be done, asked again while the form is open.
  Rpc.make("Quote", {
    payload: Schema.Struct({ bytes: Schema.Finite, fileCount: Schema.Int }),
    success: Picked.fields.arrival,
  }),
  // Null when Tranzfer couldn't be asked.
  Rpc.make("ListPeople", { success: Schema.NullOr(Schema.Array(Person)) }),
  // Stores the job and starts it. It is safe from here on, online or not.
  Rpc.make("Send", {
    error: CannotSend,
    payload: Schema.Struct({
      neededBy: Schema.NullOr(Schema.Int),
      paths: Schema.Array(Schema.String),
      people: Schema.Array(Person),
      retentionDays: RetentionDays,
    }),
  }),
  // The same for the files of a scan that somebody agreed to, and only those.
  Rpc.make("SendListed", {
    error: CannotSend,
    payload: Schema.Struct({
      files: Schema.Array(ListedFile),
      neededBy: Schema.NullOr(Schema.Int),
      people: Schema.Array(Person),
      retentionDays: RetentionDays,
    }),
  }),
  // Stores a download of a delivery in the inbox and starts it.
  Rpc.make("Download", {
    payload: Schema.Struct({ delivery: DeliveryId, folder: Schema.String }),
  }),
  // Stores a rule for a folder a person picked, and starts following it.
  Rpc.make("AddFolder", {
    error: CannotUseFolder,
    payload: Schema.Struct({ connection: ConnectionId, kind: FolderKind, path: Schema.String }),
  }),
  Rpc.make("ActOnFolder", {
    payload: Schema.Struct({ action: FolderAction, key: Schema.Int }),
  }),
  // What to do with items a send folder offers. Only the ones the person saw.
  Rpc.make("ChooseItem", {
    payload: Schema.Struct({
      choice: FolderChoice,
      folder: Schema.Int,
      items: Schema.Array(Schema.Int),
    }),
  }),
  // What the file manager should point at. Null when nothing of it is there.
  Rpc.make("Where", {
    payload: Schema.Struct({ key: Schema.Int }),
    success: Schema.NullOr(Schema.String),
  }),
  // Copies a card and says how it goes, then what came out. Letting go of the
  // stream stops the copy; the next one continues from what is there.
  Rpc.make("CopyCard", {
    payload: Schema.Struct({
      card: Schema.String,
      destinations: Schema.Array(Schema.String),
      drivesWanted: DriveCount,
    }),
    stream: true,
    success: CardReport,
  }),
  Rpc.make("Act", { payload: Schema.Struct({ action: JobAction, key: Schema.Int }) }),
  // Both hold at once, for what is moving too, and outlive this process.
  Rpc.make("SetLimits", { payload: Schema.Struct({ change: LimitChange }) }),
  Rpc.make("SetOvernight", { payload: Schema.Struct({ on: Schema.Boolean }) }),
  // Null when it no longer matters when an upload is done.
  Rpc.make("SetNeededBy", {
    payload: Schema.Struct({ at: Schema.NullOr(Schema.Int), key: Schema.Int }),
  }),
  // The link of an upload, once the server made it.
  Rpc.make("GetLink", {
    payload: Schema.Struct({ key: Schema.Int }),
    success: Schema.NullOr(Schema.String),
  }),
  // Whether somebody is looking at the window, which polls the inbox more often.
  Rpc.make("Attend", { payload: Schema.Struct({ active: Schema.Boolean }) }),
  // Looks again at once, at the jobs and the inbox. `fresh` after a sleep or a network change, when the
  // connections that are open may be dead.
  Rpc.make("Wake", { payload: Schema.Struct({ fresh: Schema.Boolean }) }),
) {}
