import * as Schema from "effect/Schema";

/**
 * One kind of trouble and what it is about. No paths means the whole card or drive.
 *
 * On the card: `unreadable`; `notAFile` (a link or a device, never followed);
 * `changed`, `vanished` or `appeared` while copying; `readDifferently` (two
 * reads of the card gave different bytes).
 *
 * On a copy: `differs` from the card; `missing`; `unreadable`; `taken` (another
 * file has the name, or one that differs only by case); `nameRefused`; `tooBig`
 * for FAT; `noRoom`; `readOnly`; `stopped` (the drive failed or went away);
 * `onCard`; `sameFolder` as another destination; `badManifest`.
 */
export const Problem = Schema.Struct({
  /** How many there are. `paths` names the first few. */
  count: Schema.Int,
  paths: Schema.Array(Schema.String),
  what: Schema.Literals([
    "appeared",
    "badManifest",
    "changed",
    "differs",
    "missing",
    "nameRefused",
    "noRoom",
    "notAFile",
    "onCard",
    "readDifferently",
    "readOnly",
    "sameFolder",
    "stopped",
    "taken",
    "tooBig",
    "unreadable",
    "vanished",
  ]),
});
export type Problem = typeof Problem.Type;

/** Why a card must not be formatted yet. */
export const Doubt = Schema.TaggedUnion({
  /** Something on the card isn't proven to be in the copies. */
  Card: { problems: Schema.NonEmptyArray(Problem) },
  /** Enough copies match, but we can't tell whether their drives are separate. */
  DrivesUnknown: { separate: Schema.Int, wanted: Schema.Int },
  /** Everything matches, but the OS may have answered from memory instead of the drives. */
  MaybeFromMemory: { separate: Schema.Int, wanted: Schema.Int },
  /** No files but the system's own. A card that didn't mount looks like this too. */
  NothingFound: {},
  /** Too few separate drives hold a copy that matches. */
  TooFewDrives: { separate: Schema.Int, wanted: Schema.Int },
});
export type Doubt = typeof Doubt.Type;

/** `SafeToFormat` is only ever made by the engine's `judge`. Everything else says why not. */
export const Verdict = Schema.TaggedUnion({
  DoNotFormat: { doubts: Schema.NonEmptyArray(Doubt) },
  SafeToFormat: { drives: Schema.Int, files: Schema.Int },
});
export type Verdict = typeof Verdict.Type;

export const CardResult = Schema.Struct({
  /** When the card was last looked at. */
  at: Schema.Finite,
  copies: Schema.Array(
    Schema.Struct({
      destination: Schema.String,
      /** Our folder in it. Null when we never got to make one. */
      folder: Schema.NullOr(Schema.String),
      problems: Schema.Array(Problem),
    }),
  ),
  /** The operating system's own folders that weren't copied whole. They don't count against the card. */
  leftOut: Schema.Array(Schema.String),
  verdict: Verdict,
});
export type CardResult = typeof CardResult.Type;

/** How far a copy is. Bytes count what was read off the card. */
export const CardProgress = Schema.Struct({
  bytes: Schema.Finite,
  done: Schema.Finite,
  step: Schema.Literals(["looking", "copying", "checking", "finishing"]),
});
export type CardProgress = typeof CardProgress.Type;

/** What the engine says while it copies a card. The result is the last thing. */
export const CardReport = Schema.Union([CardProgress, CardResult]);

export const DriveCount = Schema.Literals([1, 2, 3, 4]);
export type DriveCount = typeof DriveCount.Type;

export const CardStage = Schema.TaggedUnion({
  /** `stopped`: the engine went down in the middle of the last copy. */
  Choosing: { stopped: Schema.Boolean },
  Copying: { progress: CardProgress },
  Finished: { result: CardResult },
});

export type CardStage = typeof CardStage.Type;

/** The card part of the window. Its paths come from the OS's folder dialog, and the window only shows them. */
export const CardDesk = Schema.Struct({
  card: Schema.NullOr(Schema.String),
  destinations: Schema.Array(Schema.String),
  stage: CardStage,
});
export type CardDesk = typeof CardDesk.Type;
