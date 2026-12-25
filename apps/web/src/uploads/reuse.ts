import type { Uppy } from "@uppy/core";
import type { Body } from "@uppy/core/utils";
import { partCount, UploadRequest } from "@tranzfer/contracts";
import type { DeliveryId, SignedUrl, StoredFile, Transfer, TransferId } from "@tranzfer/contracts";
import { copyPart, createUpload, partBytes, uploadFailed } from "@tranzfer/upload-core";
import type { UploadFailed } from "@tranzfer/upload-core";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import { ApiClient } from "../api/client";
import type { ApiError } from "../api/errors";
import {
  MAX_TRANSPORT_RETRIES,
  retryTransport,
  transportSchedule,
  untilOnline,
} from "../api/retry";
import { ledger } from "./ledger";
import { recordConfirmed, recordUploadId } from "./recovery";
import { verifyInWorker } from "./resume";
import { UploadSpans } from "./spans";
import { patchTransfer } from "./store";
import { signFor, start } from "./transport";
import type { TransferMeta } from "./transport";

// A file the sender already stored in another live delivery is copied inside
// R2 instead of uploaded (RELIABILITY.md: files already stored).

// Browsers open at most six connections to R2, as for uploads.
const COPY_CONCURRENCY = 6;

const passing = ({ status }: UploadFailed) =>
  status === undefined || status === 408 || status === 429 || status >= 500;

// Signs and sends one request to R2 until it gets a real answer. Every try
// signs afresh. A refusal (the source ended, the upload closed) stands.
const untilAnswered = <A>(
  sign: Effect.Effect<SignedUrl, ApiError>,
  send: (signed: SignedUrl) => Effect.Effect<A, UploadFailed>,
) =>
  Effect.flatMap(retryTransport(sign), (signed) =>
    send(signed).pipe(
      // Storage copies a part in seconds; a silent connection must not hold a slot.
      Effect.timeoutOrElse({
        duration: "5 minutes",
        orElse: () => uploadFailed({ code: "NETWORK" }),
      }),
    ),
  ).pipe(
    Effect.retry({
      schedule: transportSchedule,
      times: MAX_TRANSPORT_RETRIES,
      while: (error) => Predicate.isTagged(error, "UploadFailed") && passing(error),
    }),
  );

const make = Effect.gen(function* makeReuse() {
  const api = yield* ApiClient;
  const spans = yield* UploadSpans;
  const running = yield* FiberMap.make<TransferId>();
  // One file is hashed at a time, so big files don't fight over the disk.
  const hashing = yield* Semaphore.make(1);
  const copying = yield* Semaphore.make(COPY_CONCURRENCY);

  // Fills the parts R2 doesn't hold yet. The bytes are known to be the same, so
  // a part that fails is only a part left to upload, and one that lands after
  // we gave up on it changes nothing.
  const copy = Effect.fnUntraced(function* copy(
    transfer: Pick<Transfer, "id" | "objectKey" | "size">,
    sourceId: TransferId,
  ) {
    const entry = ledger.entry(transfer.id, transfer.objectKey);
    if (entry.uploadId === undefined) {
      const create = signFor(
        api,
        transfer.id,
        transfer.objectKey,
        UploadRequest.cases.Create.make({}),
      );
      entry.uploadId = yield* untilAnswered(create, createUpload);
      yield* recordUploadId(transfer.id, entry.uploadId);
    }
    const { uploadId } = entry;
    const missing = Arr.range(1, partCount(transfer.size)).filter(
      (partNumber) => !entry.doneParts.has(partNumber),
    );
    let skipped = 0;
    yield* Effect.forEach(
      missing,
      (partNumber) =>
        copying.withPermit(
          Effect.gen(function* copyOne() {
            yield* untilAnswered(
              api.SignCopy({ partNumber, sourceId, transferId: transfer.id, uploadId }),
              copyPart,
            );
            entry.doneParts.add(partNumber);
            skipped += partBytes(new Set([partNumber]), transfer.size);
            const confirmed = partBytes(entry.doneParts, transfer.size);
            patchTransfer(transfer.id, { confirmed, skipped });
            yield* recordConfirmed(transfer.id, confirmed);
          }),
        ),
      { concurrency: COPY_CONCURRENCY, discard: true },
    ).pipe(
      // Like uploaded parts, copied ones get no span of their own.
      Effect.withTracerEnabled(false),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    );
  });

  // Never fails: whatever goes wrong here, the file still uploads.
  const attempt = Effect.fn("Uploads.reuse")(function* attempt(
    transfer: Pick<Transfer, "id" | "objectKey" | "size">,
    file: Blob,
    source: StoredFile,
  ) {
    patchTransfer(transfer.id, { checked: 0, phase: "checking" });
    const began = yield* Clock.currentTimeMillis;
    const same = yield* hashing.withPermit(
      verifyInWorker({ etag: source.etag, file }, (checked) => {
        patchTransfer(transfer.id, { checked });
      }),
    );
    yield* spans.note(transfer.id, "reuse.checked", {
      bytes: transfer.size,
      "duration.ms": (yield* Clock.currentTimeMillis) - began,
      same: same === true,
    });
    if (same !== true) {
      return;
    }
    patchTransfer(transfer.id, { phase: "copying" });
    yield* copy(transfer, source.sourceId);
    yield* spans.note(transfer.id, "reuse.copied");
  });

  return {
    /** Stops a cancelled transfer's check or copy. */
    drop: (transferId: TransferId) => FiberMap.remove(running, transferId),

    /** Starts a queued file: copied if it is already stored, uploaded otherwise. */
    launch: (
      uppy: Uppy<TransferMeta, Body>,
      fileId: string,
      transfer: Pick<Transfer, "id" | "objectKey" | "size">,
      file: Blob,
      source: StoredFile | undefined,
    ) =>
      Effect.gen(function* launch() {
        if (source !== undefined) {
          yield* attempt(transfer, file, source).pipe(
            Effect.catch((error) =>
              Effect.logWarning("a stored file wasn't fully reused", error._tag),
            ),
            Effect.catchDefect(() => Effect.logWarning("reusing a stored file broke")),
            spans.underFile(transfer.id),
          );
          // Uppy lists the parts of an upload id it is given, uploads the ones
          // missing and completes it.
          const uploadId = ledger.of(transfer.id)?.uploadId;
          if (uploadId !== undefined) {
            uppy.setFileState(fileId, { s3Multipart: { key: transfer.objectKey, uploadId } });
          }
          patchTransfer(transfer.id, { phase: "queued" });
        }
        yield* start(spans, uppy, fileId, transfer.id);
      }).pipe(FiberMap.run(running, transfer.id), Effect.asVoid),

    /**
     * The delivery's files that may already be stored, by transfer. A lookup
     * that fails finds none: it saves work and must not stop a send.
     */
    storedFor: (deliveryId: DeliveryId) =>
      untilOnline.pipe(
        Effect.andThen(api.ListStored({ deliveryId })),
        Effect.retry({ schedule: transportSchedule, times: 3 }),
        Effect.catchCause((cause) =>
          Effect.logWarning("stored files lookup failed", cause).pipe(Effect.as([])),
        ),
        Effect.map((found) => new Map(found.map((stored) => [stored.transferId, stored]))),
      ),
  };
});

export class Reuse extends Context.Service<Reuse, Effect.Success<typeof make>>()("tranzfer/Reuse") {
  static readonly layer = Layer.effect(Reuse, make);
}
