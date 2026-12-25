import { createRoot, createSignal, createStore, runWithOwner } from "solid-js";

import type { UploadFailed } from "@tranzfer/upload-core";
import type { ApiError } from "../api/errors";

// Module state, not component state, so uploads survive navigation (law 11).
export type TransferPhase =
  | "queued"
  /** It looks already stored; every local byte is being compared with that. */
  | "checking"
  /** The same bytes are stored already; R2 is copying them. Nothing is uploaded. */
  | "copying"
  | "uploading"
  | "finalizing"
  | "done"
  /** Another live tab is sending it; this tab only watches. */
  | "elsewhere"
  | "failed"
  | "cancelled"
  | "needsFile";

export interface TransferProgress {
  readonly bytesPerSecond: number;
  /** Local bytes compared with the stored file so far. */
  readonly checked: number;
  readonly confirmed: number;
  /** What stopped a failed transfer; the UI turns it into words with appError. */
  readonly error: ApiError | UploadFailed | undefined;
  readonly inFlight: number;
  readonly phase: TransferPhase;
  /** Confirmed bytes that were copied from a stored file, not uploaded. */
  readonly skipped: number;
  /** Uppy finished the upload, so the object exists and only finalize is left. */
  readonly uploaded: boolean;
}

const empty = (): TransferProgress => ({
  bytesPerSecond: 0,
  checked: 0,
  confirmed: 0,
  error: undefined,
  inFlight: 0,
  phase: "queued",
  skipped: 0,
  uploaded: false,
});

const [transfers, setTransfersRaw] = createRoot(() =>
  createStore<Record<string, TransferProgress>>({}),
);
export { transfers };

// Store setters have no ownedWrite escape: writes must run with no owner,
// so Uppy callbacks drop whatever scope fired them.
export const patchTransfer = (transferId: string, patch: Partial<TransferProgress>) => {
  runWithOwner(null, () => {
    setTransfersRaw((current) => {
      // Mutate the record's own keys: a fresh object would re-run every reader
      // of the record when a tick changes one field.
      current[transferId] ??= empty();
      Object.assign(current[transferId], patch);
    });
  });
};

export const isActive = (progress: TransferProgress | undefined) =>
  progress !== undefined &&
  (progress.phase === "queued" ||
    progress.phase === "checking" ||
    progress.phase === "copying" ||
    progress.phase === "uploading" ||
    progress.phase === "finalizing");

const [online, setOnline] = createRoot(() => createSignal(true, { ownedWrite: true }));
export { online };

let wired = false;

export const wireWindow = () => {
  if (wired) {
    return;
  }
  wired = true;
  setOnline(navigator.onLine);
  window.addEventListener("online", () => {
    setOnline(true);
  });
  window.addEventListener("offline", () => {
    setOnline(false);
  });
  window.addEventListener("beforeunload", (event) => {
    if (Object.values(transfers).some((progress) => isActive(progress))) {
      event.preventDefault();
    }
  });
};
