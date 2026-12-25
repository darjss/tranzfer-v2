import * as Schema from "effect/Schema";

/**
 * One thing that went wrong. `path` is null when it is the whole card or drive.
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
  path: Schema.NullOr(Schema.String),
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
  DrivesUnknown: { separate: Schema.Int, wanted: Schema.Number },
  /** Everything matches, but the OS may have answered from memory instead of the drives. */
  MaybeFromMemory: { separate: Schema.Int, wanted: Schema.Number },
  /** No files. A card that didn't mount looks like this too. */
  NothingFound: {},
  /** Too few separate drives hold a copy that matches. */
  TooFewDrives: { separate: Schema.Int, wanted: Schema.Number },
});
export type Doubt = typeof Doubt.Type;

/** `SafeToFormat` is only ever made by `judge`. Everything else says why not. */
export const Verdict = Schema.TaggedUnion({
  DoNotFormat: { doubts: Schema.NonEmptyArray(Doubt) },
  SafeToFormat: { drives: Schema.Int, files: Schema.Int },
});
export type Verdict = typeof Verdict.Type;

interface Copy {
  /** The physical disks it is on. Empty when we can't tell. */
  readonly disks: readonly string[];
  /** Files read back from it that equal the card's. */
  readonly matching: number;
  readonly problems: readonly Problem[];
  /** Whether every byte was read past the OS cache. */
  readonly readDirectly: boolean;
  readonly volume: bigint;
}

interface Evidence {
  readonly card: {
    readonly disks: readonly string[];
    readonly files: number;
    readonly problems: readonly Problem[];
    readonly readDirectly: boolean;
  };
  readonly copies: readonly Copy[];
  /** How many separate drives the person asked for. */
  readonly wanted: number;
}

// How many of the copies are surely on drives of their own, away from the card.
// A copy over two disks (LVM, RAID) uses up both.
const countSeparate = (copies: readonly Copy[], card: readonly string[]) => {
  if (card.length === 0) {
    return 0;
  }
  const used = new Set(card);
  let separate = 0;
  for (const { disks } of copies.toSorted((a, b) => a.disks.length - b.disks.length)) {
    if (disks.length > 0 && disks.every((name) => !used.has(name))) {
      separate += 1;
      for (const name of disks) {
        used.add(name);
      }
    }
  }
  return separate;
};

const doubtDrives = (matching: readonly Copy[], card: Evidence["card"], wanted: number) => {
  const separate = countSeparate(matching, card.disks);
  if (separate >= wanted) {
    return Doubt.cases.MaybeFromMemory.make({ separate, wanted });
  }
  // Two folders on one volume are one copy, even on a drive we can't name.
  const unknown = new Set(
    matching.flatMap(({ disks, volume }) =>
      disks.length === 0 || card.disks.length === 0 ? [volume] : [],
    ),
  );
  return separate + unknown.size >= wanted
    ? Doubt.cases.DrivesUnknown.make({ separate, wanted })
    : Doubt.cases.TooFewDrives.make({ separate, wanted });
};

export const judge = (evidence: Evidence) => {
  const { card, copies } = evidence;
  // Asking for none still takes one, and NaN is never reached.
  const wanted = Math.max(evidence.wanted, 1);
  const matching = copies.filter(
    (copy) => copy.problems.length === 0 && copy.matching === card.files,
  );
  const read = card.readDirectly ? matching.filter((copy) => copy.readDirectly) : [];
  const drives = countSeparate(read, card.disks);
  const isEnough = drives >= wanted;
  const [problem, ...others] = card.problems;
  if (isEnough && card.files > 0 && problem === undefined) {
    return Verdict.cases.SafeToFormat.make({ drives, files: card.files });
  }
  const doubts: Doubt[] = [];
  if (problem !== undefined) {
    doubts.push(Doubt.cases.Card.make({ problems: [problem, ...others] }));
  }
  if (card.files > 0 && !isEnough) {
    doubts.push(doubtDrives(matching, card, wanted));
  }
  const [first = Doubt.cases.NothingFound.make({}), ...rest] = doubts;
  return Verdict.cases.DoNotFormat.make({ doubts: [first, ...rest] });
};
