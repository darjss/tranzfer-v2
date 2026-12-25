import { DeliveryId, TransferId } from "@tranzfer/contracts";
import { deviceFailed } from "@tranzfer/upload-core";
import type { DeviceFailed } from "@tranzfer/upload-core";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { createStore, delMany, setMany, update, values } from "idb-keyval";
import type { UseStore } from "idb-keyval";

/**
 * What this browser remembers about one transfer, keyed by transfer id. The
 * fingerprint pins the local file; uploadId and confirmed let a refresh pick
 * up where the tab left off (RELIABILITY.md: durable metadata).
 */
export const RecoveryRecord = Schema.Struct({
  confirmed: Schema.Int,
  createdAt: Schema.Int,
  deliveryId: DeliveryId,
  fingerprint: Schema.Struct({ sha256: Schema.String, version: Schema.Literal(1) }),
  lastModified: Schema.Int,
  partSize: Schema.Int,
  path: Schema.String,
  size: Schema.Int,
  transferId: TransferId,
  uploadId: Schema.optional(Schema.String),
  version: Schema.Literal(1),
});
export type RecoveryRecord = typeof RecoveryRecord.Type;

// The store is created on first use, never at import: routes import this
// module through Uploads during SSR, where indexedDB does not exist.
let store: UseStore | undefined;
const idb = () => (store ??= createStore("tranzfer", "transfers"));

// IndexedDB is best-effort bookkeeping. A failed read or write downgrades
// resume-after-refresh for this session; it must never stop the upload.
const warn = (name: string) => (error: DeviceFailed) =>
  Effect.logWarning(`recovery store ${name} failed`, error);

export const remember = (records: readonly RecoveryRecord[]) =>
  Effect.tryPromise({
    catch: deviceFailed,
    try: async () => {
      await setMany(
        records.map((record) => [record.transferId, record]),
        idb(),
      );
    },
  }).pipe(Effect.catch(warn("remember")));

export const readAll = Effect.tryPromise({
  catch: deviceFailed,
  try: async () => await values<unknown>(idb()),
}).pipe(
  Effect.map((rows) =>
    Arr.filterMap(rows, (row) => Schema.decodeUnknownResult(RecoveryRecord)(row)),
  ),
  Effect.catch((error) => warn("readAll")(error).pipe(Effect.as([]))),
);

// A missing record stays missing: writing only the new field would store a
// record the decoder then drops.
export const recordUploadId = (transferId: TransferId, uploadId: string) =>
  Effect.tryPromise({
    catch: deviceFailed,
    try: async () => {
      await update<RecoveryRecord | undefined>(
        transferId,
        (record) =>
          // Struct.assign, not Struct.evolve: evolve skips keys the record
          // lacks, and a fresh record has no uploadId yet.
          record === undefined ? undefined : Struct.assign({ uploadId })(record),
        idb(),
      );
    },
  }).pipe(Effect.catch(warn("recordUploadId")));

export const recordConfirmed = (transferId: TransferId, confirmed: number) =>
  Effect.tryPromise({
    catch: deviceFailed,
    try: async () => {
      await update<RecoveryRecord | undefined>(
        transferId,
        (record) =>
          record === undefined ? undefined : Struct.evolve(record, { confirmed: () => confirmed }),
        idb(),
      );
    },
  }).pipe(Effect.catch(warn("recordConfirmed")));

export const forget = (transferIds: readonly TransferId[]) =>
  Effect.tryPromise({
    catch: deviceFailed,
    try: async () => {
      await delMany([...transferIds], idb());
    },
  }).pipe(Effect.catch(warn("forget")));
