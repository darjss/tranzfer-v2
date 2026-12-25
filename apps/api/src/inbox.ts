import { basename, DeliveryNotFound, maxInbox, RetentionDays } from "@tranzfer/contracts";
import type {
  DeliveryId,
  DownloadEvent,
  InboxDelivery,
  InboxFile,
  RateLimited,
  SignedUrl,
  TransferId,
  UserId,
} from "@tranzfer/contracts";
import { Database, dieOnDatabaseError, schema } from "@tranzfer/db";
import { and, desc, eq, exists, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { UPLOAD_WINDOW } from "./deliveries";
import { RateLimiter } from "./rate-limiter";
import { downloadTtl, Storage } from "./storage";

// A delivery can't live longer than its upload window plus the longest
// retention, so older rows have all ended and a poll never reads them. The
// extra day covers a delivery the sweeper finishes late.
const LONGEST_LIFE = Duration.sum(
  UPLOAD_WINDOW,
  Duration.days(Math.max(...RetentionDays.literals) + 1),
);

/**
 * What a delivery's named recipients can do with it, by session and never by
 * link, so a link password doesn't apply. Every call needs the connection to
 * the sender to still be accepted: when it ends, the delivery leaves the
 * inbox, so someone who blocks a person stops seeing their titles and files.
 * A block and a removal both leave the status `removed`, and nothing here
 * reads the block, so its sender can't tell them apart.
 */
export class Inbox extends Context.Service<
  Inbox,
  {
    /** Up to `maxInbox` live deliveries, newest first. Desktop clients poll this. */
    readonly list: (userId: UserId) => Effect.Effect<readonly InboxDelivery[]>;
    /** The files of one ready, unexpired delivery. */
    readonly files: (
      userId: UserId,
      deliveryId: DeliveryId,
    ) => Effect.Effect<readonly InboxFile[], DeliveryNotFound>;
    /** A fresh download URL for one file of a ready, unexpired delivery. */
    readonly sign: (
      userId: UserId,
      transferId: TransferId,
    ) => Effect.Effect<SignedUrl, DeliveryNotFound | RateLimited>;
    /**
     * Records that the user's client began a file or has all of it on disk.
     * Repeating it changes nothing. A download that outlived the delivery's
     * expiry still counts; one of a cancelled delivery doesn't.
     */
    readonly report: (
      userId: UserId,
      transferId: TransferId,
      event: DownloadEvent,
    ) => Effect.Effect<void, DeliveryNotFound>;
    /** Takes a delivery off the user's list for good. Its sender isn't told. */
    readonly hide: (userId: UserId, deliveryId: DeliveryId) => Effect.Effect<void>;
  }
>()("tranzfer/Inbox") {
  static readonly layer = Layer.effect(
    Inbox,
    Effect.gen(function* makeInbox() {
      const { batch, db } = yield* Database;
      const limiter = yield* RateLimiter;
      const storage = yield* Storage;
      const { connection, delivery, deliveryRecipient, recipientDownload, transfer } = schema;

      const isLive = (now: number) =>
        and(eq(delivery.status, "ready"), gt(delivery.expiresAt, new Date(now)));

      // The transfer's delivery names this user, is ready and comes from
      // someone they are still connected to.
      const reportable = (userId: UserId, transferId: TransferId) =>
        db
          .select({ deliveryId: transfer.deliveryId })
          .from(transfer)
          .innerJoin(delivery, eq(delivery.id, transfer.deliveryId))
          .innerJoin(
            deliveryRecipient,
            and(
              eq(deliveryRecipient.deliveryId, transfer.deliveryId),
              eq(deliveryRecipient.recipientId, userId),
            ),
          )
          .innerJoin(connection, eq(connection.id, deliveryRecipient.connectionId))
          .where(
            and(
              eq(transfer.id, transferId),
              eq(delivery.status, "ready"),
              eq(connection.status, "accepted"),
            ),
          );

      return Inbox.of({
        files: Effect.fn("Inbox.files")(function* files(userId: UserId, deliveryId: DeliveryId) {
          yield* Effect.annotateCurrentSpan("delivery.id", deliveryId);
          const now = yield* Clock.currentTimeMillis;
          const found = yield* db
            .select({
              id: transfer.id,
              path: transfer.path,
              savedAt: recipientDownload.savedAt,
              size: transfer.size,
            })
            .from(deliveryRecipient)
            .innerJoin(connection, eq(connection.id, deliveryRecipient.connectionId))
            .innerJoin(delivery, eq(delivery.id, deliveryRecipient.deliveryId))
            .innerJoin(transfer, eq(transfer.deliveryId, delivery.id))
            .leftJoin(
              recipientDownload,
              and(
                eq(recipientDownload.transferId, transfer.id),
                eq(recipientDownload.recipientId, userId),
              ),
            )
            .where(
              and(
                eq(deliveryRecipient.deliveryId, deliveryId),
                eq(deliveryRecipient.recipientId, userId),
                eq(connection.status, "accepted"),
                isLive(now),
              ),
            )
            .orderBy(transfer.path);
          // A delivery always has a file, so none means no access.
          if (found.length === 0) {
            return yield* new DeliveryNotFound();
          }
          return found.map(({ savedAt, ...file }) => ({ ...file, saved: savedAt !== null }));
        }, dieOnDatabaseError),

        hide: Effect.fn("Inbox.hide")(function* hide(userId: UserId, deliveryId: DeliveryId) {
          yield* Effect.annotateCurrentSpan("delivery.id", deliveryId);
          yield* db
            .update(deliveryRecipient)
            .set({ hiddenAt: new Date(yield* Clock.currentTimeMillis) })
            .where(
              and(
                eq(deliveryRecipient.deliveryId, deliveryId),
                eq(deliveryRecipient.recipientId, userId),
              ),
            );
        }, dieOnDatabaseError),

        list: Effect.fn("Inbox.list")(function* list(userId: UserId) {
          const now = yield* Clock.currentTimeMillis;
          const rows = yield* db
            .select({
              connectionId: connection.id,
              createdAt: delivery.createdAt,
              expiresAt: delivery.expiresAt,
              fileCount: deliveryRecipient.fileCount,
              filesSaved: deliveryRecipient.filesSaved,
              id: delivery.id,
              note: delivery.note,
              senderEmail: schema.user.email,
              senderName: schema.user.name,
              status: delivery.status,
              title: delivery.title,
              totalBytes: deliveryRecipient.totalBytes,
            })
            .from(deliveryRecipient)
            .innerJoin(connection, eq(connection.id, deliveryRecipient.connectionId))
            .innerJoin(delivery, eq(delivery.id, deliveryRecipient.deliveryId))
            .innerJoin(schema.user, eq(schema.user.id, delivery.senderId))
            .where(
              and(
                eq(deliveryRecipient.recipientId, userId),
                gt(deliveryRecipient.createdAt, new Date(now - Duration.toMillis(LONGEST_LIFE))),
                isNull(deliveryRecipient.hiddenAt),
                eq(connection.status, "accepted"),
                or(eq(delivery.status, "open"), isLive(now)),
              ),
            )
            .orderBy(desc(deliveryRecipient.createdAt))
            .limit(maxInbox);
          yield* Effect.annotateCurrentSpan("inbox.count", rows.length);
          return rows.map((row) => ({
            ...row,
            status: row.status === "open" ? ("open" as const) : ("ready" as const),
          }));
        }, dieOnDatabaseError),

        report: Effect.fn("Inbox.report")(function* report(
          userId: UserId,
          transferId: TransferId,
          event: DownloadEvent,
        ) {
          yield* Effect.annotateCurrentSpan({ "download.event": event, "transfer.id": transferId });
          const [found] = yield* reportable(userId, transferId);
          if (found === undefined) {
            return yield* new DeliveryNotFound();
          }
          const now = yield* Clock.currentTimeMillis;
          const newlySaved =
            event === "saved"
              ? sql`not exists ${db
                  .select({ one: sql`1` })
                  .from(recipientDownload)
                  .where(
                    and(
                      eq(recipientDownload.transferId, transferId),
                      eq(recipientDownload.recipientId, userId),
                      isNotNull(recipientDownload.savedAt),
                    ),
                  )}`
              : sql`0`;
          // Counts the file before the row that marks it saved lands, so a
          // repeated or concurrent report never counts it twice. Both
          // statements check access again, in case it ended since the read.
          yield* batch([
            db
              .update(deliveryRecipient)
              .set({
                filesSaved: sql`${deliveryRecipient.filesSaved} + (${newlySaved})`,
                startedAt: sql`coalesce(${deliveryRecipient.startedAt}, ${now})`,
              })
              .where(
                and(
                  eq(deliveryRecipient.deliveryId, found.deliveryId),
                  eq(deliveryRecipient.recipientId, userId),
                  exists(reportable(userId, transferId)),
                ),
              ),
            db
              .insert(recipientDownload)
              .select((qb) =>
                qb
                  .select({
                    recipientId: sql<UserId>`${userId}`.as("recipient_id"),
                    savedAt: sql<Date | null>`${event === "saved" ? now : null}`.as("saved_at"),
                    startedAt: sql<Date>`${now}`.as("started_at"),
                    transferId: sql<TransferId>`${transferId}`.as("transfer_id"),
                  })
                  .from(sql`(select 1)`)
                  .where(exists(reportable(userId, transferId))),
              )
              .onConflictDoUpdate({
                set: { savedAt: sql`coalesce(${recipientDownload.savedAt}, excluded.saved_at)` },
                target: [recipientDownload.transferId, recipientDownload.recipientId],
              }),
          ]);
        }, dieOnDatabaseError),

        sign: Effect.fn("Inbox.sign")(function* sign(userId: UserId, transferId: TransferId) {
          yield* Effect.annotateCurrentSpan("transfer.id", transferId);
          yield* limiter.check("inboxSigning", userId);
          const now = yield* Clock.currentTimeMillis;
          const [found] = yield* db
            .select({
              expiresAt: delivery.expiresAt,
              objectKey: transfer.objectKey,
              path: transfer.path,
            })
            .from(transfer)
            .innerJoin(delivery, eq(delivery.id, transfer.deliveryId))
            .innerJoin(deliveryRecipient, eq(deliveryRecipient.deliveryId, delivery.id))
            .innerJoin(connection, eq(connection.id, deliveryRecipient.connectionId))
            .where(
              and(
                eq(transfer.id, transferId),
                eq(deliveryRecipient.recipientId, userId),
                eq(connection.status, "accepted"),
                isLive(now),
              ),
            );
          if (found === undefined || found.expiresAt === null) {
            return yield* new DeliveryNotFound();
          }
          return yield* storage.signDownload(
            found.objectKey,
            basename(found.path),
            downloadTtl(found.expiresAt, now),
          );
        }, dieOnDatabaseError),
      });
    }),
  );
}
