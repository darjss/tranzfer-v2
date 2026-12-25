import * as D1Client from "@effect/sql-d1/D1Client";
import type { Query } from "drizzle-orm";
import * as EffectD1 from "drizzle-orm/effect-d1";
import { defineRelations } from "drizzle-orm/relations";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlError } from "effect/sql/SqlError";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";

import * as schema from "./schema";

const relations = defineRelations(schema, (r) => ({
  connection: {
    invitee: r.one.user({ from: r.connection.inviteeId, to: r.user.id }),
    inviter: r.one.user({ from: r.connection.inviterId, optional: false, to: r.user.id }),
  },
  delivery: {
    asks: r.many.deliveryAsk(),
    link: r.one.link({ from: r.delivery.id, to: r.link.deliveryId }),
    // The delivery whose link this one takes over, and the one taking over its own.
    previous: r.one.delivery({ from: r.delivery.revives, to: r.delivery.id }),
    recipients: r.many.deliveryRecipient(),
    replacement: r.one.delivery({ from: r.delivery.id, to: r.delivery.revives }),
    sender: r.one.user({ from: r.delivery.senderId, optional: false, to: r.user.id }),
    transfers: r.many.transfer(),
  },
  deliveryAsk: {
    delivery: r.one.delivery({
      from: r.deliveryAsk.deliveryId,
      optional: false,
      to: r.delivery.id,
    }),
  },
  deliveryRecipient: {
    connection: r.one.connection({
      from: r.deliveryRecipient.connectionId,
      optional: false,
      to: r.connection.id,
    }),
    delivery: r.one.delivery({
      from: r.deliveryRecipient.deliveryId,
      optional: false,
      to: r.delivery.id,
    }),
    recipient: r.one.user({
      from: r.deliveryRecipient.recipientId,
      optional: false,
      to: r.user.id,
    }),
  },
  fileRequest: {
    owner: r.one.user({ from: r.fileRequest.ownerId, optional: false, to: r.user.id }),
  },
  link: {
    delivery: r.one.delivery({ from: r.link.deliveryId, optional: false, to: r.delivery.id }),
  },
  transfer: {
    delivery: r.one.delivery({ from: r.transfer.deliveryId, optional: false, to: r.delivery.id }),
  },
}));

const makeDb = EffectD1.makeWithDefaults({ relations });

/**
 * Drizzle over D1 as native Effects. D1 has no interactive transactions;
 * `batch` is the only atomic unit. It answers with each statement's rows.
 */
export class Database extends Context.Service<
  Database,
  {
    readonly db: Effect.Success<typeof makeDb>;
    readonly batch: (
      queries: readonly { readonly toSQL: () => Query }[],
    ) => Effect.Effect<readonly (readonly unknown[])[], SqlError>;
  }
>()("tranzfer/Database") {
  static readonly layer = Layer.effect(
    Database,
    Effect.gen(function* makeDatabase() {
      const client = yield* D1Client.D1Client;
      return Database.of({
        batch: (queries) =>
          client.batch(
            queries.map((query) => {
              const { params, sql } = query.toSQL();
              return client.unsafe(sql, params);
            }),
          ),
        db: yield* makeDb,
      });
    }),
  );

  static readonly fromD1 = (db: D1Database) =>
    Database.layer.pipe(Layer.provide(D1Client.layer({ db })), Layer.orDie);
}

type DatabaseError = EffectDrizzleQueryError | SqlError;

const isDatabaseError = (error: unknown): error is DatabaseError =>
  error instanceof EffectDrizzleQueryError || error instanceof SqlError;

/**
 * The defect a failed query leaves. RpcServer sends a defect's message to the
 * browser and the tracer puts it on the span, and drizzle's message holds the
 * SQL and every bound value, so the original stays in the log as a tag and
 * placeholder SQL only.
 */
export class DatabaseFault extends Data.TaggedError("DatabaseFault") {}

export const databaseFault = (error: DatabaseError) =>
  Effect.logError("database error", {
    error: error._tag,
    query: error instanceof EffectDrizzleQueryError ? error.query : undefined,
  }).pipe(Effect.andThen(Effect.die(new DatabaseFault())));

/**
 * Database failures are infrastructure faults, never outcomes a caller can act on.
 * The parameter names DatabaseError so the remaining error is
 * `Exclude<E, DatabaseError>`, which still reduces while E is a caller's type
 * parameter, as in `Deliveries.place`.
 */
export const dieOnDatabaseError = <A, E, R>(effect: Effect.Effect<A, E | DatabaseError, R>) =>
  Effect.catchIf(effect, isDatabaseError, (error) => databaseFault(error), Effect.fail);
