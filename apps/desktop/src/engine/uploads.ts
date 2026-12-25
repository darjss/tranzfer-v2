import {
  checkFiles,
  defaultRetentionDays,
  DeliveryId,
  isSinglePut,
  partCount,
  partSize,
  UploadRequest,
} from "@tranzfer/contracts";
import type { Delivery, RetentionDays, SignedUrl } from "@tranzfer/contracts";
import {
  deliveryTitle,
  fingerprint,
  listRemoteParts,
  retryWhileNotUploaded,
  verifyParts,
} from "@tranzfer/upload-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { JobState, CannotSend } from "../shared/transfers";
import type { ListedFile } from "../shared/projects";
import type { Person, Problem } from "../shared/transfers";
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

const ended = () => Effect.fail(new Blocked({ file: null, problem: "ended" }));

const make = Effect.gen(function* makeUploads() {
  const { upload: lane } = yield* Pace;
  const live = yield* Live;
  const session = yield* Session;
  const store = yield* JobStore;
  // Files whose stored parts this process checked, by the stamp they had then.
  // Losing it means hashing again, never trusting less.
  const proven = new Map<string, string>();

  const moving = (key: number) =>
    Effect.sync(() => {
      if (!JobState.guards.Moving(live.state(key))) {
        live.show(key, JobState.cases.Moving.make({ bytesPerSecond: 0, inFlight: 0 }));
      }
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
    }).pipe(lane.stream(file.job));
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
      store.addPart(file, { etag, partNumber, size: end - start });
      live.confirmed(file.job, end - start);
      lane.confirmed(mark, end - start);
    },
    (part, file) => lane.stream(file.job)(part),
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

  /** One file from wherever it stands to complete, or to the reason it isn't. */
  const sendFile = Effect.fn("Uploads.file")(function* sendFile(file: UploadFile) {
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
        problem: isSinglePut(file.size) ? "corrupt" : "gone",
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
    if (isSinglePut(file.size)) {
      yield* sendWhole(file, source);
    } else {
      const held =
        file.upload_id === null
          ? new Set<number>()
          : yield* reconcile(file, file.upload_id, source);
      proven.set(file.id, source.stamp);
      const uploadId = file.upload_id ?? (yield* beginMultipart(file));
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
          RateLimited: blocked("rate"),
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
      const files = store.uploads(job.key);
      yield* eachOf(
        files.filter(({ state }) => state !== "complete"),
        FILES_PER_JOB,
        sendFile,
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
