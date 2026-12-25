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

/** What stopped it and the one thing to do next (docs/RELIABILITY.md). */
const problemWords: Record<Problem, (file: string) => string> = {
  changed: (file) =>
    `${file} changed since you sent it. Put the original back and press Retry, or cancel and send the new version.`,
  corrupt: (file) =>
    `Storage didn't keep ${file} the way we sent it. Cancel this delivery and send it again.`,
  ended: () =>
    "This delivery was cancelled or ran out of time. Remove it and send the files again.",
  gone: (file) =>
    `Storage no longer has the unfinished upload of ${file}. Retry sends that file again from the start.`,
  missing: (file) =>
    `We can't find ${file}. Put it back or reconnect its disk, and we'll continue.`,
  people: () =>
    "Someone you picked is no longer connected to you, so nothing was sent. Remove this and send again.",
  plan: () =>
    "This needs more space or a longer link than your plan has. Change that on tranzfer.app, then press Retry.",
  rate: () => "You've sent a lot of deliveries lately. Wait a while, then press Retry.",
  refused: () => "Tranzfer turned this down more than once. Press Retry to ask again.",
  unknown: () => "Something happened that we don't understand, so we stopped. Press Retry.",
  unreadable: (file) =>
    `We can't read ${file}. Close what has it open or check its permissions, and we'll continue.`,
};

/** Problems that asking again can't solve. */
export const isFinal = (problem: Problem) =>
  problem === "corrupt" || problem === "ended" || problem === "people";

export const stateWords = (job: Job) => {
  const amount = `${bytes(job.confirmed)} of ${bytes(job.bytes)}`;
  return JobState.match({
    Cancelling: () => "Cancelling…",
    Checking: () => `Checking that the files haven't changed. ${amount} already uploaded.`,
    Done: () => `Sent · ${files(job.fileCount)} · ${bytes(job.bytes)}`,
    Finishing: () => "Every byte is uploaded. Finishing up on our end.",
    Moving: ({ bytesPerSecond }) =>
      bytesPerSecond > 0
        ? `${amount} · ${bytes(bytesPerSecond)}/s · ${timeLeft(job.bytes - job.confirmed, bytesPerSecond)}`
        : `${amount} · starting…`,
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
  return reason === "unreadable"
    ? "We couldn't read all of it, or it is still changing. Try again when it's done."
    : refusalWords(reason);
};
