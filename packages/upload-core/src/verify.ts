import { partCount, partSize } from "@tranzfer/contracts";
import { createMD5 } from "hash-wasm";
import type { FileSource } from "./fingerprint";

/** One part R2 lists for an open upload. Its ETag is the part's MD5 hex. */
export interface ListedPart {
  readonly etag: string;
  readonly partNumber: number;
  readonly size: number;
}

// Bounds memory to one slice instead of one part.
const SLICE = 8 * 1024 * 1024;

const md5Of = async (file: FileSource, start: number, end: number) => {
  const hash = await createMD5();
  const feed = async (offset: number): Promise<string> => {
    if (offset >= end) {
      return hash.digest();
    }
    hash.update(
      new Uint8Array(await file.slice(offset, Math.min(offset + SLICE, end)).arrayBuffer()),
    );
    return await feed(offset + SLICE);
  };
  return await feed(start);
};

/**
 * Whether the file holds the bytes of a finished object, from the object's
 * ETag: every byte's MD5 for a single PUT, and for a multipart upload the MD5
 * of its parts' MD5s, then a dash and their count. Undefined when the ETag
 * can't tell, because it has another form or its parts were cut differently.
 * `onChecked` gets the bytes hashed so far and the MD5 of each part.
 */
export const matchesObject = async (
  file: FileSource,
  etag: string,
  onChecked?: (bytes: number, md5: string) => void,
) => {
  const [, md5, parts] = /^"?([0-9a-f]{32})(?:-(\d+))?"?$/u.exec(etag) ?? [];
  if (md5 === undefined) {
    return undefined;
  }
  if (parts === undefined) {
    const whole = await md5Of(file, 0, file.size);
    onChecked?.(file.size, whole);
    return whole === md5;
  }
  if (Number(parts) !== partCount(file.size)) {
    return undefined;
  }
  const each = partSize(file.size);
  const whole = await createMD5();
  // Sequential for the same reason as verifyParts.
  const feed = async (start: number): Promise<string> => {
    if (start >= file.size) {
      return whole.digest();
    }
    const end = Math.min(start + each, file.size);
    const part = await md5Of(file, start, end);
    whole.update(Uint8Array.from(part.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16)));
    onChecked?.(end, part);
    return await feed(end);
  };
  return (await feed(0)) === md5;
};

/**
 * The fingerprint samples 16 spots, so an edit between samples could pass it.
 * Parts R2 already holds must hash to their ETags against the picked file, or
 * the resumed upload would seal an object mixing old and new bytes. Run it off
 * the UI thread: hashing a 64 MiB part holds a thread for ~120 ms.
 * `onChecked` gets the bytes hashed so far after each part.
 */
export const verifyParts = async (
  file: FileSource,
  parts: readonly ListedPart[],
  partSizeBytes: number,
  onChecked?: (bytes: number) => void,
) => {
  // Sequential on purpose: parallel reads would hold every part in memory.
  const check = async (index: number, checked: number): Promise<boolean> => {
    const part = parts[index];
    if (part === undefined) {
      return true;
    }
    const start = (part.partNumber - 1) * partSizeBytes;
    const expected = Math.min(partSizeBytes, file.size - start);
    if (part.partNumber < 1 || expected <= 0 || part.size !== expected) {
      return false;
    }
    if ((await md5Of(file, start, start + expected)) !== part.etag) {
      return false;
    }
    onChecked?.(checked + expected);
    return await check(index + 1, checked + expected);
  };
  return await check(0, 0);
};
