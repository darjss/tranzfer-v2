import { DeliveryNotFound, LinkNotExpired, LinkNotFound } from "@tranzfer/contracts";
import type {
  DeliveryId,
  LinkAsk,
  LinkAsked,
  LinkLocked,
  RateLimited,
  SentFile,
  UserId,
} from "@tranzfer/contracts";
import { Database, dieOnDatabaseError, schema } from "@tranzfer/db";
import { and, eq, exists, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { Attempts } from "./attempts";
import { Emails } from "./emails";
import { LinkTokens } from "./link-tokens";
import { SharedLinks } from "./shared-links";

// Different requests one expired delivery keeps, dismissed ones included. Past
// it the sender already knows, and anyone with the link could type more.
const ASKS_PER_DELIVERY = 20;

/** People holding an expired link who ask its sender for the files again. */
export class Asks extends Context.Service<
  Asks,
  {
    /**
     * Records the request for the sender's dashboard and emails them the first
     * time. Repeating a request changes nothing, and one the sender dismissed
     * stays dismissed. A link that hasn't expired is refused exactly as
     * `SharedLinks.open` refuses it, before anything is counted, so a
     * cancelled link still can't be told from a made-up one.
     */
    readonly ask: (
      input: LinkAsk,
      ip: string,
    ) => Effect.Effect<LinkAsked, LinkLocked | LinkNotExpired | LinkNotFound | RateLimited>;
    /** Takes every request off the sender's own delivery and deletes the addresses. */
    readonly dismiss: (senderId: UserId, deliveryId: DeliveryId) => Effect.Effect<void>;
    /**
     * What the sender's own delivery held, whether or not its objects still
     * exist, so files picked to revive it can be compared.
     */
    readonly sentFiles: (
      senderId: UserId,
      deliveryId: DeliveryId,
    ) => Effect.Effect<readonly SentFile[], DeliveryNotFound>;
  }
>()("tranzfer/Asks") {
  static readonly layer = Layer.effect(
    Asks,
    Effect.gen(function* makeAsks() {
      const attempts = yield* Attempts;
      const { db } = yield* Database;
      const emails = yield* Emails;
      const links = yield* SharedLinks;
      const tokens = yield* LinkTokens;

      return Asks.of({
        ask: Effect.fn("Asks.ask")(function* ask(input: LinkAsk, ip: string) {
          const linkId = yield* tokens.verify(input.token);
          if (Option.isNone(linkId)) {
            return yield* new LinkNotFound();
          }
          const expired = links.open(input.token, input.unlock).pipe(
            Effect.andThen(Effect.fail(new LinkNotExpired())),
            Effect.catchTags({
              LinkExpired: () => Effect.void,
              LinkNotReady: () => Effect.fail(new LinkNotExpired()),
            }),
          );
          yield* expired;
          yield* attempts.take({ ip, key: linkId.value, kind: "ask" });

          const now = new Date(yield* Clock.currentTimeMillis);
          const email = input.email?.toLowerCase() ?? null;
          // The same address again, or the same words with no address to add.
          const repeat = or(
            email === null ? undefined : eq(schema.deliveryAsk.email, email),
            and(
              eq(schema.deliveryAsk.name, input.name),
              eq(schema.deliveryAsk.note, input.note),
              email === null ? undefined : sql`${schema.deliveryAsk.dismissedAt} is not null`,
            ),
          );
          // One statement checks the link, the cap and the repeats, so a
          // revival or a second ask at the same moment can't slip past.
          const added = yield* db
            .insert(schema.deliveryAsk)
            .select((qb) =>
              qb
                .select({
                  createdAt: sql<Date>`${now.getTime()}`.as("created_at"),
                  deliveryId: schema.delivery.id,
                  email: sql<string | null>`${email}`.as("email"),
                  name: sql<string>`${input.name}`.as("name"),
                  note: sql<string>`${input.note}`.as("note"),
                })
                .from(schema.link)
                .innerJoin(schema.delivery, eq(schema.delivery.id, schema.link.deliveryId))
                .where(
                  and(
                    eq(schema.link.id, linkId.value),
                    eq(schema.delivery.status, "ready"),
                    lte(schema.delivery.expiresAt, now),
                    lt(
                      db.$count(
                        schema.deliveryAsk,
                        eq(schema.deliveryAsk.deliveryId, schema.delivery.id),
                      ),
                      ASKS_PER_DELIVERY,
                    ),
                    notExists(
                      db
                        .select({ one: sql`1` })
                        .from(schema.deliveryAsk)
                        .where(and(eq(schema.deliveryAsk.deliveryId, schema.delivery.id), repeat)),
                    ),
                  ),
                ),
            )
            .returning({ id: schema.deliveryAsk.id });
          if (added.length === 0) {
            // The link was revived or cancelled since the first look, or this
            // is a repeat, or the delivery keeps no more.
            yield* expired;
            const same = yield* db
              .select({ id: schema.deliveryAsk.id })
              .from(schema.deliveryAsk)
              .innerJoin(schema.link, eq(schema.link.deliveryId, schema.deliveryAsk.deliveryId))
              .where(and(eq(schema.link.id, linkId.value), repeat))
              .limit(1);
            if (same.length === 0) {
              return { full: true, willEmail: false };
            }
          }
          const standing = yield* db
            .select({
              deliveryId: schema.deliveryAsk.deliveryId,
              email: schema.deliveryAsk.email,
            })
            .from(schema.deliveryAsk)
            .innerJoin(schema.link, eq(schema.link.deliveryId, schema.deliveryAsk.deliveryId))
            .where(and(eq(schema.link.id, linkId.value), isNull(schema.deliveryAsk.dismissedAt)));
          const [any] = standing;
          if (any === undefined) {
            return { full: false, willEmail: false };
          }
          yield* Effect.annotateCurrentSpan({
            "asks.standing": standing.length,
            "delivery.id": any.deliveryId,
          });
          // The sender may have cleared the expired delivery off the
          // dashboard. A revival clears it too, and that has to stick.
          yield* db
            .update(schema.delivery)
            .set({ clearedAt: null })
            .where(
              and(
                eq(schema.delivery.id, any.deliveryId),
                exists(
                  db
                    .select({ one: sql`1` })
                    .from(schema.link)
                    .where(
                      and(
                        eq(schema.link.id, linkId.value),
                        eq(schema.link.deliveryId, any.deliveryId),
                      ),
                    ),
                ),
              ),
            );
          yield* emails.sendAsked(any.deliveryId);
          return {
            full: false,
            willEmail: email !== null && standing.some((row) => row.email === email),
          };
        }, dieOnDatabaseError),

        dismiss: Effect.fn("Asks.dismiss")(function* dismiss(
          senderId: UserId,
          deliveryId: DeliveryId,
        ) {
          yield* Effect.annotateCurrentSpan("delivery.id", deliveryId);
          yield* db
            .update(schema.deliveryAsk)
            .set({ dismissedAt: new Date(yield* Clock.currentTimeMillis), email: null })
            .where(
              and(
                eq(schema.deliveryAsk.deliveryId, deliveryId),
                isNull(schema.deliveryAsk.dismissedAt),
                exists(
                  db
                    .select({ one: sql`1` })
                    .from(schema.delivery)
                    .where(
                      and(
                        eq(schema.delivery.id, deliveryId),
                        eq(schema.delivery.senderId, senderId),
                      ),
                    ),
                ),
              ),
            );
        }, dieOnDatabaseError),

        sentFiles: Effect.fn("Asks.sentFiles")(function* sentFiles(
          senderId: UserId,
          deliveryId: DeliveryId,
        ) {
          yield* Effect.annotateCurrentSpan("delivery.id", deliveryId);
          const files = yield* db.query.transfer.findMany({
            columns: { etag: true, path: true, size: true },
            orderBy: { path: "asc" },
            where: { delivery: { senderId }, deliveryId },
          });
          // A delivery always has a file.
          return files.length === 0 ? yield* new DeliveryNotFound() : files;
        }, dieOnDatabaseError),
      });
    }),
  );
}
