import { For, Show } from "solid-js";
import { css } from "styled-system/css";

import { Intent } from "../shared/snapshot";
import type { Arrival } from "../shared/transfers";
import { Button } from "./Button";
import { bytes, files, until } from "./words";

const Row = (props: { arrival: Arrival; send: (intent: Intent) => void }) => {
  const received = () => props.arrival.filesSaved === props.arrival.fileCount;
  return (
    <li
      class={css({
        alignItems: "center",
        bg: "panel",
        borderRadius: "2xl",
        display: "flex",
        gap: "3",
        px: "4",
        py: "3.5",
        shadow: "paperRow",
      })}
    >
      <div class={css({ flex: "1", minW: "0" })}>
        <h3
          class={css({ fontSize: "15", fontWeight: "semibold", truncate: true })}
          title={props.arrival.title}
        >
          {props.arrival.title}
        </h3>
        <p class={css({ color: "mut", fontSize: "13", truncate: true })}>
          from {props.arrival.sender}
        </p>
        <p class={css({ color: "mut", fontFamily: "mono", fontSize: "13" })}>
          <Show when={props.arrival.version > 1}>version {props.arrival.version} · </Show>
          {files(props.arrival.fileCount)} · {bytes(props.arrival.bytes)}
          <Show when={props.arrival.expiresAt}>{(at) => <> · until {until(at())}</>}</Show>
          <Show when={received()}> · received</Show>
        </p>
      </div>
      <Show
        when={props.arrival.ready}
        fallback={<p class={css({ color: "mut", fontSize: "13" })}>On its way</p>}
      >
        <Button
          aria-label={`Download ${props.arrival.title}`}
          look="small"
          onClick={() => {
            props.send(Intent.cases.Download.make({ delivery: props.arrival.id }));
          }}
        >
          {received() ? "Download again" : "Download"}
        </Button>
      </Show>
    </li>
  );
};

/** What people sent this account and isn't being saved here yet. */
export const Inbox = (props: {
  inbox: readonly Arrival[] | null;
  send: (intent: Intent) => void;
}) => {
  const waiting = () => (props.inbox ?? []).filter(({ taken }) => !taken);
  return (
    <section aria-labelledby="inbox-title" class={css({ mt: "6" })}>
      <h2 class={css({ fontSize: "17", fontWeight: "semibold" })} id="inbox-title">
        Inbox
      </h2>
      <Show
        when={waiting().length > 0}
        fallback={
          <p class={css({ color: "mut", mt: "1", textStyle: "sm" })}>
            {props.inbox === null
              ? "Looking for deliveries…"
              : "Files your people send you land here."}
          </p>
        }
      >
        <ul class={css({ display: "grid", gap: "2.5", listStyle: "none", mt: "3" })}>
          <For each={waiting()} keyed={(arrival) => arrival.id}>
            {(arrival) => <Row arrival={arrival()} send={props.send} />}
          </For>
        </ul>
      </Show>
    </section>
  );
};
