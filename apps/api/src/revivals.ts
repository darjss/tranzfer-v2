import type { DeliveryId, NewDelivery, UserId } from "@tranzfer/contracts";
import { schema } from "@tranzfer/db";
import type { Database } from "@tranzfer/db";
import { and, eq, exists, isNull, lte, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

// How `Deliveries.create` hands an expired delivery's link to a new one. The
// sweeper deletes an expired delivery's objects within minutes, so there is
// nothing to extend: the files are uploaded again under new keys.

type Db = Database["Service"]["db"];

/** 1 while the sender's delivery is expired and still holds its link, else 0. */
export const revivable = (db: Db, senderId: UserId, deliveryId: DeliveryId, now: number) => {
  const successor = alias(schema.delivery, "successor");
  return db.$count(
    schema.delivery,
    and(
      eq(schema.delivery.id, deliveryId),
      eq(schema.delivery.senderId, senderId),
      eq(schema.delivery.status, "ready"),
      lte(schema.delivery.expiresAt, new Date(now)),
      exists(
        db
          .select({ one: sql`1` })
          .from(schema.link)
          .where(and(eq(schema.link.deliveryId, deliveryId), isNull(schema.link.revokedAt))),
      ),
      notExists(
        db
          .select({ one: sql`1` })
          .from(successor)
          .where(eq(successor.revives, deliveryId)),
      ),
    ),
  );
};

/**
 * A new delivery gets a new link. A revival takes the expired one's, with its
 * password, and counts opens afresh. The expired delivery gets the new link,
 * which nobody holds, because every delivery has one, and leaves the dashboard.
 */
export const linkWrites = (db: Db, input: NewDelivery, linkId: string, now: number) =>
  input.revives === undefined
    ? [db.insert(schema.link).values({ deliveryId: input.id, id: linkId })]
    : [
        db
          .update(schema.link)
          .set({ deliveryId: input.id, lastOpenedAt: null, openCount: 0 })
          .where(eq(schema.link.deliveryId, input.revives)),
        db.insert(schema.link).values({ deliveryId: input.revives, id: linkId }),
        db
          .update(schema.delivery)
          .set({ clearedAt: new Date(now) })
          .where(eq(schema.delivery.id, input.revives)),
      ];

/** A revival carries the expired delivery's note; anything else starts without one. */
export const noteFrom = (db: Db, revives: DeliveryId | undefined) =>
  revives === undefined
    ? ""
    : db
        .select({ note: schema.delivery.note })
        .from(schema.delivery)
        .where(eq(schema.delivery.id, revives));
