import { Show } from "solid-js";
import { css } from "styled-system/css";

import { Button } from "../ui/Button";

/** Buttons that ask for a delivery's own files again, by file or as the folder they were in. */
export function PickFiles(props: {
  busy: boolean;
  pick: (files: readonly File[]) => void;
  /** Whether any file sat in a folder; a folder pick matters only then. */
  nested: boolean;
}) {
  let filesInput: HTMLInputElement | undefined;
  let folderInput: HTMLInputElement | undefined;
  const picked = (input: HTMLInputElement) => {
    const files = [...(input.files ?? [])];
    input.value = "";
    if (files.length > 0) {
      props.pick(files);
    }
  };
  return (
    <>
      <div class={css({ display: "flex", flexWrap: "wrap", gap: "2.5", mt: "3" })}>
        <Button
          disabled={props.busy}
          onClick={() => {
            filesInput?.click();
          }}
          size="sm"
        >
          Choose files
        </Button>
        <Show when={props.nested}>
          <Button
            disabled={props.busy}
            onClick={() => {
              folderInput?.click();
            }}
            size="sm"
            variant="outline"
          >
            Choose folder
          </Button>
        </Show>
      </div>
      <input
        class={css({ display: "none" })}
        multiple
        onChange={(event) => {
          picked(event.currentTarget);
        }}
        ref={(element) => {
          filesInput = element;
        }}
        type="file"
      />
      <Show when={props.nested}>
        <input
          class={css({ display: "none" })}
          onChange={(event) => {
            picked(event.currentTarget);
          }}
          ref={(element) => {
            folderInput = element;
          }}
          type="file"
          webkitdirectory=""
        />
      </Show>
    </>
  );
}
