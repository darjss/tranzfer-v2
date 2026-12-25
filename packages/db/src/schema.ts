import { EmailStatus, StoredDeliveryStatus, TransferState } from "@tranzfer/contracts";
import type {
  ConnectionId,
  DeliveryId,
  PaidPlanId,
  PlanId,
  RequestId,
  RetentionDays,
  SubscriptionStatus,
  TransferId,
  UserId,
} from "@tranzfer/contracts";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";

// D1 stamps rows in integer milliseconds. This is the only place that spells the
// clock; every default and the plan code's comparisons import it.
export const nowMs = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

const timestamps = {
  createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .default(nowMs)
    .$onUpdate(() => new Date())
    .notNull(),
};

export const user = sqliteTable("user", {
  id: text("id").$type<UserId>().primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).default(false).notNull(),
  image: text("image"),
  ...timestamps,
});

// One row per account creation a client IP was allowed, for the
// new-accounts cap. The sign-up hook adds a row only while the IP is under the
// cap, in the same statement that counts, so concurrent sign-ups can't pass it.
export const signup = sqliteTable(
  "signup",
  {
    ip: text("ip").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("signup_ip_createdAt_idx").on(table.ip, table.createdAt)],
);

// One row per counted link password or access code attempt, right or wrong, per
// request for an expired link, and per invite email charged to its sender.
// `key` is the link id for an unlock or an ask, and the user id for a code or
// an invite; `ip` is set for an unlock or an ask only. A row lands only while
// its windows are under the limits, in the same statement that counts them (apps/api/src/attempts.ts; invites in
// emails.ts, where they share the daily email caps).
export const attempt = sqliteTable(
  "attempt",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind", { enum: ["ask", "code", "invite", "unlock"] }).notNull(),
    key: text("key").notNull(),
    ip: text("ip"),
    createdAt: timestamps.createdAt,
  },
  (table) => [
    index("attempt_kind_key_createdAt_idx").on(table.kind, table.key, table.createdAt),
    index("attempt_kind_ip_createdAt_idx").on(table.kind, table.ip, table.createdAt),
  ],
);

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", {
      mode: "timestamp_ms",
    }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", {
      mode: "timestamp_ms",
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    ...timestamps,
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

// A link a signed-in user hands to someone without an account, who then
// uploads straight into the owner's space (docs/PRODUCT.md, file requests). The
// id is the token's payload. Closing sets closedAt; the token then reads as
// unknown. expiresAt is when it stops accepting uploads.
export const fileRequest = sqliteTable(
  "file_request",
  {
    id: text("id").$type<RequestId>().primaryKey(),
    ownerId: text("owner_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id),
    title: text("title").notNull(),
    // Plain text for the uploader. Empty means none.
    instructions: text("instructions").default("").notNull(),
    // How long the request accepts uploads, and how long each upload is kept
    // once it finishes.
    retentionDays: integer("retention_days").$type<RetentionDays>().notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    // Total bytes the request may receive across its uploads. Null means only
    // the owner's space limits it.
    maxBytes: integer("max_bytes"),
    closedAt: integer("closed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [index("file_request_ownerId_createdAt_idx").on(table.ownerId, table.createdAt)],
);

export const delivery = sqliteTable(
  "delivery",
  {
    id: text("id").$type<DeliveryId>().primaryKey(),
    // No cascade: account deletion needs an R2 object cleanup path first.
    senderId: text("sender_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id),
    title: text("title").notNull(),
    // What the sender tells the recipient, as plain text. Empty means no note.
    note: text("note").default("").notNull(),
    // Set when someone without an account sent this through a file request.
    // senderId is then the request's owner, who holds the space it uses.
    requestId: text("request_id")
      .$type<RequestId>()
      .references(() => fileRequest.id),
    uploaderName: text("uploader_name"),
    uploaderEmail: text("uploader_email"),
    status: text("status", { enum: StoredDeliveryStatus.literals }).default("open").notNull(),
    retentionDays: integer("retention_days").$type<RetentionDays>().notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    // Set once the sweeper has removed a cancelled or expired delivery's objects.
    purgedAt: integer("purged_at", { mode: "timestamp_ms" }),
    // Set when the sender clears an ended delivery off the dashboard. The row
    // stays so the sweeper still purges it and its link still reads as ended.
    clearedAt: integer("cleared_at", { mode: "timestamp_ms" }),
    // The delivery whose link this one takes over once it is ready, whether that
    // one is live (a new version) or expired (brought back). Unique, so only one
    // can be on its way. One that ends before it is ready goes back to null.
    // Rules in apps/api/src/revivals.ts.
    revives: text("revives")
      .$type<DeliveryId>()
      .references((): AnySQLiteColumn => delivery.id),
    // Counts what the link has served: 1, then one more for each takeover.
    version: integer("version").default(1).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("delivery_revives_unique").on(table.revives),
    index("delivery_senderId_createdAt_idx").on(table.senderId, table.createdAt),
    index("delivery_requestId_idx").on(table.requestId),
    // The sweeper's lookups by status: abandoned open deliveries and markReady.
    index("delivery_status_createdAt_idx").on(table.status, table.createdAt),
  ],
);

export const transfer = sqliteTable(
  "transfer",
  {
    id: text("id").$type<TransferId>().primaryKey(),
    deliveryId: text("delivery_id")
      .$type<DeliveryId>()
      .notNull()
      .references(() => delivery.id),
    objectKey: text("object_key").notNull().unique(),
    path: text("path").notNull(),
    size: integer("size").notNull(),
    contentType: text("content_type"),
    sourceModifiedAt: integer("source_modified_at", { mode: "timestamp_ms" }).notNull(),
    // `<version>:<sha256>` as the sender's client computed it; null when it
    // sent none. Not indexed on purpose: a lookup by content could walk other
    // people's rows, so `Transfers.stored` starts from the sender's deliveries.
    fingerprint: text("fingerprint"),
    state: text("state", { enum: TransferState.literals }).default("uploading").notNull(),
    etag: text("etag"),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [
    index("transfer_deliveryId_idx").on(table.deliveryId),
    uniqueIndex("transfer_deliveryId_path_unique").on(table.deliveryId, table.path),
    // recoverFinalizing; without it every sweep scanned the whole table.
    index("transfer_state_updatedAt_idx").on(table.state, table.updatedAt),
  ],
);

export const link = sqliteTable(
  "link",
  {
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id")
      .$type<DeliveryId>()
      .notNull()
      .references(() => delivery.id),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    // The recipient's password, as `pbkdf2-sha256$<iterations>$<salt>$<hash>`
    // (apps/api/src/passwords.ts). Null means anyone with the link gets in.
    passwordHash: text("password_hash"),
    // Page loads that showed the recipient the files (`SharedLinks.open`).
    openCount: integer("open_count").default(0).notNull(),
    lastOpenedAt: integer("last_opened_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [index("link_deliveryId_idx").on(table.deliveryId)],
);

// Someone holding an expired link asked its sender for the files again. Rules
// in apps/api/src/asks.ts.
export const deliveryAsk = sqliteTable(
  "delivery_ask",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deliveryId: text("delivery_id")
      .$type<DeliveryId>()
      .notNull()
      .references(() => delivery.id),
    // Plain text from a stranger. Empty means they left it out.
    name: text("name").notNull(),
    note: text("note").notNull(),
    // Lowercased. Null once it has served: told it's back, dismissed, or too
    // old (`Emails.sendBack`).
    email: text("email"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    // The row outlives a dismissal, so the same request can't come back.
    dismissedAt: integer("dismissed_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("delivery_ask_deliveryId_idx").on(table.deliveryId),
    index("delivery_ask_email_idx")
      .on(table.id)
      .where(sql`${table.email} is not null`),
  ],
);

// What a recipient's browser reported about one file of a delivery. Bytes go
// from R2 to the recipient, so the server only hears these reports. One row per
// file, upserted, so a retried or resumed download converges on the same row.
export const download = sqliteTable(
  "download",
  {
    transferId: text("transfer_id")
      .$type<TransferId>()
      .primaryKey()
      .references(() => transfer.id),
    deliveryId: text("delivery_id")
      .$type<DeliveryId>()
      .notNull()
      .references(() => delivery.id),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    lastAt: integer("last_at", { mode: "timestamp_ms" }).notNull(),
    // Set once the folder save has the whole file on disk.
    savedAt: integer("saved_at", { mode: "timestamp_ms" }),
  },
  (table) => [index("download_deliveryId_idx").on(table.deliveryId)],
);

// No row means the Free plan. Webhooks rebuild a row from Polar's customer
// state, so it is a cache of Polar and never the source of truth.
export const subscription = sqliteTable("subscription", {
  userId: text("user_id")
    .$type<UserId>()
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  plan: text("plan").$type<PlanId>().notNull(),
  status: text("status").$type<SubscriptionStatus>().notNull(),
  polarCustomerId: text("polar_customer_id"),
  polarSubscriptionId: text("polar_subscription_id"),
  currentPeriodEnd: integer("current_period_end", { mode: "timestamp_ms" }),
  cancelAtPeriodEnd: integer("cancel_at_period_end", { mode: "boolean" }).default(false).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .default(nowMs)
    .$onUpdate(() => new Date())
    .notNull(),
});

// A code that gives a paid plan for free, made by hand with `code:create`
// (docs/PRODUCT.md). Stored upper case. The check makes a redemption past
// max_uses fail its batch, so concurrent redemptions can't overshoot.
export const accessCode = sqliteTable(
  "access_code",
  {
    code: text("code").primaryKey(),
    plan: text("plan").$type<PaidPlanId>().notNull(),
    // How long each grant lasts from the moment it is redeemed.
    days: integer("days").notNull(),
    maxUses: integer("max_uses").notNull(),
    uses: integer("uses").default(0).notNull(),
    // Redeemable until then; grants already made keep their own end.
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [check("access_code_uses_within_max", sql`${table.uses} <= ${table.maxUses}`)],
);

// One row per redeemed code. Polar never sees it; the higher of a grant and a
// subscription sets the user's plan.
export const planGrant = sqliteTable(
  "plan_grant",
  {
    userId: text("user_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    code: text("code")
      .notNull()
      .references(() => accessCode.code),
    plan: text("plan").$type<PaidPlanId>().notNull(),
    endsAt: integer("ends_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.code] })],
);

// People who asked to hear when a paid plan opens. The email is stored
// lowercased, so one person is one row per plan. The founder queues a plan's
// rows with `interest:notify`; the sweeper sends and sets `notifiedAt`.
export const planInterest = sqliteTable(
  "plan_interest",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    email: text("email").notNull(),
    plan: text("plan").$type<PaidPlanId>().notNull(),
    // Set when the sign-up came from a signed-in account.
    userId: text("user_id")
      .$type<UserId>()
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    notifyQueuedAt: integer("notify_queued_at", { mode: "timestamp_ms" }),
    notifiedAt: integer("notified_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("plan_interest_email_plan_unique").on(table.email, table.plan),
    index("plan_interest_notifyQueuedAt_idx").on(table.notifyQueuedAt),
  ],
);

// One row per pair of people, whichever of them asked first. The inviter is
// whoever asked last: asking again after it ended can turn the row around. A
// row is never deleted, because it remembers a block and whether the inviter
// already emailed. Rules in apps/api/src/connections.ts and docs/PRODUCT.md.
export const connection = sqliteTable(
  "connection",
  {
    id: text("id").$type<ConnectionId>().primaryKey(),
    // Both addresses, sorted and joined by a space. Unique, so two people who
    // invite each other at once meet on one row.
    pair: text("pair").notNull().unique(),
    inviterId: text("inviter_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Trimmed and lowercased, like user.email.
    inviteeEmail: text("invitee_email").notNull(),
    // Null until an account with that address, verified, lists its people. No
    // cascade: a vanishing invite would tell the inviter there was an account.
    inviteeId: text("invitee_id")
      .$type<UserId>()
      .references(() => user.id),
    status: text("status", { enum: ["pending", "accepted", "removed"] }).notNull(),
    // A pending row the invitee blocked stays pending, which is what its
    // inviter sees. An accepted row has no block.
    blockedByInviter: integer("blocked_by_inviter", { mode: "boolean" }).default(false).notNull(),
    blockedByInvitee: integer("blocked_by_invitee", { mode: "boolean" }).default(false).notNull(),
    // When the inviter's unanswered invite was charged and, unless blocked,
    // emailed. Cleared on accept. Withdrawing and asking again keeps it, so
    // that never emails twice.
    emailedAt: integer("emailed_at", { mode: "timestamp_ms" }),
    ...timestamps,
  },
  (table) => [
    index("connection_inviterId_idx").on(table.inviterId),
    index("connection_inviteeId_idx").on(table.inviteeId),
    index("connection_inviteeEmail_idx").on(table.inviteeEmail),
  ],
);

// One row per person a delivery was sent to by name, inserted with the
// delivery. It gives access only while its connection is accepted. Rules in
// apps/api/src/inbox.ts.
export const deliveryRecipient = sqliteTable(
  "delivery_recipient",
  {
    deliveryId: text("delivery_id")
      .$type<DeliveryId>()
      .notNull()
      .references(() => delivery.id),
    recipientId: text("recipient_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .$type<ConnectionId>()
      .notNull()
      .references(() => connection.id, { onDelete: "cascade" }),
    // A delivery's files never change, and every desktop client polls its
    // inbox, so the list reads these instead of up to 1,000 transfers each.
    fileCount: integer("file_count").notNull(),
    totalBytes: integer("total_bytes").notNull(),
    // The recipient_download rows with a savedAt, counted by the batch that
    // writes them.
    filesSaved: integer("files_saved").default(0).notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
    // Set when the recipient takes it off their inbox. The sender isn't told.
    hiddenAt: integer("hidden_at", { mode: "timestamp_ms" }),
    createdAt: timestamps.createdAt,
  },
  (table) => [
    primaryKey({ columns: [table.deliveryId, table.recipientId] }),
    index("delivery_recipient_recipientId_createdAt_idx").on(table.recipientId, table.createdAt),
  ],
);

// What a named recipient's own client reported about one file. `download`
// stays the link's, whose holder could be anyone.
export const recipientDownload = sqliteTable(
  "recipient_download",
  {
    transferId: text("transfer_id")
      .$type<TransferId>()
      .notNull()
      .references(() => transfer.id),
    recipientId: text("recipient_id")
      .$type<UserId>()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
    // Set once the client has the whole file on disk.
    savedAt: integer("saved_at", { mode: "timestamp_ms" }),
  },
  (table) => [primaryKey({ columns: [table.transferId, table.recipientId] })],
);

// One row per email about a delivery: its sender emailed the link, or it is the
// sender's own notice that someone asked for it again, or an asker's that it's
// back. All count against the sender's daily cap. The
// recipient's address is not stored: the send runs in the request's
// waitUntil with the address in memory, and the sender's page already knows
// what it typed. A row left queued means the isolate died mid-send; the
// sweeper marks it failed.
export const deliveryEmail = sqliteTable(
  "delivery_email",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    deliveryId: text("delivery_id")
      .$type<DeliveryId>()
      .notNull()
      .references(() => delivery.id),
    status: text("status", { enum: EmailStatus.literals }).default("queued").notNull(),
    // Cloudflare's error code, or `held` / `lost`. Never the address.
    errorCode: text("error_code"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    sentAt: integer("sent_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("delivery_email_deliveryId_idx").on(table.deliveryId),
    index("delivery_email_createdAt_idx").on(table.createdAt),
  ],
);
