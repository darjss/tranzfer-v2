import * as Data from "effect/Data";
import * as Schema from "effect/Schema";

/**
 * Why an upload stopped, so its row can say what to do next. "gone" is the
 * multipart upload missing (404), which must never restart silently; "denied"
 * is storage refusing the signature (403).
 */
export class UploadFailed extends Data.TaggedError("UploadFailed")<{
  readonly reason: "denied" | "gone" | "network" | "unknown";
  readonly status: number | undefined;
}> {}

/** Something on this device refused: a file read, IndexedDB, Web Locks or the folder picker. */
export class DeviceFailed extends Data.TaggedError("DeviceFailed")<{ readonly cause: unknown }> {}
export const deviceFailed = (cause: unknown) => new DeviceFailed({ cause });

// Uppy's S3 errors aren't exported, and their names don't survive
// minification (S3Error sets name from new.target), so match on fields:
// S3NetworkError carries code "NETWORK", S3ServiceError a numeric status.
// Network loss, an expired signature (403, law 6), timeouts, throttling and
// 5xx come back on their own; 404 is the multipart upload gone, which must
// never restart silently. Every retry signs afresh, so a 403 that survives
// one fresh signature is a refusal (a body longer or shorter than the signed
// length) and fails at once instead of retrying 40 times.
export const s3Error = Schema.Struct({
  // A service error copies x-amz-error-code here, which can be null.
  code: Schema.optional(Schema.Unknown),
  status: Schema.optional(Schema.Number),
});

export const isTransientUploadError = (error: Error, attempts: number) => {
  if (!Schema.is(s3Error)(error)) {
    return false;
  }
  if (error.status === undefined) {
    return error.code === "NETWORK";
  }
  if (error.status === 403) {
    return attempts === 0;
  }
  return error.status === 408 || error.status === 429 || error.status >= 500;
};

// What the row says about a failure isTransientUploadError gave up on. Only a
// status-less error can be the connection, as above.
export const uploadFailed = ({ code, status }: typeof s3Error.Type) => {
  if (status === 404) {
    return new UploadFailed({ reason: "gone", status });
  }
  if (status === 403) {
    return new UploadFailed({ reason: "denied", status });
  }
  return new UploadFailed({
    reason: status === undefined && code === "NETWORK" ? "network" : "unknown",
    status,
  });
};

// A single PUT is signed with If-None-Match: *, so 412 means the object is
// already there: an earlier PUT landed and its response was lost, or the tab
// died after it. That reconciles through FinalizeTransfer like a lost Complete.
export const putAlreadyLanded = (error: Error) => Schema.is(s3Error)(error) && error.status === 412;
