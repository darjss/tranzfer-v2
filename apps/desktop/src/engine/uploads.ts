import {
  checkFiles,
  defaultRetentionDays,
  DeliveryId,
  isSinglePut,
  partCount,
  partSize,
  UploadRequest,
} from "@tranzfer/contracts";
import type {
  Delivery,
  RetentionDays,
  SignedUrl,
  StoredFile,
  TransferId,
} from "@tranzfer/contracts";
import {
  copyPart,
  deliveryTitle,
  deviceFailed,
  fingerprint,
  listRemoteParts,
  retryWhileNotUploaded,
  verifyParts,
} from "@tranzfer/upload-core";
import type { ListedPart } from "@tranzfer/upload-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";

import { JobState, CannotSend } from "../shared/transfers";
import type { ListedFile } from "../shared/projects";
import type { Person, Problem } from "../shared/transfers";
import { matchesOnThread } from "./hashing";
import { JobStore } from "./job-store";
import type { JobRow, NewUploadFile, UploadFile } from "./job-store";
import { Live } from "./live";
import { Pace } from "./pace";
import { Session } from "./session";
import { bodyOf, identify, identifyListed, inspect, openSource } from "./source";
import type { Source } from "./source";
import { answered, Blocked, eachOf, retryQuickly, Stalled } from "./trouble";
import { watched } from "./watched";

// As many as there are streams (pace.ts), so one job alone can use them all, and
// one more part in line. Without it a stream goes to the next job each time a
// part lands, even when this one was put first.
const PARTS_PER_FILE = 7;
const FILES_PER_JOB = 6;
const FINGERPRINTS = 4;
// Storage copies by itself, so these take nothing from the six above.
const COPIES = 6;
// About a minute. Sending a file again that is already stored costs far more.
const COPY_RETRIES = { schedule: Schedule.exponential("1 second"), times: 6 };

const ended = () => Effect.fail(new Blocked({ file: null, problem: "ended" }));

const make = Effect.gen(function* makeUploads() {
  const { upload: lane } = yield* Pace;
  const live = yield* Live;
  const session = yield* Session;
  const store = yield* JobStore;
  // Files whose stored parts this process checked, by the stamp they had then.
  // Losing it means hashing again, never trusting less.
  const proven = new Map<string, string>();
  // The MD5 of each part of a file that was compared with a stored one, or
  // undefined when they differ. It saves hashing again when a copy is retried.
  const compared = new Map<
    string,
    { readonly etag: string; readonly parts: readonly string[] | undefined; readonly stamp: string }
  >();
  const copies = yield* Semaphore.make(COPIES);
  // One file at a time, so big ones don't fight over the disk. It holds no stream.
  const hashing = yield* Semaphore.make(1);

  const moving = (key: number) =>
    Effect.sync(() => {
      if (!JobState.guards.Moving(live.state(key))) {
        live.show(key, JobState.cases.Moving.make({ bytesPerSecond: 0, inFlight: 0 }));
      }
    });

  const still = (key: number) =>
    Effect.sync(() => {
      live.showAside(key, undefined);
    });

  /**
   * Asks whether the server has the whole file. None means it doesn't. This is
   * what answers for a Complete whose response was lost, and for a file the
   * sweeper finished while this computer was off.
   */
  const settle = Effect.fn("Uploads.settle")(function* settle(file: UploadFile) {
    const delivery: Option.Option<Delivery> = yield* session
      .ask(
        (api) => retryWhileNotUploaded(api.FinalizeTransfer({ transferId: file.id })),
        "1 minute",
      )
      .pipe(
        Effect.asSome,
        Effect.catchTags({
          DeliveryNotFound: ended,
          InvalidUpload: () => Effect.fail(new Stalled({ reason: "refused" })),
          NotUploaded: () => Effect.succeedNone,
          UploadClosed: ended,
        }),
      );
    if (Option.isSome(delivery) && file.state !== "complete") {
      const counted = store.parts(file.job, file.id).reduce((total, { size }) => total + size, 0);
      store.setFileState(file, "complete");
      live.confirmed(file.job, file.size - counted);
    }
    return delivery;
  });

  const sign = (file: UploadFile, request: UploadRequest) =>
    session
      .ask((api) => api.SignUpload({ key: file.object_key ?? "", request }))
      .pipe(
        Effect.catchTags({
          DeliveryNotFound: ended,
          InvalidUpload: () => Effect.fail(new Stalled({ reason: "refused" })),
          RateLimited: () => Effect.fail(new Stalled({ reason: "busy" })),
          // Either finished without us or over for good; finalize knows. When
          // it is finished, the next attempt has nothing left to send.
          UploadClosed: () =>
            Effect.gen(function* closed() {
              if (Option.isNone(yield* settle(file))) {
                return yield* ended();
              }
              return yield* new Stalled({ reason: "busy" });
            }),
        }),
        Effect.tap(() => moving(file.job)),
      );

  /** Sends one range. `intact` says storage hashed the same bytes we read. */
  const put = Effect.fn("Uploads.put")(function* put(
    file: UploadFile,
    source: Source,
    signed: SignedUrl,
    range: { readonly end: number; readonly start: number },
  ) {
    let sent = 0;
    return yield* watched(async (signal, beat) => {
      const body = bodyOf(
        source,
        file.path,
        range,
        async (most) => await lane.take(most, signal),
        (bytes) => {
          beat();
          sent += bytes;
          live.inFlight(file.job, bytes);
        },
      );
      const init = {
        body: range.end === range.start ? null : body.stream,
        // Node needs it to stream a body; the DOM types here don't know it.
        duplex: "half",
        headers: signed.headers,
        method: "PUT",
        signal,
      };
      // The adapter edge: fetch says only that the body failed; the body knows
      // whether the file did.
      try {
        const response = await fetch(signed.url, init);
        await response.arrayBuffer();
        const etag = response.headers.get("etag")?.replaceAll('"', "") ?? "";
        return { etag, intact: etag === body.md5.digest("hex"), status: response.status };
      } catch (error) {
        throw body.trouble() ?? error;
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          live.inFlight(file.job, -sent);
        }),
      ),
    );
  });

  const sendWhole = Effect.fn("Uploads.whole")(function* sendWhole(
    file: UploadFile,
    source: Source,
  ) {
    // From here the object may exist without us hearing of it.
    store.setFileState(file, "completing");
    const { intact, status } = yield* Effect.gen(function* send() {
      const mark = lane.mark();
      const signed = yield* sign(file, UploadRequest.cases.Put.make({}));
      const answer = yield* put(file, source, signed, { end: file.size, start: 0 });
      if (answer.status === 200) {
        lane.confirmed(mark, file.size);
      }
      return answer;
    }).pipe(lane.stream(file.job, file.size));
    // 412: an earlier PUT landed and its response was lost.
    if (status === 412) {
      return;
    }
    if (status !== 200) {
      return yield* answered(status);
    }
    if (!intact) {
      // The object can't be replaced, so nothing may finalize it.
      store.setFileState(file, "gone");
      return yield* new Blocked({ file: file.path, problem: "corrupt" });
    }
  }, retryQuickly);

  /** The parts storage holds, every one of them checked against the local file. */
  const reconcile = Effect.fn("Uploads.reconcile")(function* reconcile(
    file: UploadFile,
    uploadId: string,
    source: Source,
  ) {
    const listed = yield* listRemoteParts((partNumberMarker) =>
      sign(file, UploadRequest.cases.List.make({ partNumberMarker, uploadId })),
    ).pipe(
      Effect.timeoutOrElse({
        duration: "2 minutes",
        orElse: () => Effect.fail(new Stalled({ reason: "offline" })),
      }),
      Effect.catchTag("UploadFailed", ({ reason, status }) =>
        Effect.fail(
          reason === "network" ? new Stalled({ reason: "offline" }) : answered(status ?? 500),
        ),
      ),
      retryQuickly,
    );
    if (listed === "gone") {
      store.setFileState(file, "gone");
      return yield* new Blocked({ file: file.path, problem: "gone" });
    }
    const known = compared.get(file.id);
    if (known?.parts !== undefined && known.stamp === source.stamp) {
      // Every part of the file was hashed. One that storage holds otherwise is sent.
      const same = listed.filter(({ etag, partNumber }) => known.parts?.[partNumber - 1] === etag);
      store.replaceParts(file, same);
      live.changed();
      return new Set(same.map(({ partNumber }) => partNumber));
    }
    if (proven.get(file.id) !== source.stamp && listed.length > 0) {
      live.show(file.job, JobState.cases.Checking.make({}));
      const same = yield* Effect.tryPromise({
        catch: () => new Blocked({ file: file.path, problem: "unreadable" }),
        try: async () =>
          (await verifyParts(source.file, listed, file.part_size)) && (await source.untouched()),
      });
      if (!same) {
        return yield* new Blocked({ file: file.path, problem: "changed" });
      }
      yield* moving(file.job);
    }
    store.replaceParts(file, listed);
    live.changed();
    return new Set(listed.map(({ partNumber }) => partNumber));
  });

  const beginMultipart = Effect.fn("Uploads.beginMultipart")(function* beginMultipart(
    file: UploadFile,
  ) {
    const signed = yield* sign(file, UploadRequest.cases.Create.make({}));
    const answer = yield* watched(async (signal) => {
      const response = await fetch(signed.url, { headers: signed.headers, method: "POST", signal });
      return { status: response.status, xml: await response.text() };
    });
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/u.exec(answer.xml)?.[1];
    if (answer.status !== 200 || uploadId === undefined) {
      return yield* answered(answer.status === 200 ? 500 : answer.status);
    }
    // Dying before this line leaves an upload id without a single part, which
    // finalize aborts. An id that has parts is always in the row.
    store.setUploadId(file, uploadId);
    return uploadId;
  }, retryQuickly);

  const sendPart = Effect.fn("Uploads.part")(
    function* sendPart(file: UploadFile, uploadId: string, source: Source, partNumber: number) {
      const start = (partNumber - 1) * file.part_size;
      const end = Math.min(start + file.part_size, file.size);
      const mark = lane.mark();
      const signed = yield* sign(file, UploadRequest.cases.Part.make({ partNumber, uploadId }));
      const { etag, intact, status } = yield* put(file, source, signed, { end, start });
      if (status !== 200) {
        return yield* answered(status);
      }
      if (!intact) {
        // Sent again under the same number, which replaces it. Until then this
        // process may not take the list at its word.
        proven.delete(file.id);
        return yield* new Stalled({ reason: "busy" });
      }
      store.addPart(file, { etag, partNumber, size: end - start }, false);
      live.confirmed(file.job, end - start);
      lane.confirmed(mark, end - start);
    },
    (part, file) => lane.stream(file.job, Math.min(file.part_size, file.size))(part),
    retryQuickly,
  );

  const complete = Effect.fn("Uploads.complete")(function* complete(
    file: UploadFile,
    uploadId: string,
  ) {
    const parts = store
      .parts(file.job, file.id)
      .map(
        ({ etag, partNumber }) =>
          `<Part><PartNumber>${partNumber}</PartNumber><ETag>"${etag}"</ETag></Part>`,
      );
    const body = `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`;
    // From here the object may exist without us hearing of it.
    store.setFileState(file, "completing");
    const signed = yield* sign(file, UploadRequest.cases.Complete.make({ uploadId }));
    const answer = yield* watched(async (signal) => {
      const response = await fetch(signed.url, {
        body,
        headers: { ...signed.headers, "content-type": "application/xml" },
        method: "POST",
        signal,
      });
      return { status: response.status, xml: await response.text() };
    });
    if (answer.status !== 200) {
      return yield* answered(answer.status);
    }
    // S3 can answer 200 and put the failure in the body.
    if (!answer.xml.includes("CompleteMultipartUploadResult")) {
      return yield* new Stalled({ reason: "refused" });
    }
  });

  /** The files of a job that look like ones already stored. A lookup that fails must not stop a send. */
  const storedFiles = Effect.fn("Uploads.stored")(function* storedFiles(job: JobRow) {
    const found: readonly StoredFile[] = yield* session
      .ask((api) => api.ListStored({ deliveryId: job.delivery }))
      .pipe(
        retryQuickly,
        Effect.catchIf(
          // Offline it isn't an answer, and the job waits as it does for any call.
          (trouble) => Predicate.isTagged(trouble, "Stalled") && trouble.reason !== "offline",
          () => Effect.succeed([]),
        ),
      );
    return new Map<TransferId, StoredFile>(found.map((stored) => [stored.transferId, stored]));
  });

  /** Hashes every byte. The parts' MD5s when the file is the stored one, else undefined. */
  const compare = Effect.fn("Uploads.compare")(function* compare(
    file: UploadFile,
    source: Source,
    etag: string,
  ) {
    const known = compared.get(file.id);
    if (known?.stamp === source.stamp && known.etag === etag) {
      return known.parts;
    }
    const parts: string[] = [];
    const same = yield* Effect.tryPromise({
      catch: deviceFailed,
      try: async (signal) =>
        await matchesOnThread(source.handle, file.size, etag, signal, (checked, md5) => {
          parts.push(md5);
          live.showAside(file.job, JobState.cases.Comparing.make({ checked, size: file.size }));
        }),
    }).pipe(
      Effect.ensuring(still(file.job)),
      hashing.withPermits(1),
      // Sending it says what is wrong with the file.
      Effect.orElseSucceed(() => null),
    );
    if (same === null) {
      return;
    }
    const result = same === true && parts.length === partCount(file.size) ? parts : undefined;
    compared.set(file.id, { etag, parts: result, stamp: source.stamp });
    return result;
  });

  const copyOne = Effect.fnUntraced(
    function* copyOne(file: UploadFile, uploadId: string, sourceId: TransferId, part: ListedPart) {
      const refused = () => Effect.fail(new Stalled({ reason: "refused" }));
      const signed = yield* session
        .ask((api) =>
          api.SignCopy({ partNumber: part.partNumber, sourceId, transferId: file.id, uploadId }),
        )
        .pipe(
          Effect.catchTags({
            DeliveryNotFound: refused,
            InvalidUpload: refused,
            RateLimited: () => Effect.fail(new Stalled({ reason: "busy" })),
            UploadClosed: refused,
          }),
        );
      yield* copyPart(signed).pipe(
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () => Effect.fail(new Stalled({ reason: "busy" })),
        }),
        Effect.catchTag("UploadFailed", ({ reason, status }) =>
          Effect.fail(
            reason === "network" ? new Stalled({ reason: "offline" }) : answered(status ?? 500),
          ),
        ),
      );
      store.addPart(file, part, true);
      live.skipped(file.job, part.size);
    },
    copies.withPermits(1),
    Effect.retry({
      ...COPY_RETRIES,
      while: (trouble) => Predicate.isTagged(trouble, "Stalled") && trouble.reason === "busy",
    }),
  );

  /**
   * Lets storage fill the file's upload from the stored copy, if they hold the
   * same bytes. What it doesn't fill is left to send. Returns the upload's id,
   * null while there is none.
   */
  const copyStored = Effect.fn("Uploads.copyStored")(function* copyStored(
    file: UploadFile,
    source: Source,
    stored: StoredFile,
  ) {
    const md5s = yield* compare(file, source, stored.etag);
    if (md5s === undefined) {
      return file.upload_id;
    }
    const uploadId = file.upload_id ?? (yield* beginMultipart(file));
    live.showAside(file.job, JobState.cases.Copying.make({}));
    const held = new Set(store.parts(file.job, file.id).map(({ partNumber }) => partNumber));
    const missing = md5s
      .map((etag, index) => ({
        etag,
        partNumber: index + 1,
        size: Math.min(file.part_size, file.size - index * file.part_size),
      }))
      .filter(({ partNumber }) => !held.has(partNumber));
    yield* Effect.forEach(missing, (part) => copyOne(file, uploadId, stored.sourceId, part), {
      concurrency: COPIES,
      discard: true,
    }).pipe(
      Effect.ensuring(still(file.job)),
      Effect.catchIf(
        (trouble) => Predicate.isTagged(trouble, "Stalled") && trouble.reason !== "offline",
        () => Effect.logWarning("a stored file wasn't fully reused"),
      ),
    );
    return uploadId;
  });

  const unsent = (file: UploadFile) =>
    store.parts(file.job, file.id).reduce((left, { size }) => left - size, file.size);

  /** One file from wherever it stands to complete, or to the reason it isn't. */
  const sendFile = Effect.fn("Uploads.file")(function* sendFile(
    file: UploadFile,
    stored: StoredFile | undefined,
  ) {
    if (file.state === "completing" && Option.isSome(yield* settle(file))) {
      return;
    }
    if (file.state === "gone" || file.part_size !== partSize(file.size)) {
      // An upload begun with another version's part size can't be continued either.
      store.setFileState(file, "gone");
      // A whole object is only ever gone because storage changed it (sendWhole).
      // It is still there, so sending again would finalize the wrong bytes.
      return yield* new Blocked({
        file: file.path,
        problem: isSinglePut(file.size) && file.upload_id === null ? "corrupt" : "gone",
      });
    }
    const blocked = (problem: Problem) => new Blocked({ file: file.path, problem });
    const source = yield* Effect.mapError(openSource(file.source), blocked);
    if (source.file.size !== file.size || source.modifiedAt !== file.modified_at) {
      return yield* blocked("changed");
    }
    if (proven.get(file.id) !== source.stamp) {
      const print = yield* Effect.mapError(fingerprint(source.file), () => blocked("unreadable"));
      if (print.sha256 !== file.fingerprint) {
        return yield* blocked("changed");
      }
    }
    const begun = stored === undefined ? file.upload_id : yield* copyStored(file, source, stored);
    if (stored !== undefined) {
      live.wontCopy(file.job, unsent(file));
    }
    // Copying makes a small file multipart too. It stays that way, so a PUT and
    // a multipart upload never both write one object.
    if (isSinglePut(file.size) && begun === null) {
      yield* sendWhole(file, source);
    } else {
      const held = begun === null ? new Set<number>() : yield* reconcile(file, begun, source);
      proven.set(file.id, source.stamp);
      const uploadId = begun ?? (yield* beginMultipart(file));
      const missing = Array.from({ length: partCount(file.size) }, (_, index) => index + 1).filter(
        (partNumber) => !held.has(partNumber),
      );
      yield* eachOf(missing, PARTS_PER_FILE, (partNumber) =>
        sendPart(file, uploadId, source, partNumber),
      );
      yield* complete(file, uploadId);
    }
    if (Option.isNone(yield* settle(file))) {
      return yield* new Stalled({ reason: "busy" });
    }
    compared.delete(file.id);
    proven.delete(file.id);
  }, Effect.scoped);

  // The ids are ours and stored, so asking again never makes a second delivery.
  const createDelivery = Effect.fn("Uploads.create")(function* createDelivery(job: JobRow) {
    const blocked = (problem: Problem) => () => Effect.fail(new Blocked({ file: null, problem }));
    const delivery = yield* session
      .ask(
        (api) =>
          api.CreateDelivery({
            files: store.uploads(job.key).map((file) => ({
              contentType: null,
              fingerprint: { sha256: file.fingerprint, version: file.fingerprint_version },
              id: file.id,
              lastModified: file.modified_at,
              path: file.path,
              size: file.size,
            })),
            id: job.delivery,
            recipients: job.people.map(({ id }) => id),
            retentionDays: job.retention_days ?? defaultRetentionDays,
            title: job.title,
          }),
        "1 minute",
      )
      .pipe(
        Effect.catchTags({
          DeliveryConflict: blocked("unknown"),
          DeliveryNotRevivable: blocked("unknown"),
          DeliveryRefused: blocked("refused"),
          OverPlanLimit: blocked("plan"),
          // A send folder reaches the limit with nobody there to press Retry.
          RateLimited: () => Effect.fail(new Stalled({ reason: "rate" })),
          RecipientNotConnected: blocked("people"),
          RetentionNotInPlan: blocked("plan"),
        }),
      );
    store.created(job, delivery);
  });

  /** Stores a new job. Nothing has left this computer when it returns. */
  const begin = Effect.fn("Uploads.begin")(function* begin(
    files: Effect.Effect<readonly NewUploadFile[], CannotSend>,
    title: string,
    people: readonly Person[],
    retentionDays: RetentionDays,
    neededBy: number | null,
  ) {
    const principal = yield* session.principal;
    if (Option.isNone(principal)) {
      return Option.none<number>();
    }
    const identified = yield* files;
    const delivery = DeliveryId.make(crypto.randomUUID());
    return Option.some(
      store.addUpload(
        principal.value.id,
        delivery,
        title,
        people,
        retentionDays,
        neededBy,
        identified,
      ),
    );
  });

  return {
    /** Ends the delivery on the server, which aborts what storage holds of it. */
    cancel: (job: JobRow) =>
      session
        .ask((api) => api.CancelDelivery({ deliveryId: job.delivery }), "1 minute")
        // It was never created, or it is no longer there.
        .pipe(
          Effect.catchTag("DeliveryNotFound", () => Effect.void),
          Effect.asVoid,
        ),

    /** Brings a job from wherever its rows stand to a ready delivery. */
    run: Effect.fn("Uploads.run")(function* run(job: JobRow) {
      if (job.link === null) {
        yield* createDelivery(job);
      }
      const files = store.uploads(job.key).filter(({ state }) => state !== "complete");
      const stored =
        files.length === 0 ? new Map<TransferId, StoredFile>() : yield* storedFiles(job);
      live.expectCopies(
        job.key,
        files
          .filter(({ id, state }) => stored.has(id) && state !== "completing")
          .reduce((total, file) => total + unsent(file), 0),
      );
      // Side by side, so hashing never holds up what has to be sent.
      const lanes = [
        files.filter(({ id }) => !stored.has(id)),
        files.filter(({ id }) => stored.has(id)),
      ];
      yield* eachOf(lanes, lanes.length, (lane) =>
        eachOf(lane, FILES_PER_JOB, (file) => sendFile(file, stored.get(file.id))),
      );
      live.show(job.key, JobState.cases.Finishing.make({}));
      // Asking again about a finished file heals a delivery whose last finalize
      // died before it was marked ready.
      const [first] = store.uploads(job.key);
      const delivery = first === undefined ? Option.none() : yield* settle(first);
      if (Option.isNone(delivery) || delivery.value.status === "open") {
        return yield* new Stalled({ reason: "busy" });
      }
      if (delivery.value.status === "cancelled") {
        return yield* ended();
      }
    }),

    /** Sends what the picked paths hold. */
    send: Effect.fn("Uploads.send")(function* send(
      paths: readonly string[],
      people: readonly Person[],
      retentionDays: RetentionDays,
      neededBy: number | null,
    ) {
      const { files, title } = yield* inspect(paths);
      const identified = Effect.forEach(files, identify, { concurrency: FINGERPRINTS });
      return yield* begin(identified, title, people, retentionDays, neededBy);
    }),

    /** Sends exactly these files, or none if one isn't what it was in the list. */
    sendListed: Effect.fn("Uploads.sendListed")(function* sendListed(
      files: readonly ListedFile[],
      people: readonly Person[],
      retentionDays: RetentionDays,
      neededBy: number | null,
    ) {
      yield* Effect.mapError(checkFiles(files), ({ reason }) => new CannotSend({ reason }));
      const identified = Effect.forEach(files, identifyListed, { concurrency: FINGERPRINTS });
      return yield* begin(identified, deliveryTitle(files), people, retentionDays, neededBy);
    }),
  };
});

/** Moves files from this computer to storage. Jobs decides when it runs. */
export class Uploads extends Context.Service<Uploads, Effect.Success<typeof make>>()(
  "tranzfer/desktop/Uploads",
) {
  static readonly layer = Layer.effect(Uploads, make);
}
