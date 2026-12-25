import { ConnectionId, DeliveryRefusal } from "@tranzfer/contracts";
import * as Schema from "effect/Schema";

/**
 * Why a job waits for a person. The renderer owns the words and the next step.
 *
 * - `changed`: the source file isn't the one this upload began with
 * - `corrupt`: storage kept other bytes than were read here
 * - `ended`: cancelled, expired or closed on the server
 * - `gone`: storage no longer has the unfinished upload
 * - `missing`: the source file isn't where it was
 * - `people`: someone it is for is no longer connected
 * - `plan`: more space or a longer link than the plan has
 * - `rate`: too many deliveries for now
 * - `refused`: the server or storage turned it down, more than once
 * - `unknown`: a state this app doesn't understand
 * - `unreadable`: the source file is there but can't be read
 */
export const Problem = Schema.Literals([
  "changed",
  "corrupt",
  "ended",
  "gone",
  "missing",
  "people",
  "plan",
  "rate",
  "refused",
  "unknown",
  "unreadable",
]);
export type Problem = typeof Problem.Type;

export const JobState = Schema.TaggedUnion({
  Cancelling: {},
  /** Proving the local file is still the one whose bytes storage holds. */
  Checking: {},
  Done: {},
  /** Every byte is confirmed; the server hasn't said it is complete. */
  Finishing: {},
  /** `inFlight` is on its way and unconfirmed. The speed is 0 until bytes are confirmed. */
  Moving: { bytesPerSecond: Schema.Finite, inFlight: Schema.Finite },
  Paused: {},
  Stopped: { file: Schema.NullOr(Schema.String), problem: Problem },
  /** Continues by itself. `offline`: no connection. `busy`: a server had a bad moment. */
  Waiting: { reason: Schema.Literals(["busy", "offline"]) },
});
export type JobState = typeof JobState.Type;

/** One delivery on its way, summed up. Its files never cross a process boundary. */
export const Job = Schema.Struct({
  bytes: Schema.Finite,
  confirmed: Schema.Finite,
  fileCount: Schema.Int,
  filesDone: Schema.Int,
  /** This computer's own id for the job. */
  key: Schema.Int,
  kind: Schema.Literals(["upload"]),
  /** Who it is for. Empty for a link alone. */
  people: Schema.Array(Schema.String),
  state: JobState,
  title: Schema.String,
});
export type Job = typeof Job.Type;

/** What the engine reports, at most twice a second. */
export const EngineStatus = Schema.Struct({
  jobs: Schema.Array(Job),
  /** False until main hands over a session, and again once the server refused it. */
  signedIn: Schema.Boolean,
});
export type EngineStatus = typeof EngineStatus.Type;

export const JobAction = Schema.Literals(["cancel", "pause", "resume", "retry"]);
export type JobAction = typeof JobAction.Type;

/** Someone the signed-in person can send to. */
export const Person = Schema.Struct({ id: ConnectionId, name: Schema.String });
export type Person = typeof Person.Type;

/** The picked files can't be sent: a rule of the contract, or nothing readable in them. */
export class CannotSend extends Schema.TaggedError<CannotSend, { readonly brand: unique symbol }>()(
  "CannotSend",
  {
    reason: Schema.Union([DeliveryRefusal, Schema.Literals(["empty", "unreadable"])]),
  },
) {}

/** What a pick adds up to, before anything is sent. */
export const Picked = Schema.Struct({
  bytes: Schema.Finite,
  fileCount: Schema.Int,
  /** Shortcuts, sockets and the like, which are left out. */
  skipped: Schema.Int,
  title: Schema.String,
});
export type Picked = typeof Picked.Type;

/** The send form. Main keeps the paths; the window sees only what they add up to. */
export const Draft = Schema.TaggedUnion({
  Reading: {},
  /** `people` is null when Tranzfer couldn't be asked. */
  Ready: {
    ...Picked.fields,
    people: Schema.NullOr(Schema.Array(Person)),
    sending: Schema.Boolean,
  },
  Refused: { reason: CannotSend.fields.reason },
});
export type Draft = typeof Draft.Type;
