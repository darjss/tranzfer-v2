import { UnreadableProject } from "./unreadable-project";

const DEPTH = 256;
// Projects have thousands. This many takes about as long as XML_BYTES of text.
const ELEMENTS = 50_000_000;
const MARKUP = 1024 * 1024;

const damaged = () => new UnreadableProject({ reason: "damaged" });

const entities = new Map([
  ["amp", "&"],
  ["apos", "'"],
  ["gt", ">"],
  ["lt", "<"],
  ["quot", '"'],
]);

export const decodeEntities = (text: string) =>
  text.replaceAll(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w{2,4}));/giu,
    (whole, hex, decimal, name) => {
      if (name !== undefined) {
        return entities.get(String(name)) ?? whole;
      }
      const code = hex === undefined ? Number(decimal) : Number.parseInt(String(hex), 16);
      return code <= 0x10_ff_ff ? String.fromCodePoint(code) : whole;
    },
  );

// Where the markup that starts at `from` ends, or -1 when more text has to arrive.
const markupEnd = (text: string, from: number) => {
  if (text.startsWith("<!--", from)) {
    const end = text.indexOf("-->", from + 4);
    return end === -1 ? -1 : end + 2;
  }
  if (text.startsWith("<?", from)) {
    const end = text.indexOf("?>", from + 2);
    return end === -1 ? -1 : end + 1;
  }
  if (text.startsWith("<!", from)) {
    // Premiere writes neither a DOCTYPE nor CDATA. "<!-" may be half a comment.
    if (text.length - from < 4) {
      return -1;
    }
    throw damaged();
  }
  let quote = "";
  for (let at = from + 1; at < text.length; at += 1) {
    const character = text[at];
    if (quote !== "") {
      quote = character === quote ? "" : quote;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return at;
    }
  }
  return -1;
};

interface Element {
  readonly attributes: string;
  readonly keep: number;
  leaf: boolean;
  readonly name: string;
  size: number;
  text: string[];
}

export interface Leaf {
  readonly attributes: string;
  /** The text was longer than `keep` allowed, so `text` is empty. */
  readonly cut: boolean;
  readonly name: string;
  readonly text: string;
}

/**
 * Reads XML piece by piece, and only what Premiere writes: a DOCTYPE or CDATA
 * is refused, so nothing can expand. `path` is the names around the element,
 * the root first.
 */
export const xmlReader = (on: {
  readonly close: (name: string, path: readonly string[]) => void;
  /** How many characters of text to keep for an element of this name. */
  readonly keep: (name: string) => number;
  readonly leaf: (leaf: Leaf, path: readonly string[]) => void;
  readonly open: (name: string, attributes: string, path: readonly string[]) => void;
}) => {
  const elements: Element[] = [];
  const path: string[] = [];
  let opened = 0;
  let rest = "";
  let started = false;

  const addText = (text: string) => {
    const element = elements.at(-1);
    if (element === undefined) {
      if (text.trim() !== "" && text !== "\u{FEFF}") {
        throw damaged();
      }
      return;
    }
    element.size += text.length;
    if (element.leaf && element.size <= element.keep) {
      element.text.push(text);
    }
  };

  const close = (name: string) => {
    const element = elements.pop();
    path.pop();
    if (element?.name !== name) {
      throw damaged();
    }
    if (element.leaf) {
      const cut = element.size > element.keep;
      const text = cut ? "" : decodeEntities(element.text.join("")).trim();
      on.leaf({ attributes: element.attributes, cut, name, text }, path);
    }
    on.close(name, path);
  };

  const open = (markup: string) => {
    const empty = markup.endsWith("/");
    const [name = ""] = /^[^\s/]+/u.exec(markup) ?? [];
    if (name === "" || elements.length >= DEPTH || (started && elements.length === 0)) {
      throw damaged();
    }
    started = true;
    opened += 1;
    if (opened > ELEMENTS) {
      throw new UnreadableProject({ reason: "too-large" });
    }
    const parent = elements.at(-1);
    if (parent !== undefined) {
      parent.leaf = false;
      parent.text = [];
    }
    const attributes = markup.slice(name.length, empty ? -1 : undefined);
    on.open(name, attributes, path);
    elements.push({ attributes, keep: on.keep(name), leaf: true, name, size: 0, text: [] });
    path.push(name);
    if (empty) {
      close(name);
    }
  };

  return {
    end: () => {
      if (!started || elements.length > 0 || rest.trim() !== "") {
        throw damaged();
      }
    },
    write: (chunk: string) => {
      const text = rest + chunk;
      let at = 0;
      while (at < text.length) {
        const next = text.indexOf("<", at);
        if (next !== at) {
          addText(text.slice(at, next === -1 ? undefined : next));
        }
        if (next === -1) {
          at = text.length;
          break;
        }
        at = next;
        const end = markupEnd(text, at);
        if (end === -1) {
          if (text.length - at > MARKUP) {
            throw damaged();
          }
          break;
        }
        const markup = text.slice(at + 1, end);
        if (markup.startsWith("/")) {
          close(markup.slice(1).trimEnd());
        } else if (!markup.startsWith("?") && !markup.startsWith("!")) {
          open(markup);
        }
        at = end + 1;
      }
      rest = text.slice(at);
    },
  };
};
