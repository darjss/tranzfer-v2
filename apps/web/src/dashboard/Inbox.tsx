import type { DeliveryId, InboxDelivery, TransferId } from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  createMemo,
  createSignal,
  Errored,
  For,
  latest,
  Loading,
  Show,
  useContext,
} from "solid-js";
import { css } from "styled-system/css";

import PhDownloadSimpleBold from "~icons/ph/download-simple-bold";

import { ApiClient } from "../api/client";
import { appError } from "../api/errors";
import { retryTransport } from "../api/retry";
import { runEffect, RuntimeContext } from "../api/solid-effect";
import { SaveAll } from "../downloads/SaveAll";
import { changeWords, WhatChanged } from "../downloads/WhatChanged";
import { Button } from "../ui/Button";
import { bytes, files, fromNow, untilDate } from "./format";
import { Avatar } from "./parts";

const quiet = css({ color: "mut", textStyle: "sm" });
const mono = css({
  color: "mut",
  fontFamily: "mono",
  fontSize: "13",
  fontVariantNumeric: "tabular-nums",
});

/** The files of one delivery, read when its row opens. */
function Files(props: { deliveryId: DeliveryId; filesSaved: number; version: number }) {
  const runtime = useContext(RuntimeContext);
  const listed = createMemo(
    () => {
      // Reading filesSaved reruns this: a poll that counts more saved files
      // means the labels here are old.
      const { deliveryId, filesSaved: _filesSaved } = props;
      return runEffect(
        ApiClient.use((api) =>
          Effect.all(
            {
              changes: retryTransport(api.ListInboxChanges({ deliveryId })),
              files: retryTransport(api.ListInboxFiles({ deliveryId })),
            },
            { concurrency: "unbounded" },
          ),
        ),
      );
    },
    { name: "Inbox.files" },
  );
  const download = async (transferId: TransferId) => {
    const exit = await runtime.runPromiseExit(
      ApiClient.use((api) => api.SignInboxDownload({ transferId })),
    );
    if (Exit.isFailure(exit)) {
      const { toaster } = await import("../ui/Toasts");
      toaster.warning({ title: appError(exit.cause).message });
      return;
    }
    // Only the click is known; the browser's download manager takes it from here.
    runtime.runFork(
      ApiClient.use((api) => api.ReportInboxDownload({ event: "started", transferId })).pipe(
        Effect.ignore({ log: true }),
      ),
    );
    location.assign(exit.value.url);
  };
  return (
    <Errored
      fallback={(error) => (
        <p class={css({ color: "rust", textStyle: "sm" })} role="alert">
          {appError(error()).message}
        </p>
      )}
    >
      <Loading fallback={<p class={quiet}>Getting the files…</p>}>
        <SaveAll
          access={{ deliveryId: props.deliveryId }}
          delivery={{ files: listed().files, version: props.version }}
        />
        <Show when={listed().changes}>
          {(changes) => (
            <WhatChanged
              changes={changes()}
              fileCount={listed().files.length}
              version={props.version}
            />
          )}
        </Show>
        <ul class={css({ borderColor: "line", borderTopWidth: "1px", listStyle: "none", mt: "4" })}>
          <For each={listed().files}>
            {(file) => (
              <li
                class={css({
                  alignItems: "center",
                  borderBottomWidth: "1px",
                  borderColor: "line/70",
                  columnGap: "3",
                  display: "grid",
                  gridTemplateColumns: "[minmax(0,1fr) auto auto]",
                  py: "2",
                })}
              >
                <span
                  class={css({ fontFamily: "mono", fontSize: "13", truncate: true })}
                  title={file.path}
                >
                  {file.path}
                </span>
                <span class={mono}>
                  {changeWords(listed().changes, file.path)?.concat(" · ")}
                  {file.saved ? "saved · " : ""}
                  {bytes(file.size)}
                </span>
                <Button
                  aria-label={`Download ${file.path}, ${bytes(file.size)}`}
                  onClick={() => {
                    void download(file.id);
                  }}
                  size="xs"
                  variant="outline"
                >
                  <PhDownloadSimpleBold />
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Loading>
    </Errored>
  );
}

function Item(props: {
  delivery: InboxDelivery;
  hide: (deliveryId: DeliveryId) => Promise<string | undefined>;
}) {
  const [opened, setOpened] = createSignal(false);
  // The row also reads the polled list, and Solid holds a write until a read
  // it shares an effect with settles. latest opens the row during a poll.
  const open = () => latest(opened);
  const [problem, setProblem] = createSignal<string>();
  const hide = async () => {
    setProblem(undefined);
    setProblem(await props.hide(props.delivery.id));
  };
  return (
    <li
      class={css({
        alignItems: "center",
        bg: "panel",
        borderRadius: "2xl",
        columnGap: "3.5",
        display: "grid",
        gridTemplateColumns: { base: "[auto minmax(0,1fr)]", sm: "[auto minmax(0,1fr) auto]" },
        px: "4",
        py: "3.5",
        rowGap: "3",
        shadow: "paperRow",
      })}
    >
      <Avatar image={null} name={props.delivery.senderName} />
      <div class={css({ minW: "0" })}>
        <h3
          class={css({ fontSize: "15", fontWeight: "semibold", truncate: true })}
          title={props.delivery.title}
        >
          {props.delivery.title}
        </h3>
        <p
          class={css({ color: "mut", fontSize: "13", truncate: true })}
          title={props.delivery.senderEmail}
        >
          from {props.delivery.senderName}
        </p>
        <p class={mono}>
          {props.delivery.version > 1 ? `version ${props.delivery.version} · ` : ""}
          {files(props.delivery.fileCount)} · {bytes(props.delivery.totalBytes)} ·{" "}
          <Show when={props.delivery.expiresAt} fallback="On its way">
            {(expiresAt) => (
              <span title={`Until ${untilDate(expiresAt())}`}>expires {fromNow(expiresAt())}</span>
            )}
          </Show>
          <Show when={props.delivery.filesSaved > 0}>
            {" "}
            · {props.delivery.filesSaved} of {props.delivery.fileCount} saved
          </Show>
        </p>
      </div>
      <div
        class={css({
          alignItems: "center",
          display: "flex",
          flexWrap: "wrap",
          gap: "2",
          smDown: { gridColumn: "[1 / -1]" },
        })}
      >
        <Show when={props.delivery.status === "ready"}>
          <Button
            aria-expanded={open() ? "true" : "false"}
            aria-label={`${open() ? "Close" : "Open"} ${props.delivery.title}`}
            onClick={() => {
              setOpened((was) => !was);
            }}
            size="xs"
          >
            {open() ? "Close" : "Open"}
          </Button>
        </Show>
        <Button
          aria-label={`Hide ${props.delivery.title}`}
          onClick={() => {
            void hide();
          }}
          size="xs"
          variant="outline"
        >
          Hide
        </Button>
      </div>
      <Show when={props.delivery.note}>
        {(note) => (
          <p
            class={css({
              bg: "paper",
              borderRadius: "xl",
              gridColumn: "[1 / -1]",
              overflowWrap: "anywhere",
              px: "3.5",
              py: "2.5",
              textStyle: "sm",
              whiteSpace: "pre-wrap",
            })}
          >
            {note()}
          </p>
        )}
      </Show>
      <Show when={open() && props.delivery.status === "ready"}>
        <div class={css({ gridColumn: "[1 / -1]", minW: "0" })}>
          <Files
            deliveryId={props.delivery.id}
            filesSaved={props.delivery.filesSaved}
            version={props.delivery.version}
          />
        </div>
      </Show>
      <Show when={problem()}>
        {(message) => (
          <p class={css({ color: "rust", gridColumn: "[1 / -1]", textStyle: "sm" })} role="alert">
            {message()}
          </p>
        )}
      </Show>
    </li>
  );
}

/** Deliveries connected people sent straight to this account. */
export function Inbox(props: {
  hide: (deliveryId: DeliveryId) => Promise<string | undefined>;
  inbox: readonly InboxDelivery[];
}) {
  return (
    <section aria-labelledby="inbox-title" class={css({ display: "grid", gap: "3", mb: "8" })}>
      <h2
        class={css({ fontSize: "17", fontWeight: "semibold", letterSpacing: "snug" })}
        id="inbox-title"
      >
        Inbox
      </h2>
      <Show
        when={props.inbox.length > 0}
        fallback={<p class={quiet}>Files your people send you land here.</p>}
      >
        <ul class={css({ display: "grid", gap: "2.5", listStyle: "none" })}>
          <For each={props.inbox}>
            {(delivery) => <Item delivery={delivery} hide={props.hide} />}
          </For>
        </ul>
      </Show>
    </section>
  );
}
