import {
  DeliveryNotFound,
  InvalidUpload,
  isSinglePut,
  NotUploaded,
  partCount,
  partSize,
  RateLimited,
  rateLimits,
  StorageUnavailable,
  UploadClosed,
} from "@tranzfer/contracts";
import type {
  Delivery,
  DeliveryId,
  RequestId,
  SignCopyPayload,
  SignedUrl,
  StoredFile,
  TransferId,
  UploadRequest,
  UserId,
} from "@tranzfer/contracts";
import { Database, dieOnDatabaseError, schema } from "@tranzfer/db";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  sql,
} from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";

import { Analytics } from "./analytics";
import { Deliveries, isLive, UPLOAD_WINDOW } from "./deliveries";
import { Plans } from "./plans";
import { RateLimiter } from "./rate-limiter";
import { takeOver } from "./revivals";
import { Storage } from "./storage";
import type { StoredObject } from "./storage";

const DAY_MS = 24 * 60 * 60 * 1000;
// A finalizing transfer older than this lost its browser; the sweeper finishes it.
const RECOVER_AFTER = Duration.minutes(2);
// Transfers created within R2's 7-day window for incomplete multipart uploads.
const RECOVER_WITHIN = Duration.days(7);
const RECOVER_BATCH = 50;

type Transfer = typeof schema.transfer.$inferSelect;

/** Upload signing and completion for a sender's transfers. */
export class Transfers extends Context.Service<
  Transfers,
  {
    /**
     * With `requestId`, only transfers of deliveries that came in through that
     * file request sign, and the owner's own signing rate is not spent.
     */
    readonly sign: (
      senderId: UserId,
      key: string,
      request: UploadRequest,
      requestId?: RequestId,
    ) => Effect.Effect<SignedUrl, DeliveryNotFound | InvalidUpload | RateLimited | UploadClosed>;
    readonly finalize: (
      senderId: UserId,
      transferId: TransferId,
      requestId?: RequestId,
    ) => Effect.Effect<
      Delivery,
      DeliveryNotFound | InvalidUpload | NotUploaded | StorageUnavailable | UploadClosed
    >;
    /**
     * The files of this delivery the sender already stored whole in another
     * live delivery, as far as size and fingerprint can tell.
     */
    readonly stored: (
      senderId: UserId,
      deliveryId: DeliveryId,
    ) => Effect.Effect<readonly StoredFile[]>;
    /**
     * Signs a copy of one part from the sender's own stored file. The copy is
     * an object of its own, so ending either delivery leaves the other alone.
     */
    readonly signCopy: (
      senderId: UserId,
      copy: SignCopyPayload,
    ) => Effect.Effect<SignedUrl, DeliveryNotFound | InvalidUpload | RateLimited | UploadClosed>;
    /** Finishes transfers whose browser left after the bytes landed. Returns how many. */
    readonly recoverFinalizing: Effect.Effect<number>;
  }
>()("tranzfer/Transfers") {
  static readonly layer = Layer.effect(
    Transfers,
    Effect.gen(function* makeTransfers() {
      const analytics = yield* Analytics;
      const { batch, db } = yield* Database;
      const deliveries = yield* Deliveries;
      const plans = yield* Plans;
      const limiter = yield* RateLimiter;
      const storage = yield* Storage;

      /**
       * The stored object must be exactly what the sender declared. Signed
       * URLs do not pin the body length, so a wrong size is deleted, and a
       * `finalizing` transfer goes back to `uploading`: with the key free, a
       * correct upload can start again.
       */
      const verify = (transfer: Transfer, object: Option.Option<StoredObject>) =>
        Match.value(object).pipe(
          Match.when(Option.isNone, () => Effect.fail(new NotUploaded())),
          Match.when(
            (found) => Option.isSome(found) && found.value.size !== transfer.size,
            (found) =>
              Effect.logError("uploaded size does not match", {
                expected: transfer.size,
                found: Option.map(found, ({ size }) => size),
                transferId: transfer.id,
              }).pipe(
                // Object keys end in a UUID, so the key as prefix touches no other file.
                Effect.andThen(storage.purge(transfer.objectKey, [transfer.objectKey])),
                Effect.andThen(
                  db
                    .update(schema.transfer)
                    .set({ state: "uploading" })
                    .where(
                      and(
                        eq(schema.transfer.id, transfer.id),
                        eq(schema.transfer.state, "finalizing"),
                      ),
                    ),
                ),
                Effect.andThen(Effect.fail(new InvalidUpload())),
              ),
          ),
          Match.orElse((found) => Effect.succeed(found.value)),
        );

      const owned = (
        senderId: UserId,
        where: { id: TransferId } | { objectKey: string },
        requestId?: RequestId,
      ) =>
        db.query.transfer.findFirst({
          where: {
            ...where,
            delivery: requestId === undefined ? { senderId } : { requestId, senderId },
          },
          with: { delivery: true },
        });

      /** The transfer, if requests for it may be signed now. Counts toward the signing rate. */
      const signable = Effect.fnUntraced(function* signable(
        senderId: UserId,
        where: Parameters<typeof owned>[1],
        requestId?: RequestId,
      ) {
        // Every sender is counted, but only Free is held to it, so the plan
        // is read only once the count runs over. An uploader through a file
        // request is held to the portal limits instead (FileRequests).
        if (
          requestId === undefined &&
          !(yield* limiter.allow("uploadSigning", senderId)) &&
          (yield* plans.current(senderId)).plan === "free"
        ) {
          return yield* new RateLimited({
            limit: "uploadSigning",
            retryAfterSeconds: rateLimits.uploadSigning.windowSeconds,
          });
        }
        const transfer = yield* owned(senderId, where, requestId);
        if (transfer === undefined) {
          return yield* new DeliveryNotFound();
        }
        yield* Effect.annotateCurrentSpan({
          "delivery.id": transfer.deliveryId,
          "transfer.id": transfer.id,
          "transfer.part_count": partCount(transfer.size),
          "transfer.size": transfer.size,
          "transfer.state": transfer.state,
        });
        if (transfer.delivery.status !== "open") {
          return yield* new UploadClosed();
        }
        // The sweeper ends deliveries past the window, so stop signing at the
        // same point instead of letting an upload run into that cancel.
        const now = yield* Clock.currentTimeMillis;
        if (now - transfer.delivery.createdAt.getTime() > Duration.toMillis(UPLOAD_WINDOW)) {
          return yield* new UploadClosed();
        }
        if (transfer.state !== "uploading" && transfer.state !== "finalizing") {
          return yield* new UploadClosed();
        }
        return transfer;
      });

      // Whole files the sender uploaded. Never one that came in through a file
      // request: whoever sent it could have made it share its MD5s with a file
      // the sender is about to send.
      // The + keeps SQLite off the index on state, which would walk everyone's
      // files and let the time taken depend on them.
      const reusable = (senderId: UserId, now: number) =>
        and(
          eq(schema.delivery.senderId, senderId),
          isNull(schema.delivery.requestId),
          isLive(now),
          sql`+${schema.transfer.state} = 'complete'`,
        );

      /**
       * Claims the transfer as complete. The claim is conditional, so concurrent
       * finalizes and the sweeper converge, and a cancel stays final. Returns
       * whether this call made the claim; `markReady` flips the delivery.
       */
      const complete = Effect.fn("Transfers.complete")(function* complete(
        transfer: Transfer,
        object: StoredObject,
      ) {
        yield* Effect.annotateCurrentSpan({
          "transfer.id": transfer.id,
          "transfer.size": object.size,
        });
        const now = yield* Clock.currentTimeMillis;
        const claimed = yield* db
          .update(schema.transfer)
          .set({ completedAt: new Date(now), etag: object.etag, state: "complete" })
          .where(
            and(
              eq(schema.transfer.id, transfer.id),
              inArray(schema.transfer.state, ["uploading", "finalizing"]),
            ),
          )
          .returning({ id: schema.transfer.id });
        if (claimed.length === 0) {
          const current = yield* db.query.transfer.findFirst({
            columns: { state: true },
            where: { id: transfer.id },
          });
          if (current?.state === "cancelled") {
            return yield* new UploadClosed();
          }
        }
        yield* Effect.annotateCurrentSpan("transfer.claimed", claimed.length > 0);
        return claimed.length > 0;
      });

      /**
       * Trusts the object only after closing its key. Nothing is sealed until
       * an object exists, so a paused or still-running upload is never aborted.
       * Then `finalizing` stops new uploads, aborting every open multipart
       * upload kills URLs signed earlier, parts included, and the second HEAD
       * reads the object that can no longer change.
       */
      const settle = Effect.fn("Transfers.settle")(function* settle(transfer: Transfer) {
        yield* Effect.annotateCurrentSpan({
          "delivery.id": transfer.deliveryId,
          "transfer.id": transfer.id,
          "transfer.size": transfer.size,
        });
        yield* verify(transfer, yield* storage.head(transfer.objectKey));
        yield* db
          .update(schema.transfer)
          .set({ state: "finalizing" })
          .where(and(eq(schema.transfer.id, transfer.id), eq(schema.transfer.state, "uploading")));
        yield* storage.seal(transfer.objectKey);
        const sealed = yield* verify(transfer, yield* storage.head(transfer.objectKey));
        return yield* complete(transfer, sealed);
      });

      /**
       * Flips open deliveries whose every transfer is complete to ready, with
       * expiry counted from now, and hands each the link of the delivery it
       * replaces. One conditional batch, so it is safe to run after every
       * finalize and on every sweep: that is what recovers a delivery whose
       * finalize died between the two writes. Returns how many it flipped.
       */
      const markReady = Effect.fnUntraced(function* markReady(deliveryId?: DeliveryId) {
        const now = yield* Clock.currentTimeMillis;
        const finishing = and(
          deliveryId === undefined ? undefined : eq(schema.delivery.id, deliveryId),
          eq(schema.delivery.status, "open"),
          exists(
            db
              .select({ one: sql`1` })
              .from(schema.transfer)
              .where(eq(schema.transfer.deliveryId, schema.delivery.id)),
          ),
          notExists(
            db
              .select({ one: sql`1` })
              .from(schema.transfer)
              .where(
                and(
                  eq(schema.transfer.deliveryId, schema.delivery.id),
                  ne(schema.transfer.state, "complete"),
                ),
              ),
          ),
        );
        const answers = yield* batch([
          ...takeOver(db, finishing, now),
          db
            .update(schema.delivery)
            .set({
              expiresAt: sql`${now} + ${schema.delivery.retentionDays} * ${DAY_MS}`,
              status: "ready",
            })
            .where(finishing)
            .returning({ id: schema.delivery.id }),
        ]);
        return answers.at(-1)?.length ?? 0;
      });

      return Transfers.of({
        finalize: Effect.fn("Transfers.finalize")(function* finalize(
          senderId: UserId,
          transferId: TransferId,
          requestId?: RequestId,
        ) {
          yield* Effect.annotateCurrentSpan("transfer.id", transferId);
          if (requestId !== undefined) {
            yield* Effect.annotateCurrentSpan("request.id", requestId);
          }
          const transfer = yield* owned(senderId, { id: transferId }, requestId);
          if (transfer === undefined) {
            return yield* new DeliveryNotFound();
          }
          yield* Effect.annotateCurrentSpan({
            "delivery.id": transfer.deliveryId,
            "transfer.size": transfer.size,
            "transfer.state": transfer.state,
          });
          if (transfer.state === "cancelled") {
            return yield* new UploadClosed();
          }
          if (transfer.state !== "complete") {
            yield* settle(transfer).pipe(
              Effect.catchTag("StorageError", (error) =>
                Effect.logError("finalize storage failed", error.cause).pipe(
                  Effect.andThen(Effect.fail(new StorageUnavailable())),
                ),
              ),
            );
          }
          const readied = yield* markReady(transfer.deliveryId);
          const delivery = yield* deliveries.view(transfer.deliveryId);
          // Only the finalize that flipped the delivery to ready reports it.
          if (readied > 0) {
            yield* analytics.capture("upload_completed", senderId, {
              bytes: delivery.transfers.reduce((total, file) => total + file.size, 0),
              files: delivery.transfers.length,
              kind: requestId === undefined ? "delivery" : "request",
            });
          }
          return delivery;
        }, dieOnDatabaseError),

        recoverFinalizing: Effect.gen(function* recoverFinalizing() {
          const now = yield* Clock.currentTimeMillis;
          // Oldest-checked first; a miss touches updatedAt, so rows that keep
          // missing rotate to the back instead of filling every batch.
          const stuck = yield* db.query.transfer.findMany({
            limit: RECOVER_BATCH,
            orderBy: { updatedAt: "asc" },
            where: {
              createdAt: { gte: new Date(now - Duration.toMillis(RECOVER_WITHIN)) },
              state: "finalizing",
              updatedAt: { lte: new Date(now - Duration.toMillis(RECOVER_AFTER)) },
            },
          });
          const touch = (transfer: Transfer) =>
            db
              .update(schema.transfer)
              .set({ updatedAt: new Date(now) })
              .where(eq(schema.transfer.id, transfer.id))
              .pipe(Effect.as(0));
          const recovered = yield* Effect.forEach(
            stuck,
            (transfer) =>
              settle(transfer).pipe(
                Effect.as(1),
                // Not there yet, the wrong size, cancelled meanwhile, or a storage
                // blip: check it again later; the lifecycle rule is the backstop.
                Effect.catchTags({
                  InvalidUpload: () => touch(transfer),
                  NotUploaded: () => touch(transfer),
                  StorageError: (error) =>
                    Effect.logError("recover storage failed", error.cause).pipe(
                      Effect.andThen(touch(transfer)),
                    ),
                  UploadClosed: () => Effect.succeed(0),
                }),
              ),
            { concurrency: 8 },
          );
          yield* markReady();
          const total = recovered.reduce((sum, count) => sum + count, 0);
          yield* Effect.annotateCurrentSpan({
            "sweep.recovered": total,
            "sweep.stuck": stuck.length,
          });
          return total;
        }).pipe(Effect.withSpan("Transfers.recoverFinalizing"), dieOnDatabaseError),

        sign: Effect.fn("Transfers.sign")(function* sign(
          senderId: UserId,
          key: string,
          request: UploadRequest,
          requestId?: RequestId,
        ) {
          if (requestId !== undefined) {
            yield* Effect.annotateCurrentSpan("request.id", requestId);
          }
          yield* Effect.annotateCurrentSpan("upload.request", request._tag);
          if (Predicate.isTagged(request, "Part")) {
            yield* Effect.annotateCurrentSpan("upload.part_number", request.partNumber);
          }
          const transfer = yield* signable(senderId, { objectKey: key }, requestId);
          // A file of one part or less may be one guarded PUT; any non-empty
          // file may be multipart, since transfers created before single PUTs
          // can still resume theirs.
          const multipart = transfer.size > 0;
          const invalid = Effect.fail(new InvalidUpload());
          // From here the object may land without the browser living to say
          // so; `finalizing` is what the sweeper looks for.
          const markFinalizing = db
            .update(schema.transfer)
            .set({ state: "finalizing" })
            .where(and(eq(schema.transfer.id, transfer.id), eq(schema.transfer.state, "uploading")))
            .pipe(Effect.asVoid);
          // Finalizing still signs parts on the existing upload id: a lost
          // Complete can hide missing parts, and NotUploaded sends transport
          // back to fill them. Create stays closed, since no new upload id may
          // start once Complete was signed. Safe because a completed or
          // aborted upload id rejects new parts, and finalize's seal aborts
          // every other open upload before recording the object. The
          // empty-file Put is safe to sign again: If-None-Match makes a second
          // write fail, and a lost response must not strand the transfer.
          yield* Match.valueTags(request, {
            Complete: () => (multipart ? markFinalizing : invalid),
            Create: () => {
              if (transfer.state === "finalizing") {
                return Effect.fail(new UploadClosed());
              }
              return multipart ? Effect.void : invalid;
            },
            List: () => (multipart ? Effect.void : invalid),
            Part: ({ partNumber }) =>
              multipart && partNumber <= partCount(transfer.size) ? Effect.void : invalid,
            Put: () => (isSinglePut(transfer.size) ? markFinalizing : invalid),
          });
          // R2 refuses a body of any other length than the signed one, so the
          // bytes stored are the bytes declared and charged at create. Every
          // part is partSize long except a short last one.
          const each = partSize(transfer.size);
          const contentLength = Match.value(request).pipe(
            Match.tag("Put", () => transfer.size),
            Match.tag("Part", ({ partNumber }) =>
              Math.min(each, transfer.size - (partNumber - 1) * each),
            ),
            Match.orElse(() => undefined),
          );
          return yield* storage.signUpload(key, request, contentLength);
        }, dieOnDatabaseError),

        signCopy: Effect.fn("Transfers.signCopy")(function* signCopy(
          senderId: UserId,
          { partNumber, sourceId, transferId, uploadId }: SignCopyPayload,
        ) {
          const transfer = yield* signable(senderId, { id: transferId });
          if (transfer.state !== "uploading") {
            return yield* new UploadClosed();
          }
          if (transfer.fingerprint === null || partNumber > partCount(transfer.size)) {
            return yield* new InvalidUpload();
          }
          const [source] = yield* db
            .select({ objectKey: schema.transfer.objectKey })
            .from(schema.transfer)
            .innerJoin(schema.delivery, eq(schema.delivery.id, schema.transfer.deliveryId))
            .where(
              and(
                eq(schema.transfer.id, sourceId),
                eq(schema.transfer.size, transfer.size),
                eq(schema.transfer.fingerprint, transfer.fingerprint),
                reusable(senderId, yield* Clock.currentTimeMillis),
              ),
            );
          if (source === undefined) {
            return yield* new InvalidUpload();
          }
          const each = partSize(transfer.size);
          const first = (partNumber - 1) * each;
          return yield* storage.signCopy(
            transfer.objectKey,
            { partNumber, uploadId },
            {
              key: source.objectKey,
              range: isSinglePut(transfer.size)
                ? undefined
                : { first, last: Math.min(first + each, transfer.size) - 1 },
            },
          );
        }, dieOnDatabaseError),

        stored: Effect.fn("Transfers.stored")(function* stored(
          senderId: UserId,
          deliveryId: DeliveryId,
        ) {
          yield* Effect.annotateCurrentSpan("delivery.id", deliveryId);
          const columns = {
            etag: schema.transfer.etag,
            fingerprint: schema.transfer.fingerprint,
            id: schema.transfer.id,
            size: schema.transfer.size,
          };
          const wanted = yield* db
            .select(columns)
            .from(schema.delivery)
            .innerJoin(schema.transfer, eq(schema.transfer.deliveryId, schema.delivery.id))
            .where(
              and(
                eq(schema.delivery.id, deliveryId),
                eq(schema.delivery.senderId, senderId),
                sql`+${schema.transfer.state} = 'uploading'`,
                isNotNull(schema.transfer.fingerprint),
                // An empty file has nothing to copy.
                gt(schema.transfer.size, 0),
              ),
            );
          if (wanted.length === 0) {
            return [];
          }
          const prints = db
            .select({ fingerprint: schema.transfer.fingerprint })
            .from(schema.transfer)
            .where(eq(schema.transfer.deliveryId, deliveryId));
          const found = yield* db
            .select(columns)
            .from(schema.delivery)
            .innerJoin(schema.transfer, eq(schema.transfer.deliveryId, schema.delivery.id))
            .where(
              and(
                reusable(senderId, yield* Clock.currentTimeMillis),
                // Without an ETag there is nothing to check the local file against.
                isNotNull(schema.transfer.etag),
                inArray(schema.transfer.fingerprint, prints),
              ),
            )
            .orderBy(asc(schema.delivery.createdAt));
          const identity = ({ fingerprint, size }: (typeof found)[number]) =>
            `${size}:${fingerprint}`;
          // The newest delivery wins, since its copy usually lives longest.
          const sources = new Map(found.map((file) => [identity(file), file]));
          const stored = wanted.flatMap((file): StoredFile[] => {
            const source = sources.get(identity(file));
            return source === undefined || source.etag === null
              ? []
              : [{ etag: source.etag, sourceId: source.id, transferId: file.id }];
          });
          yield* Effect.annotateCurrentSpan("delivery.stored_files", stored.length);
          return stored;
        }, dieOnDatabaseError),
      });
    }),
  );
}
