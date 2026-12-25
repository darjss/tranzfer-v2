import type { FileHandle } from "node:fs/promises";
import { Worker } from "node:worker_threads";

import type { HashReply, HashRequest } from "./hash-worker";

// Kept between files, so a folder of a thousand doesn't start a thousand threads.
let idle: Worker | undefined;

const begin = () => {
  const worker = new Worker(new URL("hash-worker.mjs", import.meta.url));
  // Without a listener, a thread that fails between files would end the engine.
  worker.on("error", () => undefined);
  worker.on("exit", () => {
    if (idle === worker) {
      idle = undefined;
    }
  });
  return worker;
};

/**
 * `matchesObject` of upload-core on a thread of its own. On the engine's
 * thread a download beside it fell from 60 MB/s to 14: every chunk waits for
 * the disk, and each wait ended behind another 8 MiB of hashing.
 */
export const matchesOnThread = async (
  handle: FileHandle,
  size: number,
  etag: string,
  signal: AbortSignal,
  onChecked: (bytes: number, md5: string) => void,
) => {
  signal.throwIfAborted();
  const worker = idle ?? begin();
  idle = undefined;
  const { promise, reject, resolve } = Promise.withResolvers<boolean | undefined>();
  // An abort may close the file before the thread is gone. It only reads, and
  // nobody hears what it reads from then on.
  const stop = () => {
    reject(signal.reason);
  };
  const hear = (reply: HashReply) => {
    if ("checked" in reply) {
      onChecked(reply.checked, reply.md5);
    } else {
      resolve(reply.matches);
    }
  };
  const died = () => {
    reject(new Error("The hash thread ended"));
  };
  signal.addEventListener("abort", stop);
  worker.on("message", hear).on("error", reject).on("exit", died);
  worker.ref();
  worker.postMessage({ etag, fd: handle.fd, size } satisfies HashRequest);
  let done = false;
  try {
    const matches = await promise;
    done = true;
    return matches;
  } finally {
    signal.removeEventListener("abort", stop);
    worker.off("message", hear).off("error", reject).off("exit", died);
    if (done && idle === undefined) {
      worker.unref();
      idle = worker;
    } else {
      void worker.terminate();
    }
  }
};
