import { createHash } from "node:crypto";
import { mkdir, readdir, rename } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";

import type { IHasher } from "hash-wasm";
import * as Effect from "effect/Effect";

import {
  disk,
  isThere,
  land,
  openForReading,
  readThrough,
  syncFile,
  syncFolder,
  writeNew,
} from "./disk";
import type { Lane } from "./disk";
import { SYSTEM_FOLDERS, systemFolderOf } from "./listing";
import type { ListedFile } from "./listing";

// ASC MHL v2 (github.com/ascmitc/mhl): the successor of MHL v1, with a
// published schema and a reference tool to check against. A copy's checksums
// live in its own `ascmhl` folder, as a manifest and a chain file with the
// manifest's hash.

const HISTORY = "ascmhl";
const CHAIN = "ascmhl_chain.xml";
// The standard leaves these out, because looking at a folder changes them. They
// are still copied and checked like any file.
const IGNORED = [".DS_Store", HISTORY];

// XML 1.0 has no way to write these, escaped or not.
const UNWRITABLE = /[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/u;

// System folders stay out too: they differ from one run to the next, and the
// same card has to give the same list.
const isUnlisted = (path: string) =>
  UNWRITABLE.test(path) ||
  systemFolderOf(path) !== undefined ||
  path.split("/").some((name) => IGNORED.includes(name));

const ESCAPES = new Map([
  ["\r", "&#13;"],
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
]);
const escape = (text: string) =>
  text.replaceAll(/[\r&<>]/gu, (letter) => ESCAPES.get(letter) ?? letter);

const C4_LETTERS = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** The C4 id of a text: its SHA-512 in base 58. */
const c4 = (text: string) => {
  let left = BigInt(`0x${createHash("sha512").update(text).digest("hex")}`);
  let id = "";
  while (left > 0n) {
    id = `${C4_LETTERS.charAt(Number(left % 58n))}${id}`;
    left /= 58n;
  }
  return `c4${id.padStart(88, "1")}`;
};

const NS_PER_MS = 1_000_000n;

const modified = (ns: bigint) => {
  const date = new Date(Number(ns / NS_PER_MS));
  // A camera without a set clock writes anything. The schema takes four-digit years.
  return date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999
    ? ` lastmodificationdate="${date.toISOString()}"`
    : "";
};

export interface HashedFile extends ListedFile {
  readonly xxh64: string;
}

const hashPair = ({
  content,
  structure,
}: {
  readonly content: string;
  readonly structure: string;
}) =>
  `<content><xxh64>${content}</xxh64></content><structure><xxh64>${structure}</xxh64></structure>`;

// ASC MHL specification 6.5.2. `content` changes with the bytes below a folder,
// `structure` with the names too.
const renderHashes = (files: readonly HashedFile[], folders: readonly string[], hash: IHasher) => {
  const digest = (pieces: readonly (Buffer | string)[]) => {
    hash.init();
    for (const piece of pieces) {
      hash.update(piece);
    }
    return hash.digest();
  };
  const digestAll = (values: readonly string[]) =>
    digest(values.toSorted().map((value) => Buffer.from(value, "hex")));

  const inside = new Map<string, { readonly content: string[]; readonly structure: string[] }>();
  const add = (path: string, content: string, structure: string) => {
    const at = path.lastIndexOf("/");
    const folder = path.slice(0, Math.max(at, 0));
    const held = inside.get(folder) ?? { content: [], structure: [] };
    held.content.push(content);
    held.structure.push(digest([path.slice(at + 1), Buffer.from(structure, "hex")]));
    inside.set(folder, held);
  };
  const pairOf = (folder: string) => {
    const { content, structure } = inside.get(folder) ?? { content: [], structure: [] };
    return { content: digestAll(content), structure: digestAll(structure) };
  };

  const lines: string[] = [];
  for (const { modifiedNs, path, size, xxh64 } of files) {
    add(path, xxh64, xxh64);
    lines.push(
      `<hash><path size="${size}"${modified(modifiedNs)}>${escape(path)}</path><xxh64 action="original">${xxh64}</xxh64></hash>`,
    );
  }
  // Deepest first: a folder's hashes are made of the hashes inside it.
  const depth = (path: string) => path.split("/").length;
  for (const path of folders.toSorted((a, b) => depth(b) - depth(a))) {
    const pair = pairOf(path);
    add(path, pair.content, pair.structure);
    lines.push(`<directoryhash><path>${escape(path)}</path>${hashPair(pair)}</directoryhash>`);
  }
  return {
    // The same card always gives the same text, so a later run can look for it.
    // Only empty when nothing on the card can be listed.
    list: lines.length === 0 ? "" : `<hashes>\n${lines.join("\n")}\n</hashes>`,
    root: `<roothash>${hashPair(pairOf(""))}</roothash>`,
  };
};

const XML = '<?xml version="1.0" encoding="UTF-8"?>\n';

const readText = Effect.fnUntraced(function* readText(path: string, lane: Lane) {
  const { handle } = yield* openForReading(path);
  const { size } = yield* disk(async () => await handle.stat());
  const pieces: Uint8Array[] = [];
  yield* readThrough(handle, size, lane, (bytes) =>
    Effect.sync(() => {
      pieces.push(bytes.slice());
    }),
  );
  return Buffer.concat(pieces).toString();
}, Effect.scoped);

// Other tools may have added their own manifests since, each with a link in the
// chain. Every one has to be there and whole, and one has to hold our list.
const isWholeHistory = Effect.fnUntraced(function* isWholeHistory(
  folder: string,
  list: string,
  lane: Lane,
) {
  const chain = yield* readText(join(folder, CHAIN), lane);
  const names = yield* disk(async () => await readdir(folder));
  const manifests = yield* Effect.forEach(
    names.filter((name) => name.endsWith(".mhl")),
    (name) => readText(join(folder, name), lane),
  );
  return (
    [...chain.matchAll(/<c4[ >]/gu)].length === manifests.length &&
    manifests.every((text) => chain.includes(`>${c4(text)}<`)) &&
    manifests.some((text) => text.includes(list))
  );
});

/**
 * Writes the checksums of a copy that matched, or checks the ones already
 * there, and says whether the copy has them. False when what is there isn't
 * right: it never changes an existing manifest.
 *
 * A card that brought an `ascmhl` folder of its own keeps it as it came. Ours
 * then goes beside the copy, as a single file.
 */
export const keepManifest = Effect.fn("Cards.keepManifest")(function* keepManifest(input: {
  readonly at: Date;
  readonly files: readonly HashedFile[];
  readonly folder: string;
  readonly folders: readonly string[];
  readonly lane: Lane;
  readonly work: string;
}) {
  const { folder, lane } = input;
  const { list, root } = renderHashes(
    input.files.filter(({ path }) => !isUnlisted(path)),
    input.folders.filter((path) => !isUnlisted(path)),
    lane.hash,
  );
  const isAlone = [...input.files.map(({ path }) => path), ...input.folders].some((path) =>
    path.toLowerCase().split("/").includes(HISTORY),
  );
  const target = isAlone ? `${folder}.mhl` : join(folder, HISTORY);
  if (!(yield* isThere(target))) {
    const created = input.at.toISOString();
    const manifest = `${XML}<hashlist version="2.0" xmlns="urn:ASC:MHL:v2.0">
<creatorinfo><creationdate>${created}</creationdate><hostname>${escape(hostname())}</hostname><tool>Tranzfer</tool></creatorinfo>
<processinfo><process>transfer</process>${root}<ignore><pattern>.DS_Store</pattern><pattern>ascmhl</pattern><pattern>ascmhl/</pattern>${SYSTEM_FOLDERS.map((name) => `<pattern>/${name}/</pattern>`).join("")}</ignore></processinfo>
${list}
</hashlist>
`;
    const staged = join(input.work, HISTORY);
    if (isAlone) {
      yield* writeNew(staged, manifest);
      yield* land(staged, target);
    } else {
      // Made aside and moved in whole, so a manifest is never there without its chain.
      const time = created.slice(0, 19).replace("T", "_").replaceAll(":", "");
      const name = `0001_${basename(folder)}_${time}Z.mhl`;
      yield* disk(async () => {
        await mkdir(staged);
      });
      yield* writeNew(join(staged, name), manifest);
      yield* writeNew(
        join(staged, CHAIN),
        `${XML}<ascmhldirectory xmlns="urn:ASC:MHL:DIRECTORY:v2.0">
<hashlist sequencenr="1"><path>${escape(name)}</path><c4>${c4(manifest)}</c4></hashlist>
</ascmhldirectory>
`,
      );
      yield* syncFolder(staged);
      yield* disk(async () => {
        await rename(staged, target);
      });
      yield* syncFolder(input.work);
    }
  }
  // Again for one an earlier run left, which may have died before this.
  yield* isAlone ? syncFile(target) : syncFolder(target);
  yield* syncFolder(dirname(target));
  const isWhole = isAlone
    ? Effect.map(readText(target, lane), (text) => text.includes(list))
    : isWholeHistory(target, list, lane);
  // A piece that is missing or can't be read is no better than a wrong one.
  return yield* Effect.catchTag(isWhole, "DiskError", () => Effect.succeed(false));
});
