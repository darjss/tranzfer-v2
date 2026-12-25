import { partSize } from "@tranzfer/contracts";
import type { SignedUrl } from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import { uploadFailed } from "./failure";
import type { ListedPart } from "./verify";

/** Bytes of the given parts; only the last part is short. */
export const partBytes = (parts: ReadonlySet<number>, size: number) => {
  const each = partSize(size);
  let total = 0;
  for (const partNumber of parts) {
    total += Math.max(Math.min(each, size - (partNumber - 1) * each), 0);
  }
  return total;
};

const field = (xml: string, name: string) =>
  new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml)?.[1];

// Node has no DOMParser, so this reads the one response we need: ListParts,
// where every value is escaped text in an element without attributes. Anything
// else, a cut-off body included, is undefined. A misread list would hide parts
// R2 holds.
const readListParts = (xml: string) => {
  const body = /<ListPartsResult(?:\s[^>]*)?>(.*)<\/ListPartsResult>\s*$/su.exec(xml)?.[1];
  if (body === undefined) {
    return undefined;
  }
  const parts: ListedPart[] = [];
  for (const [, part = ""] of body.matchAll(/<Part>(.*?)<\/Part>/gsu)) {
    const etag = field(part, "ETag");
    const partNumber = Number(field(part, "PartNumber"));
    const size = Number(field(part, "Size"));
    if (etag === undefined || !Number.isInteger(partNumber) || !Number.isInteger(size)) {
      return undefined;
    }
    parts.push({ etag: etag.replaceAll(/"|&(?:quot|#34|#x22);/gu, ""), partNumber, size });
  }
  if (field(body, "IsTruncated") !== "true") {
    return { next: undefined, parts };
  }
  const next = Number(field(body, "NextPartNumberMarker"));
  return Number.isInteger(next) ? { next, parts } : undefined;
};

// Lists the parts R2 holds for an upload id, following every page. "gone"
// means the multipart upload itself vanished (404 or NoSuchUpload), and no
// resume may start a new one in its place.
export const listRemoteParts = Effect.fn("Uploads.listRemoteParts")(function* listRemoteParts<E, R>(
  sign: (partNumberMarker: number | undefined) => Effect.Effect<SignedUrl, E, R>,
) {
  const parts: ListedPart[] = [];
  let marker: number | undefined;
  for (;;) {
    const signed = yield* sign(marker);
    const response = yield* Effect.tryPromise({
      catch: () => uploadFailed({ code: "NETWORK" }),
      try: async () => await fetch(signed.url, { headers: signed.headers }),
    });
    const xml = yield* Effect.tryPromise({
      catch: () => uploadFailed({ code: "NETWORK" }),
      try: async () => await response.text(),
    });
    if (response.status === 404 || xml.includes("NoSuchUpload")) {
      return "gone" as const;
    }
    const page = response.ok ? readListParts(xml) : undefined;
    if (page === undefined) {
      return yield* uploadFailed({ status: response.status });
    }
    parts.push(...page.parts);
    if (page.next === undefined) {
      return parts;
    }
    marker = page.next;
  }
});
