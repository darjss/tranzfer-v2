import type { AwsS3Options } from "@uppy/aws-s3";
import type { Uppy } from "@uppy/core";
import type { Body, Meta } from "@uppy/core/utils";
import { UploadRequest } from "@tranzfer/contracts";
import type { Delivery, DeliveryId, SignedUrl, TransferId } from "@tranzfer/contracts";
import { uploadFailed } from "@tranzfer/upload-core";
import * as Effect from "effect/Effect";
import type { ApiClient } from "../api/client";
import type { ApiError } from "../api/errors";
import { ledger } from "./ledger";
import type { UploadSpans } from "./spans";
import { patchTransfer } from "./store";

// How a transfer's requests reach R2: what Uppy asks to sign, and the API
// calls that sign and finalize.

type SignRequest = Extract<
  AwsS3Options<TransferMeta, Body>,
  { signRequest: unknown }
>["signRequest"];
export type PresignableRequest = Parameters<SignRequest>[0];

export interface TransferMeta extends Meta {
  readonly deliveryId: DeliveryId;
  readonly objectKey: string;
  // Uppy derives file ids from relativePath and rejects duplicates, so the
  // path alone would refuse the same file in a second delivery.
  readonly relativePath: string;
  readonly transferId: TransferId;
}

// Aborts are never signed: cancel is a server-side operation, and signing
// one would be a bug. A PUT without an upload id is an empty file: Uppy
// sends only those as a single request.
export const toUploadRequest = (request: PresignableRequest): UploadRequest | null => {
  if (!("uploadId" in request)) {
    if (request.method === "POST") {
      return UploadRequest.cases.Create.make({});
    }
    return request.method === "PUT" ? UploadRequest.cases.Put.make({}) : null;
  }
  if (request.method === "PUT") {
    return UploadRequest.cases.Part.make({
      partNumber: request.partNumber,
      uploadId: request.uploadId,
    });
  }
  if (request.method === "GET") {
    return UploadRequest.cases.List.make({
      partNumberMarker: request.partNumberMarker,
      uploadId: request.uploadId,
    });
  }
  if (request.method === "POST") {
    return UploadRequest.cases.Complete.make({ uploadId: request.uploadId });
  }
  return null;
};

// retryUpload, not upload(): upload() would first re-run every failed file
// in Uppy, other deliveries' included, so each file starts on its own.
// Per-file errors flow through upload-error; a rejection here is a
// pre-flight failure no event covers. Interrupting this fiber does not
// abort the upload: the promise has no signal.
export const start = (
  spans: UploadSpans["Service"],
  uppy: Uppy<TransferMeta, Body>,
  fileId: string,
  transferId: TransferId,
) =>
  Effect.tryPromise({
    catch: () => uploadFailed({}),
    try: async () => await uppy.retryUpload(fileId),
  }).pipe(
    Effect.catch(() =>
      Effect.andThen(
        Effect.sync(() => {
          patchTransfer(transferId, {
            bytesPerSecond: 0,
            error: uploadFailed({}),
            phase: "failed",
          });
        }),
        spans.endFile(transferId, "failed", { "error.tag": "StartFailed" }),
      ),
    ),
  );

// An owner's transfer signs and finalizes as the owner; an uploader's, as
// the request's token.
export const signFor = (
  api: ApiClient["Service"],
  transferId: TransferId | undefined,
  key: string,
  request: UploadRequest,
) =>
  Effect.suspend((): Effect.Effect<SignedUrl, ApiError> => {
    const token = transferId === undefined ? undefined : ledger.of(transferId)?.token;
    return token === undefined
      ? api.SignUpload({ key, request })
      : api.SignRequestUpload({ key, request, token });
  });
export const finalizeFor = (api: ApiClient["Service"], transferId: TransferId) =>
  Effect.suspend((): Effect.Effect<Pick<Delivery, "id" | "status" | "transfers">, ApiError> => {
    const token = ledger.of(transferId)?.token;
    return token === undefined
      ? api.FinalizeTransfer({ transferId })
      : api.FinalizeRequestTransfer({ token, transferId });
  });
