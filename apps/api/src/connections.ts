import { ConnectionId, InviteNotFound, InviteRefused } from "@tranzfer/contracts";
import type { Connection, RateLimited, UserId } from "@tranzfer/contracts";
import { Database, dieOnDatabaseError, schema } from "@tranzfer/db";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Emails } from "./emails";

/**
 * People who agreed to know each other. One row per pair of addresses
 * (`schema.connection`). Nobody learns that someone blocked them or that an
 * address has an account, so what a call returns, refuses or charges may
 * depend on the row's status and the caller's own block, never on the other
 * side's block or on whether the invitee has an account.
 */
export class Connections extends Context.Service<
  Connections,
  {
    /** The people this user is connected to, invited, was invited by or blocked, newest first. */
    readonly list: (userId: UserId) => Effect.Effect<readonly Connection[]>;
    /**
     * Asks someone to connect and emails them once. Asking again changes
     * nothing, and asking someone who already asked this user connects them.
     * Inviting someone this user blocked lifts the block.
     */
    readonly invite: (
      userId: UserId,
      address: string,
    ) => Effect.Effect<void, InviteRefused | RateLimited>;
    /** Accepts an invite to this user. Accepting again changes nothing. */
    readonly accept: (
      userId: UserId,
      connectionId: ConnectionId,
    ) => Effect.Effect<void, InviteNotFound>;
    /** Ends the connection and hides later invites. The other side isn't told. */
    readonly block: (userId: UserId, connectionId: ConnectionId) => Effect.Effect<void>;
    /** Lifts this user's block. An invite still open shows up again. */
    readonly unblock: (userId: UserId, connectionId: ConnectionId) => Effect.Effect<void>;
    /** Ends a connection for both, or withdraws this user's own invite. */
    readonly remove: (userId: UserId, connectionId: ConnectionId) => Effect.Effect<void>;
  }
>()("tranzfer/Connections") {
  static readonly layer = Layer.effect(
    Connections,
    Effect.gen(function* makeConnections() {
      const { db } = yield* Database;
      const emails = yield* Emails;
      const row = schema.connection;

      const isParty = (userId: UserId) => or(eq(row.inviterId, userId), eq(row.inviteeId, userId));

      return Connections.of({
        accept: Effect.fn("Connections.accept")(function* accept(
          userId: UserId,
          connectionId: ConnectionId,
        ) {
          const accepted = yield* db
            .update(row)
            .set({ emailedAt: null, status: "accepted" })
            .where(
              and(
                eq(row.id, connectionId),
                eq(row.inviteeId, userId),
                eq(row.blockedByInvitee, false),
                inArray(row.status, ["pending", "accepted"]),
              ),
            )
            .returning({ id: row.id });
          if (accepted.length === 0) {
            return yield* new InviteNotFound();
          }
        }, dieOnDatabaseError),

        block: Effect.fn("Connections.block")(function* block(
          userId: UserId,
          connectionId: ConnectionId,
        ) {
          yield* db
            .update(row)
            .set({
              blockedByInvitee: sql`iif(${row.inviteeId} = ${userId}, 1, ${row.blockedByInvitee})`,
              blockedByInviter: sql`iif(${row.inviterId} = ${userId}, 1, ${row.blockedByInviter})`,
              // An invite its invitee blocks stays pending for the inviter.
              status: sql`iif(${row.status} = 'pending' and ${row.inviteeId} = ${userId}, 'pending', 'removed')`,
            })
            .where(and(eq(row.id, connectionId), isParty(userId)));
        }, dieOnDatabaseError),

        invite: Effect.fn("Connections.invite")(function* invite(userId: UserId, address: string) {
          const me = yield* db.query.user.findFirst({ where: { emailVerified: true, id: userId } });
          // An unverified address may be someone else's, and the invite names it.
          if (me === undefined) {
            return yield* new InviteRefused({ reason: "unverified" });
          }
          const mine = me.email.toLowerCase();
          const theirs = address.trim().toLowerCase();
          if (mine === theirs) {
            return yield* new InviteRefused({ reason: "self" });
          }
          const pair = [mine, theirs].toSorted().join(" ");
          const before = yield* db.query.connection.findFirst({ where: { pair } });
          // Only a new ask costs an email. This must not look at a block: the
          // caller can measure when a daily cap fills.
          const charged =
            before === undefined ||
            (before.status === "removed" &&
              (before.inviterId !== userId || before.emailedAt === null));
          if (charged) {
            yield* emails.chargeInvite(userId);
          }
          const emailedAt = charged ? yield* Clock.currentTimeMillis : null;

          // One statement decides between asking and accepting, so two people
          // who invite each other at once end up connected. Every column read
          // here is the row before the update.
          const asked = sql`${row.inviterId} = ${userId}`;
          const accepts = sql`(${row.status} = 'pending' and ${row.inviterId} <> ${userId})`;
          const [changed] = yield* db
            .insert(row)
            .values({
              emailedAt: emailedAt === null ? null : new Date(emailedAt),
              id: ConnectionId.make(crypto.randomUUID()),
              inviteeEmail: theirs,
              inviterId: userId,
              pair,
              status: "pending",
            })
            .onConflictDoUpdate({
              set: {
                blockedByInvitee: sql`case when ${accepts} then 0 when ${asked} then ${row.blockedByInvitee} else ${row.blockedByInviter} end`,
                blockedByInviter: false,
                emailedAt: sql`case when ${accepts} then null when ${asked} then coalesce(${row.emailedAt}, ${emailedAt}) else ${emailedAt} end`,
                inviteeEmail: sql`iif(${accepts}, ${row.inviteeEmail}, ${theirs})`,
                inviteeId: sql`case when ${accepts} then ${userId} when ${asked} then ${row.inviteeId} else ${row.inviterId} end`,
                inviterId: sql`iif(${accepts}, ${row.inviterId}, ${userId})`,
                status: sql`iif(${accepts}, 'accepted', 'pending')`,
              },
              setWhere: or(eq(row.status, "removed"), accepts),
              target: row.pair,
            })
            .returning({ blocked: row.blockedByInvitee, status: row.status });
          if (charged && changed?.status === "pending" && !changed.blocked) {
            yield* emails.sendInvite(me, theirs);
          }
        }, dieOnDatabaseError),

        list: Effect.fn("Connections.list")(function* list(userId: UserId) {
          // Invites find their account here, because every client lists people
          // once it is signed in. Only a verified address matches.
          yield* db
            .update(row)
            .set({ inviteeId: userId })
            .where(
              and(
                isNull(row.inviteeId),
                eq(
                  row.inviteeEmail,
                  db
                    .select({ email: sql<string>`lower(${schema.user.email})` })
                    .from(schema.user)
                    .where(and(eq(schema.user.id, userId), eq(schema.user.emailVerified, true))),
                ),
              ),
            );
          const rows = yield* db.query.connection.findMany({
            orderBy: { createdAt: "desc", id: "desc" },
            where: { OR: [{ inviterId: userId }, { inviteeId: userId }] },
            with: { invitee: true, inviter: true },
          });
          return rows.flatMap((found): readonly Connection[] => {
            const { id, invitee, inviteeEmail, inviter, status } = found;
            const asked = inviter.id === userId;
            const email = asked ? inviteeEmail : inviter.email;
            if (asked ? found.blockedByInviter : found.blockedByInvitee) {
              return [{ email, id, name: null, status: "blocked" }];
            }
            if (status === "accepted") {
              const name = asked ? (invitee?.name ?? null) : inviter.name;
              return [{ email, id, name, status: "connected" }];
            }
            if (status === "removed") {
              return [];
            }
            return asked
              ? [{ email, id, name: null, status: "invited" }]
              : [{ email, id, name: inviter.name, status: "incoming" }];
          });
        }, dieOnDatabaseError),

        remove: Effect.fn("Connections.remove")(function* remove(
          userId: UserId,
          connectionId: ConnectionId,
        ) {
          yield* db
            .update(row)
            .set({ status: "removed" })
            .where(
              and(
                eq(row.id, connectionId),
                or(
                  and(eq(row.inviterId, userId), ne(row.status, "removed")),
                  and(eq(row.inviteeId, userId), eq(row.status, "accepted")),
                ),
              ),
            );
        }, dieOnDatabaseError),

        unblock: Effect.fn("Connections.unblock")(function* unblock(
          userId: UserId,
          connectionId: ConnectionId,
        ) {
          yield* db
            .update(row)
            .set({
              blockedByInvitee: sql`iif(${row.inviteeId} = ${userId}, 0, ${row.blockedByInvitee})`,
              blockedByInviter: sql`iif(${row.inviterId} = ${userId}, 0, ${row.blockedByInviter})`,
            })
            .where(and(eq(row.id, connectionId), isParty(userId)));
        }, dieOnDatabaseError),
      });
    }),
  );
}
