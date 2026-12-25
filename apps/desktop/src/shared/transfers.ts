import { ConnectionId, DeliveryId, DeliveryRefusal } from "@tranzfer/contracts";
import * as Schema from "effect/Schema";

import { Pace } from "./pace";
import { ProjectReport, ScanProgress } from "./projects";

/**
 * Why a job waits for a person. The renderer owns the words and the next step.
 *
 * - `changed`: the source file isn't the one this upload began with
 * - `corrupt`: the bytes at the other end aren't the ones that left
 * - `diskFull`: no room for the download
 * - `ended`: cancelled, expired or closed on the server
 * - `folderGone`: the folder it saves into isn't there, such as on a disk that is out
 * - `gone`: storage no longer has the unfinished upload
 * - `missing`: the source file isn't where it was
 * - `partGone`: the unfinished download was deleted or cut
 * - `people`: someone it is for is no longer connected
 * - `plan`: more space or a longer link than the plan has
 * - `rate`: too many deliveries for now
 * - `refused`: the server or storage turned it down, more than once
 * - `tooBig`: the disk can't hold a file of this size
 * - `unknown`: a state this app doesn't understand
 * - `unreadable`: the source file is there but can't be read
 * - `unsafe`: a name in the delivery that must not reach this disk
 * - `unwritable`: the folder is there but can't be written to
 */
export const Problem = Schema.Literals([
  "changed",
  "corrupt",
  "diskFull",
  "ended",
  "folderGone",
  "gone",
  "missing",
  "partGone",
  "people",
  "plan",
  "rate",
  "refused",
  "tooBig",
  "unknown",
  "unreadable",
  "unsafe",
  "unwritable",
]);
export type Problem = typeof Problem.Type;

export const JobState = Schema.TaggedUnion({
  Cancelling: {},
  /** Proving the file here and the one in storage hold the same bytes. */
  Checking: {},
  /** Hashing a file that looks already uploaded, or already on this computer. */
  Comparing: { checked: Schema.Finite, size: Schema.Finite },
  /** Storage, or this computer, copies a file it already has. */
  Copying: {},
  Done: {},
  /** Every byte is where it goes; the server hasn't answered to that yet. */
  Finishing: {},
  /** `inFlight` is on its way and unconfirmed. The speed is 0 until bytes are confirmed. */
  Moving: { bytesPerSecond: Schema.Finite, inFlight: Schema.Finite },
  Paused: {},
  Stopped: { file: Schema.NullOr(Schema.String), problem: Problem },
  /** Continues by itself. `offline`: no connection. `busy`: a server had a bad moment. */
  Waiting: { reason: Schema.Literals(["busy", "offline"]) },
});
export type JobState = typeof JobState.Type;

/** Something that gets a late job done sooner, and when it would be done then. */
export const Way = Schema.Struct({
  /** Null when this line was never measured without a limit. */
  arrival: Schema.NullOr(Schema.Finite),
  /** `first`: ahead of the other jobs. `unlimited`: without the limit on sending. */
  how: Schema.Literals(["first", "unlimited"]),
});
export type Way = typeof Way.Type;

/** How many files a version has that the one before it didn't, and the other way around. */
export const Changes = Schema.Struct({
  added: Schema.Int,
  changed: Schema.Int,
  removed: Schema.Int,
});

/** One delivery on its way, summed up. Its files never cross a process boundary. */
export const Job = Schema.Struct({
  /**
   * When it will be done if it goes on from now, or was already. An upload is
   * done when its link is live. Null when too little was measured to say.
   */
  arrival: Schema.NullOr(Schema.Finite),
  bytes: Schema.Finite,
  /** Null for a first version, and when the server couldn't say. */
  changes: Schema.NullOr(Changes),
  confirmed: Schema.Finite,
  fileCount: Schema.Int,
  filesDone: Schema.Int,
  /** The name of the folder a download goes to. */
  folder: Schema.NullOr(Schema.String),
  /** This computer's own id for the job. */
  key: Schema.Int,
  kind: Schema.Literals(["download", "upload"]),
  /** It won't be done by `neededBy`, by more than the estimate wobbles. */
  late: Schema.Boolean,
  neededBy: Schema.NullOr(Schema.Int),
  /** Who it is for, or the one it is from. Empty for a link alone. */
  people: Schema.Array(Schema.String),
  /** Of `confirmed`, what was copied and so never crossed this connection. */
  skipped: Schema.Finite,
  state: JobState,
  title: Schema.String,
  /** Of a download. An upload is always 1 here. */
  version: Schema.Int,
  /** Only for one that won't be done in time. */
  ways: Schema.Array(Way),
});
export type Job = typeof Job.Type;

/** A delivery somebody sent this account that isn't a job here. */
export const Arrival = Schema.Struct({
  bytes: Schema.Finite,
  expiresAt: Schema.NullOr(Schema.Finite),
  fileCount: Schema.Int,
  /** On any of this account's computers. */
  filesSaved: Schema.Int,
  id: DeliveryId,
  /** False while its sender is still uploading. */
  ready: Schema.Boolean,
  sender: Schema.String,
  /** It has a job here, which is its row. */
  taken: Schema.Boolean,
  title: Schema.String,
  version: Schema.Int,
});
export type Arrival = typeof Arrival.Type;

/** What the engine reports, at most twice a second. */
export const EngineStatus = Schema.Struct({
  /** Null until this session's first answer. */
  inbox: Schema.NullOr(Schema.Array(Arrival)),
  jobs: Schema.Array(Job),
  pace: Pace,
  /** False until main hands over a session, and again once the server refused it. */
  signedIn: Schema.Boolean,
});
export type EngineStatus = typeof EngineStatus.Type;

export const JobAction = Schema.Literals(["cancel", "first", "pause", "resume", "retry"]);
export type JobAction = typeof JobAction.Type;

/** Someone the signed-in person can send to. */
export const Person = Schema.Struct({ id: ConnectionId, name: Schema.String });
export type Person = typeof Person.Type;

/** The picked files can't be sent: a rule of the contract, nothing readable in them, or not what was listed. */
export class CannotSend extends Schema.TaggedError<CannotSend, { readonly brand: unique symbol }>()(
  "CannotSend",
  {
    reason: Schema.Union([DeliveryRefusal, Schema.Literals(["changed", "empty", "unreadable"])]),
  },
) {}

/** What a pick adds up to, before anything is sent. */
export const Picked = Schema.Struct({
  /** When it would be done if it were sent now. Null when nothing says. */
  arrival: Schema.NullOr(Schema.Finite),
  bytes: Schema.Finite,
  fileCount: Schema.Int,
  /** Shortcuts, sockets and the like, which are left out. */
  skipped: Schema.Int,
  title: Schema.String,
});
export type Picked = typeof Picked.Type;

/** What a pick with a project in it adds up to, without what still needs a yes. */
export const Scanned = Schema.Struct({ ...Picked.fields, project: ProjectReport });
export type Scanned = typeof Scanned.Type;

/**
 * The send form. Main keeps the paths; the window sees what they add up to, and
 * with a project in it every file, because somebody has to agree to them.
 */
export const Draft = Schema.TaggedUnion({
  Reading: { progress: Schema.NullOr(ScanProgress) },
  /** `people` is null when Tranzfer couldn't be asked. */
  Ready: {
    ...Picked.fields,
    /** The project is being looked at again, after somebody said where files are. */
    looking: Schema.NullOr(ScanProgress),
    people: Schema.NullOr(Schema.Array(Person)),
    project: Schema.NullOr(ProjectReport),
    /** A DaVinci Resolve project is among the files, which we can't read. */
    resolve: Schema.Boolean,
    sending: Schema.Boolean,
    /** Why the last try to send it didn't work. */
    trouble: Schema.NullOr(CannotSend.fields.reason),
  },
  Refused: { reason: CannotSend.fields.reason },
});
export type Draft = typeof Draft.Type;
