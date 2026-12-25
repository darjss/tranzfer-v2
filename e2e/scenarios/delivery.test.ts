import { createHash, randomBytes, randomUUID } from "node:crypto";

import { expect, layer } from "@effect/vitest";
import {
  DeliveryId,
  DesktopCode,
  LinkToken,
  partSize,
  TransferId,
  UploadRequest,
  UserId,
} from "@tranzfer/contracts";
import type { NewDelivery } from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import { apiClient } from "../src/client";
import { Target } from "../src/target";

const MIB = 1024 * 1024;

type Api = Target["Service"]["api"];

const md5 = (bytes: Buffer) => createHash("md5").update(bytes).digest();

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const send = async (
  method: string,
  url: string,
  body?: Uint8Array | string,
  contentType?: string,
  signedHeaders: Readonly<Record<string, string>> = {},
) => {
  const headers = new Headers(signedHeaders);
  if (contentType !== undefined) {
    headers.set("content-type", contentType);
  }
  const response = await fetch(url, { body, headers, method });
  return {
    body: Buffer.from(await response.arrayBuffer()),
    headers: response.headers,
    status: response.status,
  };
};

const required = <A>(value: A | null | undefined, message: string) =>
  value === null || value === undefined ? Effect.die(new Error(message)) : Effect.succeed(value);

const uploadId = (body: Buffer) =>
  /<UploadId>(?<id>[^<]+)<\/UploadId>/u.exec(body.toString("utf-8"))?.groups?.id;

const createUpload = (api: Api, key: string) =>
  Effect.gen(function* startUpload() {
    const signed = yield* api.SignUpload({ key, request: UploadRequest.cases.Create.make({}) });
    const created = yield* Effect.promise(
      async () => await send("POST", signed.url, new Uint8Array(0)),
    );
    expect(created.status).toBe(200);
    return yield* required(uploadId(created.body), "CreateMultipartUpload returned no UploadId");
  });

const putPart = (api: Api, key: string, mpuId: string, partNumber: number, chunk: Buffer) =>
  Effect.gen(function* uploadPart() {
    const signed = yield* api.SignUpload({
      key,
      request: UploadRequest.cases.Part.make({ partNumber, uploadId: mpuId }),
    });
    const result = yield* Effect.promise(async () => await send("PUT", signed.url, chunk));
    expect(result.status).toBe(200);
    return yield* required(
      result.headers.get("etag")?.replaceAll('"', ""),
      `part ${partNumber} returned no ETag`,
    );
  });

const completeXml = (etags: readonly string[]) =>
  `<CompleteMultipartUpload>${etags
    .map(
      (etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>"${etag}"</ETag></Part>`,
    )
    .join("")}</CompleteMultipartUpload>`;

// Every non-empty file is multipart; a small one is a single part.
const uploadWhole = (api: Api, key: string, bytes: Buffer) =>
  Effect.gen(function* uploadFile() {
    const mpuId = yield* createUpload(api, key);
    const etag = yield* putPart(api, key, mpuId, 1, bytes);
    const complete = yield* api.SignUpload({
      key,
      request: UploadRequest.cases.Complete.make({ uploadId: mpuId }),
    });
    const completed = yield* Effect.promise(
      async () => await send("POST", complete.url, completeXml([etag]), "application/xml"),
    );
    expect(completed.status).toBe(200);
  });

// R2 can take a moment to make a completed multipart object visible to HEAD;
// the web client retries NotUploaded with the same backoff.
const finalize = (api: Api, transferId: TransferId) =>
  api.FinalizeTransfer({ transferId }).pipe(
    Effect.retry({
      schedule: Schedule.exponential("800 millis"),
      times: 3,
      while: Predicate.isTagged("NotUploaded"),
    }),
  );

const cleanup = (api: Api, deliveryId: DeliveryId) =>
  api
    .CancelDelivery({ deliveryId })
    .pipe(Effect.ignore({ log: "Warn", message: `cleanup cancel failed for ${deliveryId}` }));

layer(Target.layer)("staging deliveries", (it) => {
  it.effect("lifecycle · upload, finalize and anonymous download", () =>
    Effect.gen(function* lifecycle() {
      const { anon, api } = yield* Target;

      const small = Buffer.alloc(8 * 1024, 0x61);
      const bigSize = 150 * MIB;
      const big = Buffer.alloc(bigSize, 0x62);
      const now = Date.now();
      const deliveryId = DeliveryId.make(randomUUID());
      const smallId = TransferId.make(randomUUID());
      const bigId = TransferId.make(randomUUID());
      const emptyId = TransferId.make(randomUUID());
      const newDelivery: NewDelivery = {
        files: [
          {
            contentType: "text/plain",
            id: smallId,
            lastModified: now,
            path: "Ep31/small.txt",
            size: small.length,
          },
          {
            contentType: "application/octet-stream",
            id: bigId,
            lastModified: now,
            path: "Ep31/cam/big.bin",
            size: bigSize,
          },
          {
            contentType: "text/plain",
            id: emptyId,
            lastModified: now,
            path: "Ep31/empty.txt",
            size: 0,
          },
        ],
        id: deliveryId,
        retentionDays: 3,
        title: "Ep31",
      };

      const delivery = yield* api.CreateDelivery(newDelivery);
      yield* Effect.gen(function* uploaded() {
        expect(delivery.status).toBe("open");
        expect(delivery.link).toMatch(/^\/d\//u);
        const transfers = new Map(delivery.transfers.map((t) => [t.path, t]));
        const smallTransfer = yield* required(
          transfers.get("Ep31/small.txt"),
          "delivery is missing the small file transfer",
        );
        const bigTransfer = yield* required(
          transfers.get("Ep31/cam/big.bin"),
          "delivery is missing the big file transfer",
        );
        const emptyTransfer = yield* required(
          transfers.get("Ep31/empty.txt"),
          "delivery is missing the empty file transfer",
        );

        // A small file is a one-part multipart upload.
        yield* uploadWhole(api, smallTransfer.objectKey, small);
        const afterSmall = yield* finalize(api, smallId);
        expect(afterSmall.transfers.find((t) => t.id === smallId)?.state).toBe("complete");
        // An empty file is one PUT signed with If-None-Match, so replaying it
        // can't replace the object once it exists.
        const emptyPut = yield* api.SignUpload({
          key: emptyTransfer.objectKey,
          request: UploadRequest.cases.Put.make({}),
        });
        expect(emptyPut.headers).toEqual({ "content-length": "0", "if-none-match": "*" });
        const putEmpty = yield* Effect.promise(
          async () =>
            await send("PUT", emptyPut.url, new Uint8Array(0), undefined, emptyPut.headers),
        );
        expect(putEmpty.status).toBe(200);
        const replayEmpty = yield* Effect.promise(
          async () =>
            await send("PUT", emptyPut.url, new Uint8Array(0), undefined, emptyPut.headers),
        );
        expect(replayEmpty.status).toBe(412);
        yield* finalize(api, emptyId);

        // Big file: multipart create, three signed part PUTs, list, complete.
        const mpuId = yield* createUpload(api, bigTransfer.objectKey);
        const part = partSize(bigSize);
        const etags = yield* Effect.forEach([1, 2, 3], (partNumber) =>
          putPart(
            api,
            bigTransfer.objectKey,
            mpuId,
            partNumber,
            big.subarray((partNumber - 1) * part, partNumber * part),
          ),
        );

        // A second upload on the same key, fully prepared before finalize, is
        // the replay a sender could try later to swap the file. Its part is
        // the signed length, other bytes.
        const rogueId = yield* createUpload(api, bigTransfer.objectKey);
        const rogueEtag = yield* putPart(
          api,
          bigTransfer.objectKey,
          rogueId,
          1,
          Buffer.alloc(part, 0x78),
        );
        const rogueComplete = yield* api.SignUpload({
          key: bigTransfer.objectKey,
          request: UploadRequest.cases.Complete.make({ uploadId: rogueId }),
        });

        const list = yield* api.SignUpload({
          key: bigTransfer.objectKey,
          request: UploadRequest.cases.List.make({ uploadId: mpuId }),
        });
        const listed = yield* Effect.promise(async () => await send("GET", list.url));
        expect(listed.status).toBe(200);
        const partNumbers = [
          ...listed.body.toString("utf-8").matchAll(/<PartNumber>(?<n>\d+)<\/PartNumber>/gu),
        ].map((match) => match.groups?.n);
        expect(partNumbers).toEqual(["1", "2", "3"]);

        const complete = yield* api.SignUpload({
          key: bigTransfer.objectKey,
          request: UploadRequest.cases.Complete.make({ uploadId: mpuId }),
        });
        const completed = yield* Effect.promise(
          async () => await send("POST", complete.url, completeXml(etags), "application/xml"),
        );
        expect(completed.status).toBe(200);

        const ready = yield* finalize(api, bigId);
        expect(ready.status).toBe("ready");

        // Finalize sealed the key: the rogue upload was aborted and no new
        // upload can start, so the verified bytes are the only bytes.
        const replayed = yield* Effect.promise(
          async () =>
            await send("POST", rogueComplete.url, completeXml([rogueEtag]), "application/xml"),
        );
        expect(replayed.status).not.toBe(200);
        const reopened = yield* Effect.flip(
          api.SignUpload({
            key: bigTransfer.objectKey,
            request: UploadRequest.cases.Create.make({}),
          }),
        );
        expect(reopened._tag).toBe("UploadClosed");
        const expiresAt = yield* required(ready.expiresAt, "ready delivery has no expiresAt");
        const daysToExpiry = (expiresAt.getTime() - Date.now()) / 86_400_000;
        expect(daysToExpiry).toBeGreaterThan(2.5);
        expect(daysToExpiry).toBeLessThan(3.5);

        // Idempotent finalize and CreateDelivery replay.
        const again = yield* finalize(api, bigId);
        expect(again.status).toBe("ready");
        const replay = yield* api.CreateDelivery(newDelivery);
        expect(replay.id).toBe(deliveryId);
        expect(replay.link).toBe(delivery.link);
        const conflict = yield* Effect.flip(
          api.CreateDelivery({
            files: newDelivery.files.map((file, index) =>
              index === 0 ? { ...file, size: file.size + 1 } : file,
            ),
            id: newDelivery.id,
            retentionDays: newDelivery.retentionDays,
            title: newDelivery.title,
          }),
        );
        expect(conflict._tag).toBe("DeliveryConflict");

        // Anonymous link: downloads verify byte-for-byte, no session cookie.
        const token = LinkToken.make(delivery.link.slice("/d/".length));
        const shared = yield* anon.OpenLink({ token });
        expect(shared.files).toHaveLength(3);
        const digests = new Map([
          ["Ep31/small.txt", sha256(small)],
          ["Ep31/cam/big.bin", sha256(big)],
          ["Ep31/empty.txt", sha256(Buffer.alloc(0))],
        ]);
        const etagOf = new Map<string, string | null>();
        yield* Effect.forEach(shared.files, (file) =>
          Effect.promise(async () => {
            const result = await send("GET", file.url);
            expect(result.status).toBe(200);
            expect(sha256(result.body)).toBe(digests.get(file.path));
            const basename = file.path.split("/").at(-1) ?? "";
            expect(result.headers.get("content-disposition") ?? "").toContain(basename);
            etagOf.set(file.path, result.headers.get("etag"));
          }),
        );

        // The desktop app continues a file with a Range, which must hold only
        // for the object it started with. R2 ignores If-Range, so If-Match it is.
        const bigUrl = yield* required(
          shared.files.find(({ path }) => path === "Ep31/cam/big.bin")?.url,
          "the link is missing the big file",
        );
        const from = bigSize - 5;
        const tail = (ifMatch: string) =>
          Effect.promise(
            async () =>
              await send("GET", bigUrl, undefined, undefined, {
                "if-match": ifMatch,
                range: `bytes=${from}-`,
              }),
          );
        const bigEtag = etagOf.get("Ep31/cam/big.bin") ?? "";
        const rest = yield* tail(bigEtag);
        expect(rest.status).toBe(206);
        expect(rest.headers.get("content-range")).toBe(`bytes ${from}-${bigSize - 1}/${bigSize}`);
        expect(rest.headers.get("etag")).toBe(bigEtag);
        expect(rest.body).toHaveLength(5);
        const other = yield* tail(`"${"0".repeat(32)}"`);
        expect(other.status).toBe(412);

        const tampered = LinkToken.make(`${token.split(".")[0]}.${"A".repeat(43)}`);
        const badLink = yield* Effect.flip(anon.OpenLink({ token: tampered }));
        expect(badLink._tag).toBe("LinkNotFound");

        // Only an expired link takes a request or comes back. A stage can't
        // expire one in a test run, so these are the refusals; the API tests
        // move the clock.
        const words = { email: null, name: "", note: "" };
        const early = yield* Effect.flip(anon.AskForLink({ token, ...words }));
        expect(early._tag).toBe("LinkNotExpired");
        const madeUp = yield* Effect.flip(anon.AskForLink({ token: tampered, ...words }));
        expect(madeUp).toEqual(badLink);
        const unknown = yield* Effect.flip(
          api.CreateDelivery({
            files: [{ ...newDelivery.files[0], id: TransferId.make(randomUUID()) }],
            id: DeliveryId.make(randomUUID()),
            retentionDays: 1,
            revives: DeliveryId.make(randomUUID()),
            title: "Ep31",
          }),
        );
        expect(unknown._tag).toBe("DeliveryNotRevivable");

        // Bringing a link back compares picked files with R2's ETags, so their
        // form matters: the MD5 of the parts' MD5s and their count, or the
        // plain MD5 of a single PUT, both in quotes.
        const parts = etags.map((etag) => Buffer.from(etag, "hex"));
        const kept = yield* api.ListSentFiles({ deliveryId });
        expect(Object.fromEntries(kept.map(({ etag, path }) => [path, etag]))).toEqual({
          "Ep31/cam/big.bin": `"${md5(Buffer.concat(parts)).toString("hex")}-3"`,
          "Ep31/empty.txt": `"${md5(Buffer.alloc(0)).toString("hex")}"`,
          "Ep31/small.txt": `"${md5(md5(small)).toString("hex")}-1"`,
        });
      }).pipe(Effect.ensuring(cleanup(api, delivery.id)));
    }),
  );

  it.effect("versions · one link serves version 1 until version 2 is whole, then version 2", () =>
    Effect.gen(function* versions() {
      const { anon, api } = yield* Target;
      const kept = randomBytes(2 * MIB);
      const cut = randomBytes(MIB);
      const fixed = randomBytes(MIB);
      const extra = randomBytes(8 * 1024);
      const create = (files: readonly (readonly [string, Buffer])[]): NewDelivery => ({
        files: files.map(([path, bytes]) => ({
          contentType: null,
          fingerprint: { sha256: sha256(bytes), version: 1 },
          id: TransferId.make(randomUUID()),
          lastModified: Date.now(),
          path,
          size: bytes.length,
        })),
        id: DeliveryId.make(randomUUID()),
        retentionDays: 1,
        title: "Cut",
      });
      const one = [
        ["cut.mov", cut],
        ["dropped.txt", extra],
        ["kept.mov", kept],
      ] as const;
      const two = [
        ["added.txt", extra],
        ["cut.mov", fixed],
        ["kept.mov", kept],
      ] as const;
      const digests = (files: readonly (readonly [string, Buffer])[]) =>
        Object.fromEntries(files.map(([path, bytes]) => [path, sha256(bytes)]));
      const download = (files: readonly { readonly path: string; readonly url: string }[]) =>
        Effect.map(
          Effect.forEach(files, ({ path, url }) =>
            Effect.promise(async () => [path, sha256((await send("GET", url)).body)] as const),
          ),
          Object.fromEntries,
        );

      const first = yield* api.CreateDelivery(create(one));
      yield* Effect.gen(function* firstUp() {
        for (const [index, [, bytes]] of one.entries()) {
          const transfer = yield* required(first.transfers[index], "version 1 lost a file");
          yield* uploadWhole(api, transfer.objectKey, bytes);
          yield* finalize(api, transfer.id);
        }
        const token = LinkToken.make(first.link.slice("/d/".length));

        const second = yield* api.CreateDelivery({ ...create(two), revives: first.id });
        yield* Effect.gen(function* secondUp() {
          expect(second).toMatchObject({ link: first.link, status: "open", version: 2 });
          const rival = yield* Effect.flip(
            api.CreateDelivery({ ...create(two), revives: first.id }),
          );
          expect(rival._tag).toBe("DeliveryNotRevivable");
          const [added, changed, same] = second.transfers;
          for (const [transfer, bytes] of [
            [added, extra],
            [changed, fixed],
          ] as const) {
            const { id, objectKey } = yield* required(transfer, "version 2 lost a file");
            yield* uploadWhole(api, objectKey, bytes);
            yield* finalize(api, id);
          }

          // Two of three files are in. The link still serves version 1, whole.
          const during = yield* anon.OpenLink({ token });
          expect(during).toMatchObject({ changes: null, deliveryId: first.id, version: 1 });
          expect(yield* download(during.files)).toEqual(digests(one));

          // The file that didn't change is copied from version 1, not uploaded.
          const { id: keptId, objectKey } = yield* required(same, "version 2 lost a file");
          const stored = yield* api.ListStored({ deliveryId: second.id });
          const { sourceId } = yield* required(
            stored.find(({ transferId }) => transferId === keptId),
            "the unchanged file isn't offered",
          );
          const mpuId = yield* createUpload(api, objectKey);
          const copy = yield* api.SignCopy({
            partNumber: 1,
            sourceId,
            transferId: keptId,
            uploadId: mpuId,
          });
          const copied = yield* Effect.promise(
            async () => await send("PUT", copy.url, undefined, undefined, copy.headers),
          );
          const etag = md5(kept).toString("hex");
          expect(copied.body.toString("utf-8")).toContain(etag);
          const complete = yield* api.SignUpload({
            key: objectKey,
            request: UploadRequest.cases.Complete.make({ uploadId: mpuId }),
          });
          yield* Effect.promise(
            async () => await send("POST", complete.url, completeXml([etag]), "application/xml"),
          );
          expect((yield* finalize(api, keptId)).status).toBe("ready");

          const after = yield* anon.OpenLink({ token });
          expect(after).toMatchObject({
            changes: { added: ["added.txt"], changed: ["cut.mov"], removed: ["dropped.txt"] },
            deliveryId: second.id,
            version: 2,
          });
          expect(yield* download(after.files)).toEqual(digests(two));
          // Somebody who began with version 1 can still finish it.
          expect(yield* download(during.files)).toEqual(digests(one));

          // A late word about version 1 says nothing about version 2.
          yield* anon.ReportDownload({
            deliveryId: first.id,
            event: "saved",
            path: "cut.mov",
            token,
          });
          const listed = yield* api.ListDeliveries();
          expect(listed.find(({ id }) => id === first.id)).toBeUndefined();
          expect(listed.find(({ id }) => id === second.id)).toMatchObject({
            download: null,
            previous: { id: first.id, status: "ready" },
          });

          // Cancelling it ends the link, and version 1 doesn't come back.
          yield* api.CancelDelivery({ deliveryId: second.id });
          expect((yield* Effect.flip(anon.OpenLink({ token })))._tag).toBe("LinkNotFound");
        }).pipe(Effect.ensuring(cleanup(api, second.id)));
      }).pipe(Effect.ensuring(cleanup(api, first.id)));
    }),
  );

  it.effect("never twice · a stored file is copied, and outlives the delivery it came from", () =>
    Effect.gen(function* neverTwice() {
      const { anon, api, baseUrl } = yield* Target;
      const clip = randomBytes(150 * MIB);
      const notes = randomBytes(8 * 1024);
      // The fingerprint samples a file, so an edit can leave it unchanged. This
      // one claims the clip's: storage's ETag is what must tell them apart.
      const edited = Buffer.from(clip);
      edited[100 * MIB] = edited.readUInt8(100 * MIB) === 0 ? 1 : 0;
      const print = () => ({ sha256: randomBytes(32).toString("hex"), version: 1 as const });
      const prints = { clip: print(), notes: print() };
      const file = (path: string, bytes: Buffer, fingerprint: typeof prints.clip) => ({
        contentType: null,
        fingerprint,
        id: TransferId.make(randomUUID()),
        lastModified: Date.now(),
        path,
        size: bytes.length,
      });
      const create = (files: NewDelivery["files"], title: string) =>
        api.CreateDelivery({ files, id: DeliveryId.make(randomUUID()), retentionDays: 1, title });
      const transferOf = (delivery: Effect.Success<ReturnType<typeof create>>, path: string) =>
        required(
          delivery.transfers.find((t) => t.path === path),
          `delivery is missing ${path}`,
        );
      const partsOf = (bytes: Buffer) => {
        const each = partSize(bytes.length);
        return Array.from({ length: Math.ceil(bytes.length / each) }, (_, index) =>
          bytes.subarray(index * each, (index + 1) * each),
        );
      };
      const etagOf = (bytes: Buffer) => {
        const parts = partsOf(bytes).map((part) => md5(part));
        return `"${md5(Buffer.concat(parts)).toString("hex")}-${parts.length}"`;
      };
      const complete = (key: string, mpuId: string, etags: readonly string[]) =>
        Effect.gen(function* completeUpload() {
          const signed = yield* api.SignUpload({
            key,
            request: UploadRequest.cases.Complete.make({ uploadId: mpuId }),
          });
          const done = yield* Effect.promise(
            async () => await send("POST", signed.url, completeXml(etags), "application/xml"),
          );
          expect(done.status).toBe(200);
        });
      const upload = (key: string, bytes: Buffer) =>
        Effect.gen(function* uploadAll() {
          const mpuId = yield* createUpload(api, key);
          const etags = yield* Effect.forEach(partsOf(bytes), (part, index) =>
            putPart(api, key, mpuId, index + 1, part),
          );
          yield* complete(key, mpuId, etags);
        });

      const first = yield* create(
        [file("clip.mov", clip, prints.clip), file("notes.txt", notes, prints.notes)],
        "Cut v1",
      );
      yield* Effect.gen(function* storedOnce() {
        const firstClip = yield* transferOf(first, "clip.mov");
        const firstNotes = yield* transferOf(first, "notes.txt");
        yield* upload(firstClip.objectKey, clip);
        yield* finalize(api, firstClip.id);
        // As the browser sends a small file: one PUT, whose ETag is its plain MD5.
        const put = yield* api.SignUpload({
          key: firstNotes.objectKey,
          request: UploadRequest.cases.Put.make({}),
        });
        const landed = yield* Effect.promise(
          async () => await send("PUT", put.url, notes, undefined, put.headers),
        );
        expect(landed.status).toBe(200);
        expect((yield* finalize(api, firstNotes.id)).status).toBe("ready");
        const firstToken = LinkToken.make(first.link.slice("/d/".length));
        const firstLink = yield* anon.OpenLink({ token: firstToken });

        const second = yield* create(
          [
            file("clip.mov", clip, prints.clip),
            file("edited.mov", edited, prints.clip),
            file("notes.txt", notes, prints.notes),
          ],
          "Cut v2",
        );
        yield* Effect.gen(function* reused() {
          const secondClip = yield* transferOf(second, "clip.mov");
          const secondEdited = yield* transferOf(second, "edited.mov");
          const secondNotes = yield* transferOf(second, "notes.txt");

          // All three look stored. The ETag clears two and gives the edit away.
          const stored = new Map(
            (yield* api.ListStored({ deliveryId: second.id })).map((found) => [
              found.transferId,
              found,
            ]),
          );
          const clipSource = yield* required(stored.get(secondClip.id), "the clip isn't offered");
          const editedSource = yield* required(stored.get(secondEdited.id), "no offer to refuse");
          const notesSource = yield* required(
            stored.get(secondNotes.id),
            "the notes aren't offered",
          );
          expect(clipSource).toMatchObject({ etag: etagOf(clip), sourceId: firstClip.id });
          expect(editedSource.etag).not.toBe(etagOf(edited));
          expect(notesSource).toMatchObject({
            etag: `"${md5(notes).toString("hex")}"`,
            sourceId: firstNotes.id,
          });

          // Copies every part with requests that carry no body. R2's answer for
          // each has to be the MD5 of the local part, or the copy isn't the file.
          const copy = (transfer: typeof secondClip, sourceId: TransferId, bytes: Buffer) =>
            Effect.gen(function* copyAll() {
              const mpuId = yield* createUpload(api, transfer.objectKey);
              const etags = yield* Effect.forEach(
                partsOf(bytes),
                (part, index) =>
                  Effect.gen(function* copyPart() {
                    const signed = yield* api.SignCopy({
                      partNumber: index + 1,
                      sourceId,
                      transferId: transfer.id,
                      uploadId: mpuId,
                    });
                    const answer = yield* Effect.promise(
                      async () =>
                        await send("PUT", signed.url, undefined, undefined, signed.headers),
                    );
                    const text = answer.body.toString("utf-8");
                    expect({ status: answer.status, text }).toMatchObject({ status: 200 });
                    const hex = md5(part).toString("hex");
                    expect(text).toContain(hex);
                    return hex;
                  }),
                { concurrency: 6 },
              );
              yield* complete(transfer.objectKey, mpuId, etags);
              return yield* finalize(api, transfer.id);
            });
          yield* copy(secondClip, clipSource.sourceId, clip);
          yield* copy(secondNotes, notesSource.sourceId, notes);

          // The browser sends these itself, so R2 has to allow the headers.
          const editedUpload = yield* createUpload(api, secondEdited.objectKey);
          const late = yield* api.SignCopy({
            partNumber: 1,
            sourceId: editedSource.sourceId,
            transferId: secondEdited.id,
            uploadId: editedUpload,
          });
          const preflight = yield* Effect.promise(
            async () =>
              await send("OPTIONS", late.url, undefined, undefined, {
                "access-control-request-headers": Object.keys(late.headers).join(","),
                "access-control-request-method": "PUT",
                origin: baseUrl,
              }),
          );
          expect(preflight.headers.get("access-control-allow-origin")).toBe(baseUrl);
          expect(preflight.headers.get("access-control-allow-headers")).toContain(
            "x-amz-copy-source-range",
          );

          // Cancelling the first delivery deletes its objects at once: links
          // already handed out die and a copy signed before finds no source.
          yield* api.CancelDelivery({ deliveryId: first.id });
          const dead = yield* Effect.forEach(firstLink.files, ({ url }) =>
            Effect.promise(async () => (await send("GET", url)).status),
          );
          expect(dead).toEqual([404, 404]);
          const orphan = yield* Effect.promise(
            async () => await send("PUT", late.url, undefined, undefined, late.headers),
          );
          expect(orphan.status).toBe(404);
          const refused = yield* Effect.flip(
            api.SignCopy({
              partNumber: 1,
              sourceId: editedSource.sourceId,
              transferId: secondEdited.id,
              uploadId: editedUpload,
            }),
          );
          expect(refused._tag).toBe("InvalidUpload");

          // The second delivery finishes and serves the right bytes without it.
          yield* upload(secondEdited.objectKey, edited);
          expect((yield* finalize(api, secondEdited.id)).status).toBe("ready");
          const link = yield* anon.OpenLink({
            token: LinkToken.make(second.link.slice("/d/".length)),
          });
          const digests = yield* Effect.forEach(link.files, ({ path, url }) =>
            Effect.promise(async () => [path, sha256((await send("GET", url)).body)] as const),
          );
          expect(Object.fromEntries(digests)).toEqual({
            "clip.mov": sha256(clip),
            "edited.mov": sha256(edited),
            "notes.txt": sha256(notes),
          });
        }).pipe(Effect.ensuring(cleanup(api, second.id)));
      }).pipe(Effect.ensuring(cleanup(api, first.id)));
    }),
  );

  it.effect("signing rules · invalid uploads rejected on an open delivery", () =>
    Effect.gen(function* rules() {
      const { anon, api } = yield* Target;
      const delivery = yield* api.CreateDelivery({
        files: [
          {
            contentType: "application/octet-stream",
            id: TransferId.make(randomUUID()),
            lastModified: Date.now(),
            path: "pending.bin",
            size: 150 * MIB,
          },
        ],
        id: DeliveryId.make(randomUUID()),
        retentionDays: 1,
        title: "Pending",
      });
      yield* Effect.gen(function* rejected() {
        const key = delivery.transfers[0].objectKey;

        const part4 = yield* Effect.flip(
          api.SignUpload({
            key,
            request: UploadRequest.cases.Part.make({ partNumber: 4, uploadId: "x" }),
          }),
        );
        expect(part4._tag).toBe("InvalidUpload");

        const unknown = yield* Effect.flip(
          api.SignUpload({ key: "d/nope/nope", request: UploadRequest.cases.Create.make({}) }),
        );
        expect(unknown._tag).toBe("DeliveryNotFound");

        const link = yield* Effect.flip(
          anon.OpenLink({ token: LinkToken.make(delivery.link.slice("/d/".length)) }),
        );
        expect(link._tag).toBe("LinkNotReady");
      }).pipe(Effect.ensuring(cleanup(api, delivery.id)));
    }),
  );

  it.effect("pinned length · R2 refuses a body longer than the signed length", () =>
    Effect.gen(function* pinned() {
      const { api } = yield* Target;
      const part = partSize(128 * MIB);
      const file = (path: string, size: number) => ({
        contentType: "application/octet-stream",
        id: TransferId.make(randomUUID()),
        lastModified: Date.now(),
        path,
        size,
      });
      const delivery = yield* api.CreateDelivery({
        files: [file("exact.bin", 2 * part), file("one.bin", 1), file("short.bin", part + 10)],
        id: DeliveryId.make(randomUUID()),
        retentionDays: 1,
        title: "Pinned",
      });
      yield* Effect.gen(function* refused() {
        const transfer = (path: string) =>
          required(
            delivery.transfers.find((t) => t.path === path),
            `delivery is missing ${path}`,
          );
        const exact = yield* transfer("exact.bin");
        const one = yield* transfer("one.bin");
        const short = yield* transfer("short.bin");
        // Without the signed content-length header, fetch sends the body's own
        // length, which is what a tampering client controls.
        const errorCode = (body: Buffer) =>
          /<Code>(?<code>[^<]+)<\/Code>/u.exec(body.toString("utf-8"))?.groups?.code;

        // A 1-byte file declared at create: a 2-byte PUT is refused, 1 byte lands.
        const put = yield* api.SignUpload({
          key: one.objectKey,
          request: UploadRequest.cases.Put.make({}),
        });
        expect(put.headers).toEqual({ "content-length": "1", "if-none-match": "*" });
        const oversizedPut = yield* Effect.promise(
          async () =>
            await send("PUT", put.url, Buffer.from("ab"), undefined, { "if-none-match": "*" }),
        );
        expect({ code: errorCode(oversizedPut.body), status: oversizedPut.status }).toEqual({
          code: "SignatureDoesNotMatch",
          status: 403,
        });
        const exactPut = yield* Effect.promise(
          async () => await send("PUT", put.url, Buffer.from("a"), undefined, put.headers),
        );
        expect(exactPut.status).toBe(200);
        const afterOne = yield* finalize(api, one.id);
        expect(afterOne.transfers.find((t) => t.id === one.id)?.state).toBe("complete");

        // A short last part signs its own length: one byte over is refused.
        const shortId = yield* createUpload(api, short.objectKey);
        const lastPart = yield* api.SignUpload({
          key: short.objectKey,
          request: UploadRequest.cases.Part.make({ partNumber: 2, uploadId: shortId }),
        });
        expect(lastPart.headers).toEqual({ "content-length": "10" });
        const oversizedPart = yield* Effect.promise(
          async () => await send("PUT", lastPart.url, Buffer.alloc(11, 0x73)),
        );
        expect({ code: errorCode(oversizedPart.body), status: oversizedPart.status }).toEqual({
          code: "SignatureDoesNotMatch",
          status: 403,
        });
        yield* putPart(api, short.objectKey, shortId, 2, Buffer.alloc(10, 0x73));

        // A file of exactly two full parts uploads and finalizes as before.
        const bytes = Buffer.alloc(2 * part, 0x65);
        const exactId = yield* createUpload(api, exact.objectKey);
        const etags = yield* Effect.forEach([1, 2], (partNumber) =>
          putPart(
            api,
            exact.objectKey,
            exactId,
            partNumber,
            bytes.subarray((partNumber - 1) * part, partNumber * part),
          ),
        );
        const complete = yield* api.SignUpload({
          key: exact.objectKey,
          request: UploadRequest.cases.Complete.make({ uploadId: exactId }),
        });
        const completed = yield* Effect.promise(
          async () => await send("POST", complete.url, completeXml(etags), "application/xml"),
        );
        expect(completed.status).toBe(200);
        const afterExact = yield* finalize(api, exact.id);
        expect(afterExact.transfers.find((t) => t.id === exact.id)?.state).toBe("complete");
      }).pipe(Effect.ensuring(cleanup(api, delivery.id)));
    }),
  );

  it.effect("browser rules · security headers, and /rpc refuses cross-site POSTs", () =>
    Effect.gen(function* browserRules() {
      const { baseUrl } = yield* Target;
      const rpc = (headers: Record<string, string>) =>
        Effect.promise(
          async () =>
            await fetch(`${baseUrl}/rpc`, {
              body: "{}",
              headers: { "content-type": "application/json", ...headers },
              method: "POST",
            }),
        );
      // "/" is prerendered and served from public/_headers; "/deliveries" and
      // "/rpc" go through the Worker in src/middleware.ts.
      const pages = yield* Effect.forEach(["/", "/deliveries"], (path) =>
        Effect.promise(async () => await fetch(`${baseUrl}${path}`)),
      );
      const crossSite = yield* rpc({ "sec-fetch-site": "cross-site" });
      const sameSite = yield* rpc({ "sec-fetch-site": "same-site" });
      const otherOrigin = yield* rpc({ origin: "https://example.com" });
      const sameOrigin = yield* rpc({ origin: baseUrl, "sec-fetch-site": "same-origin" });

      for (const response of [...pages, crossSite]) {
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      }
      expect([crossSite.status, sameSite.status, otherOrigin.status]).toEqual([403, 403, 403]);
      expect(sameOrigin.status).not.toBe(403);
    }),
  );

  it.effect(
    "people · an invite shows only the address, can't be sent to, and withdrawing takes it back",
    () =>
      Effect.gen(function* people() {
        const { api } = yield* Target;
        const me = yield* api.GetMe();
        const self = yield* Effect.flip(api.InviteConnection({ email: me.email.toUpperCase() }));
        expect(self._tag).toBe("InviteRefused");

        // One fixed address: a stage charges it against the invite cap once.
        const email = "people-scenario@example.com";
        const find = Effect.map(api.ListConnections(), (list) =>
          list.filter((person) => person.email === email),
        );
        yield* api.InviteConnection({ email: "People-Scenario@example.com" });
        const [invited] = yield* find;
        expect(invited).toMatchObject({ email, name: null, status: "invited" });
        const { id } = yield* required(invited, "the invite is not listed");
        const accept = yield* Effect.flip(api.AcceptConnection({ connectionId: id }));
        expect(accept._tag).toBe("InviteNotFound");

        // Only a connected person can be sent to, and a refused delivery never exists.
        const delivery = {
          files: [
            {
              contentType: null,
              id: TransferId.make(randomUUID()),
              lastModified: Date.now(),
              path: "for-you.txt",
              size: 5,
            },
          ],
          id: DeliveryId.make(randomUUID()),
          retentionDays: 1,
          title: "Inbox scenario",
        } satisfies NewDelivery;
        const unanswered = yield* Effect.flip(
          api.CreateDelivery({ ...delivery, recipients: [id] }),
        );
        expect(unanswered._tag).toBe("RecipientNotConnected");
        const missing = yield* Effect.flip(api.CancelDelivery({ deliveryId: delivery.id }));
        expect(missing._tag).toBe("DeliveryNotFound");

        // The inbox is for the people named: the sender's own delivery isn't in it.
        const sent = yield* api.CreateDelivery(delivery);
        expect(sent.recipients).toEqual([]);
        const inbox = yield* api.ListInbox();
        expect(inbox.map((item) => item.id)).not.toContain(sent.id);
        const transferId = sent.transfers[0].id;
        const refused = yield* Effect.all([
          Effect.flip(api.ListInboxFiles({ deliveryId: sent.id })),
          Effect.flip(api.SignInboxDownload({ transferId })),
          Effect.flip(api.ReportInboxDownload({ event: "saved", transferId })),
        ]);
        expect(refused.map((error) => error._tag)).toEqual([
          "DeliveryNotFound",
          "DeliveryNotFound",
          "DeliveryNotFound",
        ]);
        yield* api.CancelDelivery({ deliveryId: sent.id });

        yield* api.RemoveConnection({ connectionId: id });
        expect(yield* find).toEqual([]);
      }),
  );

  it.effect("desktop sign-in · one code, one app, its own revocable session", () =>
    Effect.gen(function* desktopSignIn() {
      const { baseUrl, loginKey } = yield* Target;
      const post = (
        path: string,
        body: Readonly<Record<string, string>>,
        headers: Readonly<Record<string, string>> = {},
      ) =>
        Effect.promise(async () => {
          const response = await fetch(`${baseUrl}/api/auth/${path}`, {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json", ...headers },
            method: "POST",
          });
          const session = response.headers
            .getSetCookie()
            .map((cookie) => cookie.split(";")[0] ?? "")
            .find((cookie) => cookie.includes("session_token="));
          return { json: await response.json(), session, status: response.status };
        });
      const secret = () => randomBytes(32).toString("base64url");
      const s256 = (text: string) => createHash("sha256").update(text).digest("base64url");
      const browser = yield* required(
        (yield* post("staging-login", { key: loginKey })).session,
        "staging-login set no session",
      );
      const { id: userId } = yield* (yield* apiClient(baseUrl, browser)).GetMe();
      const authorize = (challenge: string, headers: Record<string, string>, shown = userId) =>
        post("desktop/authorize", { challenge, userId: shown }, headers);
      const own = { cookie: browser, origin: baseUrl };
      const codeFor = (verifier: string) =>
        Effect.map(
          authorize(s256(verifier), own),
          ({ json }) => Schema.decodeUnknownSync(DesktopCode)(json).code,
        );

      // Only the confirm page's own origin, with a session, gets a code.
      const verifier = secret();
      const refusals = yield* Effect.all([
        authorize(s256(verifier), { origin: baseUrl }),
        authorize(s256(verifier), { cookie: browser, origin: "https://example.com" }),
        authorize(s256(verifier), { cookie: browser }),
        // The page showed an account this browser is no longer signed in as.
        authorize(s256(verifier), own, UserId.make("someone-else")),
      ]);
      expect(refusals.map(({ status }) => status)).toEqual([401, 403, 403, 409]);

      const code = yield* codeFor(verifier);
      const exchanged = yield* post("desktop/token", { code, verifier });
      expect(exchanged.status).toBe(200);
      const app = yield* required(exchanged.session, "the exchange set no session");
      expect(app).not.toBe(browser);
      const desktop = yield* apiClient(baseUrl, app);
      expect((yield* desktop.GetMe()).email).toBe("staging@tranzfer.app");

      const replay = yield* post("desktop/token", { code, verifier });
      expect([replay.status, replay.session]).toEqual([400, undefined]);

      // A wrong verifier gets nothing and uses the code up.
      const stolen = yield* codeFor(verifier);
      const wrong = yield* post("desktop/token", { code: stolen, verifier: secret() });
      const late = yield* post("desktop/token", { code: stolen, verifier });
      expect([wrong.status, late.status]).toEqual([400, 400]);

      // Signing the app out ends its session at once and leaves the browser's.
      const signedOut = yield* post("sign-out", {}, { cookie: app, origin: baseUrl });
      expect(signedOut.status).toBe(200);
      expect((yield* Effect.flip(desktop.GetMe()))._tag).toBe("Unauthorized");
      const browserClient = yield* apiClient(baseUrl, browser);
      expect((yield* browserClient.GetMe()).email).toBe("staging@tranzfer.app");
    }).pipe(Effect.provide([RpcSerialization.layerJson, FetchHttpClient.layer])),
  );

  it.effect("cancel · aborts remote multipart and closes signing", () =>
    Effect.gen(function* cancel() {
      const { anon, api } = yield* Target;
      const deliveryId = DeliveryId.make(randomUUID());
      const delivery = yield* api.CreateDelivery({
        files: [
          {
            contentType: "application/octet-stream",
            id: TransferId.make(randomUUID()),
            lastModified: Date.now(),
            path: "junk.bin",
            size: 70 * MIB,
          },
        ],
        id: deliveryId,
        retentionDays: 3,
        title: "Cancelme",
      });
      yield* Effect.gen(function* aborted() {
        const key = delivery.transfers[0].objectKey;

        const create = yield* api.SignUpload({ key, request: UploadRequest.cases.Create.make({}) });
        const created = yield* Effect.promise(
          async () => await send("POST", create.url, new Uint8Array(0)),
        );
        expect(created.status).toBe(200);
        const mpuId = yield* required(
          uploadId(created.body),
          "CreateMultipartUpload returned no UploadId",
        );

        const part1 = yield* api.SignUpload({
          key,
          request: UploadRequest.cases.Part.make({ partNumber: 1, uploadId: mpuId }),
        });
        const put1 = yield* Effect.promise(
          async () => await send("PUT", part1.url, Buffer.alloc(partSize(70 * MIB), 0x63)),
        );
        expect(put1.status).toBe(200);

        const presigned2 = yield* api.SignUpload({
          key,
          request: UploadRequest.cases.Part.make({ partNumber: 2, uploadId: mpuId }),
        });

        const cancelled = yield* api.CancelDelivery({ deliveryId });
        expect(cancelled.status).toBe("cancelled");
        expect(cancelled.transfers[0].state).toBe("cancelled");

        // The URL signed before cancel is dead: the MPU was aborted remotely.
        // The body is part 2's signed length, so only the abort can refuse it.
        const orphan = yield* Effect.promise(
          async () =>
            await send("PUT", presigned2.url, Buffer.alloc(70 * MIB - partSize(70 * MIB), 0x78)),
        );
        expect(orphan.status).not.toBe(200);
        expect(orphan.body.toString("utf-8")).toContain("NoSuchUpload");

        const closed = yield* Effect.flip(
          api.SignUpload({ key, request: UploadRequest.cases.Create.make({}) }),
        );
        expect(closed._tag).toBe("UploadClosed");

        const again = yield* api.CancelDelivery({ deliveryId });
        expect(again.status).toBe("cancelled");

        // A cancelled link takes no request, in the words of an unknown one.
        const token = LinkToken.make(delivery.link.slice("/d/".length));
        const ask = yield* Effect.flip(anon.AskForLink({ email: null, name: "", note: "", token }));
        expect(ask._tag).toBe("LinkNotFound");
      }).pipe(Effect.ensuring(cleanup(api, delivery.id)));
    }),
  );
});
