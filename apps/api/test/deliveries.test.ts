import { expect, layer, vi } from "@effect/vitest";
import {
  AccessCodeRefused,
  DeliveryConflict,
  DeliveryId,
  DeliveryNotFound,
  DeliveryNotShareable,
  DeliveryNote,
  DeliveryRefusal,
  DeliveryRefused,
  DeliveryTitle,
  InviteNotFound,
  InviteRefused,
  LinkPassword,
  LinkToken,
  OverPlanLimit,
  RateLimited,
  rateLimits,
  RecipientNotConnected,
  RetentionNotInPlan,
  UserId,
} from "@tranzfer/contracts";
import type { Delivery, LinkAsk } from "@tranzfer/contracts";
import { Database, schema } from "@tranzfer/db";
import { eq, sql } from "drizzle-orm";
import * as Arr from "effect/Array";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { Asks } from "../src/asks";
import { Attempts } from "../src/attempts";
import { Billing, verifyWebhook } from "../src/billing";
import { Connections } from "../src/connections";
import { Deliveries } from "../src/deliveries";
import { Emails, sendWelcome } from "../src/emails";
import { Mail, MailError } from "../src/infrastructure/email";
import { admitSignup, pruneSignups } from "../src/infrastructure/auth";
import { Inbox } from "../src/inbox";
import { Interest, queueOpenings } from "../src/interest";
import {
  AccessCodeExists,
  AccessCodeNotLive,
  createAccessCode,
  listAccessCodes,
  NewAccessCode,
  Plans,
  revokeAccessCode,
} from "../src/plans";
import { purgeEnded } from "../src/purge";
import { SharedLinks } from "../src/shared-links";
import { Transfers } from "../src/transfers";
import {
  addUser,
  domainLayer,
  first,
  firstTwo,
  makeMemoryStorage,
  newDelivery,
  newFile,
} from "./support";

const storage = makeMemoryStorage();
const GB = 1_000_000_000;

const subscribe = (userId: UserId, plan: "pro" | "starter" | "studio") =>
  Effect.flatMap(Effect.service(Database), ({ db }) =>
    db.insert(schema.subscription).values({ plan, status: "active", userId }),
  ).pipe(Effect.orDie);

// A ready delivery of `sizes` for `senderId`, finalized at the current time.
const readyDelivery = (senderId: UserId, sizes: readonly number[], title = "Cut") =>
  Effect.gen(function* makeReady() {
    const deliveries = yield* Deliveries;
    const transfers = yield* Transfers;
    const created = yield* deliveries.create(
      senderId,
      newDelivery(
        sizes.map((size, index) => newFile(`f${index}.bin`, size)),
        title,
      ),
    );
    for (const file of created.transfers) {
      storage.objects.set(file.objectKey, { etag: "m", size: file.size });
      yield* transfers.finalize(senderId, file.id);
    }
    return yield* deliveries.owned(senderId, created.id);
  });

// Polar's secret is `whsec_` plus the base64 of the HMAC key.
const webhookSecret = (key: string) =>
  Redacted.make(`whsec_${Base64.encode(new TextEncoder().encode(key))}`);

const signed = (rawKey: string, id: string, timestamp: number, body: string) =>
  Effect.promise(async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(rawKey),
      { hash: "SHA-256", name: "HMAC" },
      false,
      ["sign"],
    );
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(`${id}.${timestamp}.${body}`),
    );
    return `v1,${Base64.encode(new Uint8Array(mac))}`;
  });

layer(domainLayer(storage.layer))("Deliveries", (it) => {
  it.effect("creates a delivery with one transfer per file and a link", () =>
    Effect.gen(function* scenario() {
      const alice = yield* addUser("alice");
      const deliveries = yield* Deliveries;
      const input = newDelivery([newFile("a/one.txt", 5), newFile("a/two.bin", 9)], "Shoot");
      const created = yield* deliveries.create(alice, input);
      expect(created.status).toBe("open");
      expect(created.title).toBe("Shoot");
      expect(created.transfers.map((transfer) => transfer.path)).toEqual([
        "a/one.txt",
        "a/two.bin",
      ]);
      expect(created.link).toMatch(/^\/d\/.+\..+$/u);
    }),
  );

  it.effect("replays an identical create and rejects a changed one", () =>
    Effect.gen(function* scenario() {
      const bob = yield* addUser("bob");
      const deliveries = yield* Deliveries;
      const input = newDelivery([newFile("x.txt", 1)]);
      const original = yield* deliveries.create(bob, input);
      const replay = yield* deliveries.create(bob, input);
      expect(replay).toEqual(original);

      const changed = yield* Effect.flip(
        deliveries.create(bob, {
          files: input.files,
          id: input.id,
          retentionDays: input.retentionDays,
          title: "Other",
        }),
      );
      expect(changed._tag).toBe("DeliveryConflict");
      for (const edit of [{ contentType: "image/png" }, { lastModified: 42 }]) {
        const source = yield* Effect.flip(
          deliveries.create(bob, {
            files: [{ ...first(input.files), ...edit }],
            id: input.id,
            retentionDays: input.retentionDays,
            title: input.title,
          }),
        );
        expect(source._tag).toBe("DeliveryConflict");
      }
      const stranger = yield* Effect.flip(deliveries.create(UserId.make("alice"), input));
      expect(stranger._tag).toBe("DeliveryConflict");
    }),
  );

  it.effect("rejects a new delivery that reuses a transfer id", () =>
    Effect.gen(function* scenario() {
      const carol = yield* addUser("carol");
      const deliveries = yield* Deliveries;
      const shared = newFile("shared.txt", 3);
      yield* deliveries.create(carol, newDelivery([shared]));
      const reused = yield* Effect.flip(deliveries.create(carol, newDelivery([shared])));
      expect(reused._tag).toBe("DeliveryConflict");
    }),
  );

  it.effect("lets only the owner change the title and note, and the recipient reads them", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const nora = yield* addUser("nora", "Nora");
      const oscar = yield* addUser("oscar");
      const deliveries = yield* Deliveries;
      const links = yield* SharedLinks;
      const created = yield* deliveries.create(
        nora,
        newDelivery([newFile("cut.mov", 3)], "cut.mov"),
      );
      expect(created.note).toBe("");

      const foreign = yield* Effect.flip(
        deliveries.update(oscar, created.id, { note: "mine now", title: "Stolen" }),
      );
      expect(foreign._tag).toBe("DeliveryNotFound");
      const missing = yield* Effect.flip(
        deliveries.update(nora, DeliveryId.make(crypto.randomUUID()), { note: "", title: "x" }),
      );
      expect(missing._tag).toBe("DeliveryNotFound");
      expect((yield* deliveries.list(nora)).map(({ note, title }) => ({ note, title }))).toEqual([
        { note: "", title: "cut.mov" },
      ]);

      const note = "Final cut.\n<script>alert(1)</script> Colour is locked.";
      const updated = yield* deliveries.update(nora, created.id, { note, title: "Episode 14" });
      expect({ note: updated.note, title: updated.title }).toEqual({ note, title: "Episode 14" });

      // The recipient's page carries the same words once the delivery is ready.
      // Ready far out, so later sweeps in this file leave it alone.
      const { db } = yield* Database;
      yield* db
        .update(schema.delivery)
        .set({ expiresAt: new Date(Date.now() + 30 * 86_400_000), status: "ready" })
        .where(eq(schema.delivery.id, created.id));
      const shared = yield* links.open(LinkToken.make(created.link.slice("/d/".length)));
      expect({ note: shared.note, title: shared.title }).toEqual({ note, title: "Episode 14" });

      // An empty note takes it back off.
      const cleared = yield* deliveries.update(nora, created.id, {
        note: "",
        title: "Episode 14",
      });
      expect(cleared.note).toBe("");
    }),
  );

  it.effect("holds titles to 1 to 200 characters and notes to 500, trimmed", () =>
    Effect.gen(function* scenario() {
      const title = Schema.decodeUnknownEffect(DeliveryTitle);
      const note = Schema.decodeUnknownEffect(DeliveryNote);
      expect(yield* title("  Episode 14  ")).toBe("Episode 14");
      expect(yield* note("   ")).toBe("");
      expect(yield* note("n".repeat(500))).toHaveLength(500);
      expect((yield* Effect.exit(title("   ")))._tag).toBe("Failure");
      expect((yield* Effect.exit(title("t".repeat(201))))._tag).toBe("Failure");
      expect((yield* Effect.exit(note("n".repeat(501))))._tag).toBe("Failure");
    }),
  );

  it.effect("lets only the owner set or remove a link password, and stores only its hash", () =>
    Effect.gen(function* scenario() {
      const pwowner = yield* addUser("pwowner");
      const pwother = yield* addUser("pwother");
      const deliveries = yield* Deliveries;
      const { db } = yield* Database;
      const created = yield* deliveries.create(pwowner, newDelivery([newFile("a.mov", 3)]));
      expect(created.hasPassword).toBe(false);
      const stored = () =>
        db.query.link
          .findFirst({ columns: { passwordHash: true }, where: { deliveryId: created.id } })
          .pipe(Effect.map((link) => link?.passwordHash));

      const foreign = yield* Effect.flip(
        deliveries.setPassword(pwother, created.id, "hunter2hunter2"),
      );
      expect(foreign._tag).toBe("DeliveryNotFound");
      const missing = yield* Effect.flip(
        deliveries.setPassword(pwowner, DeliveryId.make(crypto.randomUUID()), "hunter2hunter2"),
      );
      expect(missing._tag).toBe("DeliveryNotFound");
      expect(yield* stored()).toBeNull();

      const locked = yield* deliveries.setPassword(pwowner, created.id, "hunter2hunter2");
      expect(locked.hasPassword).toBe(true);
      expect((yield* deliveries.list(pwowner)).map((row) => row.hasPassword)).toEqual([true]);
      // Slow, salted and nothing like the password.
      const hash = yield* stored();
      expect(hash).toMatch(/^pbkdf2-sha256\$100000\$[\w-]{22}\$[\w-]{43}$/u);
      expect(hash).not.toContain("hunter2");
      yield* deliveries.setPassword(pwowner, created.id, "hunter2hunter2");
      expect(yield* stored()).not.toBe(hash);

      // A foreign sender can't clear it either.
      yield* Effect.flip(deliveries.setPassword(pwother, created.id, null));
      expect((yield* deliveries.view(created.id)).hasPassword).toBe(true);
      const cleared = yield* deliveries.setPassword(pwowner, created.id, null);
      expect(cleared.hasPassword).toBe(false);
      expect(yield* stored()).toBeNull();
    }),
  );

  it.effect("holds link passwords to 8 to 128 characters", () =>
    Effect.gen(function* scenario() {
      const password = Schema.decodeUnknownEffect(LinkPassword);
      expect(yield* password("with a space ")).toBe("with a space ");
      expect(yield* password("p".repeat(128))).toHaveLength(128);
      expect((yield* Effect.exit(password("short")))._tag).toBe("Failure");
      expect((yield* Effect.exit(password("p".repeat(129))))._tag).toBe("Failure");
    }),
  );

  it.effect("creates a thousand files in one delivery", () =>
    Effect.gen(function* scenario() {
      const dave = yield* addUser("dave");
      const deliveries = yield* Deliveries;
      const files = Array.from({ length: 1000 }, (_, index) => newFile(`bulk/${index}.txt`, 1));
      const created = yield* deliveries.create(dave, newDelivery(files));
      expect(created.transfers).toHaveLength(1000);
    }),
  );

  it.effect("carries names up to 255 bytes, ASCII or multibyte, and 1,000 files", () =>
    Effect.gen(function* scenario() {
      const danaNames = yield* addUser("dana-names");
      const deliveries = yield* Deliveries;
      const names = ["a".repeat(255), "é".repeat(127), "日".repeat(85), "😀".repeat(63)];
      const created = yield* deliveries.create(
        danaNames,
        newDelivery(names.map((name) => newFile(`folder/${name}`, 1))),
      );
      expect(created.transfers).toHaveLength(names.length);
    }),
  );

  it.effect("refuses what the disk or the contract can't carry, with the numbers", () =>
    Effect.gen(function* scenario() {
      const erinRefused = yield* addUser("erin-refused");
      const deliveries = yield* Deliveries;
      const refusal = (paths: readonly string[]) =>
        Effect.flip(
          deliveries.create(erinRefused, newDelivery(paths.map((path) => newFile(path, 1)))),
        );
      const tooMany = yield* refusal(Array.from({ length: 1001 }, (_, index) => `f/${index}`));
      expect(tooMany).toBeInstanceOf(DeliveryRefused);
      expect(tooMany).toMatchObject({
        reason: DeliveryRefusal.cases.TooManyFiles.make({ count: 1001, max: 1000 }),
      });
      const tooLongNames = ["a".repeat(256), "é".repeat(128), "😀".repeat(64)];
      for (const name of tooLongNames) {
        expect(yield* refusal([`d/${name}`])).toMatchObject({
          reason: DeliveryRefusal.cases.NameTooLong.make({ bytes: 256, max: 255, name }),
        });
      }
      const deepPath = Array.from({ length: 5 }, () => "d".repeat(250)).join("/");
      expect(yield* refusal([deepPath])).toMatchObject({
        reason: DeliveryRefusal.cases.PathTooLong.make({ bytes: 1254, max: 1024, path: deepPath }),
      });
      const unsafePaths = ["a\\b", "../up", "a//b", "tab\tname"];
      expect(yield* Effect.all(unsafePaths.map((path) => refusal([path])))).toMatchObject(
        unsafePaths.map((path) => ({ reason: DeliveryRefusal.cases.PathUnsafe.make({ path }) })),
      );
      expect(yield* refusal(["Photo.JPG", "photo.jpg"])).toMatchObject({
        reason: DeliveryRefusal.cases.DuplicatePath.make({ path: "photo.jpg" }),
      });
      expect(yield* deliveries.list(erinRefused)).toEqual([]);
    }),
  );

  it.effect("lists only the sender's deliveries, newest first", () =>
    Effect.gen(function* scenario() {
      const erin = yield* addUser("erin");
      const frank = yield* addUser("frank");
      const deliveries = yield* Deliveries;
      const older = yield* deliveries.create(erin, newDelivery([newFile("1.txt", 1)], "Older"));
      const newer = yield* deliveries.create(erin, newDelivery([newFile("2.txt", 1)], "Newer"));
      yield* deliveries.create(frank, newDelivery([newFile("3.txt", 1)], "Not Erin's"));
      // D1 stamps createdAt; backdate one so the order doesn't hinge on a millisecond.
      const { db } = yield* Database;
      yield* db
        .update(schema.delivery)
        .set({ createdAt: new Date(Date.now() - 60_000) })
        .where(eq(schema.delivery.id, older.id));
      const listed = yield* deliveries.list(erin);
      expect(listed.map((delivery) => delivery.id)).toEqual([newer.id, older.id]);
    }),
  );

  it.effect("clears only the sender's ended deliveries off the list, and still purges them", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const ivy = yield* addUser("ivy");
      const deliveries = yield* Deliveries;
      const { db } = yield* Database;
      const live = yield* deliveries.create(ivy, newDelivery([newFile("live.bin", 1)]));
      const cancelled = yield* deliveries.create(ivy, newDelivery([newFile("gone.bin", 1)]));
      const expired = yield* deliveries.create(ivy, newDelivery([newFile("old.bin", 1)]));
      yield* deliveries.cancel(ivy, cancelled.id);
      yield* db
        .update(schema.delivery)
        .set({ expiresAt: new Date(Date.now() - 60_000), status: "ready" })
        .where(eq(schema.delivery.id, expired.id));

      // Someone else's ids, and a live delivery, are left alone.
      yield* deliveries.clear(UserId.make("alice"), [cancelled.id]);
      yield* deliveries.clear(ivy, [live.id, cancelled.id, expired.id]);
      const listed = yield* deliveries.list(ivy);
      expect(listed.map((delivery) => delivery.id)).toEqual([live.id]);

      // Clearing only hides the row: the sweeper still purges what ended.
      yield* TestClock.adjust("20 minutes");
      expect(yield* purgeEnded).toBe(2);
    }),
  );

  it.effect("cancels only for the sender, and purges the objects", () =>
    Effect.gen(function* scenario() {
      // D1 stamps updatedAt from the wall clock; start the test clock there too.
      yield* TestClock.setTime(Date.now());
      const gina = yield* addUser("gina");
      const deliveries = yield* Deliveries;
      const created = yield* deliveries.create(gina, newDelivery([newFile("f.bin", 4)]));
      const { objectKey } = first(created.transfers);
      storage.objects.set(objectKey, { etag: "e", size: 4 });

      const foreign = yield* Effect.flip(deliveries.cancel(UserId.make("alice"), created.id));
      expect(foreign._tag).toBe("DeliveryNotFound");

      const cancelled = yield* deliveries.cancel(gina, created.id);
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.transfers.every((t) => t.state === "cancelled")).toBe(true);
      expect(storage.objects.has(objectKey)).toBe(false);
      expect(storage.purged).toContain(`d/${created.id}/`);
      // A Complete in flight during the cancel lands late; the sweeper waits a
      // few minutes, purges again and records it.
      storage.objects.set(objectKey, { etag: "late", size: 4 });
      expect(yield* purgeEnded).toBe(0);
      // The window covers a signed upload URL's whole lifetime (15 minutes).
      yield* TestClock.adjust("6 minutes");
      expect(yield* purgeEnded).toBe(0);
      yield* TestClock.adjust("11 minutes");
      expect(yield* purgeEnded).toBe(1);
      expect(storage.objects.has(objectKey)).toBe(false);
      expect(yield* purgeEnded).toBe(0);
    }),
  );

  it.effect("ends an open delivery that never finished, then purges it", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const hank = yield* addUser("hank");
      const deliveries = yield* Deliveries;
      const created = yield* deliveries.create(hank, newDelivery([newFile("half.bin", 9)]));
      const recent = yield* deliveries.create(hank, newDelivery([newFile("fresh.bin", 9)]));

      yield* TestClock.adjust("6 days");
      expect(yield* purgeEnded).toBe(0);
      expect((yield* deliveries.view(created.id)).status).toBe("open");

      // Past R2's 7-day multipart window nothing can complete, so the sweeper
      // ends it the way a cancel would.
      yield* TestClock.adjust("2 days");
      yield* purgeEnded;
      expect((yield* deliveries.view(created.id)).status).toBe("cancelled");
      expect((yield* deliveries.view(created.id)).transfers.map((t) => t.state)).toEqual([
        "cancelled",
      ]);
      expect((yield* deliveries.view(recent.id)).status).toBe("cancelled");
      expect(storage.purged).toContain(`d/${created.id}/`);
    }),
  );
  it.effect("refuses a delivery past the plan's active space before anything is stored", () =>
    Effect.gen(function* scenario() {
      const iris = yield* addUser("iris");
      const deliveries = yield* Deliveries;
      yield* deliveries.create(iris, newDelivery([newFile("a.bin", 15 * GB)]));
      const refused = yield* Effect.flip(
        deliveries.create(iris, newDelivery([newFile("b.bin", 6 * GB)])),
      );
      expect(refused).toBeInstanceOf(OverPlanLimit);
      expect(refused).toMatchObject({
        limitBytes: 20 * GB,
        plan: "free",
        requestedBytes: 6 * GB,
        usedBytes: 15 * GB,
      });
      expect(yield* deliveries.list(iris)).toHaveLength(1);
      // Exactly the remaining space still fits.
      yield* deliveries.create(iris, newDelivery([newFile("c.bin", 5 * GB)]));
    }),
  );

  it.effect(
    "counts open and unexpired ready deliveries, and frees cancelled and expired ones",
    () =>
      Effect.gen(function* scenario() {
        yield* TestClock.setTime(Date.now());
        const jack = yield* addUser("jack");
        const deliveries = yield* Deliveries;
        const { db } = yield* Database;
        const open = yield* deliveries.create(jack, newDelivery([newFile("o.bin", 4 * GB)]));
        const ready = yield* deliveries.create(jack, newDelivery([newFile("r.bin", 3 * GB)]));
        const doomed = yield* deliveries.create(jack, newDelivery([newFile("d.bin", 2 * GB)]));
        yield* db
          .update(schema.delivery)
          .set({ expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000), status: "ready" })
          .where(eq(schema.delivery.id, ready.id));
        expect(yield* deliveries.activeBytes(jack)).toBe(9 * GB);

        yield* deliveries.cancel(jack, doomed.id);
        expect(yield* deliveries.activeBytes(jack)).toBe(7 * GB);

        yield* TestClock.adjust("4 days");
        expect(yield* deliveries.activeBytes(jack)).toBe(4 * GB);
        expect((yield* deliveries.view(open.id)).status).toBe("open");
        // Another sender's deliveries never count.
        const kate = yield* addUser("kate");
        expect(yield* deliveries.activeBytes(kate)).toBe(0);
      }),
  );

  it.effect("holds link lifetime to the plan, and a subscription raises both limits", () =>
    Effect.gen(function* scenario() {
      const lena = yield* addUser("lena");
      const deliveries = yield* Deliveries;
      const tooLong = yield* Effect.flip(
        deliveries.create(lena, newDelivery([newFile("w.bin", 25 * GB)], "Week", 7)),
      );
      expect(tooLong).toBeInstanceOf(RetentionNotInPlan);
      expect(tooLong).toMatchObject({ maxRetentionDays: 3, plan: "free", requestedDays: 7 });

      yield* subscribe(lena, "starter");
      const created = yield* deliveries.create(
        lena,
        newDelivery([newFile("w2.bin", 25 * GB)], "Week", 7),
      );
      expect(created.retentionDays).toBe(7);
      const tooLongForStarter = yield* Effect.flip(
        deliveries.create(lena, newDelivery([newFile("f.bin", 1)], "Fortnight", 14)),
      );
      expect(tooLongForStarter).toBeInstanceOf(RetentionNotInPlan);
      expect(tooLongForStarter).toMatchObject({ plan: "starter" });
    }),
  );

  it.effect("caps new deliveries an hour on Free, with an exact wait, and not on paid plans", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const max = yield* addUser("max");
      const nia = yield* addUser("nia");
      yield* subscribe(nia, "pro");
      const deliveries = yield* Deliveries;
      const send = (sender: UserId) => deliveries.create(sender, newDelivery([newFile("a", 1)]));
      const refusal = send(max).pipe(
        Effect.andThen(Effect.die(new Error("expected the hourly cap"))),
        Effect.catchTag("RateLimited", Effect.succeed),
      );
      yield* Effect.forEach(Arr.range(1, rateLimits.deliveriesPerHour.limit), () =>
        Effect.andThen(send(max), send(nia)),
      );

      const refused = yield* refusal;
      expect(refused.limit).toBe("deliveriesPerHour");
      expect(refused.retryAfterSeconds).toBeGreaterThan(3500);
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(3601);
      yield* send(nia);

      yield* TestClock.adjust(Duration.seconds(refused.retryAfterSeconds - 1));
      yield* refusal;
      yield* TestClock.adjust("1 second");
      yield* send(max);
    }),
  );

  it.effect("caps new deliveries a day on Free, counting the oldest still inside it", () =>
    Effect.gen(function* scenario() {
      const now = Date.now();
      yield* TestClock.setTime(now);
      const olga = yield* addUser("olga");
      const deliveries = yield* Deliveries;
      const { db } = yield* Database;
      const { limit } = rateLimits.deliveriesPerDay;
      // One short of the cap, every 12 minutes back from now: few enough in
      // the last hour for the hourly cap, the oldest 19.8 hours ago.
      yield* Effect.forEach(Arr.range(1, limit - 1), (step) =>
        db.insert(schema.delivery).values({
          createdAt: new Date(now - step * 12 * 60 * 1000),
          id: DeliveryId.make(crypto.randomUUID()),
          retentionDays: 3,
          senderId: olga,
          title: "Earlier",
        }),
      );
      yield* deliveries.create(olga, newDelivery([newFile("last.bin", 1)]));

      const refused = yield* Effect.flip(
        deliveries.create(olga, newDelivery([newFile("over.bin", 1)])),
      );
      expect(refused).toBeInstanceOf(RateLimited);
      expect(refused).toMatchObject({
        limit: "deliveriesPerDay",
        retryAfterSeconds: (24 * 60 - (limit - 1) * 12) * 60,
      });
    }),
  );

  it.effect("concurrent creates at the hourly cap land only up to it", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const pam = yield* addUser("pam");
      const deliveries = yield* Deliveries;
      const { limit } = rateLimits.deliveriesPerHour;
      yield* Effect.forEach(Arr.range(1, limit - 1), () =>
        deliveries.create(pam, newDelivery([newFile("a", 1)])),
      );
      // Every create reads one slot left before any of them inserts.
      const outcomes = yield* Effect.forEach(
        Arr.range(1, 5),
        () =>
          deliveries.create(pam, newDelivery([newFile("a", 1)])).pipe(
            Effect.as("created"),
            Effect.catchTag("RateLimited", (error) => Effect.succeed(error.limit)),
          ),
        { concurrency: "unbounded" },
      );
      expect(outcomes.toSorted()).toEqual([
        "created",
        "deliveriesPerHour",
        "deliveriesPerHour",
        "deliveriesPerHour",
        "deliveriesPerHour",
      ]);
      expect(yield* deliveries.list(pam)).toHaveLength(limit);
    }),
  );

  it.effect("concurrent creates never pass the plan's active space", () =>
    Effect.gen(function* scenario() {
      const quinn = yield* addUser("quinn");
      yield* subscribe(quinn, "pro");
      const deliveries = yield* Deliveries;
      const outcomes = yield* Effect.forEach(
        Arr.range(1, 3),
        () =>
          deliveries.create(quinn, newDelivery([newFile("half.bin", 400 * GB)])).pipe(
            Effect.as("created"),
            Effect.catchTag("OverPlanLimit", (error) => Effect.succeed(error._tag)),
          ),
        { concurrency: "unbounded" },
      );
      expect(outcomes.toSorted()).toEqual(["OverPlanLimit", "created", "created"]);
      expect(yield* deliveries.activeBytes(quinn)).toBe(800 * GB);
    }),
  );

  it.effect("accepts only a Polar delivery that is signed, fresh and intact", () =>
    Effect.gen(function* scenario() {
      // Polar's SDK reads the wall clock, which TestClock does not move.
      const secret = webhookSecret("test webhook key");
      const body = '{"type":"subscription.updated"}';
      const timestamp = Math.floor(Date.now() / 1000);
      const good = yield* signed("test webhook key", "evt_1", timestamp, body);
      const headers = {
        "webhook-id": "evt_1",
        "webhook-signature": good,
        "webhook-timestamp": String(timestamp),
      };
      const check = (overrides: Partial<typeof headers>, payload = body, key = secret) =>
        Effect.flip(verifyWebhook(key, { ...headers, ...overrides }, payload));

      yield* verifyWebhook(secret, headers, body);
      // A rotating secret sends several signatures; one match is enough.
      yield* verifyWebhook(secret, { ...headers, "webhook-signature": `v1,AAAA ${good}` }, body);

      expect(yield* check({}, '{"type":"subscription.canceled"}')).toMatchObject({
        reason: "signature",
      });
      expect(yield* check({}, body, webhookSecret("another key"))).toMatchObject({
        reason: "signature",
      });
      expect(yield* check({ "webhook-id": "evt_2" })).toMatchObject({ reason: "signature" });
      expect(yield* check({ "webhook-signature": "v2,abc" })).toMatchObject({
        reason: "signature",
      });
      expect(yield* check({ "webhook-signature": undefined })).toMatchObject({ reason: "headers" });
      expect(yield* check({ "webhook-timestamp": "soon" })).toMatchObject({ reason: "timestamp" });

      // A delivery signed correctly but past the five-minute window.
      const old = timestamp - 6 * 60;
      expect(
        yield* check({
          "webhook-signature": yield* signed("test webhook key", "evt_1", old, body),
          "webhook-timestamp": String(old),
        }),
      ).toMatchObject({ reason: "timestamp" });
    }),
  );
});

const DAY = 24 * 60 * 60 * 1000;

const addCode = (code: typeof schema.accessCode.$inferInsert) =>
  Effect.flatMap(Effect.service(Database), ({ db }) =>
    db.insert(schema.accessCode).values(code),
  ).pipe(Effect.orDie);

const usesOf = (code: string) =>
  Effect.flatMap(Effect.service(Database), ({ db }) =>
    db.query.accessCode.findFirst({ columns: { uses: true }, where: { code } }),
  ).pipe(Effect.orDie);

layer(domainLayer(storage.layer))("Access codes", (it) => {
  it.effect("a code gives its plan once per user, and every limit follows it", () =>
    Effect.gen(function* scenario() {
      const now = Date.now();
      yield* TestClock.setTime(now);
      const ada = yield* addUser("ada");
      yield* addCode({ code: "BETA-PRO", days: 90, maxUses: 30, plan: "pro" });
      const plans = yield* Plans;
      const deliveries = yield* Deliveries;

      // Typed in any case, with stray spaces.
      const grant = yield* plans.redeem(ada, "  beta-pro ");
      expect(grant).toEqual({ endsAt: new Date(now + 90 * DAY), plan: "pro" });
      expect(yield* plans.current(ada)).toEqual({ grantEndsAt: grant.endsAt, plan: "pro" });
      // Pro's retention and space, with no subscription anywhere.
      const created = yield* deliveries.create(
        ada,
        newDelivery([newFile("big.bin", 500 * GB)], "Fortnight", 14),
      );
      expect(created.retentionDays).toBe(14);

      const accessCodeRefused = yield* Effect.flip(plans.redeem(ada, "BETA-PRO"));
      expect(accessCodeRefused).toBeInstanceOf(AccessCodeRefused);
      expect(accessCodeRefused).toMatchObject({ reason: "alreadyRedeemed" });
      expect(yield* usesOf("BETA-PRO")).toEqual({ uses: 1 });

      // The grant ends on its day and the plan falls back to Free.
      yield* TestClock.adjust(Duration.days(90));
      expect(yield* plans.current(ada)).toEqual({ grantEndsAt: null, plan: "free" });
    }),
  );

  it.effect("refuses an unknown, expired or used up code without using it", () =>
    Effect.gen(function* scenario() {
      const now = Date.now();
      yield* TestClock.setTime(now);
      const bo = yield* addUser("bo");
      const cy = yield* addUser("cy");
      yield* addCode({
        code: "OLD",
        days: 30,
        expiresAt: new Date(now),
        maxUses: 5,
        plan: "pro",
      });
      yield* addCode({ code: "ONE", days: 30, maxUses: 1, plan: "starter" });
      const plans = yield* Plans;
      const reason = (userId: UserId, code: string) =>
        Effect.map(Effect.flip(plans.redeem(userId, code)), (error) =>
          Predicate.isTagged(error, "AccessCodeRefused") ? error.reason : error._tag,
        );

      expect(yield* reason(bo, "NOPE")).toBe("unknown");
      expect(yield* reason(bo, "OLD")).toBe("expired");
      yield* plans.redeem(bo, "ONE");
      expect(yield* reason(cy, "ONE")).toBe("usedUp");
      expect(yield* usesOf("OLD")).toEqual({ uses: 0 });
      expect(yield* usesOf("ONE")).toEqual({ uses: 1 });
      expect(yield* plans.current(cy)).toEqual({ grantEndsAt: null, plan: "free" });
    }),
  );

  it.effect("concurrent redemptions never pass the code's uses", () =>
    Effect.gen(function* scenario() {
      const users = yield* Effect.forEach(["d1", "d2", "d3", "d4", "d5", "d6"], (id) =>
        addUser(id),
      );
      yield* addCode({ code: "RUSH", days: 7, maxUses: 2, plan: "studio" });
      const plans = yield* Plans;
      // Every attempt reads the code with uses to spare before any batch lands.
      const outcomes = yield* Effect.forEach(
        users,
        (id) =>
          plans.redeem(id, "RUSH").pipe(
            Effect.as("granted"),
            Effect.catchTag("AccessCodeRefused", (error) => Effect.succeed(error.reason)),
          ),
        { concurrency: "unbounded" },
      );
      expect(outcomes.toSorted()).toEqual([
        "granted",
        "granted",
        "usedUp",
        "usedUp",
        "usedUp",
        "usedUp",
      ]);
      expect(yield* usesOf("RUSH")).toEqual({ uses: 2 });
    }),
  );

  it.effect("the higher of a subscription and a grant sets the plan", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const eve = yield* addUser("eve");
      const fay = yield* addUser("fay");
      yield* subscribe(eve, "studio");
      yield* subscribe(fay, "starter");
      yield* addCode({ code: "PRO-30", days: 30, maxUses: 10, plan: "pro" });
      const plans = yield* Plans;
      yield* plans.redeem(eve, "PRO-30");
      yield* plans.redeem(fay, "PRO-30");
      expect(yield* plans.current(eve)).toEqual({ grantEndsAt: null, plan: "studio" });
      expect(yield* plans.current(fay)).toMatchObject({ plan: "pro" });
      yield* TestClock.adjust(Duration.days(30));
      expect(yield* plans.current(fay)).toEqual({ grantEndsAt: null, plan: "starter" });
    }),
  );

  it.effect("caps code attempts per user, so codes can't be guessed", () =>
    Effect.gen(function* scenario() {
      const gus = yield* addUser("gus");
      const plans = yield* Plans;
      // All at once: exactly the limit is counted, the rest refused.
      const tries = yield* Effect.forEach(
        Arr.range(1, rateLimits.codeRedemptions.limit + 2),
        (n) => Effect.map(Effect.flip(plans.redeem(gus, `GUESS-${n}`)), (error) => error._tag),
        { concurrency: "unbounded" },
      );
      expect(tries.toSorted()).toEqual([
        ...Arr.makeBy(rateLimits.codeRedemptions.limit, () => "AccessCodeRefused"),
        "RateLimited",
        "RateLimited",
      ]);
    }),
  );

  it.effect("a code revoked while a redemption is in flight grants nothing", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const hal = yield* addUser("hal");
      yield* addCode({ code: "LATE", days: 30, maxUses: 10, plan: "pro" });
      // The operator's revoke lands after the redemption read the code and
      // before its batch runs.
      const revokingFirst = Layer.effect(
        Database,
        Effect.map(Effect.service(Database), (database) =>
          Database.of({
            ...database,
            batch: (queries) =>
              revokeAccessCode("LATE").pipe(
                Effect.orDie,
                Effect.provideService(Database, database),
                Effect.andThen(database.batch(queries)),
              ),
          }),
        ),
      );
      const refused = yield* Effect.flip(
        Effect.flatMap(Effect.service(Plans), (plans) => plans.redeem(hal, "LATE")).pipe(
          // Fresh, or the suite's memoized Plans over the plain database answers.
          Effect.provide(Layer.fresh(Plans.layer).pipe(Layer.provide(revokingFirst))),
        ),
      );
      expect(refused).toBeInstanceOf(AccessCodeRefused);
      expect(refused).toMatchObject({ reason: "expired" });
      expect(yield* usesOf("LATE")).toEqual({ uses: 0 });
      expect(yield* (yield* Plans).current(hal)).toEqual({ grantEndsAt: null, plan: "free" });
    }),
  );

  it.effect("operators create, list and revoke codes", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const ivy = yield* addUser("ivy");
      const input = yield* Schema.decodeUnknownEffect(NewAccessCode)({
        code: " beta-studio ",
        days: 60,
        lastDay: "2099-12-31",
        maxUses: 3,
        plan: "studio",
      });
      const created = yield* createAccessCode(input);
      expect(created).toMatchObject({
        code: "BETA-STUDIO",
        days: 60,
        expiresAt: new Date("2100-01-01T00:00:00Z"),
        maxUses: 3,
        uses: 0,
      });
      expect(yield* Effect.flip(createAccessCode(input))).toBeInstanceOf(AccessCodeExists);
      yield* (yield* Plans).redeem(ivy, "beta-studio");
      expect(yield* listAccessCodes()).toContainEqual(
        expect.objectContaining({ code: "BETA-STUDIO", uses: 1 }),
      );

      yield* revokeAccessCode("beta-studio");
      const jo = yield* addUser("jo");
      expect(yield* Effect.flip((yield* Plans).redeem(jo, "BETA-STUDIO"))).toMatchObject({
        reason: "expired",
      });
      expect(yield* Effect.flip(revokeAccessCode("BETA-STUDIO"))).toBeInstanceOf(AccessCodeNotLive);
      expect(yield* Effect.flip(revokeAccessCode("NOPE"))).toBeInstanceOf(AccessCodeNotLive);
      // Grants already made keep their end.
      expect(yield* (yield* Plans).current(ivy)).toMatchObject({ plan: "studio" });
    }),
  );

  it.effect("refuses a code with a day that doesn't exist or a grant past ten years", () =>
    Effect.gen(function* scenario() {
      const valid = { code: "BETA-PRO", days: 90, maxUses: 30, plan: "pro" };
      const decode = (input: Partial<typeof NewAccessCode.Encoded>) =>
        Schema.decodeUnknownEffect(NewAccessCode)({ ...valid, ...input }).pipe(
          Effect.match({ onFailure: () => "refused", onSuccess: () => "accepted" }),
        );
      expect(yield* decode({})).toBe("accepted");
      expect(yield* decode({ lastDay: "2028-02-29" })).toBe("accepted");
      expect(yield* decode({ lastDay: "2026-02-30" })).toBe("refused");
      expect(yield* decode({ lastDay: "2026-13-01" })).toBe("refused");
      expect(yield* decode({ lastDay: "2026-12-31T00:00:00Z" })).toBe("refused");
      expect(yield* decode({ days: 100_000_000_000 })).toBe("refused");
      expect(yield* decode({ days: 0 })).toBe("refused");
      expect(yield* decode({ days: 1.5 })).toBe("refused");
      expect(yield* decode({ maxUses: 0 })).toBe("refused");
      expect(yield* decode({ code: "no spaces" })).toBe("refused");
    }),
  );
});

layer(domainLayer(storage.layer))("Accounts", (it) => {
  it.effect("concurrent sign-ups from one IP never pass the new-accounts cap", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const { limit } = rateLimits.newAccounts;
      // Every attempt counts the IP's sign-ups before any of them inserts.
      const outcomes = yield* Effect.forEach(
        Arr.range(1, limit + 3),
        () =>
          admitSignup("203.0.113.7").pipe(
            Effect.as("admitted"),
            Effect.catchTag("RateLimited", (error) => Effect.succeed(error.limit)),
          ),
        { concurrency: "unbounded" },
      );
      expect(outcomes.filter((outcome) => outcome === "admitted")).toHaveLength(limit);
      expect(outcomes.filter((outcome) => outcome === "newAccounts")).toHaveLength(3);
      // Another IP has its own count.
      yield* admitSignup("203.0.113.8");

      const refused = yield* Effect.flip(admitSignup("203.0.113.7"));
      expect(refused.retryAfterSeconds).toBeGreaterThan(rateLimits.newAccounts.windowSeconds - 60);
      yield* TestClock.adjust(Duration.seconds(refused.retryAfterSeconds));
      yield* admitSignup("203.0.113.7");

      // The sweep drops rows the window no longer counts and keeps the rest.
      yield* TestClock.adjust(Duration.seconds(rateLimits.newAccounts.windowSeconds));
      expect(yield* pruneSignups).toBe(limit + 1);
      expect(yield* pruneSignups).toBe(0);
    }),
  );
});

// Polar, faked at fetch: the subscriptions it lists for the customer.
let polarSubscriptions: readonly {
  readonly cancel_at_period_end?: boolean;
  readonly current_period_end: string;
  readonly product_id: string;
  readonly status: string;
}[] = [];
const polarCalls: string[] = [];

const billingLayer = Billing.layer({
  appUrl: "https://app.test",
  polar: Option.some({
    access: { apiBaseUrl: "https://sandbox-api.polar.sh", apiKey: Redacted.make("token") },
    products: Effect.succeed({ pro: "prod_pro", starter: "prod_starter", studio: "prod_studio" }),
    reconcileOnRead: false,
    webhookSecret: Effect.succeed(webhookSecret("billing webhook key")),
  }),
}).pipe(Layer.provideMerge(domainLayer(storage.layer)));

const polarPage = () =>
  Response.json({
    items: polarSubscriptions.map((subscription) => ({
      ...subscription,
      customer_id: "cus_1",
      id: "sub_1",
    })),
    pagination: { max_page: 1, total_count: polarSubscriptions.length },
  });

const asPolar = (subscriptions: typeof polarSubscriptions) => {
  polarSubscriptions = subscriptions;
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    await request.arrayBuffer();
    polarCalls.push(request.url);
    return polarPage();
  });
};
const reconcileAs = (userId: UserId) =>
  Effect.gen(function* reconcileUser() {
    const billing = yield* Billing;
    const body = JSON.stringify({
      data: { customer: { external_id: userId } },
      type: "subscription.updated",
    });
    // Polar's SDK reads the wall clock, which TestClock does not move.
    const timestamp = Math.floor(Date.now() / 1000);
    const header = yield* signed("billing webhook key", "evt", timestamp, body);
    yield* billing.webhook(
      {
        "webhook-id": "evt",
        "webhook-signature": header,
        "webhook-timestamp": String(timestamp),
      },
      body,
    );
    return yield* billing.summary(userId);
  });
const later = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

layer(billingLayer)("Billing reconcile", (it) => {
  it.effect("keeps a paid plan while payment is past due and until a cancelled period ends", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const mona = yield* addUser("mona");
      asPolar([{ current_period_end: later(2), product_id: "prod_pro", status: "past_due" }]);
      expect(yield* reconcileAs(mona)).toMatchObject({ plan: "pro", status: "past_due" });

      asPolar([{ current_period_end: later(2), product_id: "prod_pro", status: "canceled" }]);
      expect(yield* reconcileAs(mona)).toMatchObject({ plan: "pro", status: "canceled" });

      asPolar([{ current_period_end: later(-1), product_id: "prod_pro", status: "canceled" }]);
      expect(yield* reconcileAs(mona)).toMatchObject({ plan: "free", status: "none" });

      asPolar([{ current_period_end: later(9), product_id: "prod_pro", status: "unpaid" }]);
      expect(yield* reconcileAs(mona)).toMatchObject({ plan: "free", status: "none" });

      // The highest granting plan wins when a customer holds two.
      asPolar([
        { current_period_end: later(9), product_id: "prod_starter", status: "active" },
        { current_period_end: later(9), product_id: "prod_studio", status: "trialing" },
      ]);
      expect(yield* reconcileAs(mona)).toMatchObject({ plan: "studio", status: "trialing" });
    }),
  );

  it.effect("the sweep reconciles rows past their period end, a few at a time", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const nina = yield* addUser("nina");
      const omar = yield* addUser("omar");
      const comp = yield* addUser("comp");
      const billing = yield* Billing;
      const { db } = yield* Database;
      const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
      const row = {
        currentPeriodEnd: hourAgo,
        plan: "pro",
        status: "active",
        updatedAt: hourAgo,
      } as const;
      yield* db.insert(schema.subscription).values([
        { ...row, userId: nina },
        // Still inside its period: left alone.
        { ...row, currentPeriodEnd: new Date(Date.now() + 86_400_000), userId: omar },
        // A grant has no period and Polar never owns it.
        { plan: "studio", status: "comp", userId: comp },
      ]);
      // Polar says the subscription ended, which a lost webhook never told us.
      asPolar([]);
      polarCalls.length = 0;
      expect(yield* billing.reconcileStale).toBe(1);
      expect(polarCalls).toHaveLength(1);
      expect(yield* billing.summary(nina)).toMatchObject({ plan: "free", status: "none" });
      expect(yield* billing.summary(omar)).toMatchObject({ plan: "pro" });
      expect(yield* billing.summary(comp)).toMatchObject({ plan: "studio", status: "comp" });
      expect(yield* billing.reconcileStale).toBe(0);
      // A webhook for a comp user cannot take the grant away.
      expect(yield* reconcileAs(comp)).toMatchObject({ plan: "studio", status: "comp" });
    }),
  );
});

const closedBilling = Billing.layer({ appUrl: "https://app.test", polar: Option.none() }).pipe(
  Layer.provideMerge(domainLayer(storage.layer)),
);

layer(closedBilling)("Billing before paid plans open", (it) => {
  it.effect("refuses checkout, the portal and webhooks without calling Polar", () =>
    Effect.gen(function* scenario() {
      const piaId = yield* addUser("pia");
      const billing = yield* Billing;
      const pia = { email: "pia@test", id: piaId, image: null, name: "Pia" };
      asPolar([]);
      polarCalls.length = 0;
      expect(yield* Effect.flip(billing.checkout(pia, "pro"))).toMatchObject({
        reason: "notOpen",
      });
      expect(yield* Effect.flip(billing.portal(piaId))).toMatchObject({ reason: "notOpen" });
      expect(yield* Effect.flip(billing.webhook({}, "{}"))).toMatchObject({
        reason: "disabled",
      });
      expect(yield* billing.summary(piaId)).toMatchObject({ plan: "free", status: "none" });

      // A code still works, and the summary says until when.
      yield* addCode({ code: "BETA-STUDIO", days: 14, maxUses: 1, plan: "studio" });
      const grant = yield* (yield* Plans).redeem(piaId, "beta-studio");
      expect(yield* billing.summary(piaId)).toMatchObject({
        grantEndsAt: grant.endsAt,
        limitBytes: 3000 * GB,
        maxRetentionDays: 14,
        plan: "studio",
        status: "none",
      });
      expect(polarCalls).toEqual([]);
    }),
  );
});

// Email as a list of what went out. Addresses in `bouncing` fail the way the
// send binding fails for a suppressed recipient, and `holding` ones are kept
// back the way a staging allowlist keeps them.
const sent: { readonly to: string; readonly subject: string }[] = [];
const mailed: Parameters<Mail["Service"]["send"]>[0][] = [];
const bouncing = new Set<string>();
const holding = new Set<string>();
const memoryMail = Layer.succeed(
  Mail,
  Mail.of({
    send: (message) => {
      if (bouncing.has(message.to)) {
        return Effect.fail(new MailError({ code: "E_RECIPIENT_SUPPRESSED" }));
      }
      if (holding.has(message.to)) {
        return Effect.succeed("held" as const);
      }
      return Effect.sync(() => {
        sent.push({ subject: message.subject, to: message.to });
        mailed.push(message);
        return "sent" as const;
      });
    },
  }),
);
// Background work waits here until a test runs it, as waitUntil runs it after the response.
const background: Effect.Effect<void>[] = [];
const emailsLayer = Layer.mergeAll(
  Connections.layer.pipe(
    Layer.provideMerge(
      Emails.layer({
        appUrl: "https://app.test",
        background: (effect) =>
          Effect.sync(() => {
            background.push(effect);
          }),
      }),
    ),
  ),
  Interest.layer({ appUrl: "https://app.test" }),
).pipe(Layer.provideMerge(memoryMail), Layer.provideMerge(domainLayer(storage.layer)));

const interestRows = Effect.flatMap(Effect.service(Database), ({ db }) =>
  db.query.planInterest.findMany({ orderBy: { id: "asc" } }),
).pipe(Effect.orDie);

layer(emailsLayer)("Emails", (it) => {
  it.effect("keeps one row per address and plan, and confirms only a signed-in first ask", () =>
    Effect.gen(function* scenario() {
      const kai = yield* addUser("kai");
      const interest = yield* Interest;
      sent.length = 0;
      expect(
        yield* interest.join({ email: "Ana@Example.com", plan: "pro", userId: null }, "1.1.1.1"),
      ).toEqual({ email: "ana@example.com" });
      yield* interest.join({ email: "ana@example.com", plan: "pro", userId: null }, "1.1.1.1");
      yield* interest.join({ email: "ana@example.com", plan: "studio", userId: null }, "1.1.1.1");
      yield* interest.join({ email: "kai@test", plan: "pro", userId: kai }, "1.1.1.2");
      yield* interest.join({ email: "kai@test", plan: "pro", userId: kai }, "1.1.1.2");
      expect(
        (yield* interestRows).map(({ email, plan, userId }) => ({ email, plan, userId })),
      ).toEqual([
        { email: "ana@example.com", plan: "pro", userId: null },
        { email: "ana@example.com", plan: "studio", userId: null },
        { email: "kai@test", plan: "pro", userId: kai },
      ]);
      expect(sent).toEqual([{ subject: "You're on the list for Pro", to: "kai@test" }]);
    }),
  );

  it.effect("keeps a sign-up whose confirmation bounced", () =>
    Effect.gen(function* scenario() {
      bouncing.add("gone@example.com");
      const interest = yield* Interest;
      expect(
        yield* interest.join(
          { email: "gone@example.com", plan: "starter", userId: UserId.make("kai") },
          "2.2.2.2",
        ),
      ).toEqual({ email: "gone@example.com" });
      expect((yield* interestRows).filter((row) => row.email === "gone@example.com")).toHaveLength(
        1,
      );
    }),
  );

  it.effect("holds interest sign-ups to the per-IP rate, and other IPs not at all", () =>
    Effect.gen(function* scenario() {
      const interest = yield* Interest;
      const { limit, windowSeconds } = rateLimits.interestSignups;
      yield* Effect.forEach(Arr.range(1, limit), (n) =>
        interest.join({ email: `n${n}@example.com`, plan: "pro", userId: null }, "3.3.3.3"),
      );
      const rateLimited = yield* Effect.flip(
        interest.join({ email: "late@example.com", plan: "pro", userId: null }, "3.3.3.3"),
      );
      expect(rateLimited).toBeInstanceOf(RateLimited);
      expect(rateLimited).toMatchObject({
        limit: "interestSignups",
        retryAfterSeconds: windowSeconds,
      });
      expect(
        yield* interest.join({ email: "late@example.com", plan: "pro", userId: null }, "4.4.4.4"),
      ).toEqual({ email: "late@example.com" });
    }),
  );

  it.effect("a failed welcome send never fails the sign-up that triggered it", () =>
    Effect.gen(function* scenario() {
      sent.length = 0;
      bouncing.add("bounce@example.com");
      yield* sendWelcome("bounce@example.com", "https://app.test");
      yield* sendWelcome("new@example.com", "https://app.test");
      expect(sent).toEqual([{ subject: "Your Tranzfer account is ready", to: "new@example.com" }]);
    }),
  );

  it.effect("sends the opening email once to queued rows, and unqueues a failed send", () =>
    Effect.gen(function* scenario() {
      const interest = yield* Interest;
      yield* interest.join({ email: "o1@example.com", plan: "studio", userId: null }, "5.5.5.5");
      yield* interest.join({ email: "o2@example.com", plan: "studio", userId: null }, "5.5.5.5");
      bouncing.add("o2@example.com");
      // Nothing is queued yet, so nothing goes out, and a dry run only counts.
      expect(yield* interest.sendOpenings).toBe(0);
      expect(yield* queueOpenings("studio", { dryRun: true })).toEqual({ queued: 0, waiting: 3 });
      expect(yield* interest.sendOpenings).toBe(0);
      expect(yield* queueOpenings("studio", { dryRun: false })).toEqual({ queued: 3, waiting: 3 });
      sent.length = 0;
      const studioRows = Effect.map(interestRows, (rows) =>
        rows
          .filter((row) => row.plan === "studio")
          .map(({ email, notifiedAt, notifyQueuedAt }) => ({
            email,
            notified: notifiedAt !== null,
            queued: notifyQueuedAt !== null,
          })),
      );
      expect(yield* interest.sendOpenings).toBe(3);
      expect(sent).toEqual([
        { subject: "Studio is open", to: "ana@example.com" },
        { subject: "Studio is open", to: "o1@example.com" },
      ]);
      expect(yield* studioRows).toEqual([
        { email: "ana@example.com", notified: true, queued: true },
        { email: "o1@example.com", notified: true, queued: true },
        { email: "o2@example.com", notified: false, queued: false },
      ]);
      // A second sweep sends nothing; queueing again retries only the failure.
      expect(yield* interest.sendOpenings).toBe(0);
      bouncing.delete("o2@example.com");
      expect(yield* queueOpenings("studio", { dryRun: false })).toEqual({ queued: 1, waiting: 1 });
      expect(yield* interest.sendOpenings).toBe(1);
      expect(sent.at(-1)).toEqual({ subject: "Studio is open", to: "o2@example.com" });
    }),
  );

  const runBackground = Effect.suspend(() => Effect.all(background.splice(0)));

  it.effect("emails each distinct address in the background and reports how each one ended", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2026-10-09T09:00:00Z"));
      const ema = yield* addUser("ema", "Ema <b>Ross");
      const emails = yield* Emails;
      const deliveries = yield* Deliveries;
      const created = yield* readyDelivery(ema, [1_500_000, 2_000_000], 'Cut <3 "final"');
      const ready = yield* deliveries.update(ema, created.id, {
        note: "Hello & bye\nSecond line <b>bold</b>",
        title: created.title,
      });
      bouncing.add("gone@example.com");
      holding.add("held@example.com");
      mailed.length = 0;

      const queued = yield* emails.sendDelivery(
        { email: "ema@test", id: ema, image: null, name: "Ema <b>Ross" },
        {
          deliveryId: ready.id,
          recipients: ["A@Example.com", "gone@example.com", "held@example.com", "a@example.com"],
        },
      );
      // Off the request path: the answer comes back before anything is sent.
      expect(queued.map(({ errorCode, status }) => ({ errorCode, status }))).toEqual([
        { errorCode: null, status: "queued" },
        { errorCode: null, status: "queued" },
        { errorCode: null, status: "queued" },
      ]);
      expect(mailed).toEqual([]);

      yield* runBackground;
      const settled = yield* emails.deliveryEmails(ema, ready.id);
      expect(
        settled.toReversed().map(({ errorCode, id, status }) => ({ errorCode, id, status })),
      ).toEqual([
        { errorCode: null, id: queued[0]?.id, status: "sent" },
        { errorCode: "E_RECIPIENT_SUPPRESSED", id: queued[1]?.id, status: "failed" },
        { errorCode: "held", id: queued[2]?.id, status: "failed" },
      ]);

      expect(mailed).toHaveLength(1);
      const { html, ...envelope } = first(mailed);
      const url = `https://app.test${ready.link}`;
      expect(envelope).toEqual({
        replyTo: "ema@test",
        subject: 'Ema <b>Ross sent you Cut <3 "final"',
        text: [
          "Hi,",
          'Ema <b>Ross sent you Cut <3 "final" on Tranzfer.',
          "Ema <b>Ross wrote:\nHello & bye\nSecond line <b>bold</b>",
          "2 files, 3.5 MB. The link works until 12 October 2026 at 09:00 UTC.",
          `Download: ${url}`,
          "You don't need an account. Reply to this email to write to Ema <b>Ross.",
          "Tranzfer",
        ].join("\n\n"),
        to: "a@example.com",
      });
      // Names, titles and notes are text in the HTML, and the download link is its only link.
      expect(html).toContain(
        "Ema &lt;b&gt;Ross wrote:<br>Hello &amp; bye<br>Second line &lt;b&gt;bold&lt;/b&gt;",
      );
      expect(html).toContain("Cut &lt;3 &quot;final&quot;");
      expect(html).not.toContain("<b>");
      expect(html.match(/<a /gu)).toHaveLength(1);
      expect(html).toContain(`<a href="${url}"`);
      expect(html).not.toContain("<img");
    }),
  );

  it.effect("emails only the owner's ready, unexpired deliveries", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2026-10-09T09:00:00Z"));
      const own = yield* addUser("own");
      const other = yield* addUser("other");
      const emails = yield* Emails;
      const deliveries = yield* Deliveries;
      const to = { recipients: ["a@example.com"] };
      const owner = { email: "own@test", id: own, image: null, name: "Own" };

      const ready = yield* readyDelivery(own, [3]);
      expect(
        yield* Effect.flip(
          emails.sendDelivery({ ...owner, id: other }, { ...to, deliveryId: ready.id }),
        ),
      ).toBeInstanceOf(DeliveryNotFound);
      expect(yield* emails.deliveryEmails(other, ready.id)).toEqual([]);

      const open = yield* deliveries.create(own, newDelivery([newFile("x", 1)], "Still going"));
      expect(
        yield* Effect.flip(emails.sendDelivery(owner, { ...to, deliveryId: open.id })),
      ).toBeInstanceOf(DeliveryNotShareable);

      const cancelled = yield* readyDelivery(own, [3], "Cancelled");
      yield* deliveries.cancel(own, cancelled.id);
      expect(
        yield* Effect.flip(emails.sendDelivery(owner, { ...to, deliveryId: cancelled.id })),
      ).toBeInstanceOf(DeliveryNotShareable);

      yield* TestClock.adjust("4 days");
      expect(
        yield* Effect.flip(emails.sendDelivery(owner, { ...to, deliveryId: ready.id })),
      ).toBeInstanceOf(DeliveryNotShareable);
      expect(background).toEqual([]);
    }),
  );

  it.effect("holds a sender to the request rate and the daily caps, then reopens", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2028-03-01T09:00:00Z"));
      const cap = yield* addUser("cap");
      const emails = yield* Emails;
      const ready = yield* readyDelivery(cap, [3]);
      const sender = { email: "cap@test", id: cap, image: null, name: "Cap" };
      const many = (prefix: string, count: number) => ({
        deliveryId: ready.id,
        recipients: Arr.range(1, count).map((n) => `${prefix}${n}@example.com`),
      });

      // 50 a day for one sender: five sends of ten.
      for (const round of Arr.range(1, 5)) {
        yield* emails.sendDelivery(sender, many(`r${round}-`, 10));
      }
      const rateLimited2 = yield* Effect.flip(emails.sendDelivery(sender, many("late-", 1)));
      expect(rateLimited2).toBeInstanceOf(RateLimited);
      expect(rateLimited2).toMatchObject({
        limit: "emailsPerDay",
        retryAfterSeconds: rateLimits.emailsPerDay.windowSeconds,
      });
      // Nothing was queued by the refused send.
      expect(yield* emails.deliveryEmails(cap, ready.id)).toHaveLength(50);
      yield* TestClock.adjust("1 day");
      expect(yield* emails.sendDelivery(sender, many("again-", 1))).toHaveLength(1);

      // Each sender gets a request budget of their own.
      for (const _ of Arr.range(1, rateLimits.emailRequests.limit - 7)) {
        yield* emails.sendDelivery(sender, many("x-", 1));
      }
      const rateLimited3 = yield* Effect.flip(emails.sendDelivery(sender, many("y-", 1)));
      expect(rateLimited3).toBeInstanceOf(RateLimited);
      expect(rateLimited3).toMatchObject({
        limit: "emailRequests",
        retryAfterSeconds: rateLimits.emailRequests.windowSeconds,
      });
      background.length = 0;
    }),
  );

  it.effect("keeps every sender together under the account's daily quota", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2031-03-01T09:00:00Z"));
      const wide = yield* addUser("wide");
      const bulkId = yield* addUser("bulk");
      const { db } = yield* Database;
      const emails = yield* Emails;
      const ready = yield* readyDelivery(wide, [3]);
      const bulk = yield* readyDelivery(bulkId, [3]);
      const { emailsAccountPerDay } = rateLimits;
      // Everyone else's sends so far today, short of the cap by five.
      yield* db
        .run(
          sql`insert into delivery_email (delivery_id, status, created_at) select ${bulk.id}, 'sent', ${Date.parse("2031-03-01T09:00:00Z")} from json_each(${JSON.stringify(Arr.range(1, emailsAccountPerDay.limit - 5))})`,
        )
        .pipe(Effect.orDie);
      const sender = { email: "wide@test", id: wide, image: null, name: "Wide" };
      const many = (count: number) => ({
        deliveryId: ready.id,
        recipients: Arr.range(1, count).map((n) => `w${n}@example.com`),
      });
      const rateLimited4 = yield* Effect.flip(emails.sendDelivery(sender, many(6)));
      expect(rateLimited4).toBeInstanceOf(RateLimited);
      expect(rateLimited4).toMatchObject({ limit: "emailsAccountPerDay" });
      expect(yield* emails.sendDelivery(sender, many(5))).toHaveLength(5);
      background.length = 0;
    }),
  );

  it.effect("marks a send that never finished as failed once it is clearly lost", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2032-03-01T09:00:00Z"));
      const lost = yield* addUser("lost");
      const emails = yield* Emails;
      const ready = yield* readyDelivery(lost, [3]);
      // Earlier tests left their sends queued; settle those first.
      yield* emails.failLost;
      yield* emails.sendDelivery(
        { email: "lost@test", id: lost, image: null, name: "Lost" },
        { deliveryId: ready.id, recipients: ["a@example.com"] },
      );
      background.length = 0;
      yield* TestClock.adjust("9 minutes");
      expect(yield* emails.failLost).toBe(0);
      yield* TestClock.adjust("2 minutes");
      expect(yield* emails.failLost).toBe(1);
      expect(
        (yield* emails.deliveryEmails(lost, ready.id)).map(({ errorCode, status }) => ({
          errorCode,
          status,
        })),
      ).toEqual([{ errorCode: "lost", status: "failed" }]);
    }),
  );
});

layer(emailsLayer)("Connections", (it) => {
  const runBackground = Effect.suspend(() => Effect.all(background.splice(0)));

  // What a person's list says, without the ids.
  const seenBy = (userId: UserId) =>
    Connections.use((connections) => connections.list(userId)).pipe(
      Effect.map((list) => list.map(({ email, name, status }) => ({ email, name, status }))),
    );
  const idOf = (userId: UserId, email: string) =>
    Connections.use((connections) => connections.list(userId)).pipe(
      Effect.map((list) => first(list.filter((person) => person.email === email)).id),
    );

  it.effect("an invite shows the inviter only the address, and accepting shows both names", () =>
    Effect.gen(function* scenario() {
      const connections = yield* Connections;
      const ana = yield* addUser("ana", "Ana <b>Lee");
      const ben = yield* addUser("ben", "Ben");
      mailed.length = 0;
      yield* connections.invite(ana, " Ben@TEST ");
      // Asking again, however it is typed, changes nothing and emails no one.
      yield* connections.invite(ana, "ben@test");
      yield* runBackground;
      expect(mailed).toHaveLength(1);
      const { html, ...envelope } = first(mailed);
      expect(envelope).toEqual({
        subject: "Ana <b>Lee wants to connect on Tranzfer",
        text: [
          "Hi,",
          "Ana <b>Lee (ana@test) wants to connect with you on Tranzfer. If you accept, you each see the other's name and email address.",
          "See the invite: https://app.test/deliveries",
          "Sign in as ben@test to accept or block them.",
          "Don't know Ana <b>Lee? Ignore this email. They aren't told, and we won't email you about this invite again.",
          "Tranzfer",
        ].join("\n\n"),
        to: "ben@test",
      });
      expect(html).toContain("Ana &lt;b&gt;Lee");
      expect(html).not.toContain("<b>");
      expect(html.match(/<a /gu)).toHaveLength(1);

      expect(yield* seenBy(ana)).toEqual([{ email: "ben@test", name: null, status: "invited" }]);
      expect(yield* seenBy(ben)).toEqual([
        { email: "ana@test", name: "Ana <b>Lee", status: "incoming" },
      ]);

      // Only the invitee can accept, and a second accept changes nothing.
      const id = yield* idOf(ben, "ana@test");
      expect(yield* Effect.flip(connections.accept(ana, id))).toBeInstanceOf(InviteNotFound);
      yield* Effect.all([connections.accept(ben, id), connections.accept(ben, id)], {
        concurrency: "unbounded",
      });
      yield* connections.accept(ben, id);
      expect(yield* seenBy(ana)).toEqual([{ email: "ben@test", name: "Ben", status: "connected" }]);
      expect(yield* seenBy(ben)).toEqual([
        { email: "ana@test", name: "Ana <b>Lee", status: "connected" },
      ]);

      // Inviting someone already connected keeps the connection.
      yield* connections.invite(ben, "ana@test");
      expect(background).toEqual([]);
      expect(yield* seenBy(ben)).toEqual([
        { email: "ana@test", name: "Ana <b>Lee", status: "connected" },
      ]);
    }),
  );

  it.effect("two people who invite each other at once are connected, on one row", () =>
    Effect.gen(function* scenario() {
      const connections = yield* Connections;
      const cat = yield* addUser("cat", "Cat");
      const dan = yield* addUser("dan", "Dan");
      mailed.length = 0;
      yield* Effect.all(
        [
          connections.invite(cat, "dan@test"),
          connections.invite(dan, "cat@test"),
          connections.invite(cat, "dan@test"),
        ],
        { concurrency: "unbounded" },
      );
      yield* runBackground;
      expect(yield* seenBy(cat)).toEqual([{ email: "dan@test", name: "Dan", status: "connected" }]);
      expect(yield* seenBy(dan)).toEqual([{ email: "cat@test", name: "Cat", status: "connected" }]);
      // Whichever landed first asked; the other one answered.
      expect(mailed).toHaveLength(1);
    }),
  );

  it.effect("the same invite sent twice at once emails once", () =>
    Effect.gen(function* scenario() {
      const connections = yield* Connections;
      const eli = yield* addUser("eli");
      mailed.length = 0;
      yield* Effect.all(
        Arr.range(1, 5).map(() => connections.invite(eli, "once@example.com")),
        { concurrency: "unbounded" },
      );
      yield* runBackground;
      expect(mailed).toHaveLength(1);
      expect(yield* seenBy(eli)).toEqual([
        { email: "once@example.com", name: null, status: "invited" },
      ]);
    }),
  );

  it.effect("refuses an invite to yourself or from an unverified address", () =>
    Effect.gen(function* scenario() {
      const connections = yield* Connections;
      const { db } = yield* Database;
      const fay = yield* addUser("fay");
      expect(yield* Effect.flip(connections.invite(fay, " FAY@test "))).toEqual(
        new InviteRefused({ reason: "self" }),
      );
      yield* db
        .update(schema.user)
        .set({ emailVerified: false })
        .where(eq(schema.user.id, fay))
        .pipe(Effect.orDie);
      expect(yield* Effect.flip(connections.invite(fay, "someone@example.com"))).toEqual(
        new InviteRefused({ reason: "unverified" }),
      );
      expect(yield* seenBy(fay)).toEqual([]);
      expect(background).toEqual([]);
    }),
  );

  it.effect("an invite waits for its address to sign in, verified", () =>
    Effect.gen(function* scenario() {
      const connections = yield* Connections;
      const { db } = yield* Database;
      const gus = yield* addUser("gus", "Gus");
      yield* connections.invite(gus, "Hal@test");
      const invited = [{ email: "hal@test", name: null, status: "invited" }];
      expect(yield* seenBy(gus)).toEqual(invited);

      const hal = yield* addUser("hal", "Hal");
      yield* db
        .update(schema.user)
        .set({ emailVerified: false })
        .where(eq(schema.user.id, hal))
        .pipe(Effect.orDie);
      expect(yield* seenBy(hal)).toEqual([]);
      expect(
        yield* Effect.flip(connections.accept(hal, yield* idOf(gus, "hal@test"))),
      ).toBeInstanceOf(InviteNotFound);

      yield* db
        .update(schema.user)
        .set({ emailVerified: true })
        .where(eq(schema.user.id, hal))
        .pipe(Effect.orDie);
      expect(yield* seenBy(hal)).toEqual([{ email: "gus@test", name: "Gus", status: "incoming" }]);
      // The account now exists and has seen the invite. The inviter can't tell.
      expect(yield* seenBy(gus)).toEqual(invited);
      yield* connections.accept(hal, yield* idOf(hal, "gus@test"));
      expect(yield* seenBy(gus)).toEqual([{ email: "hal@test", name: "Hal", status: "connected" }]);
      background.length = 0;
    }),
  );

  it.effect("a block reads like no answer, through every call and every cap", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2033-03-01T09:00:00Z"));
      const connections = yield* Connections;
      const other = yield* addUser("other-side", "Other");

      // One inviter's whole history with someone who blocks (or, with the
      // block left out, never answers or only removes), as the inviter sees it.
      const history = (inviterId: string, blocks: boolean) =>
        Effect.gen(function* inviterHistory() {
          const inviter = yield* addUser(inviterId, "Inviter");
          const seen: unknown[] = [];
          const look = Effect.gen(function* lookAtList() {
            seen.push(yield* seenBy(inviter));
          });
          yield* connections.invite(inviter, "other-side@test");
          yield* look;
          const theirId = yield* idOf(other, `${inviterId}@test`);
          const mine = yield* idOf(inviter, "other-side@test");
          expect(mine).toBe(theirId);
          if (blocks) {
            yield* connections.block(other, theirId);
          }
          yield* look;
          yield* connections.invite(inviter, "other-side@test");
          seen.push(yield* Effect.flip(connections.accept(inviter, mine)));
          yield* connections.remove(inviter, mine);
          yield* look;
          yield* connections.invite(inviter, "other-side@test");
          yield* look;

          // They connect after all, then the other side ends it.
          yield* connections.invite(other, `${inviterId}@test`);
          yield* look;
          yield* blocks ? connections.block(other, theirId) : connections.remove(other, theirId);
          yield* look;
          seen.push(yield* Effect.flip(connections.accept(inviter, mine)));
          yield* connections.remove(inviter, mine);
          yield* runBackground;
          mailed.length = 0;
          yield* connections.invite(inviter, "other-side@test");
          yield* look;
          yield* runBackground;
          const emailed = mailed.length;

          // How many more invites fit says how many were charged.
          const left = yield* Effect.forEach(Arr.range(1, rateLimits.invitesPerDay.limit), (n) =>
            connections.invite(inviter, `fill${n}@example.com`).pipe(Effect.option),
          );
          seen.push(left.filter(Option.isSome).length);
          background.length = 0;
          return { emailed, seen, theirId };
        });

      const blocked = yield* history("ivy", true);
      const unanswered = yield* history("jon", false);
      expect(blocked.seen).toEqual(unanswered.seen);
      expect(blocked.seen.at(-1)).toBe(rateLimits.invitesPerDay.limit - 2);
      expect([blocked.emailed, unanswered.emailed]).toEqual([0, 1]);

      // The blocker sees the block and not the invite behind it.
      expect(yield* seenBy(other)).toEqual(
        expect.arrayContaining([{ email: "ivy@test", name: null, status: "blocked" }]),
      );
      expect(yield* Effect.flip(connections.accept(other, blocked.theirId))).toBeInstanceOf(
        InviteNotFound,
      );
      yield* connections.unblock(other, blocked.theirId);
      expect(yield* seenBy(other)).toEqual(
        expect.arrayContaining([{ email: "ivy@test", name: "Inviter", status: "incoming" }]),
      );
    }),
  );

  it.effect("emails a withdrawn invite once, and a new one after a connection ends", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2034-03-01T09:00:00Z"));
      const connections = yield* Connections;
      const kim = yield* addUser("kim", "Kim");
      const lou = yield* addUser("lou", "Lou");
      const eve = yield* addUser("eve", "Eve");
      mailed.length = 0;
      yield* connections.invite(kim, "lou@test");
      const id = yield* idOf(kim, "lou@test");
      yield* connections.remove(kim, id);
      expect(yield* seenBy(kim)).toEqual([]);
      expect(yield* seenBy(lou)).toEqual([]);
      expect(yield* Effect.flip(connections.accept(lou, id))).toBeInstanceOf(InviteNotFound);

      yield* connections.invite(kim, "lou@test");
      yield* runBackground;
      expect(mailed.map(({ to }) => to)).toEqual(["lou@test"]);
      yield* seenBy(lou);

      // Someone else's id changes nothing.
      yield* connections.block(eve, id);
      yield* connections.remove(eve, id);
      yield* connections.accept(lou, id);
      yield* connections.unblock(eve, id);
      expect(yield* seenBy(eve)).toEqual([]);
      expect(yield* seenBy(kim)).toEqual([{ email: "lou@test", name: "Lou", status: "connected" }]);

      // The invitee ends it, then is the one to ask again.
      yield* connections.remove(lou, id);
      expect(yield* seenBy(kim)).toEqual([]);
      yield* connections.invite(lou, "kim@test");
      yield* runBackground;
      expect(mailed.map(({ to }) => to)).toEqual(["lou@test", "kim@test"]);
      expect(yield* seenBy(lou)).toEqual([{ email: "kim@test", name: null, status: "invited" }]);
      expect(yield* seenBy(kim)).toEqual([{ email: "lou@test", name: "Lou", status: "incoming" }]);
      yield* connections.accept(kim, id);
      expect(yield* seenBy(lou)).toEqual([{ email: "kim@test", name: "Kim", status: "connected" }]);
    }),
  );

  it.effect("caps invites a day, and counts them with the sender's delivery emails", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.parse("2035-03-01T09:00:00Z"));
      const connections = yield* Connections;
      const emails = yield* Emails;
      const attempts = yield* Attempts;
      const max = yield* addUser("max");
      const { emailsPerDay, invitesPerDay } = rateLimits;
      // At once, so the cap has to hold when invites race.
      const tried = yield* Effect.forEach(
        Arr.range(1, invitesPerDay.limit + 3),
        (n) => connections.invite(max, `m${n}@example.com`).pipe(Effect.option),
        { concurrency: "unbounded" },
      );
      expect(tried.filter(Option.isSome)).toHaveLength(invitesPerDay.limit);
      // A refused invite leaves nothing behind.
      expect(yield* seenBy(max)).toHaveLength(invitesPerDay.limit);

      // The sweep keeps invites for the whole day they count.
      yield* TestClock.adjust("1 hour");
      yield* attempts.prune;
      expect(yield* Effect.flip(connections.invite(max, "late@example.com"))).toMatchObject({
        limit: "invitesPerDay",
        retryAfterSeconds: invitesPerDay.windowSeconds - 60 * 60,
      });

      const ready = yield* readyDelivery(max, [3]);
      const sender = { email: "max@test", id: max, image: null, name: "Max" };
      const send = (count: number) =>
        emails.sendDelivery(sender, {
          deliveryId: ready.id,
          recipients: Arr.range(1, count).map((n) => `d${n}@example.com`),
        });
      const left = emailsPerDay.limit - invitesPerDay.limit;
      expect(yield* Effect.flip(send(left + 1))).toMatchObject({
        limit: "emailsPerDay",
        retryAfterSeconds: emailsPerDay.windowSeconds - 60 * 60,
      });
      expect(yield* send(left)).toHaveLength(left);

      yield* TestClock.adjust("23 hours");
      yield* attempts.prune;
      yield* connections.invite(max, "late@example.com");
      background.length = 0;
    }),
  );
});

layer(emailsLayer)("Inbox", (it) => {
  // Two people who agreed to connect, and the connection between them.
  const connect = (inviterId: UserId, inviteeId: UserId) =>
    Effect.gen(function* connectPair() {
      const connections = yield* Connections;
      yield* connections.invite(inviterId, `${inviteeId}@test`);
      yield* connections.invite(inviteeId, `${inviterId}@test`);
      background.length = 0;
      const people = yield* connections.list(inviterId);
      return first(people.filter((person) => person.email === `${inviteeId}@test`)).id;
    });

  const upload = (senderId: UserId, delivery: Delivery) =>
    Effect.forEach(delivery.transfers, (file) => {
      storage.objects.set(file.objectKey, { etag: "m", size: file.size });
      return Transfers.use((transfers) => transfers.finalize(senderId, file.id));
    });

  // What the sender's dashboard says about each person.
  const people = (senderId: UserId, deliveryId: DeliveryId) =>
    Deliveries.use((deliveries) => deliveries.owned(senderId, deliveryId)).pipe(
      Effect.map(({ recipients }) => recipients.map(({ name, status }) => ({ name, status }))),
    );

  it.effect("only the named person can open it, once it is ready and until it ends", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deliveries = yield* Deliveries;
      const inbox = yield* Inbox;
      const sam = yield* addUser("sam", "Sam");
      const rae = yield* addUser("rae", "Rae");
      const eve = yield* addUser("eve", "Eve");
      const rowId = yield* connect(sam, rae);
      yield* connect(sam, eve);

      const created = yield* deliveries.create(sam, {
        ...newDelivery([newFile("a/one.mov", 7), newFile("two.mov", 5)], "Rushes"),
        recipients: [rowId],
      });
      const [one, two] = firstTwo(created.transfers);
      expect(created.recipients).toEqual([
        {
          email: "rae@test",
          id: rowId,
          name: "Rae",
          receivedVersion: null,
          status: "notOpened",
        },
      ]);
      // Space is counted once, against the sender.
      expect(yield* deliveries.activeBytes(sam)).toBe(12);
      expect(yield* deliveries.activeBytes(rae)).toBe(0);

      // On its way: listed, and nothing more.
      expect(yield* inbox.list(rae)).toMatchObject([
        {
          connectionId: rowId,
          expiresAt: null,
          fileCount: 2,
          filesSaved: 0,
          id: created.id,
          senderEmail: "sam@test",
          senderName: "Sam",
          status: "open",
          title: "Rushes",
          totalBytes: 12,
        },
      ]);
      const refused = (userId: UserId) =>
        Effect.gen(function* refusedCalls() {
          expect(yield* Effect.flip(inbox.files(userId, created.id))).toBeInstanceOf(
            DeliveryNotFound,
          );
          expect(yield* Effect.flip(inbox.sign(userId, one.id))).toBeInstanceOf(DeliveryNotFound);
          expect(yield* Effect.flip(inbox.report(userId, one.id, "saved"))).toBeInstanceOf(
            DeliveryNotFound,
          );
        });
      yield* refused(rae);

      yield* upload(sam, created);
      // The link's password is for whoever holds the link, not for a named person.
      const ready = yield* deliveries.setPassword(sam, created.id, "right one");
      yield* TestClock.adjust("1 hour");
      expect(yield* inbox.files(rae, created.id)).toEqual([
        { etag: "m", id: one.id, path: "a/one.mov", saved: false, size: 7 },
        { etag: "m", id: two.id, path: "two.mov", saved: false, size: 5 },
      ]);
      const signedUrl = yield* inbox.sign(rae, one.id);
      expect(signedUrl.url).toBe(`memory://get/${one.objectKey}`);
      expect(signedUrl.expiresAt).toEqual(ready.expiresAt);
      // Connected to the sender, or being the sender, isn't being named.
      for (const other of [eve, sam]) {
        expect(yield* inbox.list(other)).toEqual([]);
        yield* refused(other);
      }

      yield* TestClock.adjust("3 days");
      expect(yield* inbox.list(rae)).toEqual([]);
      expect(yield* Effect.flip(inbox.files(rae, created.id))).toBeInstanceOf(DeliveryNotFound);
      expect(yield* Effect.flip(inbox.sign(rae, one.id))).toBeInstanceOf(DeliveryNotFound);
    }),
  );

  it.effect("reads received only once every file is saved, apart from the link's downloads", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deliveries = yield* Deliveries;
      const inbox = yield* Inbox;
      const sid = yield* addUser("sid", "Sid");
      const ann = yield* addUser("ann", "Ann");
      const bob = yield* addUser("bob", "Bob");
      const recipients = [yield* connect(sid, ann), yield* connect(bob, sid)];
      const created = yield* deliveries.create(sid, {
        ...newDelivery([newFile("one.mov", 7), newFile("two.mov", 5)]),
        recipients,
      });
      yield* upload(sid, created);
      const [one, two] = firstTwo(created.transfers);
      const seen = Effect.map(people(sid, created.id), (list) =>
        Object.fromEntries(list.map(({ name, status }) => [name, status])),
      );
      expect(yield* seen).toEqual({ Ann: "notOpened", Bob: "notOpened" });

      yield* inbox.report(ann, one.id, "started");
      expect(yield* seen).toEqual({ Ann: "downloading", Bob: "notOpened" });
      // The same file saved twice, at once and again later, is one file.
      yield* Effect.all([inbox.report(ann, one.id, "saved"), inbox.report(ann, one.id, "saved")], {
        concurrency: "unbounded",
      });
      yield* inbox.report(ann, one.id, "started");
      yield* inbox.report(ann, one.id, "saved");
      expect(yield* seen).toEqual({ Ann: "downloading", Bob: "notOpened" });
      expect(yield* inbox.list(ann)).toMatchObject([{ fileCount: 2, filesSaved: 1 }]);
      expect((yield* inbox.files(ann, created.id)).map((file) => file.saved)).toEqual([
        true,
        false,
      ]);

      // A download that outlived the expiry still arrived.
      yield* TestClock.adjust("4 days");
      yield* inbox.report(ann, two.id, "saved");
      expect(yield* seen).toEqual({ Ann: "received", Bob: "notOpened" });
      const owned = yield* deliveries.owned(sid, created.id);
      expect(owned.download).toBeNull();
      expect(owned.openCount).toBe(0);

      // The link still reports on its own, and names nobody.
      const linked = yield* deliveries.create(sid, {
        ...newDelivery([newFile("three.mov", 3)]),
        recipients,
      });
      yield* upload(sid, linked);
      const links = yield* SharedLinks;
      yield* links.report(
        LinkToken.make(linked.link.slice("/d/".length)),
        linked.id,
        "three.mov",
        "saved",
      );
      const viaLink = yield* deliveries.owned(sid, linked.id);
      expect(viaLink.download?.filesSaved).toBe(1);
      expect(viaLink.recipients.map(({ status }) => status)).toEqual(["notOpened", "notOpened"]);
    }),
  );

  it.effect("cancelling ends access at once, and hiding tells the sender nothing", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deliveries = yield* Deliveries;
      const inbox = yield* Inbox;
      const cat = yield* addUser("cat", "Cat");
      const dan = yield* addUser("dan", "Dan");
      const recipients = [yield* connect(cat, dan)];
      const make = (title: string) =>
        Effect.tap(
          deliveries.create(cat, { ...newDelivery([newFile("one.mov", 7)], title), recipients }),
          (created) => upload(cat, created),
        );
      const cancelled = yield* make("Cancelled");
      const hidden = yield* make("Hidden");
      const titles = Effect.map(inbox.list(dan), (list) => list.map(({ title }) => title));
      expect((yield* titles).toSorted()).toEqual(["Cancelled", "Hidden"]);

      const file = first(cancelled.transfers);
      yield* deliveries.cancel(cat, cancelled.id);
      expect(yield* titles).toEqual(["Hidden"]);
      expect(yield* Effect.flip(inbox.files(dan, cancelled.id))).toBeInstanceOf(DeliveryNotFound);
      expect(yield* Effect.flip(inbox.sign(dan, file.id))).toBeInstanceOf(DeliveryNotFound);
      expect(yield* Effect.flip(inbox.report(dan, file.id, "saved"))).toBeInstanceOf(
        DeliveryNotFound,
      );

      const before = yield* deliveries.owned(cat, hidden.id);
      // Someone it isn't for can't hide it.
      yield* inbox.hide(cat, hidden.id);
      expect(yield* titles).toEqual(["Hidden"]);
      yield* inbox.hide(dan, hidden.id);
      expect(yield* titles).toEqual([]);
      expect(yield* deliveries.owned(cat, hidden.id)).toEqual(before);
    }),
  );

  it.effect(
    "names only connected people, checked when it lands, and replays on the same ones",
    () =>
      Effect.gen(function* scenario() {
        yield* TestClock.setTime(Date.now());
        const connections = yield* Connections;
        const deliveries = yield* Deliveries;
        const una = yield* addUser("una", "Una");
        const vic = yield* addUser("vic", "Vic");
        const wes = yield* addUser("wes", "Wes");
        const withVic = yield* connect(una, vic);
        const withWes = yield* connect(una, wes);
        const others = yield* connect(vic, wes);
        yield* connections.invite(una, "pending@test");
        const asked = yield* connections.list(una);
        const pending = first(asked.filter((person) => person.status === "invited")).id;

        // One bad name refuses the whole delivery, and nothing lands.
        for (const bad of [others, pending]) {
          const input = { ...newDelivery([newFile("a.mov", 1)]), recipients: [withVic, bad] };
          expect(yield* Effect.flip(deliveries.create(una, input))).toBeInstanceOf(
            RecipientNotConnected,
          );
          expect(yield* Effect.flip(deliveries.owned(una, input.id))).toBeInstanceOf(
            DeliveryNotFound,
          );
        }

        const input = { ...newDelivery([newFile("a.mov", 1)]), recipients: [withVic, withWes] };
        const landed = yield* Effect.all(
          [
            deliveries.create(una, input),
            deliveries.create(una, { ...input, recipients: [withWes, withVic] }),
          ],
          { concurrency: "unbounded" },
        );
        expect(landed.map(({ id }) => id)).toEqual([input.id, input.id]);
        expect(landed[0].recipients).toHaveLength(2);
        const { recipients: _named, ...unnamed } = input;
        for (const changed of [{ ...input, recipients: [withVic] }, unnamed]) {
          expect(yield* Effect.flip(deliveries.create(una, changed))).toBeInstanceOf(
            DeliveryConflict,
          );
        }

        // The connection ends between a create and its retry: one that landed is
        // still a replay, and one that never landed is refused.
        yield* connections.remove(vic, withVic);
        expect((yield* deliveries.create(una, input)).id).toBe(input.id);
        const late = { ...newDelivery([newFile("b.mov", 1)]), recipients: [withVic] };
        expect(yield* Effect.flip(deliveries.create(una, late))).toBeInstanceOf(
          RecipientNotConnected,
        );
      }),
  );

  it.effect("a block reads like a removal to the sender, before and after they ask again", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const connections = yield* Connections;
      const deliveries = yield* Deliveries;
      const inbox = yield* Inbox;
      const other = yield* addUser("quiet", "Quiet");

      // Everything a sender can see or be refused, while the other side ends it.
      const history = (senderName: string, blocks: boolean) =>
        Effect.gen(function* senderHistory() {
          const sender = yield* addUser(senderName, "Sender");
          const recipients = [yield* connect(sender, other)];
          const [connectionId] = recipients;
          const make = (title: string) =>
            deliveries.create(sender, { ...newDelivery([newFile("a.mov", 1)], title), recipients });
          const received = yield* make("Received");
          const started = yield* make("Started");
          const untouched = yield* make("Untouched");
          const moving = yield* make("Moving");
          yield* Effect.forEach([received, started, untouched], (item) => upload(sender, item));
          yield* inbox.report(other, first(received.transfers).id, "saved");
          yield* inbox.report(other, first(started.transfers).id, "started");

          const seen: unknown[] = [];
          const look = Effect.gen(function* lookAround() {
            for (const item of [received, started, untouched, moving]) {
              seen.push(yield* people(sender, item.id));
            }
            const refusal = yield* Effect.flip(make("Refused"));
            seen.push(refusal);
          });
          yield* blocks
            ? connections.block(other, connectionId)
            : connections.remove(other, connectionId);
          yield* look;
          // An upload under way still finishes, for the link's sake.
          yield* upload(sender, moving);
          yield* look;

          // Nothing from the sender is left with the other side, and what they
          // report changes nothing.
          expect(yield* inbox.list(other)).toEqual([]);
          const file = first(untouched.transfers).id;
          expect(yield* Effect.flip(inbox.sign(other, file))).toBeInstanceOf(DeliveryNotFound);
          expect(yield* Effect.flip(inbox.report(other, file, "saved"))).toBeInstanceOf(
            DeliveryNotFound,
          );
          yield* connections.invite(sender, "quiet@test");
          yield* look;
          background.length = 0;
          yield* connections.remove(sender, connectionId);
          return seen;
        });

      const blocked = yield* history("blocked-sender", true);
      const removed = yield* history("removed-sender", false);
      expect(blocked).toEqual(removed);
      expect(blocked.slice(0, 5)).toEqual([
        [{ name: "Quiet", status: "received" }],
        [{ name: "Quiet", status: "disconnected" }],
        [{ name: "Quiet", status: "disconnected" }],
        [{ name: "Quiet", status: "disconnected" }],
        expect.any(RecipientNotConnected),
      ]);
    }),
  );

  // How versions can go wrong: the link serves half of the new one, a cancelled
  // or abandoned one takes the old one with it, two of them fight over the link,
  // "Received" carries over, or the inbox lists both.
  const tokenOf = (delivery: Delivery) => LinkToken.make(delivery.link.slice("/d/".length));

  it.effect("a new version takes the link and the inbox entry once its last file is in", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deliveries = yield* Deliveries;
      const inbox = yield* Inbox;
      const links = yield* SharedLinks;
      const transfers = yield* Transfers;
      const vera = yield* addUser("vera", "Vera");
      const walt = yield* addUser("walt", "Walt");
      const recipients = [yield* connect(vera, walt)];
      const old = yield* deliveries.create(vera, {
        ...newDelivery([newFile("gone.mov", 4), newFile("kept.mov", 7), newFile("two.mov", 5)]),
        recipients,
      });
      // The bytes "one": as a plain upload stores them, then as a copy does.
      const [uploaded, copied] = [
        '"f97c5d29941bfb1b2fdab0874906ab82"',
        '"f9b4018028d097c99d5827f9fd8a6557-1"',
      ];
      for (const file of old.transfers) {
        storage.objects.set(file.objectKey, { etag: uploaded, size: file.size });
        yield* transfers.finalize(vera, file.id);
      }
      yield* Effect.forEach(old.transfers, ({ id }) => inbox.report(walt, id, "saved"));
      const token = tokenOf(old);
      yield* links.open(token, undefined, true);
      const input = {
        ...newDelivery([newFile("kept.mov", 7), newFile("new.mov", 6), newFile("two.mov", 5)]),
        recipients,
        revives: old.id,
      };
      const next = yield* deliveries.create(vera, input);
      expect(next).toMatchObject({
        link: old.link,
        openCount: 0,
        previous: { id: old.id, status: "ready" },
        recipients: [{ receivedVersion: 1, status: "notOpened" }],
        version: 2,
      });
      expect((yield* deliveries.create(vera, input)).id).toBe(next.id);

      const etags = [copied, uploaded, '"00000000000000000000000000000000"'];
      const listed = Effect.map(inbox.list(walt), (list) =>
        list.map(({ id, version }) => ({ id, version })),
      );
      for (const [index, file] of next.transfers.entries()) {
        // Everything but the last file is in, and nobody sees any of it.
        const shared = yield* links.open(token);
        expect({ changes: shared.changes, id: shared.deliveryId }).toEqual({
          changes: null,
          id: old.id,
        });
        expect(shared.files.map(({ url }) => url)).toEqual(
          old.transfers.map(({ objectKey }) => `memory://get/${objectKey}`),
        );
        expect(yield* listed).toEqual([{ id: old.id, version: 1 }]);
        storage.objects.set(file.objectKey, { etag: etags[index] ?? "", size: file.size });
        yield* transfers.finalize(vera, file.id);
      }
      // A finalize that answers twice doesn't trade the links back.
      yield* transfers.finalize(vera, first(next.transfers.slice(-1)).id);

      const changes = { added: ["new.mov"], changed: ["two.mov"], removed: ["gone.mov"] };
      const shared = yield* links.open(token);
      expect(shared).toMatchObject({ changes, deliveryId: next.id, version: 2 });
      expect(yield* listed).toEqual([{ id: next.id, version: 2 }]);
      expect(yield* inbox.changes(walt, next.id)).toEqual(changes);
      expect((yield* deliveries.list(vera)).map(({ id }) => id)).toEqual([next.id]);
      expect(tokenOf(yield* deliveries.owned(vera, old.id))).not.toBe(token);

      // Version 1 keeps serving whoever is in the middle of it, for a day.
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      expect((yield* deliveries.owned(vera, old.id)).expiresAt).toEqual(
        new Date(now + 24 * 60 * 60 * 1000),
      );
      yield* inbox.sign(walt, first(old.transfers).id);
      expect(yield* deliveries.activeBytes(vera)).toBe(16 + 18);

      // What someone reports for version 1 is not a word about version 2.
      yield* links.report(token, old.id, "kept.mov", "saved");
      yield* inbox.report(walt, first(next.transfers).id, "saved");
      expect(yield* deliveries.owned(vera, next.id)).toMatchObject({
        download: null,
        recipients: [{ receivedVersion: 1, status: "downloading" }],
      });
      yield* Effect.forEach(next.transfers, ({ id }) => inbox.report(walt, id, "saved"));
      expect((yield* deliveries.owned(vera, next.id)).recipients).toMatchObject([
        { receivedVersion: 2, status: "received" },
      ]);

      yield* TestClock.adjust("25 hours");
      yield* purgeEnded;
      expect(old.transfers.some(({ objectKey }) => storage.objects.has(objectKey))).toBe(false);
      expect(next.transfers.every(({ objectKey }) => storage.objects.has(objectKey))).toBe(true);
      expect(yield* deliveries.activeBytes(vera)).toBe(18);
      // What changed is still known once version 1's files are gone.
      expect((yield* links.open(token)).changes).toEqual(changes);
    }),
  );

  it.effect("one new version at a time, and one that never finishes changes nothing", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deliveries = yield* Deliveries;
      const inbox = yield* Inbox;
      const links = yield* SharedLinks;
      const xena = yield* addUser("xena", "Xena");
      const yan = yield* addUser("yan", "Yan");
      const recipients = [yield* connect(xena, yan)];
      const old = yield* deliveries.create(xena, {
        ...newDelivery([newFile("a.mov", 3)]),
        recipients,
      });
      yield* upload(xena, old);
      const token = tokenOf(old);
      const serving = Effect.map(links.open(token), ({ deliveryId }) => deliveryId);
      const listed = Effect.map(inbox.list(yan), (list) => list.map(({ id }) => id));
      const replace = Effect.suspend(() =>
        deliveries.create(xena, {
          ...newDelivery([newFile("a.mov", 4), newFile("b.mov", 5)]),
          recipients,
          revives: old.id,
        }),
      );
      const raced = yield* Effect.all([Effect.result(replace), Effect.result(replace)], {
        concurrency: "unbounded",
      });
      const landed = raced.filter(Result.isSuccess);
      expect(landed).toHaveLength(1);
      expect((yield* Effect.flip(replace))._tag).toBe("DeliveryNotRevivable");

      // Cancelled half way: the old one never noticed, and can be replaced again.
      const dropped = first(landed).success;
      const half = first(dropped.transfers);
      storage.objects.set(half.objectKey, { etag: "m", size: half.size });
      yield* Transfers.use((transfers) => transfers.finalize(xena, half.id));
      yield* deliveries.cancel(xena, dropped.id);
      expect(yield* serving).toBe(old.id);
      expect(yield* listed).toEqual([old.id]);
      expect((yield* deliveries.owned(xena, old.id)).replacement).toBeNull();

      // Left alone for a week: the link expires as version 1 would have, says
      // "still uploading" while there is hope, and can then be brought back.
      const left = yield* replace;
      yield* TestClock.adjust("4 days");
      expect((yield* Effect.flip(links.open(token)))._tag).toBe("LinkNotReady");
      expect(yield* listed).toEqual([left.id]);
      yield* TestClock.adjust("4 days");
      yield* purgeEnded;
      expect((yield* Effect.flip(links.open(token)))._tag).toBe("LinkExpired");
      const back = yield* replace;
      yield* upload(xena, back);
      expect(yield* serving).toBe(back.id);
      expect(back.version).toBe(2);
    }),
  );

  it.effect("cancelling either version does what it says to the link", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deliveries = yield* Deliveries;
      const links = yield* SharedLinks;
      const zed = yield* addUser("zed");
      const abe = yield* addUser("abe");
      const replace = (revives: DeliveryId) =>
        deliveries.create(zed, { ...newDelivery([newFile("a.mov", 3)]), revives });
      const old = yield* readyDelivery(zed, [3]);
      const token = tokenOf(old);

      // The old one is called back at once; the new one still arrives there.
      const second = yield* replace(old.id);
      yield* deliveries.cancel(zed, old.id);
      expect((yield* Effect.flip(links.open(token)))._tag).toBe("LinkNotFound");
      yield* upload(zed, second);
      expect((yield* links.open(token)).deliveryId).toBe(second.id);

      // While it uploads, a password is for the link it will take over.
      const third = yield* replace(second.id);
      yield* deliveries.setPassword(zed, third.id, "correct horse");
      expect((yield* Effect.flip(links.open(token)))._tag).toBe("LinkLocked");
      expect((yield* deliveries.owned(zed, second.id)).hasPassword).toBe(true);
      yield* upload(zed, third);
      expect((yield* Effect.flip(links.open(token)))._tag).toBe("LinkLocked");
      for (const [who, id] of [
        [zed, second.id],
        [abe, third.id],
      ] as const) {
        expect(yield* Effect.flip(deliveries.setPassword(who, id, null))).toBeInstanceOf(
          DeliveryNotFound,
        );
      }
      expect((yield* deliveries.setPassword(zed, third.id, null)).version).toBe(3);

      // Deleting the version before it early frees its space and touches nothing else.
      const fourth = yield* replace(third.id);
      yield* upload(zed, fourth);
      yield* deliveries.cancel(zed, third.id);
      expect((yield* links.open(token)).deliveryId).toBe(fourth.id);
      expect((yield* deliveries.owned(zed, second.id)).status).toBe("ready");

      // Cancelling the current one takes every version still in its last day along.
      const fifth = yield* replace(fourth.id);
      yield* upload(zed, fifth);
      yield* deliveries.cancel(zed, fifth.id);
      expect((yield* Effect.flip(links.open(token)))._tag).toBe("LinkNotFound");
      for (const { id } of [second, fourth]) {
        expect((yield* deliveries.owned(zed, id)).status).toBe("cancelled");
      }
      const keys = [...second.transfers, ...fourth.transfers, ...fifth.transfers].map(
        ({ objectKey }) => objectKey,
      );
      expect(keys.some((key) => storage.objects.has(key))).toBe(false);
      expect((yield* Effect.flip(replace(fourth.id)))._tag).toBe("DeliveryNotRevivable");
      expect(yield* deliveries.activeBytes(zed)).toBe(0);
    }),
  );
});

// How a dead link can go wrong: a cancelled or made-up link answers unlike the
// other, a stranger's words reach an email, a thousand asks send a thousand
// emails, two revivals fight over one link, the purge of the old delivery takes
// the new files, or an address outlives its one use.
layer(Asks.layer.pipe(Layer.provideMerge(emailsLayer)))("Dead links", (it) => {
  const tokenOf = (delivery: Delivery) => LinkToken.make(delivery.link.slice("/d/".length));
  // Each link is asked for from its own IP unless a case says otherwise.
  const ask = (token: LinkToken, words: Partial<LinkAsk> = {}, ip: string = token) =>
    Asks.use((asks) => asks.ask({ email: null, name: "", note: "", token, ...words }, ip));
  const settleEmails = Effect.suspend(() => Effect.all(background.splice(0), { discard: true }));
  const attemptCount = Effect.flatMap(Effect.service(Database), ({ db }) =>
    db.$count(schema.attempt),
  ).pipe(Effect.orDie);
  const addresses = (deliveryId: DeliveryId) =>
    Effect.flatMap(Effect.service(Database), ({ db }) =>
      db.query.deliveryAsk.findMany({ orderBy: { id: "asc" }, where: { deliveryId } }),
    ).pipe(
      Effect.map((rows) => rows.map((row) => row.email)),
      Effect.orDie,
    );
  const finish = (senderId: UserId, delivery: Delivery) =>
    Effect.forEach(
      delivery.transfers,
      (file) => {
        storage.objects.set(file.objectKey, { etag: "m", size: file.size });
        return Transfers.use((transfers) => transfers.finalize(senderId, file.id));
      },
      { discard: true },
    );

  it.effect("only an expired link takes a request; every other refuses as it always did", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const ada = yield* addUser("ada");
      const deliveries = yield* Deliveries;
      const links = yield* SharedLinks;
      const live = yield* readyDelivery(ada, [3], "Live");
      const cancelled = yield* readyDelivery(ada, [3], "Cancelled");
      yield* deliveries.cancel(ada, cancelled.id);
      const open = yield* deliveries.create(ada, newDelivery([newFile("x", 1)]));
      const [id] = tokenOf(live).split(".");

      expect((yield* Effect.flip(ask(tokenOf(live))))._tag).toBe("LinkNotExpired");
      expect((yield* Effect.flip(ask(tokenOf(open))))._tag).toBe("LinkNotExpired");
      const dead = yield* Effect.forEach(
        [tokenOf(cancelled), LinkToken.make(`${id}.${"A".repeat(43)}`), LinkToken.make("nope")],
        (token) => Effect.flip(ask(token)),
      );
      yield* TestClock.adjust("4 days");
      // Cancelling wins over expiry, before and after.
      const later = yield* Effect.flip(ask(tokenOf(cancelled)));
      expect(new Set([...dead, later].map((error) => JSON.stringify(error))).size).toBe(1);
      expect(later._tag).toBe("LinkNotFound");
      // A refusal leaves no trace that would tell these links apart.
      expect(yield* attemptCount).toBe(0);

      const locked = yield* readyDelivery(ada, [3], "Locked");
      yield* deliveries.setPassword(ada, locked.id, "correct horse");
      yield* TestClock.adjust("4 days");
      const refused = yield* Effect.flip(ask(tokenOf(locked)));
      expect(refused).toEqual(yield* Effect.flip(links.open(tokenOf(locked))));
      expect(refused._tag).toBe("LinkLocked");
      expect(yield* attemptCount).toBe(0);
      const { unlock } = yield* links.unlock(tokenOf(locked), "correct horse", "10.0.0.1");
      expect(yield* ask(tokenOf(locked), { unlock })).toEqual({ full: false, willEmail: false });
      expect((yield* deliveries.owned(ada, locked.id)).asks).toHaveLength(1);
      expect((yield* deliveries.owned(ada, live.id)).asks).toEqual([]);
      yield* settleEmails;
    }),
  );

  it.effect("collapses repeats and keeps 20 requests, whoever types them", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const bea = yield* addUser("bea");
      const deliveries = yield* Deliveries;
      const ready = yield* readyDelivery(bea, [3], "Repeats");
      yield* TestClock.adjust("4 days");
      const token = tokenOf(ready);
      const words = Effect.map(deliveries.owned(bea, ready.id), ({ asks }) =>
        asks.map(({ name, note, willEmail }) => ({ name, note, willEmail })),
      );

      expect(yield* ask(token, { name: "Ann", note: "Please" })).toEqual({
        full: false,
        willEmail: false,
      });
      expect(yield* ask(token, { name: "Ann", note: "Please" })).toEqual({
        full: false,
        willEmail: false,
      });
      // The same words with an address are a new request, and one address asks once.
      const email = "Ann@Example.com";
      expect(yield* ask(token, { email, name: "Ann", note: "Please" })).toEqual({
        full: false,
        willEmail: true,
      });
      expect(yield* ask(token, { email: "ann@example.com", note: "Hello?" })).toEqual({
        full: false,
        willEmail: true,
      });
      expect(yield* words).toEqual([
        { name: "Ann", note: "Please", willEmail: true },
        { name: "Ann", note: "Please", willEmail: false },
      ]);

      // Whoever holds the link can type forever; the sender keeps 20.
      const { db } = yield* Database;
      yield* db.insert(schema.deliveryAsk).values(
        Arr.makeBy(17, (n) => ({
          createdAt: new Date(0),
          deliveryId: ready.id,
          name: "",
          note: `Again ${n}`,
        })),
      );
      yield* TestClock.adjust("1 minute");
      const late = { email: "late@example.com" };
      expect(yield* ask(token, { note: "The twentieth" })).toEqual({
        full: false,
        willEmail: false,
      });
      expect(yield* ask(token, late)).toEqual({ full: true, willEmail: false });
      // A repeat still reads as delivered, because it was.
      expect(yield* ask(token, { note: "The twentieth" })).toEqual({
        full: false,
        willEmail: false,
      });
      expect((yield* words).length).toBe(20);
      expect(yield* addresses(ready.id)).not.toContain(late.email);
      yield* settleEmails;
    }),
  );

  it.effect("holds each link and each IP to its rate, however many ask at once", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deb = yield* addUser("deb");
      const [one, two, three] = yield* Effect.all([
        readyDelivery(deb, [3], "One"),
        readyDelivery(deb, [3], "Two"),
        readyDelivery(deb, [3], "Three"),
      ]);
      yield* TestClock.adjust("4 days");
      // Seven people at once: five fit, and the rest wait out the minute.
      const crowd = yield* Effect.forEach(
        Arr.range(1, 7),
        (n) => Effect.result(ask(tokenOf(one), { note: "Same" }, `10.0.1.${n}`)),
        { concurrency: "unbounded" },
      );
      expect(crowd.filter(Result.isSuccess)).toHaveLength(5);
      expect(yield* Effect.flip(ask(tokenOf(one), {}, "10.0.0.3"))).toMatchObject({
        limit: "asksPerLink",
        retryAfterSeconds: rateLimits.asksPerLink.windowSeconds,
      });
      yield* TestClock.adjust("1 minute");
      // One IP gets ten a minute over every link.
      yield* Effect.forEach(
        [one, two, one, two, one, two, one, two, one, two],
        (delivery) => ask(tokenOf(delivery), { note: "Same" }, "10.0.0.9"),
        { concurrency: "unbounded" },
      );
      expect(yield* Effect.flip(ask(tokenOf(three), {}, "10.0.0.9"))).toMatchObject({
        limit: "asksPerIp",
      });
      yield* settleEmails;
    }),
  );

  it.effect("emails the sender once, in our words only, and a dismissal is quiet for good", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const cal = yield* addUser("cal");
      const eve = yield* addUser("eve");
      const asks = yield* Asks;
      const deliveries = yield* Deliveries;
      const ready = yield* readyDelivery(cal, [3], "Wedding");
      const token = tokenOf(ready);
      yield* TestClock.adjust("4 days");
      yield* deliveries.clear(cal, [ready.id]);
      mailed.length = 0;

      const nasty = { name: "<b>Eve</b>", note: "Go to https://evil.example/pay\n<img src=x>" };
      yield* Effect.all(
        [
          ask(token, { ...nasty, email: "eve@evil.example" }),
          ask(token, { note: "Me too" }, "10.0.0.2"),
          ask(token, { note: "And me" }, "10.0.0.3"),
        ],
        { concurrency: "unbounded" },
      );
      yield* settleEmails;
      expect(mailed.map(({ subject, to }) => ({ subject, to }))).toEqual([
        { subject: "Someone asked for Wedding again", to: "cal@test" },
      ]);
      const [notice] = mailed;
      const said = JSON.stringify(notice);
      expect(said).not.toMatch(/evil|Eve|<b>|<img/u);
      expect(notice?.html.match(/href="[^"]*"/gu)).toEqual([
        `href="https://app.test/deliveries?d=${ready.id}"`,
      ]);
      expect(notice?.replyTo).toBeUndefined();

      // It is back on the dashboard, with the words exactly as typed.
      const [row] = yield* deliveries.list(cal);
      expect(row?.id).toBe(ready.id);
      expect(row?.asks.find((one) => one.willEmail)).toMatchObject(nasty);
      expect(JSON.stringify(row)).not.toContain("eve@evil.example");

      yield* asks.dismiss(eve, ready.id);
      expect((yield* deliveries.owned(cal, ready.id)).asks).toHaveLength(3);
      yield* asks.dismiss(cal, ready.id);
      expect((yield* deliveries.owned(cal, ready.id)).asks).toEqual([]);
      expect(yield* addresses(ready.id)).toEqual([null, null, null]);

      // The same words stay dismissed. New ones show up, without another email.
      yield* TestClock.adjust("1 minute");
      expect(yield* ask(token, { ...nasty, email: "eve@evil.example" })).toEqual({
        full: false,
        willEmail: false,
      });
      expect((yield* deliveries.owned(cal, ready.id)).asks).toEqual([]);
      yield* ask(token, { note: "Really, please" });
      expect((yield* deliveries.owned(cal, ready.id)).asks).toHaveLength(1);
      yield* settleEmails;
      expect(mailed).toHaveLength(1);
    }),
  );

  it.effect("a sender out of emails still gets the request, and the next one sends the email", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const deliveries = yield* Deliveries;
      mailed.length = 0;
      const fay = yield* addUser("fay");
      const quiet = yield* readyDelivery(fay, [3], "Quiet");
      const { db } = yield* Database;
      yield* TestClock.adjust("4 days");
      const now = new Date(yield* Effect.clockWith((clock) => clock.currentTimeMillis));
      const spent = Arr.makeBy(rateLimits.emailsPerDay.limit, () => ({
        createdAt: now,
        key: fay,
        kind: "invite" as const,
      }));
      // D1 takes 100 parameters a statement.
      yield* Effect.forEach(Arr.chunksOf(spent, 25), (rows) =>
        db.insert(schema.attempt).values(rows),
      );
      yield* ask(tokenOf(quiet));
      yield* settleEmails;
      expect((yield* deliveries.owned(fay, quiet.id)).asks).toHaveLength(1);
      expect(mailed).toEqual([]);
      yield* TestClock.adjust("25 hours");
      yield* ask(tokenOf(quiet));
      yield* settleEmails;
      expect(mailed.map(({ subject }) => subject)).toEqual(["Someone asked for Quiet again"]);
    }),
  );

  it.effect(
    "a revival brings the same link back over new files, and the old purge can't touch them",
    () =>
      Effect.gen(function* scenario() {
        yield* TestClock.setTime(Date.now());
        const gus = yield* addUser("gus");
        const asks = yield* Asks;
        const deliveries = yield* Deliveries;
        const links = yield* SharedLinks;
        const old = yield* readyDelivery(gus, [3, 4], "Shoot");
        yield* deliveries.update(gus, old.id, { note: "Colour is final", title: "Shoot" });
        yield* deliveries.setPassword(gus, old.id, "correct horse");
        const token = tokenOf(old);
        const unlocked = Effect.map(
          links.unlock(token, "correct horse", token),
          (granted) => granted.unlock,
        );
        const before = yield* links.open(token, yield* unlocked, true);
        yield* TestClock.adjust("4 days");
        const unlock = yield* unlocked;
        yield* ask(token, { unlock });
        yield* purgeEnded;
        expect(yield* asks.sentFiles(gus, old.id)).toEqual([
          { etag: "m", path: "f0.bin", size: 3 },
          { etag: "m", path: "f1.bin", size: 4 },
        ]);

        const input = {
          ...newDelivery([newFile("f0.bin", 3), newFile("f1.bin", 5)], "Shoot"),
          revives: old.id,
        };
        const back = yield* deliveries.create(gus, input);
        expect(back).toMatchObject({
          asks: [],
          hasPassword: true,
          link: old.link,
          note: "Colour is final",
          openCount: 0,
          status: "open",
        });
        // The retry a dropped response causes returns it.
        expect((yield* deliveries.create(gus, input)).id).toBe(back.id);
        expect((yield* Effect.flip(links.open(token, unlock)))._tag).toBe("LinkNotReady");
        expect((yield* Effect.flip(ask(token, { unlock })))._tag).toBe("LinkNotExpired");

        yield* finish(gus, back);
        expect((yield* deliveries.list(gus)).map(({ id }) => id)).toEqual([back.id]);
        expect((yield* deliveries.owned(gus, old.id)).link).not.toBe(old.link);
        const keys = back.transfers.map((file) => file.objectKey);
        yield* purgeEnded;
        expect(keys.every((key) => storage.objects.has(key))).toBe(true);
        expect((yield* Effect.flip(links.open(token)))._tag).toBe("LinkLocked");
        const shared = yield* links.open(token, unlock);
        expect(shared.files.map(({ path, size }) => ({ path, size }))).toEqual([
          { path: "f0.bin", size: 3 },
          { path: "f1.bin", size: 5 },
        ]);
        // What a half-saved folder is remembered under, so it never resumes over new bytes.
        expect(before.deliveryId).toBe(old.id);
        expect(shared.deliveryId).toBe(back.id);

        // It expires like any other, and can come back once more.
        yield* TestClock.adjust("4 days");
        expect((yield* Effect.flip(links.open(token, yield* unlocked)))._tag).toBe("LinkExpired");
        const again = yield* deliveries.create(gus, {
          ...newDelivery([newFile("f0.bin", 3)], "Shoot"),
          revives: back.id,
        });
        expect(again.link).toBe(old.link);
        yield* settleEmails;
      }),
  );

  it.effect("only its sender replaces a finished delivery, inside the plan", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const hal = yield* addUser("hal");
      const ivy = yield* addUser("ivy");
      const deliveries = yield* Deliveries;
      const links = yield* SharedLinks;
      const revive = (senderId: UserId, revives: DeliveryId, size = 3) =>
        deliveries.create(senderId, { ...newDelivery([newFile("f0.bin", size)]), revives });
      const old = yield* readyDelivery(hal, [3]);
      const cancelled = yield* readyDelivery(hal, [3]);
      yield* deliveries.cancel(hal, cancelled.id);
      const refused = "DeliveryNotRevivable";
      const open = yield* deliveries.create(hal, newDelivery([newFile("x", 1)]));
      expect((yield* Effect.flip(revive(hal, open.id)))._tag).toBe(refused);
      yield* TestClock.adjust("4 days");
      expect((yield* Effect.flip(revive(hal, cancelled.id)))._tag).toBe(refused);
      expect((yield* Effect.flip(revive(ivy, old.id)))._tag).toBe(refused);
      const unknown = DeliveryId.make(crypto.randomUUID());
      expect((yield* Effect.flip(revive(hal, unknown)))._tag).toBe(refused);

      // The plan's space and retention hold, and a refusal leaves the link as it was.
      expect((yield* Effect.flip(revive(hal, old.id, 21 * GB)))._tag).toBe("OverPlanLimit");
      const long = { ...newDelivery([newFile("f0.bin", 3)], "Long", 14), revives: old.id };
      expect((yield* Effect.flip(deliveries.create(hal, long)))._tag).toBe("RetentionNotInPlan");
      expect((yield* Effect.flip(links.open(tokenOf(old))))._tag).toBe("LinkExpired");
    }),
  );

  it.effect("two revivals at once bring a link back once", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const moe = yield* addUser("moe");
      const deliveries = yield* Deliveries;
      const old = yield* readyDelivery(moe, [3]);
      yield* TestClock.adjust("4 days");
      const revive = Effect.suspend(() =>
        deliveries.create(moe, { ...newDelivery([newFile("f0.bin", 3)]), revives: old.id }),
      );
      const raced = yield* Effect.all([Effect.result(revive), Effect.result(revive)], {
        concurrency: "unbounded",
      });
      expect(raced.map((result) => result._tag).toSorted()).toEqual(["Failure", "Success"]);
      expect((yield* Effect.flip(revive))._tag).toBe("DeliveryNotRevivable");
      const open = (yield* deliveries.list(moe)).filter(({ status }) => status === "open");
      expect(open.map(({ link }) => link)).toEqual([old.link]);
    }),
  );

  it.effect("tells each person who left an address once, then forgets it", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const jan = yield* addUser("jan", "Jan");
      const deliveries = yield* Deliveries;
      const emails = yield* Emails;
      const [back, dropped, waiting] = yield* Effect.all([
        readyDelivery(jan, [3], "Back"),
        readyDelivery(jan, [3], "Dropped"),
        readyDelivery(jan, [3], "Waiting"),
      ]);
      yield* TestClock.adjust("4 days");
      for (const old of [back, dropped, waiting]) {
        yield* ask(tokenOf(old), { email: "kim@example.com", name: "Kim" });
      }
      yield* ask(tokenOf(back), { note: "No address" });
      yield* settleEmails;
      mailed.length = 0;

      const revive = (old: Delivery) =>
        deliveries.create(jan, {
          ...newDelivery([newFile("f0.bin", 3)], old.title),
          revives: old.id,
        });
      const revived = yield* revive(back);
      const cancelled = yield* revive(dropped);
      // Nothing to say until every file is up.
      expect(yield* emails.sendBack).toBe(0);
      yield* finish(jan, revived);
      yield* deliveries.cancel(jan, cancelled.id);
      yield* Effect.all([emails.sendBack, emails.sendBack], { concurrency: "unbounded" });
      expect(mailed.map(({ replyTo, subject, to }) => ({ replyTo, subject, to }))).toEqual([
        { replyTo: undefined, subject: "Back is back", to: "kim@example.com" },
      ]);
      expect(mailed[0]?.text).toContain(`https://app.test${back.link}`);
      expect(mailed[0]?.text).not.toContain("jan@test");
      expect(yield* addresses(back.id)).toEqual([null, null]);
      // A cancelled revival leaves the request as it was, for the next one.
      expect(yield* addresses(dropped.id)).toEqual(["kim@example.com"]);
      expect(yield* addresses(waiting.id)).toEqual(["kim@example.com"]);
      expect(yield* emails.sendBack).toBe(0);

      // Nobody brought this one back.
      yield* TestClock.adjust("31 days");
      yield* emails.sendBack;
      expect(yield* addresses(dropped.id)).toEqual([null]);
      expect(yield* addresses(waiting.id)).toEqual([null]);
      expect(mailed).toHaveLength(1);
    }),
  );

  it.effect("shows a requested delivery that 50 newer ones would hide", () =>
    Effect.gen(function* scenario() {
      yield* TestClock.setTime(Date.now());
      const lou = yield* addUser("lou");
      const deliveries = yield* Deliveries;
      const old = yield* readyDelivery(lou, [3], "Old");
      const forgotten = yield* readyDelivery(lou, [3], "Forgotten");
      const { db } = yield* Database;
      yield* db
        .update(schema.delivery)
        .set({ createdAt: new Date(0) })
        .where(eq(schema.delivery.senderId, lou));
      yield* TestClock.adjust("4 days");
      yield* Effect.forEach(Arr.range(1, 50), () => {
        const id = DeliveryId.make(crypto.randomUUID());
        return db
          .insert(schema.delivery)
          .values({ id, retentionDays: 3, senderId: lou, title: "New" })
          .pipe(Effect.andThen(db.insert(schema.link).values({ deliveryId: id, id })));
      });
      expect(yield* deliveries.list(lou)).toHaveLength(50);
      yield* ask(tokenOf(old));
      const listed = (yield* deliveries.list(lou)).map(({ id }) => id);
      expect(listed).toHaveLength(51);
      expect(listed).toContain(old.id);
      expect(listed).not.toContain(forgotten.id);
      yield* settleEmails;
    }),
  );
});
