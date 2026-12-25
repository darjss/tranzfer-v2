import { matchesObject, verifyParts } from "@tranzfer/upload-core";
import type { ListedPart } from "@tranzfer/upload-core";

/** Check a file against an open upload's parts, or against a finished object's ETag. */
export type VerifyRequest =
  | { readonly file: Blob; readonly parts: readonly ListedPart[]; readonly partSize: number }
  | { readonly etag: string; readonly file: Blob };

/**
 * `checked` counts bytes hashed so far. `ok` ends the run, undefined when the
 * ETag can't tell. `failed` is a read or hash error.
 */
export type VerifyReply =
  | { readonly checked: number }
  | { readonly ok: boolean | undefined }
  | { readonly failed: true };

// The options form of postMessage: a worker takes a transfer list, not a
// target origin, and nothing here is transferred.
const reply = (message: VerifyReply) => {
  self.postMessage(message, { transfer: [] });
};

// Worker entry, an adapter edge: a failed read or hash is reported back as a
// message, and the page turns it into a typed failure.
self.addEventListener("message", ({ data }: MessageEvent<VerifyRequest>) => {
  const onChecked = (checked: number) => {
    reply({ checked });
  };
  void (
    "etag" in data
      ? matchesObject(data.file, data.etag, onChecked)
      : verifyParts(data.file, data.parts, data.partSize, onChecked)
  ).then(
    (ok) => {
      reply({ ok });
    },
    () => {
      reply({ failed: true });
    },
  );
});
