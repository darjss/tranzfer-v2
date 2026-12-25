import type { ConnectionId } from "@tranzfer/contracts";
import { defaultRetentionDays, RetentionDays } from "@tranzfer/contracts";
import { createSignal, For, Match, Show, Switch } from "solid-js";
import { css } from "styled-system/css";

import { agreed } from "../shared/projects";
import { Intent } from "../shared/snapshot";
import { Draft } from "../shared/transfers";
import { Button } from "./Button";
import { NeededBy } from "./NeededBy";
import { Project } from "./Project";
import { scanWords } from "./project-words";
import { bytes, cannotSendWords, files, promiseWords } from "./words";

const quiet = css({ color: "mut", textStyle: "sm" });
const row = css({ display: "flex", flexWrap: "wrap", gap: "3", mt: "4" });

const Choose = (props: { send: (intent: Intent) => void }) => (
  <div class={row}>
    <Button
      look="outline"
      onClick={() => {
        props.send(Intent.cases.Choose.make({ what: "files" }));
      }}
    >
      Choose files
    </Button>
    <Button
      look="outline"
      onClick={() => {
        props.send(Intent.cases.Choose.make({ what: "folders" }));
      }}
    >
      Choose folders
    </Button>
  </div>
);

const Form = (props: { draft: typeof Draft.cases.Ready.Type; send: (intent: Intent) => void }) => {
  const [chosen, setChosen] = createSignal<readonly ConnectionId[]>([]);
  const [days, setDays] = createSignal<RetentionDays>(defaultRetentionDays);
  const [neededBy, setNeededBy] = createSignal<number | null>(null);
  // By where the files are, so a new look at the project can't move a yes to another file.
  const [approved, setApproved] = createSignal<readonly string[]>([]);
  const [onlyProject, setOnlyProject] = createSignal(false);
  const project = () => props.draft.project;
  const listed = () => agreed(project()?.files ?? [], approved(), onlyProject());
  const totals = () =>
    project() === null
      ? props.draft
      : {
          bytes: listed().reduce((sum, { size }) => sum + size, 0),
          fileCount: listed().length,
        };
  const busy = () => props.draft.sending || props.draft.looking !== null;
  const lacking = () => (onlyProject() ? 0 : (project()?.missingCount ?? 0));
  const sendWords = () => {
    if (props.draft.sending) {
      return "Reading the files…";
    }
    return lacking() === 0 ? "Send" : `Send without ${lacking() === 1 ? "it" : "them"}`;
  };
  // The engine worked it out for what it listed, not for what somebody added or left out.
  const arrival = () => (totals().bytes === props.draft.bytes ? props.draft.arrival : null);
  return (
    <>
      <h2 class={css({ fontSize: "17", fontWeight: "semibold", overflowWrap: "anywhere" })}>
        {props.draft.title}
      </h2>
      <p class={css({ color: "mut", fontFamily: "mono", fontSize: "13" })}>
        {files(totals().fileCount)} · {bytes(totals().bytes)}
      </p>
      <Show when={props.draft.skipped > 0}>
        <p class={quiet}>
          {props.draft.skipped === 1 ? "1 shortcut" : `${props.draft.skipped} shortcuts`} won't be
          sent, only the files themselves.
        </p>
      </Show>
      <Show when={props.draft.trouble}>
        {(reason) => (
          <p
            class={css({ color: "rust", mt: "3", overflowWrap: "anywhere", textStyle: "sm" })}
            role="alert"
          >
            {cannotSendWords(reason())}
          </p>
        )}
      </Show>
      <Show when={props.draft.resolve}>
        <p class={css({ mt: "3", textStyle: "sm" })}>
          We can't read DaVinci Resolve projects yet, so this sends the project file without its
          media. Send the project's media folder as well: drop both here together.
        </p>
      </Show>
      <Show when={project()}>
        {(report) => (
          <>
            <Show when={report().names.length > 0}>
              <label
                class={css({
                  alignItems: "center",
                  display: "flex",
                  gap: "2",
                  mt: "2",
                  textStyle: "sm",
                })}
              >
                <input
                  checked={onlyProject()}
                  class={css({ accentColor: "blue" })}
                  onChange={(event) => {
                    setOnlyProject(event.currentTarget.checked);
                  }}
                  type="checkbox"
                />
                Send only the project file, without its media
              </label>
            </Show>
            <Show when={!onlyProject()}>
              <Project
                approve={(source, yes) => {
                  setApproved((sources) =>
                    yes ? [...sources, source] : sources.filter((other) => other !== source),
                  );
                }}
                approved={approved()}
                busy={busy()}
                files={listed()}
                report={report()}
                send={props.send}
              />
            </Show>
          </>
        )}
      </Show>
      <Show
        when={props.draft.people}
        fallback={
          <p class={css({ color: "mut", mt: "3", textStyle: "sm" })}>
            We couldn't get your people right now. You can still send this and share its link.
          </p>
        }
      >
        {(people) => (
          <Show when={people().length > 0}>
            <fieldset class={css({ mt: "4" })}>
              <legend class={css({ fontSize: "13", fontWeight: "semibold" })}>Send it to</legend>
              <For each={people()}>
                {(person) => (
                  <label class={css({ alignItems: "center", display: "flex", gap: "2", py: "1" })}>
                    <input
                      checked={chosen().includes(person.id)}
                      class={css({ accentColor: "blue" })}
                      onChange={(event) => {
                        const { checked } = event.currentTarget;
                        setChosen((ids) =>
                          checked ? [...ids, person.id] : ids.filter((id) => id !== person.id),
                        );
                      }}
                      type="checkbox"
                    />
                    <span class={css({ overflowWrap: "anywhere" })}>{person.name}</span>
                  </label>
                )}
              </For>
            </fieldset>
          </Show>
        )}
      </Show>
      <label
        class={css({ alignItems: "center", display: "flex", gap: "2", mt: "3", textStyle: "sm" })}
      >
        Keep it for
        <select
          class={css({ bg: "panel", borderRadius: "lg", px: "2", py: "1", shadow: "ring" })}
          onChange={(event) => {
            const picked = RetentionDays.literals.find(
              (option) => String(option) === event.currentTarget.value,
            );
            setDays(picked ?? defaultRetentionDays);
          }}
        >
          <For each={RetentionDays.literals}>
            {(option) => (
              <option selected={option === defaultRetentionDays} value={String(option)}>
                {option === 1 ? "1 day" : `${option} days`}
              </option>
            )}
          </For>
        </select>
      </label>
      <div class={css({ mt: "3" })}>
        <NeededBy
          at={neededBy()}
          onChange={(at) => {
            setNeededBy(at);
          }}
        />
        <p class={css({ color: "mut", mt: "1", textStyle: "sm" })}>
          {promiseWords(arrival(), neededBy())}
        </p>
      </div>
      <p class={css({ color: "mut", mt: "2", textStyle: "sm" })}>
        {chosen().length > 0
          ? "It lands in their inbox. You also get a link to share."
          : "You get a link to share."}
      </p>
      <Show when={props.draft.looking}>
        {(progress) => (
          <p class={[quiet, css({ mt: "3" })]} role="status">
            {scanWords(progress())}
          </p>
        )}
      </Show>
      <div class={row}>
        <Button
          disabled={busy() || (!onlyProject() && (project()?.refusal ?? null) !== null)}
          look="fill"
          onClick={() => {
            props.send(
              Intent.cases.Send.make({
                approved: approved(),
                neededBy: neededBy(),
                onlyProject: onlyProject(),
                people: chosen(),
                retentionDays: days(),
              }),
            );
          }}
        >
          {sendWords()}
        </Button>
        <Button
          disabled={props.draft.sending}
          look="outline"
          onClick={() => {
            props.send(Intent.cases.DropDraft.make({}));
          }}
        >
          Don't send
        </Button>
      </div>
    </>
  );
};

/** The place to pick or drop files, and the form for what was picked. */
export const Send = (props: {
  draft: Draft | null;
  dragging: boolean;
  send: (intent: Intent) => void;
}) => {
  const ready = () =>
    props.draft !== null && Draft.guards.Ready(props.draft) ? props.draft : undefined;
  const reading = () =>
    props.draft !== null && Draft.guards.Reading(props.draft) ? props.draft : undefined;
  const refused = () =>
    props.draft !== null && Draft.guards.Refused(props.draft) ? props.draft : undefined;
  return (
    <section
      aria-label="Send files"
      class={css({
        "&[data-dragging=true]": { borderColor: "blue", borderStyle: "solid" },
        bg: "panel",
        borderColor: "line",
        borderRadius: "card",
        borderStyle: "dashed",
        borderWidth: "2px",
        p: "5",
      })}
      data-dragging={props.dragging ? "true" : "false"}
    >
      <Switch
        fallback={
          <>
            <h2 class={css({ fontSize: "17", fontWeight: "semibold" })}>Drop files to send.</h2>
            <p class={quiet}>They keep uploading after you close this window.</p>
            <Choose send={props.send} />
          </>
        }
      >
        <Match when={ready()}>{(draft) => <Form draft={draft()} send={props.send} />}</Match>
        <Match when={reading()}>
          {(draft) => (
            <>
              <p class={css({ overflowWrap: "anywhere" })} role="status">
                {(() => {
                  const { progress } = draft();
                  return progress === null ? "Looking at what you picked…" : scanWords(progress);
                })()}
              </p>
              <div class={row}>
                <Button
                  look="outline"
                  onClick={() => {
                    props.send(Intent.cases.DropDraft.make({}));
                  }}
                >
                  Cancel
                </Button>
              </div>
            </>
          )}
        </Match>
        <Match when={refused()}>
          {(draft) => (
            <>
              <p class={css({ color: "rust", overflowWrap: "anywhere" })} role="alert">
                {cannotSendWords(draft().reason)}
              </p>
              <Choose send={props.send} />
            </>
          )}
        </Match>
      </Switch>
    </section>
  );
};
