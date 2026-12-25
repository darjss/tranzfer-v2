import { Delivery } from "@tranzfer/contracts";
import type { DeliveryDownload, DeliveryId, RecipientStatus } from "@tranzfer/contracts";
import { schema } from "@tranzfer/db";
import type { Database } from "@tranzfer/db";
import { count, inArray, max, min } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import type { LinkTokens } from "./link-tokens";

// How `Deliveries` reads a delivery back for its sender: the row, its link, the
// people it names, who asked for it again and what was reported downloaded.

type Db = Database["Service"]["db"];

export const isExpired = (expiresAt: Date | null, now: number) =>
  expiresAt !== null && expiresAt.getTime() <= now;

/** What `toView` needs beside the delivery's own row. */
export const deliveryParts = {
  asks: { orderBy: { id: "desc" }, where: { dismissedAt: { isNull: true } } },
  link: true,
  recipients: {
    orderBy: { connectionId: "asc" },
    with: {
      connection: { columns: { status: true } },
      recipient: { columns: { email: true, name: true } },
    },
  },
  transfers: { orderBy: { path: "asc" } },
} as const;

export const loadDelivery = (db: Db, deliveryId: DeliveryId) =>
  db.query.delivery.findFirst({ where: { id: deliveryId }, with: deliveryParts });
export type DeliveryRow = NonNullable<Effect.Success<ReturnType<typeof loadDelivery>>>;

// Reads the connection's status and never a block, so a sender who was blocked
// sees what they would see after a removal.
const recipientStatus = (row: DeliveryRow["recipients"][number]): RecipientStatus => {
  if (row.filesSaved >= row.fileCount) {
    return "received";
  }
  if (row.connection.status !== "accepted") {
    return "disconnected";
  }
  return row.startedAt === null ? "notOpened" : "downloading";
};

// What link holders reported, per delivery; one with no reports has no entry.
export const downloadsOf = Effect.fn("Deliveries.downloads")(function* downloadsOf(
  db: Db,
  ids: readonly DeliveryId[],
) {
  const rows = yield* db
    .select({
      deliveryId: schema.download.deliveryId,
      filesSaved: count(schema.download.savedAt),
      lastAt: max(schema.download.lastAt),
      startedAt: min(schema.download.startedAt),
    })
    .from(schema.download)
    .where(inArray(schema.download.deliveryId, ids))
    .groupBy(schema.download.deliveryId);
  return new Map(
    // max and min are null only for an empty group, which groupBy never makes.
    rows.flatMap((row) =>
      row.lastAt === null || row.startedAt === null
        ? []
        : [
            [
              row.deliveryId,
              {
                filesSaved: row.filesSaved,
                lastAt: row.lastAt,
                startedAt: row.startedAt,
              } satisfies DeliveryDownload,
            ],
          ],
    ),
  );
});

export const toView = Effect.fn("Deliveries.toView")(function* toView(
  tokens: LinkTokens["Service"],
  row: DeliveryRow,
  download: DeliveryDownload | null,
) {
  if (row.link === null) {
    // The link is inserted in the delivery's own batch.
    return yield* Effect.die(new Error(`Delivery ${row.id} has no link`));
  }
  const now = yield* Clock.currentTimeMillis;
  const status = row.status === "ready" && isExpired(row.expiresAt, now) ? "expired" : row.status;
  return Delivery.make({
    // A cancel ends the link for good, so nothing is left to ask for.
    asks: (status === "expired" ? row.asks : []).map((ask) => ({
      askedAt: ask.createdAt,
      id: ask.id,
      name: ask.name,
      note: ask.note,
      willEmail: ask.email !== null,
    })),
    createdAt: row.createdAt,
    download,
    expiresAt: row.expiresAt,
    hasPassword: row.link.passwordHash !== null,
    id: row.id,
    lastOpenedAt: row.link.lastOpenedAt,
    link: `/d/${yield* tokens.issue(row.link.id)}`,
    note: row.note,
    openCount: row.link.openCount,
    recipients: row.recipients.map((named) => ({
      email: named.recipient.email,
      id: named.connectionId,
      name: named.recipient.name,
      status: recipientStatus(named),
    })),
    retentionDays: row.retentionDays,
    status,
    title: row.title,
    transfers: row.transfers.map((transfer) => ({
      id: transfer.id,
      objectKey: transfer.objectKey,
      path: transfer.path,
      size: transfer.size,
      state: transfer.state,
    })),
    uploader:
      row.uploaderName === null ? null : { email: row.uploaderEmail, name: row.uploaderName },
  });
});
