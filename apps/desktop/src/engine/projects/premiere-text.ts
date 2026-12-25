import { inflateSync } from "node:zlib";

import { decodeEntities } from "./xml";

const TITLE_XML = 64 * 1024 * 1024;
const TEXT_SIGNATURE = 0x11_22_33_44;

// The text a person typed sits in a FlatBuffer at root → 0 → 0 → [runs] → 0.
// These are the offsets of those strings, so a one-word title isn't a font.
const typedText = (bytes: Buffer) => {
  const typed = new Set<number>();
  const first = (table: number) => {
    const fields = table - bytes.readInt32LE(table);
    const offset = bytes.readUInt16LE(fields) < 6 ? 0 : bytes.readUInt16LE(fields + 4);
    return offset === 0 ? undefined : table + offset + bytes.readUInt32LE(table + offset);
  };
  // readUInt32LE throws past the end, which here means a layout we don't know.
  try {
    const block = first(12 + bytes.readUInt32LE(12));
    const runs = block === undefined ? undefined : first(block);
    const count = runs === undefined ? 0 : Math.min(bytes.readUInt32LE(runs), 10_000);
    for (let run = 0; runs !== undefined && run < count; run += 1) {
      const slot = runs + 4 + 4 * run;
      const text = first(slot + bytes.readUInt32LE(slot));
      if (text !== undefined) {
        typed.add(text);
      }
    }
  } catch {
    return;
  }
  return typed;
};

export const isStyledText = (bytes: Buffer) =>
  bytes.length > 16 && bytes.readUInt32LE(8) === TEXT_SIGNATURE;

/**
 * PostScript font names in a graphic's or caption's text. The layout is
 * undocumented, so this takes every length-prefixed string shaped like one.
 * Undefined when there is text and no font to go with it.
 */
export const fontsInText = (bytes: Buffer) => {
  const typed = typedText(bytes);
  const fonts = new Set<string>();
  for (let at = 0; at + 8 <= bytes.length; at += 1) {
    const length = bytes.readUInt32LE(at);
    const end = at + 4 + length;
    if (length > 2 && length < 64 && bytes[end] === 0 && typed?.has(at) !== true) {
      const name = bytes.toString("latin1", at + 4, end);
      if (name !== "AnimationType" && /^[a-z][\w-]+$/iu.test(name)) {
        fonts.add(name);
      }
    }
  }
  // A shape and an empty text box are stored the same way and need no font.
  return fonts.size === 0 && typed?.size !== 0 ? undefined : fonts;
};

/** Titles from before 2017: zlib-compressed UTF-16 XML. Undefined when unreadable. */
export const fontsInTitle = (prefs: Buffer) => {
  // Compressed data is hostile too, and inflateSync throws on it.
  try {
    const xml = inflateSync(prefs.subarray(32), { maxOutputLength: TITLE_XML });
    const names = xml.toString("utf16le").matchAll(/<fifontFamilyName>([^<]+)</gu);
    return new Set([...names].map(([, name = ""]) => decodeEntities(name)));
  } catch {
    return undefined;
  }
};

export const isTitle = (prefs: Buffer) => prefs.subarray(0, 48).includes("Compress");

/** The LUT files a Lumetri effect names, and whether the project holds a copy. */
export const lutsInLumetri = (bytes: Buffer) => {
  const xml = bytes.toString("utf8");
  const embedded = new Set(
    [...xml.matchAll(/<filename>([^<]+)<\/filename>/gu)].map(([, name = ""]) => name),
  );
  return [...xml.matchAll(/<LUT>"([^"<]+)"<\/LUT>/gu)].map(([, name = ""]) => ({
    embedded: embedded.has(name),
    path: decodeEntities(name),
  }));
};
