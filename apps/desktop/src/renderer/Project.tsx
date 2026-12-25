import { For, Show } from "solid-js";
import type { ParentProps } from "solid-js";
import { css } from "styled-system/css";

import type { MissingFile, ProjectFile, ProjectReport } from "../shared/projects";
import { Intent } from "../shared/snapshot";
import { Button } from "./Button";
import { askWords, extraWords, missingWords, noteWords, unreadableWords } from "./project-words";
import { bytes, cannotSendWords, files } from "./words";

const heading = css({ fontSize: "13", fontWeight: "semibold" });
const quiet = css({ color: "mut", fontSize: "13", overflowWrap: "anywhere" });
const mono = css({ color: "mut", fontFamily: "mono", fontSize: "11", overflowWrap: "anywhere" });
const list = css({ display: "flex", flexDir: "column", gap: "3", mt: "2" });
const name = css({ fontSize: "13", fontWeight: "semibold", overflowWrap: "anywhere" });
const buttons = css({ display: "flex", flexWrap: "wrap", gap: "2", mt: "2" });

const Part = (props: ParentProps<{ title: string }>) => (
  <section
    aria-label={props.title}
    class={css({ borderColor: "line", borderTopWidth: "1px", mt: "4", pt: "3" })}
  >
    <h3 class={heading}>{props.title}</h3>
    {props.children}
  </section>
);

const Missing = (props: { busy: boolean; file: MissingFile; send: (intent: Intent) => void }) => (
  <li>
    <p class={name}>{props.file.name}</p>
    <p class={quiet}>{missingWords(props.file)}</p>
    <p class={mono}>{props.file.stored}</p>
    <Show when={props.file.frames === 0}>
      <For each={props.file.candidates}>
        {(path) => (
          <div class={css({ alignItems: "center", display: "flex", gap: "2", mt: "2" })}>
            <span class={[mono, css({ flex: "1", minW: "0" })]}>{path}</span>
            <Button
              aria-label={`Use ${path} for ${props.file.name}`}
              disabled={props.busy}
              look="small"
              onClick={() => {
                props.send(Intent.cases.UseCandidate.make({ path, stored: props.file.stored }));
              }}
            >
              Use this one
            </Button>
          </div>
        )}
      </For>
      <div class={buttons}>
        <Button
          aria-label={`Choose the file for ${props.file.name}`}
          disabled={props.busy}
          look="small"
          onClick={() => {
            props.send(Intent.cases.LocateFile.make({ stored: props.file.stored }));
          }}
        >
          Choose the file
        </Button>
      </div>
    </Show>
  </li>
);

const label = ({ moved, role }: ProjectFile) =>
  [
    role === "proxy" ? "proxy" : "",
    role === "lut" ? "LUT" : "",
    role === "companion" ? "goes with a clip" : "",
    moved ? "moved" : "",
  ]
    .filter((word) => word !== "")
    .join(" · ");

/** What the project uses, what it misses and what needs a yes, before it is sent. */
export const Project = (props: {
  approve: (source: string, yes: boolean) => void;
  approved: readonly string[];
  busy: boolean;
  files: readonly ProjectFile[];
  report: ProjectReport;
  send: (intent: Intent) => void;
}) => {
  // One row per file that needs a yes; what goes with it is counted in it.
  const asked = () =>
    props.report.files
      .filter(({ ask, of, source }) => ask !== null && of === source)
      .map((file) => {
        const along = props.report.files.filter(({ of }) => of === file.source);
        return {
          along: along.length - 1,
          bytes: along.reduce((sum, { size }) => sum + size, 0),
          file,
        };
      });
  const outside = () => {
    const folders = new Map<string, number>();
    for (const file of props.files) {
      if (file.outside) {
        const folder = file.source.replace(/[\\/][^\\/]*$/u, "");
        folders.set(folder, (folders.get(folder) ?? 0) + 1);
      }
    }
    return [...folders].map(([folder, count]) => ({ count, folder }));
  };
  return (
    <>
      <For each={props.report.unreadable}>
        {(project) => <p class={[quiet, css({ mt: "2" })]}>{unreadableWords(project)}</p>}
      </For>
      <Show when={props.report.refusal}>
        {(reason) => (
          <p
            class={css({ color: "rust", mt: "3", overflowWrap: "anywhere", textStyle: "sm" })}
            role="alert"
          >
            {cannotSendWords(reason())}
          </p>
        )}
      </Show>
      <Show when={asked().length > 0}>
        <Part title="Should these go too?">
          <p class={quiet}>
            The project names these files. If somebody else made it, check that you mean to share
            them. We leave them out unless you tick them.
          </p>
          <ul class={list}>
            <For each={asked()}>
              {(row) => (
                <li>
                  <label class={css({ alignItems: "flex-start", display: "flex", gap: "2" })}>
                    <input
                      checked={props.approved.includes(row.file.source)}
                      class={css({ accentColor: "rust", mt: "1" })}
                      onChange={(event) => {
                        props.approve(row.file.source, event.currentTarget.checked);
                      }}
                      type="checkbox"
                    />
                    <span class={css({ minW: "0" })}>
                      <span class={[name, css({ display: "block" })]}>
                        {row.file.path.split("/").at(-1)}
                      </span>
                      <span class={[quiet, css({ display: "block" })]}>
                        {row.file.ask === null ? "" : askWords[row.file.ask]}
                      </span>
                      <span class={[mono, css({ display: "block" })]}>
                        {row.file.source} · {bytes(row.bytes)}
                        {row.along === 0 ? "" : ` with ${files(row.along)} that belong to it`}
                      </span>
                    </span>
                  </label>
                </li>
              )}
            </For>
          </ul>
        </Part>
      </Show>
      <Show when={props.report.missingCount > 0}>
        <Part
          title={
            props.report.missingCount === 1
              ? "1 file needs a look"
              : `${props.report.missingCount} files need a look`
          }
        >
          <p class={quiet}>
            What you don't find stays out, and Premiere shows it as offline at the other end. If a
            drive isn't connected, connect it and look in it.
          </p>
          <div class={buttons}>
            <Button
              disabled={props.busy}
              look="small"
              onClick={() => {
                props.send(Intent.cases.LocateInFolder.make({}));
              }}
            >
              Look in a folder or drive
            </Button>
          </div>
          <ul class={list}>
            <For each={props.report.missing}>
              {(file) => <Missing busy={props.busy} file={file} send={props.send} />}
            </For>
          </ul>
          <Show when={props.report.missingCount > props.report.missing.length}>
            <p class={quiet}>And {props.report.missingCount - props.report.missing.length} more.</p>
          </Show>
        </Part>
      </Show>
      <Show when={extraWords(props.report.extras).length > 0}>
        <Part title="We can't send these">
          <ul class={list}>
            <For each={extraWords(props.report.extras)}>
              {(words) => <li class={quiet}>{words}</li>}
            </For>
          </ul>
        </Part>
      </Show>
      <Part title={`Everything that goes: ${files(props.files.length)}`}>
        <For each={noteWords(props.report)}>
          {(words) => <p class={[quiet, css({ mt: "1" })]}>{words}</p>}
        </For>
        <Show when={outside().length > 0}>
          <p class={[quiet, css({ mt: "1" })]}>From outside the project's folder:</p>
          <ul>
            <For each={outside()}>
              {(row) => (
                <li class={mono}>
                  {row.folder} · {files(row.count)}
                </li>
              )}
            </For>
          </ul>
        </Show>
        {/* It scrolls, so the keyboard has to reach it. */}
        <ul
          aria-label="Files in this delivery"
          class={css({
            borderRadius: "lg",
            maxH: "[220px]",
            mt: "2",
            overflowY: "auto",
            px: "3",
            py: "2",
            shadow: "ring",
          })}
          tabindex={0}
        >
          <For each={props.files}>
            {(file) => (
              <li class={css({ display: "flex", fontSize: "13", gap: "3", py: "1" })}>
                <span class={css({ flex: "1", minW: "0", overflowWrap: "anywhere" })}>
                  {file.path}
                  <Show when={label(file) !== ""}>
                    <span class={css({ color: "mut" })}> · {label(file)}</span>
                  </Show>
                </span>
                <span class={css({ color: "mut", fontFamily: "mono", whiteSpace: "nowrap" })}>
                  {bytes(file.size)}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Part>
    </>
  );
};
