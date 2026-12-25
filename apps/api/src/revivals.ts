import { createHash } from "node:crypto";

import type { DeliveryId, SentFile, UserId, VersionChanges } from "@tranzfer/contracts";
import { schema } from "@tranzfer/db";
import type { Database } from "@tranzfer/db";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

// How a new delivery takes over the link of the one it replaces, live or
// expired. It is a delivery like any other, with its own ids and object keys,
// until its last file is in. Then the link moves to it in the batch that marks
// it ready. Before that nothing about the old one changes, so a cancelled or
// abandoned replacement leaves no trace.

type Db = Database["Service"]["db"];

// How long the replaced version outlives the switch, unless it ends sooner.
const KEEP_PREVIOUS = Duration.days(1);

/** 1 while the sender's delivery finished, wasn't cancelled and has no replacement, else 0. */
export const revivable = (db: Db, senderId: UserId, deliveryId: DeliveryId) => {
  const successor = alias(schema.delivery, "successor");
  return db.$count(
    schema.delivery,
    and(
      eq(schema.delivery.id, deliveryId),
      eq(schema.delivery.senderId, senderId),
      eq(schema.delivery.status, "ready"),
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
 * Moves the links to the deliveries `finishing` matches. Goes in one batch
 * with the statement that marks them ready, and before it: once they are ready
 * `finishing` no longer matches, so a second finalize can't move a link back.
 */
export const takeOver = (db: Db, finishing: SQL | undefined, now: number) => {
  const { delivery, link } = schema;
  const taking = and(isNotNull(delivery.revives), finishing);
  const replaced = db.select({ id: delivery.revives }).from(delivery).where(taking);
  return [
    // The two trade links, so each delivery keeps one. Nobody was ever shown
    // the one the old version ends up with. Opens count afresh.
    db
      .update(link)
      .set({
        deliveryId: sql`coalesce(
          ${db
            .select({ id: delivery.id })
            .from(delivery)
            .where(and(eq(delivery.revives, link.deliveryId), taking))},
          ${db
            .select({ id: delivery.revives })
            .from(delivery)
            .where(eq(delivery.id, link.deliveryId))}
        )`,
        lastOpenedAt: null,
        openCount: 0,
      })
      .where(
        or(
          inArray(link.deliveryId, replaced),
          inArray(link.deliveryId, db.select({ id: delivery.id }).from(delivery).where(taking)),
        ),
      ),
    db
      .update(delivery)
      .set({
        clearedAt: new Date(now),
        expiresAt: sql`min(${delivery.expiresAt}, ${now + Duration.toMillis(KEEP_PREVIOUS)})`,
      })
      .where(inArray(delivery.id, replaced)),
  ];
};

/** The ids of a delivery and every version before it. */
export const lineage = (deliveryId: DeliveryId | SQLWrapper) => sql`(
  with recursive version(id) as (
    select ${schema.delivery.id} from ${schema.delivery} where ${schema.delivery.id} = ${deliveryId}
    union all
    select ${schema.delivery.revives} from ${schema.delivery}
    join version on ${schema.delivery.id} = version.id
    where ${schema.delivery.revives} is not null
  )
  select ${schema.delivery.id} from ${schema.delivery}
  join version on ${schema.delivery.id} = version.id
)`;

/**
 * Cancels a delivery and, while it holds the link they had, the versions
 * before it that still have files.
 */
export const cancelVersions = (db: Db, deliveryId: DeliveryId, now: number) => {
  const { delivery, transfer } = schema;
  const cancelled = alias(delivery, "cancelled");
  const newer = alias(delivery, "newer");
  const whereCancelled = (where: SQL | undefined) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(cancelled)
        .where(where),
    );
  return [
    db
      .update(delivery)
      .set({ status: "cancelled" })
      .where(
        and(
          inArray(delivery.id, lineage(deliveryId)),
          ne(delivery.id, deliveryId),
          eq(delivery.status, "ready"),
          gt(delivery.expiresAt, new Date(now)),
          whereCancelled(and(eq(cancelled.id, deliveryId), isNotNull(cancelled.expiresAt))),
          notExists(
            db
              .select({ one: sql`1` })
              .from(newer)
              .where(and(eq(newer.revives, deliveryId), isNotNull(newer.expiresAt))),
          ),
        ),
      ),
    db
      .update(delivery)
      .set({
        // Never finished, so another replacement can be made.
        revives: sql`iif(${delivery.status} = 'open', null, ${delivery.revives})`,
        status: "cancelled",
      })
      .where(eq(delivery.id, deliveryId)),
    db
      .update(transfer)
      .set({ state: "cancelled" })
      .where(
        and(
          inArray(transfer.deliveryId, lineage(deliveryId)),
          whereCancelled(
            and(eq(cancelled.id, transfer.deliveryId), eq(cancelled.status, "cancelled")),
          ),
        ),
      ),
  ] as const;
};

/**
 * Matches the link of the sender's own delivery: for a replacement still
 * uploading the one it will take over, for a replaced version none.
 */
export const isLinkOf = (db: Db, senderId: UserId, deliveryId: DeliveryId) => {
  const { delivery, link } = schema;
  const newer = alias(delivery, "newer");
  return and(
    eq(
      link.deliveryId,
      sql`coalesce(${db
        .select({ id: delivery.revives })
        .from(delivery)
        .where(and(eq(delivery.id, deliveryId), eq(delivery.status, "open")))}, ${deliveryId})`,
    ),
    notExists(
      db
        .select({ one: sql`1` })
        .from(newer)
        .where(and(eq(newer.revives, link.deliveryId), isNotNull(newer.expiresAt))),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(delivery)
        .where(and(eq(delivery.id, link.deliveryId), eq(delivery.senderId, senderId))),
    ),
  );
};

/** One more than the version it replaces, or the first. */
export const nextVersion = (db: Db, revives: DeliveryId | undefined) =>
  revives === undefined
    ? sql`1`
    : db
        .select({ version: sql`${schema.delivery.version} + 1` })
        .from(schema.delivery)
        .where(eq(schema.delivery.id, revives));

/** A replacement carries the note of the delivery it replaces; anything else starts without one. */
export const noteFrom = (db: Db, revives: DeliveryId | undefined) =>
  revives === undefined
    ? ""
    : db
        .select({ note: schema.delivery.note })
        .from(schema.delivery)
        .where(eq(schema.delivery.id, revives));

// A small file has the MD5 of its bytes as its ETag when it was uploaded, and
// the MD5 of that MD5 and "-1" once it was copied from a stored file. This
// brings both to the second form.
const comparable = (etag: string) => {
  const [, plain] = /^"([0-9a-f]{32})"$/u.exec(etag) ?? [];
  return plain === undefined ? etag : `"${createHash("md5").update(plain, "hex").digest("hex")}-1"`;
};

/** What `files` changed against the delivery they replaced, whose rows outlive its objects. */
export const changesSince = Effect.fn("Deliveries.changesSince")(function* changesSince(
  db: Db,
  revives: DeliveryId | null,
  files: readonly SentFile[],
) {
  if (revives === null) {
    return null;
  }
  const before = yield* db.query.transfer.findMany({
    columns: { etag: true, path: true, size: true },
    orderBy: { path: "asc" },
    where: { deliveryId: revives },
  });
  const old = new Map(before.map((file) => [file.path, file]));
  const paths = new Set(files.map(({ path }) => path));
  const same = ({ etag, path, size }: SentFile) => {
    const was = old.get(path);
    return (
      was !== undefined &&
      was.size === size &&
      was.etag !== null &&
      etag !== null &&
      comparable(was.etag) === comparable(etag)
    );
  };
  const pathsWhere = (among: readonly SentFile[], matches: (file: SentFile) => boolean) =>
    among.flatMap((file) => (matches(file) ? [file.path] : []));
  return {
    added: pathsWhere(files, ({ path }) => !old.has(path)),
    changed: pathsWhere(files, (file) => old.has(file.path) && !same(file)),
    removed: pathsWhere(before, ({ path }) => !paths.has(path)),
  } satisfies VersionChanges;
});
