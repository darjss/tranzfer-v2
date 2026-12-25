import { expect, layer } from "@effect/vitest";
import {
  InvalidUpload,
  partSize,
  rateLimits,
  RateLimited,
  RequestId,
  TransferId,
  UploadRequest,
  UserId,
} from "@tranzfer/contracts";
import { Database, schema } from "@tranzfer/db";
import { eq } from "drizzle-orm";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { Deliveries } from "../src/deliveries";
import { purgeEnded } from "../src/purge";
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
const MIB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

// D1 stamps updatedAt from the wall clock; start the test clock there too.
const atWallClock = TestClock.setTime(Date.now());

const seed = (sender: UserId, files: ReturnType<typeof newFile>[]) =>
  Effect.gen(function* seedDelivery() {
    const deliveries = yield* Deliveries;
    return yield* deliveries.create(sender, newDelivery(files));
  });

layer(domainLayer(storage.layer))("Transfers", (it) => {
  it.effect("signs uploads while open, then only the final steps once finalizing", () =>
    Effect.gen(function* scenario() {
      const ann = yield* addUser("ann");
      const created = yield* seed(ann, [newFile("big.bin", 200 * MIB), newFile("small.txt", 10)]);
      const transfers = yield* Transfers;
      const [{ objectKey: bigKey }, { objectKey: smallKey }] = firstTwo(created.transfers);

      const create = yield* transfers.sign(ann, smallKey, UploadRequest.cases.Create.make({}));
      expect(create.url).toBe(`memory://Create/${smallKey}`);
      expect(create.headers).toEqual({});
      // Each part signs its exact length: full parts, then the short last one.
      const bigPart = (partNumber: number) =>
        transfers.sign(ann, bigKey, UploadRequest.cases.Part.make({ partNumber, uploadId: "u" }));
      expect((yield* bigPart(1)).headers).toEqual({ "content-length": String(64 * MIB) });
      expect((yield* bigPart(3)).headers).toEqual({ "content-length": String(64 * MIB) });
      expect((yield* bigPart(4)).headers).toEqual({ "content-length": String(8 * MIB) });
      const tooFar = yield* Effect.flip(
        transfers.sign(
          ann,
          bigKey,
          UploadRequest.cases.Part.make({
            partNumber: Math.ceil((200 * MIB) / partSize(200 * MIB)) + 1,
            uploadId: "u",
          }),
        ),
      );
      expect(tooFar._tag).toBe("InvalidUpload");
      const stranger = yield* Effect.flip(
        transfers.sign(UserId.make("someone"), smallKey, UploadRequest.cases.Create.make({})),
      );
      expect(stranger._tag).toBe("DeliveryNotFound");

      // Signing Complete moves the transfer to finalizing: retries of the last
      // steps still sign, and parts on the existing upload id sign too, so a
      // lost Complete with missing parts can finish. A new upload cannot.
      yield* transfers.sign(ann, smallKey, UploadRequest.cases.Complete.make({ uploadId: "u" }));
      yield* transfers.sign(ann, smallKey, UploadRequest.cases.Complete.make({ uploadId: "u" }));
      yield* transfers.sign(ann, smallKey, UploadRequest.cases.List.make({ uploadId: "u" }));
      // ListParts pagination signs again with the page marker.
      yield* transfers.sign(
        ann,
        smallKey,
        UploadRequest.cases.List.make({ partNumberMarker: 1000, uploadId: "u" }),
      );
      const reopen = yield* Effect.flip(
        transfers.sign(ann, smallKey, UploadRequest.cases.Create.make({})),
      );
      expect(reopen._tag).toBe("UploadClosed");
      const morePart = yield* transfers.sign(
        ann,
        smallKey,
        UploadRequest.cases.Part.make({ partNumber: 1, uploadId: "u" }),
      );
      expect(morePart.url).toBe(`memory://Part/${smallKey}`);
      expect(morePart.headers).toEqual({ "content-length": "10" });
      const tooMany = yield* Effect.flip(
        transfers.sign(
          ann,
          smallKey,
          UploadRequest.cases.Part.make({ partNumber: 2, uploadId: "u" }),
        ),
      );
      expect(tooMany._tag).toBe("InvalidUpload");
    }),
  );

  it.effect("finalizes once the object is there, then flips the delivery to ready", () =>
    Effect.gen(function* scenario() {
      yield* atWallClock;
      const start = yield* Clock.currentTimeMillis;
      const ben = yield* addUser("ben");
      const created = yield* seed(ben, [newFile("one.txt", 4), newFile("two.txt", 6)]);
      const transfers = yield* Transfers;
      const [one, two] = firstTwo(created.transfers);

      const missing = yield* Effect.flip(transfers.finalize(ben, one.id));
      expect(missing._tag).toBe("NotUploaded");

      // Signing the Put marks it finalizing; a wrong size is deleted and the
      // transfer reopens, so a correct Put can land on the free key.
      yield* transfers.sign(ben, one.objectKey, UploadRequest.cases.Put.make({}));
      storage.objects.set(one.objectKey, { etag: "a", size: 99 });
      const wrongSize = yield* Effect.flip(transfers.finalize(ben, one.id));
      expect(wrongSize._tag).toBe("InvalidUpload");
      expect(storage.objects.has(one.objectKey)).toBe(false);
      const deliveries = yield* Deliveries;
      const reopened = yield* deliveries.view(created.id);
      expect(reopened.transfers.map((transfer) => transfer.state)).toEqual([
        "uploading",
        "uploading",
      ]);

      storage.objects.set(one.objectKey, { etag: "a", size: 4 });
      const halfway = yield* transfers.finalize(ben, one.id);
      expect(halfway.status).toBe("open");
      expect(yield* transfers.finalize(ben, one.id)).toEqual(halfway);

      expect(storage.sealed).toContain(one.objectKey);
      // A missing object is never sealed, so an upload still running survives.
      expect(storage.sealed).not.toContain(two.objectKey);

      storage.objects.set(two.objectKey, { etag: "b", size: 6 });
      const ready = yield* transfers.finalize(ben, two.id);
      expect(ready.status).toBe("ready");
      expect(ready.expiresAt?.getTime()).toBe(start + 3 * DAY_MS);
    }),
  );

  it.effect("closes signing and finalize once the delivery is cancelled", () =>
    Effect.gen(function* scenario() {
      const cat = yield* addUser("cat");
      const created = yield* seed(cat, [newFile("a.txt", 1), newFile("b.txt", 1)]);
      const deliveries = yield* Deliveries;
      const transfers = yield* Transfers;
      const [one] = firstTwo(created.transfers);
      yield* deliveries.cancel(cat, created.id);

      const sign = yield* Effect.flip(
        transfers.sign(cat, one.objectKey, UploadRequest.cases.Create.make({})),
      );
      expect(sign._tag).toBe("UploadClosed");
      storage.objects.set(one.objectKey, { etag: "x", size: 1 });
      const finalize = yield* Effect.flip(transfers.finalize(cat, one.id));
      expect(finalize._tag).toBe("UploadClosed");
    }),
  );

  it.effect("the sweeper finishes a transfer whose browser left after upload", () =>
    Effect.gen(function* scenario() {
      yield* atWallClock;
      const dan = yield* addUser("dan");
      const created = yield* seed(dan, [newFile("left.txt", 7), newFile("stays.txt", 3)]);
      const transfers = yield* Transfers;
      const [left, stays] = firstTwo(created.transfers);

      // Signing Complete marks the transfer finalizing; the browser then vanishes.
      yield* transfers.sign(
        dan,
        left.objectKey,
        UploadRequest.cases.Complete.make({ uploadId: "u" }),
      );
      yield* transfers.sign(
        dan,
        stays.objectKey,
        UploadRequest.cases.Complete.make({ uploadId: "u" }),
      );
      storage.objects.set(left.objectKey, { etag: "l", size: 7 });

      expect(yield* transfers.recoverFinalizing).toBe(0);
      yield* TestClock.adjust("3 minutes");
      // Only the one whose bytes landed completes; the other waits.
      expect(yield* transfers.recoverFinalizing).toBe(1);
      const deliveries = yield* Deliveries;
      const view = yield* deliveries.view(created.id);
      expect(view.transfers.map((transfer) => transfer.state)).toEqual(["complete", "finalizing"]);
      expect(view.status).toBe("open");
    }),
  );

  it.effect("expired deliveries read as expired and get purged", () =>
    Effect.gen(function* scenario() {
      yield* atWallClock;
      const eve = yield* addUser("eve");
      const created = yield* seed(eve, [newFile("only.txt", 2)]);
      const transfers = yield* Transfers;
      const deliveries = yield* Deliveries;
      const only = first(created.transfers);
      storage.objects.set(only.objectKey, { etag: "o", size: 2 });
      yield* transfers.finalize(eve, only.id);

      yield* TestClock.adjust("4 days");
      expect((yield* deliveries.view(created.id)).status).toBe("expired");
      expect(yield* purgeEnded).toBeGreaterThanOrEqual(1);
      expect(storage.objects.has(only.objectKey)).toBe(false);
    }),
  );

  it.effect("a sweep flips a delivery whose finalize died between its two writes", () =>
    Effect.gen(function* scenario() {
      yield* atWallClock;
      const start = yield* Clock.currentTimeMillis;
      const fay = yield* addUser("fay");
      const created = yield* seed(fay, [newFile("done.txt", 5)]);
      const transfers = yield* Transfers;
      const { db } = yield* Database;
      // The transfer write landed; the delivery flip never ran.
      yield* db
        .update(schema.transfer)
        .set({ state: "complete" })
        .where(eq(schema.transfer.deliveryId, created.id));

      yield* transfers.recoverFinalizing;
      const deliveries = yield* Deliveries;
      const view = yield* deliveries.view(created.id);
      expect(view.status).toBe("ready");
      expect(view.expiresAt?.getTime()).toBe(start + 3 * DAY_MS);
    }),
  );

  it.effect("an empty file re-signs its guarded Put after a lost response", () =>
    Effect.gen(function* scenario() {
      const gus = yield* addUser("gus");
      const created = yield* seed(gus, [newFile("empty.txt", 0)]);
      const transfers = yield* Transfers;
      const { objectKey } = first(created.transfers);

      const wrongKind = yield* Effect.flip(
        transfers.sign(gus, objectKey, UploadRequest.cases.Create.make({})),
      );
      expect(wrongKind._tag).toBe("InvalidUpload");
      // The first response is lost; the retry still gets a URL. If-None-Match
      // (signed by the real storage) is what stops a second write.
      yield* transfers.sign(gus, objectKey, UploadRequest.cases.Put.make({}));
      const again = yield* transfers.sign(gus, objectKey, UploadRequest.cases.Put.make({}));
      expect(again.headers).toEqual({ "content-length": "0" });
    }),
  );

  it.effect("a file of one part or less signs a guarded Put; a bigger one does not", () =>
    Effect.gen(function* scenario() {
      const hal = yield* addUser("hal");
      const created = yield* seed(hal, [
        newFile("small.bin", 3 * MIB),
        newFile("edge.bin", partSize(0)),
        newFile("big.bin", partSize(0) + 1),
      ]);
      const transfers = yield* Transfers;
      const key = (path: string) => {
        const found = created.transfers.find((transfer) => transfer.path === path);
        if (found === undefined) {
          throw new Error(`missing ${path}`);
        }
        return found.objectKey;
      };

      const put = yield* transfers.sign(hal, key("small.bin"), UploadRequest.cases.Put.make({}));
      expect(put.url).toBe(`memory://Put/${key("small.bin")}`);
      // The Put signs the declared size, so storage refuses any other body.
      expect(put.headers).toEqual({ "content-length": String(3 * MIB) });
      // Signing the Put is the point the object may land unseen, so the
      // sweeper's state is set and no multipart upload can start after it.
      const reopen = yield* Effect.flip(
        transfers.sign(hal, key("small.bin"), UploadRequest.cases.Create.make({})),
      );
      expect(reopen._tag).toBe("UploadClosed");
      // A lost response signs again; If-None-Match makes the second write fail.
      yield* transfers.sign(hal, key("small.bin"), UploadRequest.cases.Put.make({}));
      yield* transfers.sign(hal, key("edge.bin"), UploadRequest.cases.Put.make({}));

      const tooBig = yield* Effect.flip(
        transfers.sign(hal, key("big.bin"), UploadRequest.cases.Put.make({})),
      );
      expect(tooBig._tag).toBe("InvalidUpload");
      // Transfers that began as multipart before single PUTs existed still can.
      yield* transfers.sign(hal, key("big.bin"), UploadRequest.cases.Create.make({}));
    }),
  );

  it.effect("offers and signs copies of the sender's own live files, and of nothing else", () =>
    Effect.gen(function* scenario() {
      yield* atWallClock;
      const jo = yield* addUser("jo");
      const kim = yield* addUser("kim");
      const deliveries = yield* Deliveries;
      const transfers = yield* Transfers;
      const { db } = yield* Database;
      const clip = (size = 200 * MIB, sha256 = "a".repeat(64)) => ({
        ...newFile("clip.mov", size),
        fingerprint: { sha256, version: 1 as const },
      });
      const store = (sender: UserId) =>
        Effect.gen(function* storeClip() {
          const { id, transfers: files } = yield* seed(sender, [clip()]);
          const { id: transferId, objectKey } = first(files);
          storage.objects.set(objectKey, { etag: "whole", size: 200 * MIB });
          yield* transfers.finalize(sender, transferId);
          return { id, objectKey, transferId };
        });
      const sign = (sender: UserId, transferId: TransferId, sourceId: TransferId, partNumber = 1) =>
        transfers.signCopy(sender, { partNumber, sourceId, transferId, uploadId: "u" });

      const own = yield* store(jo);
      const theirs = yield* store(kim);
      const next = yield* seed(jo, [clip(), { ...clip(), path: "z-other.mov", size: 7 }]);
      const [wanted, other] = firstTwo(next.transfers);

      expect(yield* transfers.stored(jo, next.id)).toEqual([
        { etag: "whole", sourceId: own.transferId, transferId: wanted.id },
      ]);
      // Someone else's delivery reads as holding nothing, not as an error.
      expect(yield* transfers.stored(kim, next.id)).toEqual([]);

      const lastPart = yield* sign(jo, wanted.id, own.transferId, 4);
      expect(lastPart.url).toBe(`memory://Copy/${wanted.objectKey}/4`);
      expect(lastPart.headers).toEqual({
        range: `${192 * MIB}-${200 * MIB - 1}`,
        source: own.objectKey,
      });

      // Every unusable source fails the same way, so none says which it was.
      const nowhere = TransferId.make(crypto.randomUUID());
      for (const source of [theirs.transferId, nowhere, wanted.id]) {
        expect(yield* Effect.flip(sign(jo, wanted.id, source))).toEqual(new InvalidUpload());
      }
      expect(yield* Effect.flip(sign(jo, other.id, own.transferId))).toEqual(new InvalidUpload());
      expect(yield* Effect.flip(sign(jo, wanted.id, own.transferId, 5))).toEqual(
        new InvalidUpload(),
      );
      expect((yield* Effect.flip(sign(kim, wanted.id, theirs.transferId)))._tag).toBe(
        "DeliveryNotFound",
      );

      // A file that came in through a file request is never a source: its
      // uploader could have built it to share MD5s with one the owner sends.
      const requestId = RequestId.make(crypto.randomUUID());
      yield* db.insert(schema.fileRequest).values({
        expiresAt: new Date(Date.now() + DAY_MS),
        id: requestId,
        ownerId: jo,
        retentionDays: 3,
        title: "Send me files",
      });
      const setRequest = (value: RequestId | null) =>
        db.update(schema.delivery).set({ requestId: value }).where(eq(schema.delivery.id, own.id));
      yield* setRequest(requestId);
      expect(yield* transfers.stored(jo, next.id)).toEqual([]);
      expect(yield* Effect.flip(sign(jo, wanted.id, own.transferId))).toEqual(new InvalidUpload());
      yield* setRequest(null);

      // The copy is its own object and counts again toward the space used.
      const usedByBoth = yield* deliveries.activeBytes(jo);
      expect(usedByBoth).toBe(2 * 200 * MIB + 7);

      // Cancelling the source purges its own files only, and ends copying.
      storage.objects.set(wanted.objectKey, { etag: "copy", size: 200 * MIB });
      yield* transfers.finalize(jo, wanted.id);
      const third = yield* seed(jo, [clip()]);
      yield* deliveries.cancel(jo, own.id);
      expect(storage.objects.has(own.objectKey)).toBe(false);
      expect(storage.objects.has(wanted.objectKey)).toBe(true);
      // The copy lives on, and is itself a source now.
      expect(yield* transfers.stored(jo, third.id)).toEqual([
        { etag: "copy", sourceId: wanted.id, transferId: first(third.transfers).id },
      ]);
      expect(yield* Effect.flip(sign(jo, first(third.transfers).id, own.transferId))).toEqual(
        new InvalidUpload(),
      );

      // A finished or finalizing transfer takes no more copies.
      expect((yield* Effect.flip(sign(jo, wanted.id, own.transferId)))._tag).toBe("UploadClosed");
      yield* transfers.sign(
        jo,
        other.objectKey,
        UploadRequest.cases.Complete.make({ uploadId: "u" }),
      );
      expect((yield* Effect.flip(sign(jo, other.id, own.transferId)))._tag).toBe("UploadClosed");
    }),
  );

  it.effect("an expired delivery is no source, and a replayed create keeps its fingerprints", () =>
    Effect.gen(function* scenario() {
      yield* atWallClock;
      const lee = yield* addUser("lee");
      const deliveries = yield* Deliveries;
      const transfers = yield* Transfers;
      const file = () => ({
        ...newFile("notes.txt", 5),
        fingerprint: { sha256: "b".repeat(64), version: 1 as const },
      });
      const source = first((yield* seed(lee, [file()])).transfers);
      storage.objects.set(source.objectKey, { etag: "n", size: 5 });
      yield* transfers.finalize(lee, source.id);

      const input = newDelivery([file()]);
      const next = yield* deliveries.create(lee, input);
      expect((yield* deliveries.create(lee, input)).id).toBe(next.id);
      const { id: transferId } = first(next.transfers);
      const copy = { partNumber: 1, sourceId: source.id, transferId, uploadId: "u" };
      // A one-part file copies whole: storage refuses ranges of small sources.
      expect((yield* transfers.signCopy(lee, copy)).headers).toEqual({
        range: "whole",
        source: source.objectKey,
      });

      yield* TestClock.adjust("4 days");
      expect(yield* transfers.stored(lee, next.id)).toEqual([]);
      expect(yield* Effect.flip(transfers.signCopy(lee, copy))).toEqual(new InvalidUpload());
    }),
  );

  it.effect("holds Free senders to the signing rate, and paid plans not at all", () =>
    Effect.gen(function* scenario() {
      const fern = yield* addUser("fern");
      const free = first((yield* seed(fern, [newFile("a.bin", 200 * MIB)])).transfers);
      const cole = yield* addUser("cole");
      const comp = first((yield* seed(cole, [newFile("a.bin", 200 * MIB)])).transfers);
      const { db } = yield* Database;
      yield* db
        .insert(schema.subscription)
        .values({ plan: "studio", status: "comp", userId: cole });
      const transfers = yield* Transfers;
      const { limit, windowSeconds } = rateLimits.uploadSigning;
      const create = (sender: UserId, key: string) =>
        transfers.sign(sender, key, UploadRequest.cases.Create.make({}));

      yield* Effect.forEach(Arr.range(1, limit), () => create(fern, free.objectKey));
      const rateLimited = yield* Effect.flip(create(fern, free.objectKey));
      expect(rateLimited).toBeInstanceOf(RateLimited);
      expect(rateLimited).toMatchObject({
        limit: "uploadSigning",
        retryAfterSeconds: windowSeconds,
      });
      yield* Effect.forEach(Arr.range(1, limit + 1), () => create(cole, comp.objectKey));
    }),
  );

  it.effect("stops signing once the delivery is past its upload window", () =>
    Effect.gen(function* scenario() {
      yield* atWallClock;
      const ivy = yield* addUser("ivy");
      const created = yield* seed(ivy, [newFile("slow.bin", 9)]);
      const transfers = yield* Transfers;
      const { objectKey } = first(created.transfers);

      yield* TestClock.adjust("6 days");
      yield* transfers.sign(ivy, objectKey, UploadRequest.cases.Create.make({}));
      yield* TestClock.adjust("2 days");
      const late = yield* Effect.flip(
        transfers.sign(ivy, objectKey, UploadRequest.cases.Create.make({})),
      );
      expect(late._tag).toBe("UploadClosed");
    }),
  );
});
