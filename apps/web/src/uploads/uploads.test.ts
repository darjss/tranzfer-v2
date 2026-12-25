import { describe, expect, it } from "@effect/vitest";
import {
  checkFiles,
  DeliveryId,
  maxTitleLength,
  InvalidUpload,
  NotUploaded,
  partSize,
  RateLimited,
  TransferId,
  UploadRequest,
} from "@tranzfer/contracts";
import {
  deliveryTitle,
  fingerprint,
  isTransientUploadError,
  matchesObject,
  putAlreadyLanded,
  retryWhileNotUploaded,
  verifyParts,
} from "@tranzfer/upload-core";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import { md5 } from "hash-wasm";

import { RpcClientDefect, RpcClientError } from "effect/rpc/RpcClientError";

import { appError } from "../api/errors";
import { retryTransport } from "../api/retry";
import { makeUploadSpans } from "./spans";
import { chosenFiles } from "./files";
import { toUploadRequest } from "./transport";

const file = (name: string, relativePath = "") =>
  Object.assign(new File(["x"], name), { relativePath });

const etag = (bytes: ArrayLike<number>) =>
  Effect.promise(async () => await md5(Uint8Array.from(bytes)));

// Fails with each error in turn, then succeeds; counts every call.
const finalizeFailing = (errors: readonly (NotUploaded | InvalidUpload)[]) => {
  let calls = 0;
  const finalize = Effect.suspend(() => {
    const error = errors[calls];
    calls += 1;
    return error === undefined ? Effect.succeed("finalized") : Effect.fail(error);
  });
  return { calls: () => calls, finalize };
};

describe("finalize", () => {
  it.effect("finalize_retries_not_uploaded_with_backoff_until_it_lands", () =>
    Effect.gen(function* landsAfterBackoff() {
      const { calls, finalize } = finalizeFailing([new NotUploaded(), new NotUploaded()]);
      const fiber = yield* Effect.forkChild(retryWhileNotUploaded(finalize));
      yield* TestClock.adjust("800 millis");
      expect(calls()).toBe(2);
      yield* TestClock.adjust("1600 millis");
      expect(yield* Fiber.join(fiber)).toBe("finalized");
      expect(calls()).toBe(3);
    }),
  );

  it.effect("finalize_gives_up_after_three_retries", () =>
    Effect.gen(function* givesUp() {
      const { calls, finalize } = finalizeFailing(
        Array.from({ length: 9 }, () => new NotUploaded()),
      );
      const fiber = yield* Effect.forkChild(Effect.flip(retryWhileNotUploaded(finalize)));
      yield* TestClock.adjust("1 minute");
      expect((yield* Fiber.join(fiber))._tag).toBe("NotUploaded");
      expect(calls()).toBe(4);
    }),
  );

  it.effect("finalize_does_not_retry_other_failures", () =>
    Effect.gen(function* stopsOnOthers() {
      const { calls, finalize } = finalizeFailing([new InvalidUpload()]);
      const error = yield* Effect.flip(retryWhileNotUploaded(finalize));
      expect(error._tag).toBe("InvalidUpload");
      expect(calls()).toBe(1);
    }),
  );
});

const transportError = () =>
  new RpcClientError({
    reason: new RpcClientDefect({ cause: new Error("network down"), message: "network down" }),
  });

describe("transport", () => {
  it.effect("transport_failures_retry_with_backoff_until_signing_lands", () =>
    Effect.gen(function* landsAfterBackoff() {
      let attempts = 0;
      const call = Effect.suspend(() => {
        attempts += 1;
        return attempts <= 2 ? Effect.fail(transportError()) : Effect.succeed("signed");
      });
      const fiber = yield* Effect.forkChild(retryTransport(call));
      yield* TestClock.adjust("1 second");
      expect(attempts).toBe(2);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(fiber)).toBe("signed");
      expect(attempts).toBe(3);
    }),
  );

  it.effect("signing_rate_limits_wait_out_their_window_and_retry", () =>
    Effect.gen(function* waitsOutTheLimit() {
      let attempts = 0;
      const call = Effect.suspend(() => {
        attempts += 1;
        return attempts <= 1
          ? Effect.fail(new RateLimited({ limit: "uploadSigning", retryAfterSeconds: 10 }))
          : Effect.succeed("signed");
      });
      const fiber = yield* Effect.forkChild(retryTransport(call));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toBe("signed");
      expect(attempts).toBe(2);
    }),
  );

  it.effect("typed_refusals_never_retry", () =>
    Effect.gen(function* noRetry() {
      let attempts = 0;
      const call = Effect.suspend(() => {
        attempts += 1;
        return Effect.fail(new InvalidUpload());
      });
      const error = yield* Effect.flip(retryTransport(call));
      expect(error._tag).toBe("InvalidUpload");
      expect(attempts).toBe(1);
    }),
  );

  it.effect("offline_signing_waits_for_online_before_trying", () =>
    Effect.gen(function* waitsForOnline() {
      const onLine = { value: false };
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => onLine.value });
      try {
        let attempts = 0;
        const call = Effect.suspend(() => {
          attempts += 1;
          return Effect.succeed("signed");
        });
        const fiber = yield* Effect.forkChild(retryTransport(call));
        yield* TestClock.adjust("1 hour");
        expect(attempts).toBe(0);
        onLine.value = true;
        window.dispatchEvent(new Event("online"));
        expect(yield* Fiber.join(fiber)).toBe("signed");
        expect(attempts).toBe(1);
      } finally {
        // The override lives on the navigator instance; removing it exposes
        // Navigator.prototype's real onLine again.
        Reflect.deleteProperty(navigator, "onLine");
      }
    }),
  );
});

// Minified names, as the deployed bundle renames Uppy's error classes.
const s3ServiceError = (status: number) =>
  Object.assign(new Error("x"), { code: null, name: "OV", status });

describe("isTransientUploadError", () => {
  it("transient_upload_errors_are_network_expiry_throttling_and_5xx", () => {
    expect(
      isTransientUploadError(Object.assign(new Error("x"), { code: "NETWORK", name: "DV" }), 0),
    ).toBe(true);
    for (const status of [403, 408, 429, 500, 503]) {
      expect(isTransientUploadError(s3ServiceError(status), 0)).toBe(true);
    }
    expect(isTransientUploadError(s3ServiceError(503), 5)).toBe(true);
  });

  it("a_403_that_survives_a_fresh_signature_is_a_refusal", () => {
    expect(isTransientUploadError(s3ServiceError(403), 1)).toBe(false);
  });

  it("an_existing_object_under_a_guarded_put_is_a_412_to_reconcile", () => {
    expect(putAlreadyLanded(s3ServiceError(412))).toBe(true);
    expect(putAlreadyLanded(s3ServiceError(403))).toBe(false);
    expect(putAlreadyLanded(new Error("plain"))).toBe(false);
  });

  it("remote_gone_and_refusals_stay_final", () => {
    expect(isTransientUploadError(s3ServiceError(404), 0)).toBe(false);
    expect(isTransientUploadError(s3ServiceError(400), 0)).toBe(false);
    expect(isTransientUploadError(new Error("plain"), 0)).toBe(false);
    // @ts-expect-error runtime garbage reaches the guard untyped.
    expect(isTransientUploadError("network down", 0)).toBe(false);
  });
});

describe("signing", () => {
  it("signs_uploads_but_never_aborts", () => {
    expect(toUploadRequest({ key: "k", method: "POST" })).toEqual(
      UploadRequest.cases.Create.make({}),
    );
    expect(toUploadRequest({ key: "k", method: "PUT", partNumber: 3, uploadId: "u" })).toEqual(
      UploadRequest.cases.Part.make({ partNumber: 3, uploadId: "u" }),
    );
    expect(toUploadRequest({ key: "k", method: "GET", uploadId: "u" })).toEqual(
      UploadRequest.cases.List.make({ uploadId: "u" }),
    );
    // A continued ListParts page carries its marker into the signed request.
    expect(
      toUploadRequest({ key: "k", method: "GET", partNumberMarker: 1000, uploadId: "u" }),
    ).toEqual(UploadRequest.cases.List.make({ partNumberMarker: 1000, uploadId: "u" }));
    expect(toUploadRequest({ key: "k", method: "POST", uploadId: "u" })).toEqual(
      UploadRequest.cases.Complete.make({ uploadId: "u" }),
    );
    expect(toUploadRequest({ key: "k", method: "PUT" })).toEqual(UploadRequest.cases.Put.make({}));
    expect(toUploadRequest({ key: "k", method: "DELETE", uploadId: "u" })).toBeNull();
  });
});

describe("fingerprint", () => {
  it.effect("a small file hashes whole; a large one samples deterministically", () =>
    Effect.gen(function* fingerprinting() {
      // sha256("x"), the whole-file path.
      expect((yield* fingerprint(new Blob(["x"]))).sha256).toBe(
        "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
      );
      const size = 2 * 1024 * 1024;
      const data = Uint8Array.from({ length: size }, (_, index) => index % 251);
      const first = yield* fingerprint(new Blob([data]));
      // Sixteen 64 KiB samples at Math.floor(i * (size - 65536) / 15).
      const samples = Array.from({ length: 16 }, (_, index) => {
        const offset = Math.floor((index * (size - 65_536)) / 15);
        return data.slice(offset, offset + 65_536);
      });
      const digest = yield* Effect.promise(
        async () => await crypto.subtle.digest("SHA-256", await new Blob(samples).arrayBuffer()),
      );
      const expected = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      expect(first.sha256).toBe(expected);
      expect(yield* fingerprint(new Blob([data]))).toEqual(first);
    }),
  );
});

describe("matchesObject", () => {
  // How the comparison could lie: a flipped byte passes, an upload in parts is
  // read as a plain MD5, or an ETag it can't read counts as a different file.
  it.effect("reads R2's ETag for one PUT and for parts, and says when it can't tell", () =>
    Effect.gen(function* matching() {
      const matches = (file: Blob, tag: string) =>
        Effect.promise(async () => await matchesObject(file, tag));
      const small = new Blob([Uint8Array.from([1, 2, 3])]);
      const single = yield* etag([1, 2, 3]);
      expect(yield* matches(small, single)).toBe(true);
      expect(yield* matches(small, `"${single}"`)).toBe(true);
      expect(yield* matches(small, yield* etag([1, 2, 4]))).toBe(false);
      expect(yield* matches(new Blob([]), yield* etag([]))).toBe(true);

      const size = partSize(1);
      const bytes = new Uint8Array(size + 3).fill(7);
      const digests = yield* Effect.forEach(
        [bytes.subarray(0, size), bytes.subarray(size)],
        (part) => etag(part),
      );
      const joined = digests.flatMap((digest) =>
        Arr.makeBy(16, (n) => Number.parseInt(digest.slice(n * 2, n * 2 + 2), 16)),
      );
      const whole = `${yield* etag(joined)}-2`;
      const checked: number[] = [];
      expect(
        yield* Effect.promise(
          async () =>
            await matchesObject(new Blob([bytes]), whole, (done) => {
              checked.push(done);
            }),
        ),
      ).toBe(true);
      expect(checked).toEqual([size, size + 3]);
      bytes[7] = 0;
      expect(yield* matches(new Blob([bytes]), whole)).toBe(false);
      expect(yield* matches(new Blob([bytes]), whole.replace("-2", "-3"))).toBeUndefined();
      expect(yield* matches(small, "not-an-md5")).toBeUndefined();
    }),
  );
});

const verify = (...args: Parameters<typeof verifyParts>) =>
  Effect.promise(async () => await verifyParts(...args));

describe("verifyParts", () => {
  it.effect("passes matching parts and fails a flipped byte or a wrong size", () =>
    Effect.gen(function* verifying() {
      const blob = new Blob([Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])]);
      const parts = [
        { etag: yield* etag([1, 2, 3, 4]), partNumber: 1, size: 4 },
        { etag: yield* etag([5, 6, 7, 8]), partNumber: 2, size: 4 },
        // The last part is the remainder, shorter than the part size.
        { etag: yield* etag([9, 10]), partNumber: 3, size: 2 },
      ];
      const checked: number[] = [];
      expect(
        yield* verify(blob, parts, 4, (bytes) => {
          checked.push(bytes);
        }),
      ).toBe(true);
      // Progress counts the bytes of every part hashed so far.
      expect(checked).toEqual([4, 8, 10]);

      const flippedEtag = yield* etag([5, 6, 7, 0]);
      const flipped = parts.map((part) =>
        part.partNumber === 2 ? { ...part, etag: flippedEtag } : part,
      );
      expect(yield* verify(blob, flipped, 4)).toBe(false);

      const wrongSize = parts.map((part) => (part.partNumber === 2 ? { ...part, size: 5 } : part));
      expect(yield* verify(blob, wrongSize, 4)).toBe(false);

      // A part number past partCount has no expected bytes left.
      const extra = [...parts, { etag: yield* etag([11]), partNumber: 4, size: 1 }];
      expect(yield* verify(blob, extra, 4)).toBe(false);
    }),
  );

  it.effect("hashes a part larger than one read slice to the same MD5 as the whole part", () =>
    Effect.gen(function* verifyingLarge() {
      // 9 MiB + 3 crosses the 8 MiB slice boundary mid-part.
      const bytes = Uint8Array.from({ length: 9 * 1024 * 1024 + 3 }, (_, index) => index % 251);
      const blob = new Blob([bytes]);
      const part = { etag: yield* etag(bytes), partNumber: 1, size: bytes.length };
      expect(yield* verify(blob, [part], bytes.length)).toBe(true);
      expect(yield* verify(blob, [{ ...part, etag: yield* etag([1]) }], bytes.length)).toBe(false);
    }),
  );
});

describe("choosing files", () => {
  it("folder_drops_keep_paths_and_skip_os_litter", () => {
    const chosen = chosenFiles([
      file("a.mov", "/Shoot/a.mov"),
      file(".DS_Store", "/Shoot/.DS_Store"),
      file("._a.mov", "/Shoot/._a.mov"),
      file("b.wav", "/Shoot/audio/b.wav"),
    ]);
    expect(chosen.map(({ path }) => path)).toEqual(["Shoot/a.mov", "Shoot/audio/b.wav"]);
    expect(deliveryTitle(chosen)).toBe("Shoot");
  });

  it("loose_files_title_after_the_first_file", () => {
    expect(deliveryTitle(chosenFiles([file("a.mov")]))).toBe("a.mov");
    expect(deliveryTitle(chosenFiles([file("a.mov"), file("b.mov"), file("c.mov")]))).toBe(
      "a.mov and 2 more",
    );
  });
});

const refusal = (names: readonly string[]) =>
  Effect.map(Effect.flip(checkFiles(names.map((path) => ({ path })))), (error) => appError(error));

describe("refusing a selection", () => {
  it("titles_stay_within_the_contract_whatever_the_names", () => {
    const longName = "n".repeat(255);
    const titles = [
      deliveryTitle(chosenFiles([file(longName)])),
      deliveryTitle(chosenFiles([file(longName), file("b.mov")])),
      deliveryTitle(chosenFiles([file("😀".repeat(127))])),
      deliveryTitle(chosenFiles([file("a", `${longName}/a`), file("b", `${longName}/b`)])),
    ];
    expect(titles.map((title) => title.length <= maxTitleLength)).toEqual([true, true, true, true]);
    expect(titles[2]).not.toMatch(/[\uD800-\uDBFF]…$/u);
  });

  it.effect("255_byte_names_pass_and_the_next_byte_says_how_long_it_is", () =>
    Effect.gen(function* refusals() {
      yield* checkFiles([{ path: "a".repeat(255) }, { path: `d/${"日".repeat(85)}` }]);
      const ascii = yield* refusal(["b".repeat(256)]);
      expect(ascii.message).toBe(
        `"${"b".repeat(80)}…" is 256 characters long. Names can be up to 255. Shorten it and try again.`,
      );
      const multibyte = yield* refusal(["日".repeat(86)]);
      expect(multibyte.message).toContain("is 86 characters and 258 bytes long.");
    }),
  );

  it.effect("too_many_files_says_the_count_and_the_way_out", () =>
    Effect.gen(function* refusals() {
      const tooMany = yield* refusal(Array.from({ length: 2000 }, (_, index) => `f${index}`));
      expect(tooMany).toEqual({
        message:
          "That's 2,000 files. A delivery holds up to 1,000. Send them in two deliveries or zip a folder.",
        tag: "DeliveryRefused",
      });
    }),
  );
});

describe("upload spans", () => {
  it.effect("a delivery span ends with its last file and counts the outcomes", () =>
    Effect.gen(function* spanLifecycle() {
      const ended: {
        name: string;
        parent: string | undefined;
        attributes: Map<string, unknown>;
      }[] = [];
      const tracer = Tracer.make({
        span: (options) =>
          new (class extends Tracer.NativeSpan {
            override end(...args: Parameters<Tracer.NativeSpan["end"]>) {
              super.end(...args);
              ended.push({
                attributes: this.attributes,
                name: this.name,
                parent: Option.isSome(this.parent) ? this.parent.value.spanId : undefined,
              });
            }
          })(options),
      });
      const deliveryId = DeliveryId.make(crypto.randomUUID());
      const done = TransferId.make(crypto.randomUUID());
      const failed = TransferId.make(crypto.randomUUID());
      yield* Effect.gen(function* run() {
        const spans = yield* makeUploadSpans;
        yield* spans.beginDelivery(deliveryId, { "delivery.file_count": 2 });
        yield* spans.beginFile(deliveryId, { id: done, size: 10 }, false);
        yield* spans.beginFile(deliveryId, { id: failed, size: 10 }, false);
        yield* spans.endFile(done, "done");
        expect(ended.map(({ name }) => name)).toEqual(["Uploads.file"]);
        yield* spans.endFile(failed, "failed", { "error.tag": "NotUploaded" });
      }).pipe(Effect.withTracer(tracer));

      const failedFile = ended.find((span) => span.attributes.get("upload.outcome") === "failed");
      const delivery = ended.find((span) => span.name === "Uploads.delivery");
      expect(ended.map(({ name }) => name)).toEqual([
        "Uploads.file",
        "Uploads.file",
        "Uploads.delivery",
      ]);
      expect(failedFile?.attributes.get("error.tag")).toBe("NotUploaded");
      expect(delivery?.attributes.get("delivery.files_done")).toBe(1);
      expect(delivery?.attributes.get("delivery.files_failed")).toBe(1);
    }),
  );
});
