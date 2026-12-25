import type {
  MissingFile,
  ProjectExtra,
  ProjectFile,
  ProjectReport,
  ScanProgress,
} from "../shared/projects";
import { files } from "./words";

export const scanWords = ({ done, name, step, total }: ScanProgress) =>
  step === "reading"
    ? `Reading ${name}… ${total === 0 ? 0 : Math.min(Math.round((done / total) * 100), 100)}%`
    : `Looking for the files ${name} uses… ${done} of ${total}`;

/** Why a file needs a yes, for the person who has to give it. */
export const askWords: Record<NonNullable<ProjectFile["ask"]>, string> = {
  elsewhere: "It's outside the project's folder, and nothing else in this project is next to it.",
  other: "This isn't a video, picture, sound, LUT, caption or font.",
  project:
    "This is another project or a template. It can use files of its own, and we can't see those.",
};

export const missingWords = ({ candidates, embedded, frames, offline }: MissingFile) => {
  if (frames > 0) {
    return `${frames === 1 ? "1 frame" : `${frames} frames`} of this sequence ${frames === 1 ? "isn't" : "aren't"} there. The rest will be sent.`;
  }
  if (candidates.length > 0) {
    return candidates.length === 1
      ? "It isn't where the project says. We found a file with this name, but can't tell whether it's the right one."
      : `It isn't where the project says. We found ${candidates.length} files it could be.`;
  }
  if (embedded) {
    return "The file is gone, but the project holds a copy of this LUT and should still show it.";
  }
  return offline
    ? "It was already offline in Premiere."
    : "We didn't find it where the project says, on a connected drive or near the project.";
};

const AUDIO_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

const some = (count: number, one: string, many: string) => (count === 1 ? one : `${count} ${many}`);

const kinds: readonly {
  readonly kind: ProjectExtra["kind"];
  readonly words: (names: readonly string[]) => string;
}[] = [
  {
    kind: "font",
    words: (names) => `Fonts. The other computer needs them installed: ${names.join(", ")}.`,
  },
  {
    kind: "plugin",
    words: (names) => {
      const known = names.filter((name) => !AUDIO_ID.test(name));
      const unnamed = names.length - known.length;
      return `Plugins. The other computer needs them installed: ${[
        ...known,
        ...(unnamed === 0
          ? []
          : [
              some(
                unnamed,
                "an audio effect with no name in the project",
                "audio effects with no name in the project",
              ),
            ]),
      ].join(", ")}.`;
    },
  },
  {
    kind: "lut",
    words: (names) =>
      `LUTs the project only names. They work if they came with Premiere: ${names.join(", ")}.`,
  },
  {
    kind: "unknown",
    words: (names) => `Clips without a file, such as tape or cloud clips: ${names.join(", ")}.`,
  },
  {
    kind: "unrecognised",
    words: (names) =>
      `Paths we don't recognise. Send these yourself if they matter: ${names.join(", ")}.`,
  },
  {
    kind: "unread-text",
    words: (names) =>
      `We couldn't read the font of ${some(names.length, "one text", "kinds of text")}, so check the fonts in Premiere.`,
  },
];

/** What the project uses and a delivery can't carry, a sentence per kind. */
export const extraWords = (extras: ProjectReport["extras"]) =>
  kinds.flatMap(({ kind, words }) => {
    const names = extras.filter((extra) => extra.kind === kind).map(({ name }) => name);
    return names.length === 0 ? [] : [words(names)];
  });

const unreadable: Record<ProjectReport["unreadable"][number]["reason"], string> = {
  damaged: "it's damaged or cut short",
  "not-found": "it isn't there any more",
  "not-premiere": "it isn't a Premiere project",
  "too-large": "it's far bigger than a project should be",
  unsupported: "it's another program's file",
};

export const unreadableWords = ({ name, reason }: ProjectReport["unreadable"][number]) =>
  `We couldn't read ${name}, because ${unreadable[reason]}. It goes as a single file, without the media it uses.`;

/** What somebody should know before they send this. */
export const noteWords = (report: ProjectReport) => {
  const { cards, denied, searchCut } = report;
  const online = report.files.filter(({ onlineOnly }) => onlineOnly).length;
  const moved = report.files.filter((file) => file.moved).length;
  return [
    ...(moved === 0
      ? []
      : [
          `${files(moved)} ${moved === 1 ? "wasn't" : "weren't"} where the project says. We found ${moved === 1 ? "it" : "them"} by name or relative path, marked “moved” in the list.`,
        ]),
    ...(cards.length === 0
      ? []
      : [
          `${cards.length === 1 ? `${cards[0]} is` : `${cards.length} clips are`} in a camera card's folders. A long clip can go on in another file there, so add the card's folder if you need all of it.`,
        ]),
    ...(online === 0
      ? []
      : [
          `${files(online)} ${online === 1 ? "is" : "are"} only online. Your computer downloads ${online === 1 ? "it" : "them"} first.`,
        ]),
    ...(denied
      ? ["This computer didn't let us look in every folder, so a missing file may still be there."]
      : []),
    ...(searchCut && report.missingCount > 0
      ? ["One of the folders was too big to search to the end. Choose a smaller one to look in."]
      : []),
  ];
};
