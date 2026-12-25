import { basename, maxTitleLength } from "@tranzfer/contracts";

// The files somebody picks, before anything is created for them.

const SKIPPED = /^\.DS_Store$|^Thumbs\.db$/u;

/** Files an OS leaves in folders, which nobody means to send. */
export const isSkipped = (path: string) =>
  path.split("/").some((segment) => SKIPPED.test(segment) || segment.startsWith("._"));

// A name can be longer than a title may be, so the title is cut to fit. A cut
// through a surrogate pair would leave half a character, so the half goes too.
const fitTitle = (title: string) =>
  title.length <= maxTitleLength
    ? title
    : `${title.slice(0, maxTitleLength - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`;

export const deliveryTitle = (files: readonly { readonly path: string }[]) => {
  const [first] = files;
  if (first === undefined) {
    return "Delivery";
  }
  const [top] = first.path.split("/");
  if (files.length > 1 && files.every(({ path }) => path.startsWith(`${top}/`))) {
    return fitTitle(top ?? "Delivery");
  }
  const name = basename(first.path);
  return fitTitle(files.length === 1 ? name : `${name} and ${files.length - 1} more`);
};
