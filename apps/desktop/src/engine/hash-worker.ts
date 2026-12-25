import { readSync } from "node:fs";
import { parentPort } from "node:worker_threads";

import { matchesObject } from "@tranzfer/upload-core";

/** Compare an open file with a finished object's ETag. */
export interface HashRequest {
  readonly etag: string;
  /** A descriptor the engine holds open. Threads of one process share them. */
  readonly fd: number;
  readonly size: number;
}

/** `checked` counts bytes hashed so far. `matches` ends the run, undefined when the ETag can't tell. */
export type HashReply =
  | { readonly checked: number; readonly md5: string }
  | { readonly matches: boolean | undefined };

const read = (fd: number, start: number, end: number) => {
  const bytes = new Uint8Array(end - start);
  let filled = 0;
  while (filled < bytes.length) {
    const count = readSync(fd, bytes, filled, bytes.length - filled, start + filled);
    if (count === 0) {
      throw new Error("The file ended early");
    }
    filled += count;
  }
  return bytes.buffer;
};

// Worker entry, an adapter edge. A failed read ends the thread, and hashing.ts
// hears it as an error with its code.
parentPort?.on("message", ({ etag, fd, size }: HashRequest) => {
  const reply = (message: HashReply) => {
    parentPort?.postMessage(message);
  };
  const file = {
    size,
    slice: (start: number, end: number) => ({
      arrayBuffer: async () => await Promise.resolve(read(fd, start, end)),
    }),
  };
  void matchesObject(file, etag, (checked, md5) => {
    reply({ checked, md5 });
  }).then((matches) => {
    reply({ matches });
  });
});
