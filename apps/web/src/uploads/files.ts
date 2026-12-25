import { isSkipped } from "@tranzfer/upload-core";

// The files a pick or drop hands over, before anything is created for them.

export interface ChosenFile {
  readonly file: File;
  readonly path: string;
}

// relativePath covers drops and webkitRelativePath folder picks; both are ""
// on plain picks, so an empty relative path falls through to the file name.
export const chosenPath = (file: File & { relativePath?: string }) => {
  const relative = file.relativePath ?? file.webkitRelativePath;
  return (relative === undefined || relative === "" ? file.name : relative).replace(/^\/+/u, "");
};

export const chosenFiles = (files: Iterable<File>) => {
  const chosen: ChosenFile[] = [];
  for (const file of files) {
    const path = chosenPath(file);
    if (path !== "" && !isSkipped(path)) {
      chosen.push({ file, path });
    }
  }
  return chosen;
};

export { getDroppedFiles } from "@uppy/core/utils";
