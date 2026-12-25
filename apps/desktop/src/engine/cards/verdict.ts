import { Doubt, Verdict } from "../../shared/cards";
import type { Problem } from "../../shared/cards";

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
    /** How many a copy has to match. None when the card has only the system's own. */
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
  const { card, copies, wanted } = evidence;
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
