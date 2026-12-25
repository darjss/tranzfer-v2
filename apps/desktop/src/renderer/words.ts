import type { DeliveryRefusal } from "@tranzfer/contracts";
import * as Match from "effect/Match";

import type { CannotSend, Job, Problem } from "../shared/transfers";
import { JobState } from "../shared/transfers";

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

// The web board's own numbers (apps/web/src/dashboard/format.ts).
export const bytes = (size: number) => {
  let unit = 0;
  let value = size;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value >= 100 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${
    UNITS[unit]
  }`;
};

export const files = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

const timeLeft = (left: number, bytesPerSecond: number) => {
  const minutes = Math.ceil(left / bytesPerSecond / 60);
  if (minutes <= 1) {
    return "about a minute left";
  }
  if (minutes < 60) {
    return `about ${minutes} min left`;
  }
  const hours = Math.floor(minutes / 60);
  return `about ${hours} h ${minutes - hours * 60} min left`;
};

// Until as much is confirmed as is on its way, the confirmed bytes are a few
// small files and would promise hours for a minute's work.
const paceWords = (job: Job, bytesPerSecond: number, inFlight: number) =>
  bytesPerSecond > 0 && job.confirmed >= inFlight
    ? `${bytes(bytesPerSecond)}/s · ${timeLeft(job.bytes - job.confirmed, bytesPerSecond)}`
    : "starting…";

const day = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

export const until = (at: number) => day.format(at);

export const peopleWords = ({ kind, people }: Job) => {
  const names = people.join(", ");
  return kind === "download" ? `from ${names}` : names === "" ? "by link" : `to ${names}`;
};

/** What didn't have to cross this connection. Undefined when everything did. */
export const skippedWords = ({ kind, skipped }: Job) => {
  if (skipped === 0) {
    return undefined;
  }
  return kind === "upload"
    ? `${bytes(skipped)} was already uploaded, so we didn't send it again.`
    : `${bytes(skipped)} was already on this computer, so we didn't download it again.`;
};

/** What a new version changed, and where it goes. Undefined for a first version. */
export const versionWords = ({ changes, fileCount, version }: Job) => {
  if (version === 1) {
    return undefined;
  }
  const counts =
    changes === null
      ? []
      : [
          { count: changes.added, word: "new" },
          { count: changes.changed, word: "changed" },
          { count: changes.removed, word: "removed" },
          { count: fileCount - changes.added - changes.changed, word: "unchanged" },
        ].flatMap(({ count, word }) => (count > 0 ? [`${count} ${word}`] : []));
  return `Version ${version}${counts.length === 0 ? "" : `: ${counts.join(", ")}`}. It gets its own folder, and files you already have stay as they are.`;
};

/** What stopped it and the one thing to do next (docs/RELIABILITY.md). */
const problemWords: Record<Problem, (file: string) => string> = {
  changed: (file) =>
    `${file} changed since you sent it. Put the original back and press Retry, or cancel and send the new version.`,
  corrupt: (file) =>
    `Storage didn't keep ${file} the way we sent it. Cancel this delivery and send it again.`,
  diskFull: () =>
    "There isn't enough room on this disk. Free some space, and we'll continue from here.",
  ended: () =>
    "This delivery was cancelled or ran out of time. Remove it and send the files again.",
  folderGone: () =>
    "We can't find the folder this goes into. Reconnect its disk or put the folder back, and we'll continue from here.",
  gone: (file) =>
    `Storage no longer has the unfinished upload of ${file}. Retry sends that file again from the start.`,
  missing: (file) =>
    `We can't find ${file}. Put it back or reconnect its disk, and we'll continue.`,
  partGone: (file) =>
    `The unfinished part of ${file} is gone from this computer. Retry downloads that file again from the start.`,
  people: () =>
    "Someone you picked is no longer connected to you, so nothing was sent. Remove this and send again.",
  plan: () =>
    "This needs more space or a longer link than your plan has. Change that on tranzfer.app, then press Retry.",
  rate: () => "You've sent a lot of deliveries lately. Wait a while, then press Retry.",
  refused: () => "Tranzfer turned this down more than once. Press Retry to ask again.",
  tooBig: (file) =>
    `This disk can't hold a file as big as ${file}, however much room it has. Cancel, then save it on another disk.`,
  unknown: () => "Something happened that we don't understand, so we stopped. Press Retry.",
  unreadable: (file) =>
    `We can't read ${file}. Close what has it open or check its permissions, and we'll continue.`,
  unsafe: () =>
    "A file in this delivery has a name that isn't safe to save, so we saved nothing. Ask its sender to rename it and send it again.",
  unwritable: () =>
    "This computer doesn't let us write in that folder. Allow it, and we'll continue from here.",
};

/** Problems that asking again can't solve. */
export const isFinal = (problem: Problem, kind: Job["kind"]) =>
  problem === "ended" ||
  problem === "people" ||
  problem === "unsafe" ||
  (problem === "corrupt" && kind === "upload");

const downloadProblem = (problem: Problem, file: string) => {
  if (problem === "corrupt") {
    return `${file} arrived damaged, so we deleted it. Retry downloads it again.`;
  }
  return problem === "ended"
    ? "This delivery was cancelled or expired. Files that are already saved stay on this computer."
    : problemWords[problem](file);
};

const downloadWords = (job: Job) => {
  const amount = `${bytes(job.confirmed)} of ${bytes(job.bytes)}`;
  const folder = job.folder ?? "its folder";
  return JobState.match({
    Cancelling: () => "Cancelling…",
    Checking: () => `Checking that every byte arrived. ${amount} saved.`,
    Comparing: ({ checked, size }) =>
      `Checking the copy of a file you already have: ${bytes(checked)} of ${bytes(size)}. ${amount} saved.`,
    Copying: () =>
      `You already have one of these files. Copying it on this computer instead of downloading it. ${amount} saved.`,
    Done: () => `Saved in ${folder} · ${files(job.fileCount)} · ${bytes(job.bytes)}`,
    Finishing: () => `Saved in ${folder}. Telling ${job.people.join(", ")} it arrived.`,
    Moving: ({ bytesPerSecond, inFlight }) =>
      `${amount} · ${paceWords(job, bytesPerSecond, inFlight)}`,
    Paused: () => `Paused. ${amount} saved, and it stays saved.`,
    Stopped: ({ file, problem }) => downloadProblem(problem, file ?? "a file"),
    Waiting: ({ reason }) =>
      reason === "offline"
        ? `Connection lost. We'll continue when you're back online. ${amount} saved.`
        : `Tranzfer isn't answering. We'll keep trying. ${amount} saved.`,
  })(job.state);
};

export const stateWords = (job: Job) => {
  if (job.kind === "download") {
    return downloadWords(job);
  }
  const amount = `${bytes(job.confirmed)} of ${bytes(job.bytes)}`;
  return JobState.match({
    Cancelling: () => "Cancelling…",
    Checking: () => `Checking that the files haven't changed. ${amount} already uploaded.`,
    Comparing: ({ checked, size }) =>
      `This looks already uploaded. Checking every byte to be sure: ${bytes(checked)} of ${bytes(size)}.`,
    Copying: () => `Already uploaded, so we don't send it again. ${amount} ready.`,
    Done: () => `Sent · ${files(job.fileCount)} · ${bytes(job.bytes)}`,
    Finishing: () => "Every byte is uploaded. Finishing up on our end.",
    Moving: ({ bytesPerSecond, inFlight }) =>
      `${amount} · ${paceWords(job, bytesPerSecond, inFlight)}`,
    Paused: () => `Paused. ${amount} uploaded, and it stays uploaded.`,
    Stopped: ({ file, problem }) => problemWords[problem](file ?? "a file"),
    Waiting: ({ reason }) =>
      reason === "offline"
        ? `Connection lost. We'll continue when you're back online. ${amount} uploaded.`
        : `Tranzfer isn't answering. We'll keep trying. ${amount} uploaded.`,
  })(job.state);
};

const refusalWords = Match.type<typeof DeliveryRefusal.Type>().pipe(
  Match.tagsExhaustive({
    DuplicatePath: ({ path }) => `Two of these files are called ${path}. Rename one and try again.`,
    NameTooLong: ({ name }) => `This name is too long: ${name}`,
    PathTooLong: ({ path }) => `This file sits too many folders deep: ${path}`,
    PathUnsafe: ({ path }) => `This name has characters other computers can't use: ${path}`,
    TooManyFiles: ({ max }) => `One delivery holds up to ${max} files. Send fewer, or zip them.`,
  }),
);

export const cannotSendWords = (reason: CannotSend["reason"]) => {
  if (reason === "empty") {
    return "There are no files in there.";
  }
  if (reason === "changed") {
    return "A file changed or went away after we listed it, so nothing was sent. This is the new list.";
  }
  return reason === "unreadable"
    ? "We couldn't read all of it, or it is still changing. Try again when it's done."
    : refusalWords(reason);
};
