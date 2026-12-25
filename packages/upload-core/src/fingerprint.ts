import * as Effect from "effect/Effect";
import { deviceFailed } from "./failure";

/**
 * A local file read by range. A browser `File` is one. Node must not pass
 * `fs.openAsBlob`: before Node 26.15 it wraps the size at 4 GiB, so a bigger
 * file silently reads as a shorter one.
 */
export interface FileSource {
  readonly size: number;
  readonly slice: (
    start: number,
    end: number,
  ) => { readonly arrayBuffer: () => Promise<ArrayBuffer> };
}

const MIB = 1024 * 1024;
const SMALL_FILE = MIB;
const SAMPLE = 64 * 1024;
const SAMPLES = 16;

const hexOf = (digest: ArrayBuffer) =>
  [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * Fingerprint version 1: a whole-file SHA-256 at 1 MiB and under; larger
 * files hash 16 samples of 64 KiB spread over the file, ends included.
 * Sampled, not full integrity (RELIABILITY.md: file identity).
 */
export const fingerprint = (file: FileSource) =>
  Effect.tryPromise({
    catch: deviceFailed,
    try: async () => {
      const parts: ReturnType<FileSource["slice"]>[] = [];
      if (file.size <= SMALL_FILE) {
        parts.push(file.slice(0, file.size));
      } else {
        for (let i = 0; i < SAMPLES; i += 1) {
          const offset = Math.floor((i * (file.size - SAMPLE)) / (SAMPLES - 1));
          parts.push(file.slice(offset, offset + SAMPLE));
        }
      }
      const bytes = await Promise.all(parts.map(async (part) => await part.arrayBuffer()));
      const digest = await crypto.subtle.digest("SHA-256", await new Blob(bytes).arrayBuffer());
      return { sha256: hexOf(digest), version: 1 as const };
    },
  });
