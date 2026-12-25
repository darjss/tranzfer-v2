import {
  DeliveryNotShareable,
  emailHeld,
  emailLost,
  plans,
  RateLimited,
  rateLimits,
} from "@tranzfer/contracts";
import type {
  Delivery,
  DeliveryEmail,
  DeliveryId,
  DeliveryNotFound,
  Principal,
  UserId,
} from "@tranzfer/contracts";
import { Database, dieOnDatabaseError, schema } from "@tranzfer/db";
import {
  and,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { secondsUntilRoom } from "./attempts";
import { Deliveries } from "./deliveries";
import { Mail } from "./infrastructure/email";
import { RateLimiter } from "./rate-limiter";

// A delivery email still queued after this long lost its send to a dead
// isolate; the sweep marks it failed.
const LOST_AFTER_MS = 10 * 60 * 1000;

// "It's back" emails per sweep.
const BACK_PER_SWEEP = 50;
// How long an address waits for a link that nobody revives.
const ASK_ADDRESS_DAYS = 30;

const GB = 1000 ** 3;
export const space = (bytes: number) =>
  bytes >= 1000 * GB ? `${bytes / (1000 * GB)} TB` : `${bytes / GB} GB`;

const link = (url: string) => `<a href="${url}" style="color:#2f5bd3">${url}</a>`;

const page = (paragraphs: readonly string[]) =>
  `<div style="font:15px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#17181c;max-width:520px">${paragraphs
    .map((paragraph) => `<p style="margin:0 0 16px">${paragraph}</p>`)
    .join("")}</div>`;

// The text is the email; the HTML is the same paragraphs with live links.
// Paragraphs hold only our own copy and URLs, so nothing needs escaping.
export const message = (subject: string, paragraphs: readonly string[]) => ({
  html: page(paragraphs.map((paragraph) => paragraph.replaceAll(/https:\/\/\S*[^\s.,]/gu, link))),
  subject,
  text: paragraphs.join("\n\n"),
});

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const UNITS = ["B", "KB", "MB", "GB", "TB"];
const sizeOf = (total: number) => {
  const unit = Math.min(Math.floor(Math.log10(Math.max(total, 1)) / 3), UNITS.length - 1);
  const value = total / 1000 ** unit;
  return `${Number.isInteger(value) || value >= 100 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`;
};

const expiryFormat = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "UTC",
});

// Cuts by code point, so an emoji is never split.
const clip = (text: string, max: number) => Array.from(text).slice(0, max).join("");

// One paragraph is a labelled link. The rest can hold what people typed: the
// text keeps it as typed and the HTML escapes it, so ours is the only link.
const letter = (
  subject: string,
  before: readonly string[],
  [label, url]: readonly [label: string, url: string],
  after: readonly string[],
) => {
  const html = (paragraph: string) => escapeHtml(paragraph).replaceAll("\n", "<br>");
  return {
    html: page([...before.map(html), `${label}: ${link(escapeHtml(url))}`, ...after.map(html)]),
    subject,
    text: [...before, `${label}: ${url}`, ...after].join("\n\n"),
  };
};

type Sender = Pick<Principal, "email" | "name">;

const senderName = (sender: Sender) =>
  clip(sender.name.replaceAll(/\s+/gu, " ").trim(), 60) || sender.email;

// The name is cut to 60 characters in the subject and body, the title to 100
// in the subject.
const deliveryMessage = (sender: Sender, delivery: Delivery, url: string) => {
  const name = senderName(sender);
  const title = delivery.title.replaceAll(/\s+/gu, " ");
  const fileCount = delivery.transfers.length;
  const total = delivery.transfers.reduce((sum, transfer) => sum + transfer.size, 0);
  const facts = `${fileCount} ${fileCount === 1 ? "file" : "files"}, ${sizeOf(total)}.${
    delivery.expiresAt === null
      ? ""
      : ` The link works until ${expiryFormat.format(delivery.expiresAt)} UTC.`
  }`;
  const note = delivery.note === "" ? [] : [`${name} wrote:\n${delivery.note}`];
  return letter(
    `${name} sent you ${clip(title, 100)}`,
    ["Hi,", `${name} sent you ${title} on Tranzfer.`, ...note, facts],
    ["Download", url],
    [`You don't need an account. Reply to this email to write to ${name}.`, "Tranzfer"],
  );
};

// Tells a sender someone wants an expired delivery again. It repeats nothing
// that person typed, because anyone holding the link could write it; the
// dashboard shows their words as plain text.
const askedMessage = (what: string, url: string) =>
  letter(
    `Someone asked for ${clip(what, 100)} again`,
    ["Hi,", `Your link to ${what} has expired, and someone who has it asked for the files again.`],
    ["See who asked", url],
    [
      "You can bring the same link back by picking the files again, or dismiss the request. They aren't told if you dismiss it.",
      "However many people ask for this delivery, this is the only email we send about it.",
      "Tranzfer",
    ],
  );

// Tells someone who asked that the link works again. The sender didn't write
// to them, so nothing here gives away the sender's address.
const backMessage = (name: string, delivery: Delivery, url: string) => {
  const title = delivery.title.replaceAll(/\s+/gu, " ");
  return letter(
    `${clip(title, 100)} is back`,
    [
      "Hi,",
      `You asked ${clip(name.replaceAll(/\s+/gu, " ").trim(), 60) || "the sender"} for ${title} again on Tranzfer. The same link works again${
        delivery.expiresAt === null ? "" : ` until ${expiryFormat.format(delivery.expiresAt)} UTC`
      }.`,
    ],
    ["Download", url],
    [
      "We've deleted your address from the request, so you won't get another email about it.",
      "Didn't ask for this? Someone typed your address by mistake, and you can ignore this email.",
      "Tranzfer",
    ],
  );
};

// Replies go to support, so answering never tells the sender the address is
// read.
const inviteMessage = (sender: Sender, to: string, appUrl: string) => {
  const name = senderName(sender);
  return letter(
    `${name} wants to connect on Tranzfer`,
    [
      "Hi,",
      `${name} (${sender.email}) wants to connect with you on Tranzfer. If you accept, you each see the other's name and email address.`,
    ],
    ["See the invite", `${appUrl}/deliveries`],
    [
      `Sign in as ${to} to accept or block them.`,
      `Don't know ${name}? Ignore this email. They aren't told, and we won't email you about this invite again.`,
      "Tranzfer",
    ],
  );
};

const welcome = (appUrl: string) =>
  message("Your Tranzfer account is ready", [
    "Hi,",
    `Thanks for signing up. Free gives you ${space(plans.free.activeBytes)} of transfer space and links that last up to ${plans.free.maxRetentionDays} days. A delivery stops counting against that space once its link expires or you cancel it.`,
    `To send your first file, open ${appUrl}/deliveries and drop in a file or a whole folder. When it finishes you get one link, and whoever opens it can download without an account.`,
    "If your Wi-Fi drops or your laptop sleeps halfway through, open the page again. The upload picks up where it stopped instead of starting over.",
    "Something broken or confusing? Reply to this email. A person reads every one.",
    "Tranzfer",
  ]);

/**
 * The welcome for a new account. Better Auth runs it in the background after
 * the account is created, so sign-up never waits on it, and a failed send is
 * logged by Mail and dropped: this never fails.
 */
export const sendWelcome = Effect.fn("Emails.welcome")(function* sendWelcome(
  email: string,
  appUrl: string,
) {
  const mail = yield* Mail;
  yield* mail.send({ to: email, ...welcome(appUrl) }).pipe(
    Effect.annotateSpans("mail.kind", "welcome"),
    Effect.catchTag("MailError", () => Effect.void),
  );
});

/** The emails Tranzfer sends about deliveries and invites, all under the same daily caps. */
export class Emails extends Context.Service<
  Emails,
  {
    /**
     * Emails the link of the sender's ready delivery to each distinct
     * address, one email each, with replies to the sender. Returns a queued
     * row per address in request order; the mail goes out in the background
     * and each row settles to `sent` or `failed`. Nothing keeps the address.
     */
    readonly sendDelivery: (
      sender: Principal,
      input: { readonly deliveryId: DeliveryId; readonly recipients: readonly string[] },
    ) => Effect.Effect<
      readonly DeliveryEmail[],
      DeliveryNotFound | DeliveryNotShareable | RateLimited
    >;
    /** The sender's latest 50 emails for a delivery, newest first. */
    readonly deliveryEmails: (
      senderId: UserId,
      deliveryId: DeliveryId,
    ) => Effect.Effect<readonly DeliveryEmail[]>;
    /**
     * Counts one invite against the sender's daily invites and both daily
     * email caps, or refuses it. Separate from `sendInvite`, so an invite that
     * must not be emailed still costs the same.
     */
    readonly chargeInvite: (senderId: UserId) => Effect.Effect<void, RateLimited>;
    /** Emails one invite in the background. A failed send is logged by Mail and dropped. */
    readonly sendInvite: (sender: Sender, to: string) => Effect.Effect<void>;
    /**
     * Tells the sender in the background that someone asked for this expired
     * delivery again: once per delivery, however often it is called. A sender
     * out of daily emails gets none, and the next ask tries again.
     */
    readonly sendAsked: (deliveryId: DeliveryId) => Effect.Effect<void>;
    /**
     * Tells the people who left an address that their link is back, each once,
     * and deletes the addresses that are used or have nothing left to wait
     * for. A sender out of daily emails keeps theirs for the next sweep.
     * Returns how many addresses went.
     */
    readonly sendBack: Effect.Effect<number>;
    /** Marks delivery emails stuck queued as failed. Returns how many. */
    readonly failLost: Effect.Effect<number>;
  }
>()("tranzfer/Emails") {
  /** `background` runs an effect after the response, like the request's waitUntil. */
  static readonly layer = (options: {
    readonly appUrl: string;
    readonly background: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  }) =>
    Layer.effect(
      Emails,
      Effect.gen(function* makeEmails() {
        const { db } = yield* Database;
        const mail = yield* Mail;
        const deliveries = yield* Deliveries;
        const limiter = yield* RateLimiter;

        // The emails that count against a daily cap: a row per delivery email
        // and a row per invite, from one sender or, without one, from everyone.
        const recentDeliveryEmails = (now: number, senderId?: UserId) =>
          and(
            gt(
              schema.deliveryEmail.createdAt,
              new Date(now - rateLimits.emailsPerDay.windowSeconds * 1000),
            ),
            senderId === undefined
              ? undefined
              : inArray(
                  schema.deliveryEmail.deliveryId,
                  db
                    .select({ id: schema.delivery.id })
                    .from(schema.delivery)
                    .where(eq(schema.delivery.senderId, senderId)),
                ),
          );
        const recentInvites = (now: number, senderId?: UserId) =>
          and(
            eq(schema.attempt.kind, "invite"),
            gt(
              schema.attempt.createdAt,
              new Date(now - rateLimits.emailsPerDay.windowSeconds * 1000),
            ),
            senderId === undefined ? undefined : eq(schema.attempt.key, senderId),
          );

        // Both daily caps have room for `needed` more. Part of the statement
        // that inserts, so racing sends can't pass a cap.
        const hasRoom = (senderId: UserId, needed: number, now: number) => {
          const used = (from?: UserId) =>
            sql`${db.$count(schema.deliveryEmail, recentDeliveryEmails(now, from))} + ${db.$count(schema.attempt, recentInvites(now, from))}`;
          return and(
            sql`${used(senderId)} + ${needed} <= ${rateLimits.emailsPerDay.limit}`,
            sql`${used()} + ${needed} <= ${rateLimits.emailsAccountPerDay.limit}`,
          );
        };

        // Rows for `needed` new emails, or none when either daily cap lacks
        // room for all of them.
        const reserve = (
          senderId: UserId,
          deliveryId: DeliveryId,
          needed: number,
          now: number,
          condition?: SQL,
        ) =>
          db
            .insert(schema.deliveryEmail)
            .select((qb) =>
              qb
                .select({
                  createdAt: sql<Date>`${now}`.as("created_at"),
                  deliveryId: sql<DeliveryId>`${deliveryId}`.as("delivery_id"),
                })
                .from(sql`json_each(${JSON.stringify(Arr.range(1, needed))})`)
                .where(and(hasRoom(senderId, needed, now), condition)),
            )
            .returning({
              errorCode: schema.deliveryEmail.errorCode,
              id: schema.deliveryEmail.id,
              status: schema.deliveryEmail.status,
            });

        // How long until each of `limits` has room for `needed` more.
        const refusal = Effect.fn("Emails.refusal")(function* refusal(
          senderId: UserId,
          needed: number,
          now: number,
          limits: readonly ("emailsAccountPerDay" | "emailsPerDay" | "invitesPerDay")[],
        ) {
          const found = yield* Effect.forEach(limits, (limit) =>
            Effect.gen(function* waitFor() {
              const rule = rateLimits[limit];
              const from = limit === "emailsAccountPerDay" ? undefined : senderId;
              const invites = yield* db
                .select({ createdAt: schema.attempt.createdAt })
                .from(schema.attempt)
                .where(recentInvites(now, from))
                .orderBy(desc(schema.attempt.createdAt))
                .limit(rule.limit);
              const deliveryEmails =
                limit === "invitesPerDay"
                  ? []
                  : yield* db
                      .select({ createdAt: schema.deliveryEmail.createdAt })
                      .from(schema.deliveryEmail)
                      .where(recentDeliveryEmails(now, from))
                      .orderBy(desc(schema.deliveryEmail.createdAt))
                      .limit(rule.limit);
              return {
                limit,
                retryAfterSeconds: secondsUntilRoom(
                  [...invites, ...deliveryEmails]
                    .map((row) => row.createdAt)
                    .toSorted((a, b) => b.getTime() - a.getTime()),
                  { ...rule, limit: rule.limit - needed + 1 },
                  now,
                ),
              };
            }),
          );
          const waits = found.flatMap(({ limit, retryAfterSeconds }) =>
            retryAfterSeconds === undefined ? [] : [{ limit, retryAfterSeconds }],
          );
          // A send that raced in after the refusal leaves nothing to name.
          const [longest] = waits.toSorted((a, b) => b.retryAfterSeconds - a.retryAfterSeconds);
          return yield* new RateLimited(
            longest ?? { limit: "emailsPerDay", retryAfterSeconds: 60 },
          );
        }, dieOnDatabaseError);

        const settle = (
          id: number,
          status: "failed" | "sent",
          errorCode: string | null,
          now: number,
        ) =>
          db
            .update(schema.deliveryEmail)
            .set({ errorCode, sentAt: status === "sent" ? new Date(now) : null, status })
            .where(eq(schema.deliveryEmail.id, id));

        // Sends one reserved delivery email and records how it ended.
        const deliver = (
          kind: "asked" | "back" | "delivery",
          row: { readonly deliveryId: DeliveryId; readonly id: number },
          content: Parameters<Mail["Service"]["send"]>[0],
        ) =>
          mail.send(content).pipe(
            Effect.annotateSpans({ "delivery.id": row.deliveryId, "mail.kind": kind }),
            Effect.map((result) =>
              result === "sent"
                ? ({ code: null, status: "sent" } as const)
                : ({ code: emailHeld, status: "failed" } as const),
            ),
            Effect.catchTag("MailError", ({ code }) =>
              Effect.succeed({ code, status: "failed" } as const),
            ),
            Effect.flatMap(({ code, status }) =>
              Effect.flatMap(Clock.currentTimeMillis, (settled) =>
                settle(row.id, status, code, settled),
              ),
            ),
          );

        return Emails.of({
          chargeInvite: Effect.fn("Emails.chargeInvite")(function* chargeInvite(senderId: UserId) {
            const now = yield* Clock.currentTimeMillis;
            const charged = yield* db
              .insert(schema.attempt)
              .select((qb) =>
                qb
                  .select({
                    createdAt: sql<Date>`${now}`.as("created_at"),
                    key: sql<string>`${senderId}`.as("key"),
                    kind: sql<"invite">`'invite'`.as("kind"),
                  })
                  .from(sql`(select 1)`)
                  .where(
                    and(
                      lt(
                        db.$count(schema.attempt, recentInvites(now, senderId)),
                        rateLimits.invitesPerDay.limit,
                      ),
                      hasRoom(senderId, 1, now),
                    ),
                  ),
              )
              .returning({ id: schema.attempt.id });
            if (charged.length === 0) {
              return yield* refusal(senderId, 1, now, [
                "invitesPerDay",
                "emailsPerDay",
                "emailsAccountPerDay",
              ]);
            }
          }, dieOnDatabaseError),

          deliveryEmails: Effect.fn("Emails.deliveryEmails")(function* deliveryEmails(
            senderId: UserId,
            deliveryId: DeliveryId,
          ) {
            yield* Effect.annotateCurrentSpan("delivery.id", deliveryId);
            return yield* db
              .select({
                errorCode: schema.deliveryEmail.errorCode,
                id: schema.deliveryEmail.id,
                status: schema.deliveryEmail.status,
              })
              .from(schema.deliveryEmail)
              .innerJoin(schema.delivery, eq(schema.delivery.id, schema.deliveryEmail.deliveryId))
              .where(
                and(
                  eq(schema.deliveryEmail.deliveryId, deliveryId),
                  eq(schema.delivery.senderId, senderId),
                ),
              )
              .orderBy(desc(schema.deliveryEmail.id))
              .limit(50);
          }, dieOnDatabaseError),

          failLost: Effect.gen(function* failLost() {
            const now = yield* Clock.currentTimeMillis;
            const lost = yield* db
              .update(schema.deliveryEmail)
              .set({ errorCode: emailLost, status: "failed" })
              .where(
                and(
                  eq(schema.deliveryEmail.status, "queued"),
                  lt(schema.deliveryEmail.createdAt, new Date(now - LOST_AFTER_MS)),
                ),
              )
              .returning({ id: schema.deliveryEmail.id });
            return lost.length;
          }).pipe(dieOnDatabaseError, Effect.withSpan("Emails.failLost")),

          sendAsked: Effect.fn("Emails.sendAsked")(function* sendAsked(deliveryId: DeliveryId) {
            yield* Effect.annotateCurrentSpan("delivery.id", deliveryId);
            const delivery = yield* db.query.delivery.findFirst({
              where: { id: deliveryId },
              with: { sender: true },
            });
            if (delivery === undefined || delivery.expiresAt === null) {
              return;
            }
            // A sender can't email an expired link, so a row this late is an
            // earlier notice.
            const [row] = yield* reserve(
              delivery.senderId,
              deliveryId,
              1,
              yield* Clock.currentTimeMillis,
              notExists(
                db
                  .select({ one: sql`1` })
                  .from(schema.deliveryEmail)
                  .where(
                    and(
                      eq(schema.deliveryEmail.deliveryId, deliveryId),
                      gte(schema.deliveryEmail.createdAt, delivery.expiresAt),
                    ),
                  ),
              ),
            );
            if (row === undefined) {
              return;
            }
            // An upload through a file request carries its uploader's name in
            // the title, and that is a stranger's text too.
            const what =
              delivery.requestId === null
                ? delivery.title.replaceAll(/\s+/gu, " ")
                : "files you received";
            yield* options.background(
              deliver(
                "asked",
                { deliveryId, id: row.id },
                {
                  ...askedMessage(what, `${options.appUrl}/deliveries?d=${deliveryId}`),
                  to: delivery.sender.email,
                },
              ).pipe(
                dieOnDatabaseError,
                Effect.catchCause(() => Effect.logError("asked email not settled")),
              ),
            );
          }, dieOnDatabaseError),

          sendBack: Effect.gen(function* sendBack() {
            const now = yield* Clock.currentTimeMillis;
            const due = yield* (
              db
                .select({
                  askId: schema.deliveryAsk.id,
                  deliveryId: schema.delivery.id,
                  // The query below keeps rows with an address only.
                  email: sql<string>`${schema.deliveryAsk.email}`.as("asker_email"),
                  senderId: schema.delivery.senderId,
                  senderName: schema.user.name,
                })
                .from(schema.deliveryAsk)
                .innerJoin(
                  schema.delivery,
                  eq(schema.delivery.revives, schema.deliveryAsk.deliveryId),
                )
                .innerJoin(schema.user, eq(schema.user.id, schema.delivery.senderId))
                .where(
                  and(
                    isNotNull(schema.deliveryAsk.email),
                    eq(schema.delivery.status, "ready"),
                    gt(schema.delivery.expiresAt, new Date(now)),
                  ),
                )
                // Rows held back by a full cap must not fill every batch.
                .orderBy(sql`random()`)
                .limit(BACK_PER_SWEEP)
            );
            const told = yield* Effect.forEach(
              due,
              ({ askId, deliveryId, email, senderId, senderName: name }) =>
                Effect.gen(function* tellAsker() {
                  const [row] = yield* reserve(senderId, deliveryId, 1, now);
                  if (row === undefined) {
                    return 0;
                  }
                  // Taking the address out is the claim, so two sweeps can't
                  // both send and a send that dies isn't repeated.
                  const claimed = yield* db
                    .update(schema.deliveryAsk)
                    .set({ email: null })
                    .where(
                      and(eq(schema.deliveryAsk.id, askId), isNotNull(schema.deliveryAsk.email)),
                    )
                    .returning({ id: schema.deliveryAsk.id });
                  if (claimed.length === 0) {
                    return 0;
                  }
                  const delivery = yield* deliveries.view(deliveryId);
                  yield* deliver(
                    "back",
                    { deliveryId, id: row.id },
                    {
                      ...backMessage(name, delivery, `${options.appUrl}${delivery.link}`),
                      to: email,
                    },
                  );
                  return 1;
                }),
              { concurrency: 5 },
            );
            // Nobody revived it in time, or the revival has ended too.
            const forgotten = yield* db
              .update(schema.deliveryAsk)
              .set({ email: null })
              .where(
                and(
                  isNotNull(schema.deliveryAsk.email),
                  or(
                    lt(
                      schema.deliveryAsk.createdAt,
                      new Date(now - ASK_ADDRESS_DAYS * 24 * 60 * 60 * 1000),
                    ),
                    exists(
                      db
                        .select({ one: sql`1` })
                        .from(schema.delivery)
                        .where(
                          and(
                            eq(schema.delivery.revives, schema.deliveryAsk.deliveryId),
                            or(
                              eq(schema.delivery.status, "cancelled"),
                              lte(schema.delivery.expiresAt, new Date(now)),
                            ),
                          ),
                        ),
                    ),
                  ),
                ),
              )
              .returning({ id: schema.deliveryAsk.id });
            const total = told.reduce<number>((sum, count) => sum + count, 0);
            yield* Effect.annotateCurrentSpan({
              "asks.forgotten": forgotten.length,
              "asks.told": total,
            });
            return total + forgotten.length;
          }).pipe(dieOnDatabaseError, Effect.withSpan("Emails.sendBack")),

          sendDelivery: Effect.fn("Emails.sendDelivery")(function* sendDelivery(sender, input) {
            yield* limiter.check("emailRequests", sender.id);
            yield* Effect.annotateCurrentSpan("delivery.id", input.deliveryId);
            const delivery = yield* deliveries.owned(sender.id, input.deliveryId);
            if (delivery.status !== "ready") {
              return yield* new DeliveryNotShareable();
            }
            const addresses = [...new Set(input.recipients.map((to) => to.trim().toLowerCase()))];
            yield* Effect.annotateCurrentSpan({
              "delivery.id": input.deliveryId,
              "email.recipients": addresses.length,
            });
            const now = yield* Clock.currentTimeMillis;
            const reserved = yield* reserve(sender.id, input.deliveryId, addresses.length, now);
            if (reserved.length === 0) {
              return yield* refusal(sender.id, addresses.length, now, [
                "emailsPerDay",
                "emailsAccountPerDay",
              ]);
            }
            const rows = reserved.toSorted((a, b) => a.id - b.id);
            const content = deliveryMessage(sender, delivery, `${options.appUrl}${delivery.link}`);
            yield* options.background(
              Effect.forEach(
                Arr.zip(rows, addresses),
                ([row, to]) =>
                  deliver(
                    "delivery",
                    { deliveryId: input.deliveryId, id: row.id },
                    { ...content, replyTo: sender.email, to },
                  ),
                { concurrency: 5, discard: true },
              ).pipe(
                dieOnDatabaseError,
                Effect.catchCause(() => Effect.logError("delivery emails not settled")),
              ),
            );
            return rows;
          }, dieOnDatabaseError),

          sendInvite: (sender, to) =>
            options.background(
              mail.send({ ...inviteMessage(sender, to, options.appUrl), to }).pipe(
                Effect.annotateSpans("mail.kind", "invite"),
                Effect.catchTag("MailError", () => Effect.void),
              ),
            ),
        });
      }),
    );
}
