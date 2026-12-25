import { Doubt } from "../shared/cards";
import type { CardProgress, Problem } from "../shared/cards";
import { bytes } from "./words";

const names = new Intl.ListFormat("en");
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

export const timeOf = (at: number) => clock.format(at);

const drives = (count: number) => `${count} separate ${count === 1 ? "drive" : "drives"}`;

export const progressWords = ({ bytes: all, done, step }: CardProgress) =>
  ({
    checking: `Reading the card and every copy again to compare them. ${bytes(done)} of ${bytes(all)} checked.`,
    copying: `${bytes(done)} of ${bytes(all)} copied. After this we check it all.`,
    finishing: "Almost done. Looking at the card one last time.",
    looking: "Looking at what is on the card…",
  })[step];

// What went wrong and the one thing to do next. The names stand below it.
const cardProblems: Partial<Record<Problem["what"], string>> = {
  appeared: "This came onto the card while we copied it. Copy the card again to include it.",
  changed:
    "This changed on the card while we copied it. Close whatever is using the card, then copy it again.",
  notAFile:
    "This is a shortcut or a device, not a file, so we didn't copy it. If you need what it points to, copy that yourself. Then remove it from the card and copy the card again.",
  readDifferently:
    "The card gave different bytes when we read this a second time. Use another reader or cable, and copy the card again into a new folder.",
  unreadable:
    "We couldn't read this from the card. Try another reader or cable, then copy the card again.",
  vanished:
    "This was on the card when we began and isn't there now. Don't record on the card. Look for the file in the copies, then copy the card again.",
};

const copyProblems: Partial<Record<Problem["what"], string>> = {
  badManifest:
    "The list of checksums in this copy doesn't match its files. Copy the card again into a new folder.",
  differs:
    "This isn't the same here as on the card. The drive or its cable may be failing. Copy the card again to another drive.",
  missing: "This isn't in the copy, though we wrote it. Copy the card again, and we'll add it.",
  nameRefused:
    "This drive can't hold a name like this. Copy the card to a drive with another format, such as exFAT.",
  noRoom:
    "There isn't enough room on this drive. Free some space or choose another drive, then copy the card again.",
  onCard: "This folder is on the card itself. Choose a folder on another drive.",
  readOnly:
    "This computer doesn't let us write here. Allow it or choose another folder, then copy the card again.",
  sameFolder: "You picked this folder twice, so it counts once. Choose a folder on another drive.",
  stopped:
    "This drive stopped answering. Reconnect it and copy the card again. We continue from what is there.",
  taken:
    "Something else already has this name here, maybe with other capital letters. Copy the card again into a new folder, or to a drive with another format.",
  tooBig:
    "This drive is formatted as FAT32, which can't hold a file this big. Use a drive formatted as exFAT.",
  unreadable:
    "We couldn't read this back from the drive. Try another cable or another drive, then copy the card again.",
};

const UNKNOWN = "Something went wrong here that we don't understand. Copy the card again.";

export const cardProblemWords = ({ what }: Problem) => cardProblems[what] ?? UNKNOWN;

export const copyProblemWords = ({ what }: Problem) => copyProblems[what] ?? UNKNOWN;

// The engine can't name a drive or read past memory on these two yet.
const isUnproven = /Macintosh|Windows/u.test(navigator.userAgent);

export const doubtWords = Doubt.match({
  Card: () => "Not everything on the card is safely copied.",
  DrivesUnknown: ({ wanted }) =>
    isUnproven
      ? `The copies match the card. On this kind of computer the app can't yet confirm that they are on ${drives(wanted)}, or that it read them from the drives and not from memory. So it won't call the card safe. Keep the card until you've checked that yourself.`
      : `The copies match the card, but we can't tell whether they are on ${drives(wanted)}. A network drive or a combined disk looks like this. Add a drive that is plugged into this computer and copy the card again.`,
  MaybeFromMemory: () =>
    "The copies match the card, but this computer may have read them from its memory and not from the drives. That depends on how the drives and the card are formatted. Copy the card to drives formatted as exFAT.",
  NothingFound: () =>
    "We found no files on the card, so there is nothing to compare. Check that the card is connected and that you chose the right folder.",
  TooFewDrives: ({ separate, wanted }) =>
    `You asked for ${drives(wanted)}, and we're sure of a matching copy on ${separate === 0 ? "none" : separate}. Two folders on one drive count once. Solve what is listed below or add another drive, then copy the card again.`,
});

export const leftOutWords = (folders: readonly string[]) =>
  `We couldn't copy all of ${names.format(folders)}. Macs and Windows keep ${folders.length === 1 ? "this folder" : "these folders"} on a card for search, logs and deleted files, so it doesn't count against the card. If you want back something you deleted, do that before you format.`;
