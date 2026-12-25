import { Notification, powerSaveBlocker } from "electron";

import { JobState } from "../shared/transfers";
import type { Job } from "../shared/transfers";

// What the app says and does outside its window.

const isWorking = JobState.isAnyOf(["Checking", "Finishing", "Moving"]);

/** One line for the tray: how much of everything unfinished is confirmed. */
export const trayWords = (jobs: readonly Job[]) => {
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
    return "Waiting for the connection";
  }
  return "Nothing moving";
};

/** Tells the person about jobs that finished or stopped since the last look. */
export const announce = (before: readonly Job[], now: readonly Job[], open: () => void) => {
  const last = new Map(before.map((job) => [job.key, job.state]));
  for (const { key, state, title } of now) {
    const was = last.get(key);
    // A job this app start hasn't shown yet is old news.
    if (was === undefined || JobState.isAnyOf([state._tag])(was)) {
      continue;
    }
    const body = JobState.guards.Done(state)
      ? "Sent. It's ready to download."
      : JobState.guards.Stopped(state)
        ? "This delivery stopped and needs you."
        : undefined;
    if (body !== undefined && Notification.isSupported()) {
      const notification = new Notification({ body, title });
      notification.on("click", open);
      notification.show();
    }
  }
};

let blocker: number | undefined;

/** Keeps the computer awake while bytes move, are checked or are being finished, and no longer. */
export const keepAwake = (jobs: readonly Job[]) => {
  const working = jobs.some(({ state }) => isWorking(state));
  if (working && blocker === undefined) {
    blocker = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!working && blocker !== undefined) {
    powerSaveBlocker.stop(blocker);
    blocker = undefined;
  }
};
