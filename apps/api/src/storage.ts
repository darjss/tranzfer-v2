import type { SignedUrl, UploadRequest } from "@tranzfer/contracts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

/** How long a signed upload URL stays usable. Uppy signs right before each request. */
export const UPLOAD_URL_TTL = Duration.minutes(15);

// SigV4's ceiling. A browser resumes a paused download with the URL it started
// with, so a short lifetime broke big downloads; cancel and expiry still end
// them, because the purge deletes the objects every URL points at.
const DOWNLOAD_URL_TTL = Duration.days(7);

/** How long a download URL signed at `now` lasts. It never outlives its delivery. */
export const downloadTtl = (expiresAt: Date, now: number) =>
  Duration.min(DOWNLOAD_URL_TTL, Duration.millis(expiresAt.getTime() - now));

/** Not a wire error: callers map it to StorageUnavailable or let it die. */
export class StorageError extends Data.TaggedError("StorageError")<{ readonly cause: unknown }> {}

export interface StoredObject {
  readonly etag: string | undefined;
  readonly size: number;
}

/** Object storage. Signing is local crypto; head, seal and purge reach the network. */
export class Storage extends Context.Service<
  Storage,
  {
    /** A `contentLength` is signed, so storage refuses a body of any other length. */
    readonly signUpload: (
      key: string,
      request: UploadRequest,
      contentLength: number | undefined,
    ) => Effect.Effect<SignedUrl>;
    /**
     * A request that fills one part of `key`'s open upload from `source`,
     * inside storage. Without a `range` the part is the whole source.
     */
    readonly signCopy: (
      key: string,
      part: { readonly partNumber: number; readonly uploadId: string },
      source: {
        readonly key: string;
        readonly range: { readonly first: number; readonly last: number } | undefined;
      },
    ) => Effect.Effect<SignedUrl>;
    readonly signDownload: (
      key: string,
      filename: string,
      ttl: Duration.Duration,
    ) => Effect.Effect<SignedUrl>;
    readonly head: (key: string) => Effect.Effect<Option.Option<StoredObject>, StorageError>;
    /** Aborts every open multipart upload on `key`, so no signed URL can write it again. */
    readonly seal: (key: string) => Effect.Effect<void, StorageError>;
    /** Aborts multipart uploads under `prefix` and deletes `keys`. Safe to repeat. */
    readonly purge: (prefix: string, keys: readonly string[]) => Effect.Effect<void, StorageError>;
  }
>()("tranzfer/Storage") {}
