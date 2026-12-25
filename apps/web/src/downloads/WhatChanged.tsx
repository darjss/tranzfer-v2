import type { VersionChanges } from "@tranzfer/contracts";
import { For, Show } from "solid-js";
import { css } from "styled-system/css";

/** What a file is since the version before: new, changed, or nothing to say. */
export const changeWords = (changes: VersionChanges | null, path: string) => {
  if (changes?.added.includes(path) === true) {
    return "new";
  }
  return changes?.changed.includes(path) === true ? "changed" : undefined;
};

/** Which version this is and what it did to the files of the one before. */
export const WhatChanged = (props: {
  changes: VersionChanges;
  fileCount: number;
  version: number;
}) => {
  const counts = () => {
    const { added, changed, removed } = props.changes;
    return [
      { count: added.length, word: "new" },
      { count: changed.length, word: "changed" },
      { count: removed.length, word: "removed" },
      { count: props.fileCount - added.length - changed.length, word: "unchanged" },
    ].filter(({ count }) => count > 0);
  };
  return (
    <section
      class={css({
        bg: "paper",
        borderRadius: "xl",
        mt: "5",
        px: "4",
        py: "3",
        textStyle: "sm",
      })}
    >
      <h2 class={css({ fontWeight: "semibold" })}>Version {props.version}</h2>
      <p class={css({ color: "ink/80", mt: "1" })}>
        Since version {props.version - 1}:{" "}
        {counts()
          .map(({ count, word }) => `${count} ${word}`)
          .join(", ")}
        .
      </p>
      <Show when={props.changes.removed.length > 0}>
        <details class={css({ mt: "1" })}>
          <summary class={css({ cursor: "pointer" })}>No longer in it</summary>
          <ul class={css({ listStyle: "none", mt: "1" })}>
            <For each={props.changes.removed}>
              {(path) => (
                <li
                  class={css({
                    color: "mut",
                    fontFamily: "mono",
                    fontSize: "13",
                    overflowWrap: "anywhere",
                  })}
                >
                  {path}
                </li>
              )}
            </For>
          </ul>
        </details>
      </Show>
    </section>
  );
};
