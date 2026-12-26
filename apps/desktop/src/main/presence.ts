import { Notification, powerSaveBlocker } from "electron";

import { CardStage, Verdict } from "../shared/cards";
import { FolderState } from "../shared/folders";
import type { Folder } from "../shared/folders";
import { momentWords, spanWords } from "../shared/times";
import { JobState } from "../shared/transfers";
import type { Arrival, Job } from "../shared/transfers";

// What the app says and does outside its window.

const isWorking = JobState.isAnyOf(["Checking", "Comparing", "Copying", "Finishing", "Moving"]);

/** One line for the tray: a card first, then how much of everything unfinished is confirmed. */
export const trayWords = (jobs: readonly Job[], card: CardStage) => {
  if (CardStage.guards.Copying(card)) {
    return "Copying a card";
  }
  const moving = jobs.filter(({ state }) => isWorking(state));
  if (moving.length > 0) {
    const bytes = moving.reduce((total, job) => total + job.bytes, 0);
    const confirmed = moving.reduce((total, job) => total + job.confirmed, 0);
    const percent = bytes === 0 ? 0 : Math.floor((confirmed / bytes) * 100);
    return `${moving.length === 1 ? "1 delivery" : `${moving.length} deliveries`} moving, ${percent}%`;
  }
  if (jobs.some(({ state }) => JobState.guards.Stopped(state))) {
    return "A delivery needs you";
  }
  if (jobs.some(({ state }) => JobState.guards.Waiting(state))) {
    return "Waiting to continue";
  }
  return "Nothing moving";
};

const notify = (title: string, body: string, open: () => void) => {
  if (Notification.isSupported()) {
    const notification = new Notification({ body, title });
    notification.on("click", open);
    notification.show();
  }
};

/** Tells the person about deliveries that became ready since the last look. */
export const announceArrivals = (
  before: readonly Arrival[] | null,
  now: readonly Arrival[] | null,
  open: () => void,
) => {
  // What was there when the app first looked is old news.
  if (before === null || now === null) {
    return;
  }
  const known = new Set(before.flatMap(({ id, ready }) => (ready ? [id] : [])));
  for (const { filesSaved, id, ready, sender, taken, title, version } of now) {
    // One that is saved by itself is announced as a job.
    if (ready && !taken && filesSaved === 0 && !known.has(id)) {
      const what = version === 1 ? "From" : `Version ${version} from`;
      notify(title, `${what} ${sender}. It's ready to download.`, open);
    }
  }
};

/** Tells the person what came out of a card copy, once. */
export const announceCard = (before: CardStage, now: CardStage, open: () => void) => {
  if (CardStage.guards.Finished(now) && !CardStage.guards.Finished(before)) {
    const safe = Verdict.guards.SafeToFormat(now.result.verdict);
    notify(
      safe ? "Safe to format" : "Don't format the card yet",
      safe
        ? "The card is copied to as many drives as you asked for."
        : "Open Tranzfer to see why and what to do.",
      open,
    );
  }
};

/**
 * Tells the person about jobs that finished or stopped since the last look. Until
 * this account's inbox was read once, a job seen for the first time is old news.
 * After that a newer one is what a folder started, over before anybody looked, and
 * an older one is only listed again because another row was removed.
 */
export const announce = (
  before: readonly Job[],
  now: readonly Job[],
  settled: boolean,
  open: () => void,
) => {
  const last = new Map(before.map((job) => [job.key, job.state]));
  const newest = Math.max(0, ...last.keys());
  for (const { folder, key, state, title } of now) {
    const was = last.get(key);
    if (was === undefined ? !settled || key < newest : JobState.isAnyOf([state._tag])(was)) {
      continue;
    }
    const body = JobState.guards.Done(state)
      ? folder === null
        ? "Sent. It's ready to download."
        : `Saved in ${folder}.`
      : JobState.guards.Stopped(state)
        ? "This delivery stopped and needs you."
        : undefined;
    if (body !== undefined) {
      notify(title, body, open);
    }
  }
};

/**
 * Tells the person about a delivery that was on time at the last look and no longer
 * is. After a start there was no last look, and the engine knows what was said before.
 */
export const announceLate = (
  before: readonly Job[],
  now: readonly Job[],
  settled: boolean,
  open: () => void,
) => {
  const last = new Map(before.map((job) => [job.key, job]));
  for (const { arrival, key, late, neededBy, newlyLate, state, title, ways } of now) {
    const was = last.get(key);
    // Whoever chose this time just now sees the answer in the window.
    const isOld = was === undefined ? settled || !newlyLate : was.late || was.neededBy !== neededBy;
    if (!late || neededBy === null || isOld) {
      continue;
    }
    if (JobState.guards.Done(state)) {
      continue;
    }
    const time = momentWords(neededBy);
    const body =
      arrival === null || neededBy <= Date.now()
        ? `It was needed by ${time} and isn't done yet.`
        : `It won't be done by ${time}. It's going to be about ${spanWords(arrival - neededBy)} late.`;
    notify(title, ways.length > 0 ? `${body} Open Tranzfer to see what helps.` : body, open);
  }
};

/** Tells the person about folders that paused because a connection ended. */
export const announceFolders = (
  before: readonly Folder[],
  now: readonly Folder[],
  open: () => void,
) => {
  const last = new Map(before.map((folder) => [folder.key, folder.state]));
  for (const { key, name, person, state } of now) {
    const was = last.get(key);
    if (
      FolderState.guards.Disconnected(state) &&
      was !== undefined &&
      !FolderState.guards.Disconnected(was)
    ) {
      notify(`${name} is paused`, `You and ${person} are no longer connected.`, open);
    }
  }
};

let blocker: number | undefined;

/**
 * Keeps the computer awake while bytes move, are checked or are being finished,
 * and no longer. Overnight it stays awake until the engine says the night's work
 * is over, also while a job waits for the connection or a file in a folder isn't
 * still yet: a computer that sleeps then never notices.
 */
export const keepAwake = (jobs: readonly Job[], card: CardStage, overnight: boolean) => {
  const working =
    overnight || CardStage.guards.Copying(card) || jobs.some(({ state }) => isWorking(state));
  if (working && blocker === undefined) {
    blocker = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!working && blocker !== undefined) {
    powerSaveBlocker.stop(blocker);
    blocker = undefined;
  }
};
