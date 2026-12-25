import { verifyParts } from "@tranzfer/upload-core";
import type { ListedPart } from "@tranzfer/upload-core";

export interface VerifyRequest {
  readonly file: Blob;
  readonly parts: readonly ListedPart[];
  readonly partSize: number;
}

/** `checked` counts bytes hashed so far, `ok` ends the run, `failed` is a read or hash error. */
export type VerifyReply =
  | { readonly checked: number }
  | { readonly ok: boolean }
  | { readonly failed: true };

// The options form of postMessage: a worker takes a transfer list, not a
// target origin, and nothing here is transferred.
const reply = (message: VerifyReply) => {
  self.postMessage(message, { transfer: [] });
};

// Worker entry, an adapter edge: a failed read or hash is reported back as a
// message, and the page turns it into a typed failure.
self.addEventListener("message", ({ data }: MessageEvent<VerifyRequest>) => {
  void verifyParts(data.file, data.parts, data.partSize, (checked) => {
    reply({ checked });
  }).then(
    (ok) => {
      reply({ ok });
    },
    () => {
      reply({ failed: true });
    },
  );
});
