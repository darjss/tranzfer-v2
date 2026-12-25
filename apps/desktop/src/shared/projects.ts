import { DeliveryRefusal } from "@tranzfer/contracts";
import * as Schema from "effect/Schema";

/** One file to send, exactly as it was when somebody saw it in the list. */
export const ListedFile = Schema.Struct({
  modifiedAt: Schema.Finite,
  /** Where it goes in the delivery. */
  path: Schema.String,
  size: Schema.Finite,
  /** Where it is on this computer, after symlinks. */
  source: Schema.String,
});
export type ListedFile = typeof ListedFile.Type;

export const ProjectFile = Schema.Struct({
  ...ListedFile.fields,
  /**
   * Why it isn't sent without a yes, or null.
   *
   * - `elsewhere`: a folder nothing else of the project is in
   * - `other`: not a picture, sound, LUT, caption or font
   * - `project`: a project or template that can use files we don't see
   */
  ask: Schema.NullOr(Schema.Literals(["elsewhere", "other", "project"])),
  /** It isn't where the project says; we found it by its relative path or name. */
  moved: Schema.Boolean,
  /** The `source` of the file it goes with, or its own. One yes covers them all. */
  of: Schema.String,
  /** iCloud, OneDrive or the like has the bytes, not this disk. */
  onlineOnly: Schema.Boolean,
  /** Outside the project's own folder. */
  outside: Schema.Boolean,
  /** `companion` goes with a clip, `picked` was dropped along with the project. */
  role: Schema.Literals(["companion", "lut", "media", "picked", "project", "proxy"]),
});
export type ProjectFile = typeof ProjectFile.Type;

/** The files that go: the ones that never needed a yes, and the ones that got it. */
export const agreed = (
  files: readonly ProjectFile[],
  approved: readonly string[],
  onlyProject: boolean,
) => {
  if (!onlyProject) {
    return files.filter(({ ask, of }) => ask === null || approved.includes(of));
  }
  return files.flatMap((file) => {
    if (file.role === "project") {
      return { ...file, path: file.path.split("/").at(-1) ?? file.path };
    }
    return file.role === "picked" ? file : [];
  });
};

export const MissingFile = Schema.Struct({
  /** Files it could be. Empty when there is none. */
  candidates: Schema.Array(Schema.String),
  /** The project holds a copy of its own, so it opens without the file. */
  embedded: Schema.Boolean,
  /** How many frames of a sequence aren't there. 0 when the file itself isn't. */
  frames: Schema.Int,
  /** Tells it apart from the missing files of other projects. */
  key: Schema.String,
  name: Schema.String,
  /** Premiere had it marked as offline already. */
  offline: Schema.Boolean,
  /** Its path as the project has it. */
  stored: Schema.String,
});
export type MissingFile = typeof MissingFile.Type;

/** Something the project uses that isn't a file, or that we can't tell what it is. */
export const ProjectExtra = Schema.Struct({
  kind: Schema.Literals(["font", "lut", "plugin", "unknown", "unread-text", "unrecognised"]),
  name: Schema.String,
});
export type ProjectExtra = typeof ProjectExtra.Type;

export const Unreadable = Schema.Literals([
  "damaged",
  "not-found",
  "not-premiere",
  "too-large",
  "unsupported",
]);

/** What a project uses and what sending it would take. */
export const ProjectReport = Schema.Struct({
  /** Clips that sit in a camera card's folders and may go on in another file there. */
  cards: Schema.Array(Schema.String),
  /** This computer refused us a look at some file or folder. */
  denied: Schema.Boolean,
  extras: Schema.Array(ProjectExtra),
  /** At most as many as one delivery holds, and one more. */
  files: Schema.Array(ProjectFile),
  /** The first of them; `missingCount` has all. */
  missing: Schema.Array(MissingFile),
  missingCount: Schema.Int,
  /** The names of the projects we read. */
  names: Schema.Array(Schema.String),
  /** Why these files can't be one delivery, whatever is asked about them. */
  refusal: Schema.NullOr(DeliveryRefusal),
  /** A folder was too big to search to its end. */
  searchCut: Schema.Boolean,
  /** Projects we couldn't read. They go as plain files. */
  unreadable: Schema.Array(Schema.Struct({ name: Schema.String, reason: Unreadable })),
});
export type ProjectReport = typeof ProjectReport.Type;

/** What a person told us about media we couldn't find. */
export const ProjectHelp = Schema.Struct({
  /** Files picked by hand, by the `key` of the missing one. */
  chosen: Schema.Array(Schema.Struct({ key: Schema.String, path: Schema.String })),
  /** Folders to search. */
  lookIn: Schema.Array(Schema.String),
});
export type ProjectHelp = typeof ProjectHelp.Type;

export const ScanProgress = Schema.Struct({
  done: Schema.Finite,
  name: Schema.String,
  step: Schema.Literals(["looking", "reading"]),
  total: Schema.Finite,
});
export type ScanProgress = typeof ScanProgress.Type;
