import type { ConnectionId, Delivery, DeliveryId, RetentionDays } from "@tranzfer/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { createSignal, For, Show, useContext } from "solid-js";
import { css } from "styled-system/css";

import { ApiClient } from "../api/client";
import { appError } from "../api/errors";
import { retryTransport } from "../api/retry";
import { RuntimeContext } from "../api/solid-effect";
import { Button } from "../ui/Button";
import { asNextVersion, compareToSent } from "../uploads/compare";
import type { Difference } from "../uploads/compare";
import { chosenFiles } from "../uploads/files";
import type { ChosenFile } from "../uploads/files";
import { bytes, files, sentAt } from "./format";
import { sheetBlock, sheetHeading } from "./parts";
import { PickFiles } from "./PickFiles";

const differenceWords: Record<Difference["kind"], string> = {
  added: "wasn't in this link",
  changed: "has changed since you sent it",
  missing: "isn't in what you picked",
  unchecked: "couldn't be compared with what you sent",
};

// A folder can differ in a thousand files; the first few say what happened.
const SHOWN = 6;

export interface LinkRevival {
  /** The sender's connections, as they are now. */
  readonly connected: readonly { readonly id: ConnectionId }[];
  readonly dismissAsks: (deliveryId: DeliveryId) => Promise<string | undefined>;
  readonly maxRetentionDays: RetentionDays;
  readonly send: (
    chosen: readonly ChosenFile[],
    days: RetentionDays,
    recipients: readonly ConnectionId[],
    revives: Delivery,
  ) => Promise<string | undefined>;
}

/**
 * The way to put other files behind a delivery's link. For a live one that is
 * a new version, and only files the pick leaves out need a yes. For an expired
 * one it brings the link back, beside who asked for that: the pick is compared
 * with what the link held, and anything different is listed before a byte is
 * sent.
 */
export function ReviveLink(props: { delivery: Delivery; revival: LinkRevival }) {
  const runtime = useContext(RuntimeContext);
  const [checking, setChecking] = createSignal<{ checked: number; total: number }>();
  const [compared, setCompared] = createSignal<Effect.Success<ReturnType<typeof compareToSent>>>();
  const [sending, setSending] = createSignal(false);
  const [problem, setProblem] = createSignal<string>();
  // As long as last time, or as long as the plan allows now.
  const days = () =>
    props.delivery.retentionDays > props.revival.maxRetentionDays
      ? props.revival.maxRetentionDays
      : props.delivery.retentionDays;
  const busy = () => checking() !== undefined || sending();
  const live = () => props.delivery.status === "ready";
  const next = () => props.delivery.version + 1;

  // Takes the delivery the files were compared with: the sheet can move on to
  // another one while they are being hashed.
  const send = async (delivery: Delivery, chosen: readonly ChosenFile[], lasts: RetentionDays) => {
    setSending(true);
    const { revival } = props;
    const newVersion = delivery.status === "ready";
    // A new version reaches everyone it was for who is still connected. The
    // same files again reach only those who never got them all.
    const recipients = delivery.recipients
      .filter(
        ({ id, status }) =>
          (newVersion || status !== "received") &&
          revival.connected.some((person) => person.id === id),
      )
      .map(({ id }) => id);
    const failure = await revival.send(chosen, lasts, recipients, delivery);
    setSending(false);
    if (failure !== undefined) {
      setProblem(`${failure} Nothing was uploaded.`);
      return;
    }
    const { toaster } = await import("../ui/Toasts");
    toaster.success(
      newVersion
        ? {
            description: `The link keeps serving version ${delivery.version} until every file is uploaded.`,
            title: `Sending version ${delivery.version + 1}`,
          }
        : {
            description: "The same link starts working when every file is uploaded.",
            title: "Bringing the link back",
          },
    );
  };

  const picked = async (fromDisk: readonly File[]) => {
    const chosen = chosenFiles(fromDisk);
    if (chosen.length === 0) {
      return;
    }
    setProblem(undefined);
    setCompared(undefined);
    const { delivery } = props;
    const lasts = days();
    if (delivery.status === "ready") {
      const version = asNextVersion(delivery.transfers, chosen);
      if (version.differences.length === 0) {
        await send(delivery, version.files, lasts);
      } else {
        setCompared(version);
      }
      return;
    }
    setChecking({ checked: 0, total: 0 });
    // Every byte is hashed, which takes minutes for a big file, so the block
    // says how far it is. It is still far quicker than the upload after it.
    const exit = await runtime.runPromiseExit(
      ApiClient.use((api) => retryTransport(api.ListSentFiles({ deliveryId: delivery.id }))).pipe(
        Effect.flatMap((sent) =>
          compareToSent(sent, chosen, (progress) => {
            setChecking(progress);
          }),
        ),
      ),
    );
    setChecking(undefined);
    if (Exit.isFailure(exit)) {
      setProblem(appError(exit.cause).message);
    } else if (exit.value.differences.length === 0) {
      await send(delivery, exit.value.files, lasts);
    } else {
      setCompared(exit.value);
    }
  };

  const dismiss = async () => {
    setProblem(undefined);
    setProblem(await props.revival.dismissAsks(props.delivery.id));
  };

  return (
    <section class={sheetBlock}>
      <Show when={props.delivery.asks.length > 0}>
        <h3 class={sheetHeading}>Asked for again</h3>
        <ul class={css({ display: "grid", gap: "3", listStyle: "none", mt: "2.5" })}>
          <For each={props.delivery.asks}>
            {(ask) => (
              <li
                class={css({
                  bg: "white",
                  borderRadius: "xl",
                  overflowWrap: "anywhere",
                  px: "3.5",
                  py: "2.5",
                  shadow: "paperRow",
                  textStyle: "sm",
                })}
              >
                <span class={css({ fontWeight: "semibold" })}>{ask.name || "Someone"}</span>{" "}
                <span class={css({ color: "mut", fontFamily: "mono", fontSize: "13" })}>
                  {sentAt(ask.askedAt)}
                </span>
                {/* A stranger's words. Solid sets them as text, so markup and
                    links in them stay dead. */}
                <Show when={ask.note}>
                  {(note) => <p class={css({ mt: "1", whiteSpace: "pre-wrap" })}>{note()}</p>}
                </Show>
                <Show when={ask.willEmail}>
                  <p class={css({ color: "mut", mt: "1" })}>We'll email them when it's back.</p>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <h3
        class={css({
          "&:not(:first-child)": { mt: "6" },
          fontWeight: "semibold",
          textStyle: "sm",
        })}
      >
        {live() ? "Send a new version" : "Bring the link back"}
      </h3>
      <p class={css({ color: "ink/80", mt: "2", textStyle: "sm" })}>
        <Show
          when={live()}
          fallback="We deleted the files when the link expired, so pick them again. The same link then works for"
        >
          Pick all the files again, changed or not. Ones that haven't changed aren't uploaded twice.
          The link keeps serving version {props.delivery.version} until version {next()} is
          complete, then works for
        </Show>{" "}
        {days()} {days() === 1 ? "day" : "days"}
        {live()
          ? ". Both count toward your space until a day after that."
          : " once they're uploaded."}
      </p>
      <Show
        when={compared()}
        fallback={
          <PickFiles
            busy={busy()}
            nested={props.delivery.transfers.some((transfer) => transfer.path.includes("/"))}
            pick={(fromDisk) => {
              void picked(fromDisk);
            }}
          />
        }
      >
        {(pick) => (
          <div class={css({ mt: "4", textStyle: "sm" })} role="alert">
            <p class={css({ color: "rust", fontWeight: "medium" })}>
              {live()
                ? `Version ${next()} will hold only what you picked.`
                : "This isn't exactly what the link held."}
            </p>
            <ul class={css({ listStyle: "none", mt: "2" })}>
              <For each={pick().differences.slice(0, SHOWN)}>
                {(difference) => (
                  <li class={css({ mt: "1", overflowWrap: "anywhere" })}>
                    <span class={css({ fontFamily: "mono", fontSize: "13" })}>
                      {difference.path}
                    </span>{" "}
                    {differenceWords[difference.kind]}
                  </li>
                )}
              </For>
              <Show when={pick().differences.length > SHOWN}>
                <li class={css({ color: "mut", mt: "1" })}>
                  and {pick().differences.length - SHOWN} more
                </li>
              </Show>
            </ul>
            <div class={css({ display: "flex", flexWrap: "wrap", gap: "2.5", mt: "3" })}>
              <Show when={pick().files.length > 0}>
                <Button
                  disabled={busy()}
                  onClick={() => {
                    void send(props.delivery, pick().files, days());
                  }}
                  size="sm"
                >
                  Send {files(pick().files.length)}{" "}
                  {live() ? `as version ${next()}` : "under this link"}
                </Button>
              </Show>
              <Button
                disabled={busy()}
                onClick={() => {
                  setCompared(undefined);
                }}
                size="sm"
                variant="outline"
              >
                Pick again
              </Button>
            </div>
          </div>
        )}
      </Show>
      <Show when={checking()}>
        {(progress) => (
          <p
            class={css({
              color: "mut",
              fontVariantNumeric: "tabular-nums",
              mt: "2.5",
              textStyle: "sm",
            })}
            role="status"
          >
            {progress().total === 0
              ? "Comparing with what you sent…"
              : `Compared ${bytes(progress().checked)} of ${bytes(progress().total)} with what you sent`}
          </p>
        )}
      </Show>
      <Show when={props.delivery.asks.length > 0}>
        <div class={css({ mt: "4" })}>
          <Button
            disabled={busy()}
            onClick={() => {
              void dismiss();
            }}
            size="xs"
            variant="outline"
          >
            {props.delivery.asks.length === 1 ? "Dismiss the request" : "Dismiss the requests"}
          </Button>
          <p class={css({ color: "mut", mt: "2", textStyle: "sm" })}>
            They aren't told if you dismiss it.
          </p>
        </div>
      </Show>
      <Show when={problem()}>
        {(message) => (
          <p class={css({ color: "rust", mt: "3", textStyle: "sm" })} role="alert">
            {message()}
          </p>
        )}
      </Show>
    </section>
  );
}
