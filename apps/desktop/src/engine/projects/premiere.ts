import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import { fontsInText, fontsInTitle, isStyledText, isTitle, lutsInLumetri } from "./premiere-text";
import { parseStoredPath } from "./stored-path";
import { UnreadableProject } from "./unreadable-project";
import { xmlReader } from "./xml";
import type { Leaf } from "./xml";

const XML_BYTES = 4 * 1024 ** 3;
const PLAIN_TEXT = 4096;
const BLOB_TEXT = 16 * 1024 * 1024;
const MEDIA = 100_000;
const LEAVES = 100_000;
const EXTRAS = 1000;
// Characters kept of one object, and of the whole project. A record costs
// memory besides its text, so each counts for RECORD more.
const OBJECT_TEXT = 32 * 1024 * 1024;
const KEPT_TEXT = 64 * 1024 * 1024;
const RECORD = 100;

const blobs = new Set([
  "CaptionDataTemplateStyle",
  "FormattedTextData",
  "ImporterPrefs",
  "Keyframes",
  "StartKeyframeValue",
]);

// Full paths Premiere keeps for itself: where it rendered, cached or last
// looked. None of them is something the project plays.
const ownPaths =
  /^(?:ConformedAudioPath|MZ\.Sequence\.PreviewRenderingPresetPath|MediaFileHistory\d+|PeakFilePath|PresetPath|project\.settings\..*|.*(?:Location\d+|\.MRU.*))$/u;
// Stricter than parseStoredPath: "/v4=" is base64 and "/ take 2" is a comment.
const fullPath =
  /^(?:[a-z]:[\\/]|\\\\|\/(?:Applications|Library|Users|Volumes|home|media|mnt|private|tmp)\/)/iu;
const mediaPaths = new Set(["ActualMediaFilePath", "FilePath", "RelativePath"]);

// Film Impact's effects came with Premiere by project version 45 (26.3).
const FILM_IMPACT_INCLUDED = 45;
const adobeEffect = /^(?:AE\.|PR\.)?ADBE /u;
const filmImpact = /^AE\.(?:AE_)?Impact_/u;
const audioId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

export interface Reference {
  /** The project holds a copy of its own, so it opens without the file. */
  embedded: boolean;
  /** How many frames an image sequence plays, or undefined for anything else. */
  frames: number | undefined;
  /** Premiere already had it marked as offline when the project was saved. */
  offline: boolean;
  /** Other full paths and paths from the project's folder, as stored. */
  readonly other: Set<string>;
  readonly relative: Set<string>;
  role: "lut" | "media" | "proxy";
  readonly stored: string;
  readonly title: string;
}

export interface Extra {
  readonly kind:
    | "font"
    | "generated"
    | "lut"
    | "plugin"
    | "unknown"
    | "unread-text"
    | "unrecognised";
  readonly name: string;
}

interface Stream {
  readonly frames: number | undefined;
  readonly lut: string | undefined;
}

// A short string cut out of a long one keeps the long one in memory. This doesn't.
const copied = (text: string) => Buffer.from(text).toString();

const attribute = (attributes: string, name: string) =>
  new RegExp(`\\s${name}="([^"]*)"`, "u").exec(attributes)?.[1];

const collector = () => {
  const references = new Map<string, Reference & { readonly streams: Set<string> }>();
  const extras = new Map<string, Extra>();
  const streams = new Map<string, Stream>();
  const proxies = new Set<string>();
  const media = new Map<string, string>();
  const effects = new Set<string>();
  let build = "";
  let version = 0;
  let records = 0;
  let kept = 0;
  let leaves: Leaf[] = [];
  let leavesText = 0;
  let object = "";

  const keep = (text: string) => {
    kept += text.length + RECORD;
    if (kept > KEPT_TEXT) {
      throw new UnreadableProject({ reason: "too-large" });
    }
    return copied(text);
  };
  const extra = (kind: Extra["kind"], name: string) => {
    if (extras.size < EXTRAS) {
      const own = keep(name);
      extras.set(`${kind} ${own}`, { kind, name: own });
    } else {
      // Past the limit the list no longer names everything, and says so.
      extras.set("unknown", { kind: "unknown", name: "…" });
    }
  };
  const first = (name: string) => leaves.find((leaf) => leaf.name === name)?.text ?? "";
  const all = (name: string) => leaves.filter((leaf) => leaf.name === name && leaf.text !== "");

  const refer = (stored: string, title: string, role: Reference["role"]) => {
    // The same file is written C:/ by one record and C:\ by the next.
    const { parts = [stored], root = "" } = parseStoredPath(stored) ?? {};
    const key = [role === "lut" ? role : "media", root, ...parts].join("\n");
    const known = references.get(key);
    if (known !== undefined) {
      return { key, reference: known };
    }
    const reference = {
      embedded: false,
      frames: undefined,
      offline: false,
      other: new Set<string>(),
      relative: new Set<string>(),
      role,
      stored: keep(stored),
      streams: new Set<string>(),
      title: keep(title),
    };
    const own = keep(key);
    references.set(own, reference);
    return { key: own, reference };
  };

  const fonts = (found: ReadonlySet<string> | undefined, where: string) => {
    if (found === undefined) {
      extra("unread-text", where);
      return;
    }
    for (const font of found) {
      extra("font", font);
    }
  };

  const readMedia = () => {
    const title = first("Title");
    // Offline clips can lack a full path and still have the relative one.
    const stored =
      first("FilePath") || first("ActualMediaFilePath") || (all("RelativePath")[0]?.text ?? "");
    const prefs = Buffer.from(first("ImporterPrefs"), "base64");
    if (isTitle(prefs)) {
      fonts(fontsInTitle(prefs), title);
    }
    records += 1;
    if (records > MEDIA) {
      throw new UnreadableProject({ reason: "too-large" });
    }
    if (/^\d+$/u.test(stored) || (stored === "" && isTitle(prefs))) {
      extra("generated", title);
      return;
    }
    const isFull = parseStoredPath(stored) !== undefined;
    // Without a relative path beside it, a bare name is a tape or a cloud asset.
    if (!isFull && all("RelativePath").length === 0 && !/^[^:]*[\\/][^:]*$/u.test(stored)) {
      extra("unknown", stored === "" ? title : stored);
      return;
    }
    const isProxy = first("IsProxy") === "true";
    const { key, reference } = refer(stored, title, isProxy ? "proxy" : "media");
    media.set(keep(attribute(leavesOwner, "ObjectUID") ?? ""), key);
    if (!isProxy) {
      reference.role = "media";
    }
    // Premiere Pro 2 and CS3 write 0 here for media that is fine.
    reference.offline ||= !["", "0"].includes(first("OfflineReason"));
    for (const { text } of all("ActualMediaFilePath")) {
      if (text !== stored) {
        reference.other.add(keep(text));
      }
    }
    for (const { text } of all("RelativePath")) {
      reference.relative.add(keep(text));
    }
    if (!isFull) {
      reference.relative.add(keep(stored));
    }
    const stream = leaves.find((leaf) => leaf.name === "VideoStream")?.attributes ?? "";
    reference.streams.add(keep(attribute(stream, "ObjectRef") ?? ""));
  };

  const readParameter = () => {
    const values = [
      first("StartKeyframeValue"),
      ...first("Keyframes")
        .split(";")
        .map((keyframe) => keyframe.split(",")[1] ?? ""),
    ];
    for (const value of values.filter((text) => text.length > 16)) {
      const bytes = Buffer.from(value, "base64");
      if (isStyledText(bytes)) {
        const found = fontsInText(bytes);
        // A shape is stored like a text we can't read. A translated name only
        // costs a needless warning.
        if (found !== undefined || first("Name") !== "Appearance") {
          fonts(found, first("Name"));
        }
      } else if (bytes.subarray(0, 9).toString("latin1") === "<Lumetri>") {
        for (const { embedded, path } of lutsInLumetri(bytes)) {
          if (parseStoredPath(path) === undefined) {
            extra("lut", path);
          } else {
            refer(path, "", "lut").reference.embedded ||= embedded;
          }
        }
      } else if (bytes.length < PLAIN_TEXT * 2 && bytes.length % 2 === 0) {
        // Lumetri's LUT slots, and any effect that keeps a path the same way.
        const path = bytes.toString("utf16le").replace(/\0+$/u, "");
        if (/^[\p{L}\p{N}\p{P}\p{S}\p{M} ]+$/u.test(path) && parseStoredPath(path) !== undefined) {
          refer(path, "", "lut");
        }
      }
    }
  };

  const readEffect = () => {
    const name = first("MatchName") || first("FilterMatchName");
    if (name === "AE.ADBE LUT Transform" && first("InstanceName") !== "") {
      extra("lut", first("InstanceName"));
    } else if (name !== "" && !adobeEffect.test(name) && !name.startsWith("Internal ")) {
      effects.add(keep(audioId.test(name) ? name : `${name}\n${first("DisplayName") || name}`));
    }
  };

  const readStream = () => {
    const rate = Number(first("FrameRate"));
    const frames = rate > 0 ? Math.round(Number(first("Duration")) / rate) : 0;
    const embedded = leaves.some((leaf) => leaf.name === "InputLUTAsset");
    streams.set(keep(attribute(leavesOwner, "ObjectID") ?? ""), {
      frames: first("IsNumberedStills") === "true" ? frames : undefined,
      // With the asset there, the project has the whole LUT inside it. The flag
      // InputLUTSpecified proves nothing: plain clips have it with no LUT named.
      lut: embedded ? "" : keep(first("InputLUTFileName")),
    });
  };

  let leavesOwner = "";
  const readers = new Map([
    ["ArbVideoComponentParam", readParameter],
    ["AudioFilterComponent", readEffect],
    ["Media", readMedia],
    ["VideoFilterComponent", readEffect],
    ["VideoStream", readStream],
  ]);

  const xml = xmlReader({
    close: (_name, path) => {
      if (path.length === 1) {
        readers.get(object)?.();
        leaves = [];
        leavesText = 0;
      }
    },
    keep: (name) => (blobs.has(name) ? BLOB_TEXT : PLAIN_TEXT),
    leaf: (leaf, path) => {
      if (leaf.name === "MZ.BuildVersion.Modified") {
        build = copied(leaf.text);
      }
      if (leaf.name === "ProxyMedia") {
        proxies.add(keep(attribute(leaf.attributes, "ObjectURef") ?? ""));
      }
      if (leaf.name === "FormattedTextData" || leaf.name === "CaptionDataTemplateStyle") {
        // A repeated text is stored once and then only named by its hash.
        if (leaf.text !== "" || leaf.cut) {
          fonts(fontsInText(Buffer.from(leaf.text, "base64")), "caption");
        }
      } else if (leaf.cut && blobs.has(leaf.name)) {
        extra("unread-text", object);
      }
      if (readers.has(object) && path.length > 1) {
        leavesText += leaf.attributes.length + leaf.text.length;
        if (leaves.length === LEAVES || leavesText > OBJECT_TEXT) {
          throw new UnreadableProject({ reason: "too-large" });
        }
        leaves.push({
          ...leaf,
          attributes: copied(leaf.attributes),
          text: copied(leaf.text),
        });
      }
      const known =
        (object === "Media" && mediaPaths.has(leaf.name)) ||
        (object === "VideoStream" && leaf.name === "InputLUTFileName");
      if (!known && !ownPaths.test(leaf.name) && fullPath.test(leaf.text)) {
        extra("unrecognised", leaf.text);
      }
    },
    open: (name, attributes, path) => {
      if (path.length === 0 && name !== "PremiereData") {
        throw new UnreadableProject({ reason: "not-premiere" });
      }
      if (path.length === 1) {
        object = name;
        leavesOwner = attributes;
        if (name === "Project") {
          version = Number(attribute(attributes, "Version") ?? version);
        }
      }
    },
  });

  return {
    finish: () => {
      xml.end();
      for (const uid of proxies) {
        const reference = references.get(media.get(uid) ?? "");
        if (reference !== undefined) {
          reference.role = "proxy";
        }
      }
      for (const reference of references.values()) {
        // One frame can be a still in one clip and start a sequence in another.
        for (const id of reference.streams) {
          const { frames, lut } = streams.get(id) ?? {};
          if (frames !== undefined) {
            reference.frames = Math.max(frames, reference.frames ?? 0);
          }
          if (lut !== undefined && parseStoredPath(lut) !== undefined) {
            refer(lut, "", "lut");
          } else if (lut !== undefined && lut !== "") {
            extra("lut", lut);
          }
        }
      }
      for (const effect of effects) {
        const [name = "", shown = name] = effect.split("\n");
        if (!filmImpact.test(name) || version < FILM_IMPACT_INCLUDED) {
          extra("plugin", shown);
        }
      }
      return {
        build,
        extras: [...extras.values()],
        references: [...references.values()].map(
          ({ streams: _streams, ...reference }) => reference,
        ),
        version,
      };
    },
    write: xml.write,
  };
};

/** Everything a .prproj names. Throws UnreadableProject or the read's own error. */
export const readPremiere = async (
  file: FileHandle,
  signal: AbortSignal,
  onRead: (bytes: number) => void,
) => {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(4), 0, 4, 0);
  const magic = buffer.toString("latin1", 0, bytesRead);
  if (magic.startsWith("PK")) {
    throw new UnreadableProject({ reason: "unsupported" });
  }
  const source = file.createReadStream({ autoClose: false, start: 0 });
  const contents = collector();
  const text = new TextDecoder();
  let size = 0;
  const read = async (chunks: AsyncIterable<Buffer>) => {
    for await (const chunk of chunks) {
      size += chunk.length;
      if (size > XML_BYTES) {
        throw new UnreadableProject({ reason: "too-large" });
      }
      contents.write(text.decode(chunk, { stream: true }));
      onRead(source.bytesRead);
    }
  };
  await (magic.startsWith("\u{1F}\u{8B}")
    ? pipeline(source, createGunzip(), read, { signal })
    : pipeline(source, read, { signal }));
  contents.write(text.decode());
  return contents.finish();
};
