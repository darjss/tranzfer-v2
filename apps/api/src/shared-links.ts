import {
  basename,
  LinkExpired,
  LinkLocked,
  LinkNotFound,
  LinkNotReady,
  WrongPassword,
} from "@tranzfer/contracts";
import type {
  DeliveryId,
  DownloadEvent,
  LinkToken,
  RateLimited,
  SharedDelivery,
  UnlockToken,
  Unlocked,
} from "@tranzfer/contracts";
import { Database, dieOnDatabaseError, schema } from "@tranzfer/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { Analytics } from "./analytics";
import { Attempts } from "./attempts";
import { isExpired } from "./delivery-views";
import { LinkTokens } from "./link-tokens";
import { checkPassword } from "./passwords";
import { changesSince } from "./revivals";
import { downloadTtl, Storage } from "./storage";

/** What anyone holding a link can do: unlock it, open it, and tell the sender what they downloaded. */
export class SharedLinks extends Context.Service<
  SharedLinks,
  {
    /**
     * A link with a password lists and signs nothing without the `unlock` that
     * `unlock` issued. A `pageLoad` that gets the files counts as one open for
     * the sender; a refusal or a re-open for fresh URLs does not.
     */
    readonly open: (
      token: LinkToken,
      unlock?: UnlockToken,
      pageLoad?: boolean,
    ) => Effect.Effect<SharedDelivery, LinkExpired | LinkLocked | LinkNotFound | LinkNotReady>;
    /**
     * Trades a password for an unlock good for a day. Every call counts toward
     * the per-IP and per-link limits, right or wrong, and a link without a
     * password unlocks with anything.
     */
    readonly unlock: (
      token: LinkToken,
      password: string,
      ip: string,
    ) => Effect.Effect<Unlocked, LinkNotFound | RateLimited | WrongPassword>;
    /**
     * Best effort: a bad, revoked, ended or still locked link, an unknown path,
     * or a delivery the link no longer serves records nothing.
     */
    readonly report: (
      token: LinkToken,
      deliveryId: DeliveryId,
      path: string,
      event: DownloadEvent,
      unlock?: UnlockToken,
    ) => Effect.Effect<void>;
  }
>()("tranzfer/SharedLinks") {
  static readonly layer = Layer.effect(
    SharedLinks,
    Effect.gen(function* makeSharedLinks() {
      const analytics = yield* Analytics;
      const attempts = yield* Attempts;
      const { db } = yield* Database;
      const tokens = yield* LinkTokens;
      const storage = yield* Storage;

      // The unlock is tied to the stored hash, so a changed or removed
      // password ends every unlock issued before.
      const isOpen = Effect.fn("SharedLinks.isOpen")(function* isOpen(
        link: { readonly id: string; readonly passwordHash: string | null },
        unlock: UnlockToken | undefined,
      ) {
        return (
          link.passwordHash === null ||
          (unlock !== undefined && (yield* tokens.verifyUnlock(unlock, link.id, link.passwordHash)))
        );
      });

      return SharedLinks.of({
        open: Effect.fn("SharedLinks.open")(function* open(
          token: LinkToken,
          unlock?: UnlockToken,
          pageLoad = false,
        ) {
          const linkId = yield* tokens.verify(token);
          if (Option.isNone(linkId)) {
            yield* Effect.annotateCurrentSpan("link.refused", "badToken");
            return yield* new LinkNotFound();
          }
          yield* Effect.annotateCurrentSpan("link.id", linkId.value);
          const link = yield* db.query.link.findFirst({
            where: { id: linkId.value },
            with: {
              delivery: {
                with: {
                  replacement: { columns: { status: true } },
                  sender: true,
                  transfers: { orderBy: { path: "asc" } },
                },
              },
            },
          });
          if (link === undefined) {
            yield* Effect.annotateCurrentSpan("link.refused", "unknown");
            return yield* new LinkNotFound();
          }
          const { delivery } = link;
          yield* Effect.annotateCurrentSpan("delivery.id", delivery.id);
          if (link.revokedAt !== null) {
            yield* Effect.annotateCurrentSpan("link.refused", "revoked");
            return yield* new LinkNotFound();
          }
          if (delivery.status === "cancelled") {
            yield* Effect.annotateCurrentSpan("link.refused", "cancelled");
            return yield* new LinkNotFound();
          }
          // Before anything else is said about the delivery, its title included.
          if (!(yield* isOpen(link, unlock))) {
            yield* Effect.annotateCurrentSpan("link.refused", "locked");
            return yield* new LinkLocked({ senderName: delivery.sender.name });
          }
          yield* Effect.annotateCurrentSpan({
            "delivery.file_count": delivery.transfers.length,
            "delivery.status": delivery.status,
            "delivery.total_bytes": delivery.transfers.reduce((sum, file) => sum + file.size, 0),
          });
          const now = yield* Clock.currentTimeMillis;
          // Its files are gone, but new ones are on their way to this link.
          const comingBack =
            isExpired(delivery.expiresAt, now) && delivery.replacement?.status === "open";
          if (delivery.status === "open" || comingBack) {
            yield* Effect.annotateCurrentSpan("link.refused", "notReady");
            return yield* new LinkNotReady({
              senderName: delivery.sender.name,
              title: delivery.title,
            });
          }
          if (delivery.expiresAt === null) {
            // Finalize sets status and expiry in one statement.
            return yield* Effect.die(new Error(`Ready delivery ${delivery.id} has no expiry`));
          }
          if (isExpired(delivery.expiresAt, now)) {
            yield* Effect.annotateCurrentSpan("link.refused", "expired");
            return yield* new LinkExpired({
              expiredAt: delivery.expiresAt,
              senderName: delivery.sender.name,
              title: delivery.title,
            });
          }
          const ttl = downloadTtl(delivery.expiresAt, now);
          const files = yield* Effect.forEach(delivery.transfers, (transfer) =>
            storage.signDownload(transfer.objectKey, basename(transfer.path), ttl).pipe(
              Effect.map(({ url }) => ({
                etag: transfer.etag,
                path: transfer.path,
                size: transfer.size,
                url,
              })),
            ),
          );
          const changes = yield* changesSince(db, delivery.revives, delivery.transfers);
          if (pageLoad) {
            // One statement, so concurrent loads each add one. Not idempotent: a
            // client retry whose first try got here counts twice.
            yield* db
              .update(schema.link)
              .set({ lastOpenedAt: new Date(now), openCount: sql`${schema.link.openCount} + 1` })
              .where(eq(schema.link.id, link.id));
            yield* analytics.capture("link_opened", delivery.senderId, { kind: "delivery" });
          }
          return {
            changes,
            deliveryId: delivery.id,
            expiresAt: delivery.expiresAt,
            files,
            note: delivery.note,
            senderName: delivery.sender.name,
            title: delivery.title,
            version: delivery.version,
          };
        }, dieOnDatabaseError),

        // One upsert per file. "started" sets the first time and bumps the
        // last one; "saved" also stamps the file once and keeps that stamp.
        report: Effect.fn("SharedLinks.report")(function* report(
          token: LinkToken,
          deliveryId: DeliveryId,
          path: string,
          event: DownloadEvent,
          unlock?: UnlockToken,
        ) {
          yield* Effect.annotateCurrentSpan("download.event", event);
          const linkId = yield* tokens.verify(token);
          if (Option.isNone(linkId)) {
            return;
          }
          yield* Effect.annotateCurrentSpan("link.id", linkId.value);
          const link = yield* db.query.link.findFirst({
            columns: { id: true, passwordHash: true },
            where: { id: linkId.value },
            with: { delivery: { columns: { senderId: true } } },
          });
          if (link === undefined || !(yield* isOpen(link, unlock))) {
            return;
          }
          const now = new Date(yield* Clock.currentTimeMillis);
          const recorded = yield* db
            .insert(schema.download)
            .select((qb) =>
              qb
                .select({
                  deliveryId: schema.transfer.deliveryId,
                  lastAt: sql<Date>`${now.getTime()}`.as("last_at"),
                  savedAt: sql<Date | null>`${event === "saved" ? now.getTime() : null}`.as(
                    "saved_at",
                  ),
                  startedAt: sql<Date>`${now.getTime()}`.as("started_at"),
                  transferId: schema.transfer.id,
                })
                .from(schema.link)
                .innerJoin(schema.delivery, eq(schema.delivery.id, schema.link.deliveryId))
                .innerJoin(schema.transfer, eq(schema.transfer.deliveryId, schema.delivery.id))
                .where(
                  and(
                    eq(schema.link.id, linkId.value),
                    eq(schema.link.deliveryId, deliveryId),
                    isNull(schema.link.revokedAt),
                    eq(schema.delivery.status, "ready"),
                    gt(schema.delivery.expiresAt, now),
                    eq(schema.transfer.path, path),
                  ),
                ),
            )
            .onConflictDoUpdate({
              set: {
                lastAt: sql`excluded.last_at`,
                savedAt: sql`coalesce(${schema.download.savedAt}, excluded.saved_at)`,
              },
              target: schema.download.transferId,
            })
            .returning({ startedAt: schema.download.startedAt });
          // A conflict keeps the first start, so only a file's first report returns this one's.
          if (recorded.some(({ startedAt }) => startedAt.getTime() === now.getTime())) {
            yield* analytics.capture("delivery_downloaded", link.delivery.senderId, {});
          }
        }, dieOnDatabaseError),

        unlock: Effect.fn("SharedLinks.unlock")(function* unlock(
          token: LinkToken,
          password: string,
          ip: string,
        ) {
          const linkId = yield* tokens.verify(token);
          if (Option.isNone(linkId)) {
            yield* Effect.annotateCurrentSpan("link.refused", "badToken");
            return yield* new LinkNotFound();
          }
          yield* Effect.annotateCurrentSpan("link.id", linkId.value);
          yield* attempts.take({ ip, key: linkId.value, kind: "unlock" });
          const link = yield* db.query.link.findFirst({
            where: { id: linkId.value },
            with: { delivery: true },
          });
          if (link === undefined) {
            yield* Effect.annotateCurrentSpan("link.refused", "unknown");
            return yield* new LinkNotFound();
          }
          if (link.revokedAt !== null) {
            yield* Effect.annotateCurrentSpan("link.refused", "revoked");
            return yield* new LinkNotFound();
          }
          if (link.delivery.status === "cancelled") {
            yield* Effect.annotateCurrentSpan("link.refused", "cancelled");
            return yield* new LinkNotFound();
          }
          if (link.passwordHash !== null && !(yield* checkPassword(password, link.passwordHash))) {
            yield* Effect.annotateCurrentSpan("link.refused", "wrongPassword");
            return yield* new WrongPassword();
          }
          return yield* tokens.issueUnlock(link.id, link.passwordHash ?? "");
        }, dieOnDatabaseError),
      });
    }),
  );
}
