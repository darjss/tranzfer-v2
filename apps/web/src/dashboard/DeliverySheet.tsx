import type { Delivery, DeliveryId } from "@tranzfer/contracts";
import { createEffect, createMemo, createSignal, Show } from "solid-js";
import { css, cx } from "styled-system/css";

import PhXBold from "~icons/ph/x-bold";

import { Button } from "../ui/Button";
import { liveDelivery } from "./deliveries";
import { DeliveryFiles } from "./DeliveryFiles";
import { bytes, etaAt, fromNow, kindWords, sentAt, speedAt, toUpload, untilDate } from "./format";
import {
  CopyLink,
  KindIcon,
  kindText,
  LinkPassword,
  Progress,
  Recipients,
  sheetBlock,
  sheetHeading,
} from "./parts";
import { ResumeUpload } from "./ResumeUpload";
import { ReviveLink } from "./ReviveLink";
import type { LinkRevival } from "./ReviveLink";
import "./dashboard.css";

function Details(props: {
  cancel: (deliveryId: DeliveryId) => Promise<string | undefined>;
  delivery: Delivery;
  online: boolean;
  revival: LinkRevival;
  setPassword: (deliveryId: DeliveryId, password: string | null) => Promise<string | undefined>;
}) {
  const live = liveDelivery(props);
  const [confirming, setConfirming] = createSignal(false);
  const [problem, setProblem] = createSignal<string>();
  const shareable = () => props.delivery.status === "open" || props.delivery.status === "ready";

  const uploadingNext = () => props.delivery.replacement?.status === "open";
  // The version before this one, while it still has files.
  const kept = () =>
    props.delivery.previous?.status === "ready" ? props.delivery.previous : undefined;
  const unreplaced = () => props.delivery.replacement === null;
  // Files someone else uploaded aren't the sender's to pick again.
  const fromSender = () => props.delivery.status === "ready" && props.delivery.uploader === null;
  const cancelWarning = () => {
    if (uploadingNext()) {
      return `Cancel it? The link stops working until version ${props.delivery.version + 1} is uploaded, and these files are deleted.`;
    }
    if (props.delivery.status === "open" && props.delivery.previous !== null) {
      return kept() === undefined
        ? "Cancel it? The upload stops and the link stays as it was."
        : `Cancel it? The upload stops and the link keeps serving version ${props.delivery.version - 1}.`;
    }
    return "Cancel it? Uploads stop, the link stops working and the files are deleted.";
  };

  // The action moves the delivery to cancelled at once; only a failure
  // comes back here, and the optimistic move reverts on its own.
  const cancel = async (deliveryId: DeliveryId) => {
    setProblem(undefined);
    const failure = await props.cancel(deliveryId);
    if (failure === undefined) {
      setConfirming(false);
    } else {
      setProblem(failure);
    }
  };

  return (
    <>
      <section class={cx(sheetBlock, css({ borderTopWidth: "0", pt: "2" }))}>
        <div class={css({ alignItems: "center", display: "flex", gap: "3" })}>
          <KindIcon kind={live.kind()} />
          <p class={cx(css({ fontWeight: "semibold" }), kindText(live.kind()))}>
            {kindWords[live.kind()].label}
          </p>
        </div>
        <Show when={props.delivery.status !== "cancelled" && props.delivery.status !== "expired"}>
          <p
            class={css({
              fontFamily: "mono",
              fontSize: "26",
              fontVariantNumeric: "tabular-nums",
              letterSpacing: "snug",
              mt: "4",
            })}
          >
            {bytes(live.roll().confirmed)}
            <span class={css({ color: "mut", fontSize: "15" })}>
              {" "}
              of {bytes(live.total())} confirmed
            </span>
          </p>
          <Progress
            class={css({ mt: "3" })}
            confirmed={live.roll().confirmed}
            inFlight={live.roll().inFlight}
            kind={live.kind()}
            label="Confirmed upload progress"
            thick
            total={live.total()}
          />
        </Show>
        <Show when={live.kind() === "moving"}>
          <p
            class={css({
              color: "mut",
              fontFamily: "mono",
              fontSize: "13",
              fontVariantNumeric: "tabular-nums",
              mt: "2",
            })}
          >
            {speedAt(live.roll().speed)} ·{" "}
            {etaAt(toUpload(live.total(), live.roll()), live.roll().speed)} left
            <Show when={live.roll().inFlight > 0}> · {bytes(live.roll().inFlight)} in flight</Show>
          </p>
        </Show>
        <p
          class={css({ _empty: { display: "none" }, color: "ink/80", mt: "3", textStyle: "sm" })}
          role="status"
        >
          <Show
            when={live.kind() === "ready" ? props.delivery.expiresAt : null}
            fallback={kindWords[live.kind()].detail}
          >
            {(expiresAt) => (
              <>
                Anyone with the link can download until {untilDate(expiresAt())},{" "}
                {fromNow(expiresAt())}.
              </>
            )}
          </Show>
        </p>
      </section>

      <ResumeUpload
        confirmed={live.roll().confirmed}
        delivery={props.delivery}
        needsFile={live.roll().needsFile}
      />

      {/* Keyed, so a pick for one delivery never shows under another. */}
      <Show when={props.delivery.status === "expired" && unreplaced() && props.delivery.id} keyed>
        {(_id) => <ReviveLink delivery={props.delivery} revival={props.revival} />}
      </Show>

      <section class={sheetBlock}>
        <h3 class={sheetHeading}>Link</h3>
        <div
          class={css({
            alignItems: "center",
            bg: "white",
            borderRadius: "xl",
            display: "flex",
            gap: "2",
            mt: "2.5",
            pl: "3.5",
            pr: "1",
            py: "1",
            shadow: "paperRow",
          })}
        >
          <span
            class={cx(
              css({
                flex: "1",
                fontFamily: "mono",
                fontSize: "13",
                minW: "0",
                truncate: true,
                userSelect: "all",
              }),
              !shareable() && css({ color: "mut", textDecoration: "line-through" }),
            )}
          >
            {location.origin}
            {props.delivery.link}
          </span>
          <CopyLink disabled={!shareable()} link={props.delivery.link} variant="fill" />
        </div>
        <Show when={props.delivery.status === "open"}>
          <p class={css({ color: "mut", mt: "2", textStyle: "sm" })}>
            {kept() === undefined
              ? "Share it now. It starts working once every file is finished."
              : `It serves version ${props.delivery.version - 1} until every file of this one is finished. A password you set applies right away.`}
          </p>
        </Show>
        <Show when={shareable()}>
          <div class={css({ display: "grid", gap: "2.5", mt: "4" })}>
            <LinkPassword delivery={props.delivery} setPassword={props.setPassword} />
          </div>
        </Show>
      </section>

      <Show when={props.delivery.recipients.length > 0}>
        <section class={sheetBlock}>
          <h3 class={sheetHeading}>Sent to</h3>
          <Recipients recipients={props.delivery.recipients} />
        </section>
      </Show>

      <Show when={fromSender() && unreplaced() && props.delivery.id} keyed>
        {(_id) => <ReviveLink delivery={props.delivery} revival={props.revival} />}
      </Show>

      <Show when={uploadingNext()}>
        <section class={sheetBlock}>
          <h3 class={sheetHeading}>Version {props.delivery.version + 1} is uploading</h3>
          <p class={css({ color: "ink/80", mt: "2", textStyle: "sm" })}>
            It takes over this link when every file is in. To send something else instead, cancel it
            first.
          </p>
        </section>
      </Show>

      <Show when={props.delivery.status === "ready" ? kept() : undefined}>
        {(previous) => (
          <section class={sheetBlock}>
            <h3 class={sheetHeading}>Version {props.delivery.version - 1}</h3>
            <p class={css({ color: "ink/80", mb: "3", mt: "2", textStyle: "sm" })}>
              The link no longer serves it. We keep its files until{" "}
              <Show when={previous().expiresAt}>{(expiresAt) => <>{sentAt(expiresAt())}</>}</Show>{" "}
              so downloads under way can finish, and until then they count toward your space.
            </p>
            <Button
              onClick={() => {
                void cancel(previous().id);
              }}
              size="xs"
              variant="outline"
            >
              Delete them now
            </Button>
          </section>
        )}
      </Show>

      <DeliveryFiles transfers={props.delivery.transfers} />

      <Show when={shareable()}>
        <section class={cx(sheetBlock, css({ pb: "10" }))}>
          <Show
            when={confirming()}
            fallback={
              <Button
                onClick={() => {
                  setConfirming(true);
                }}
                size="sm"
                variant="outline"
              >
                Cancel delivery
              </Button>
            }
          >
            <p class={css({ fontWeight: "medium", textStyle: "sm" })}>{cancelWarning()}</p>
            <div class={css({ display: "flex", flexWrap: "wrap", gap: "2.5", mt: "3" })}>
              <Button
                onClick={() => {
                  void cancel(props.delivery.id);
                }}
                size="sm"
                variant="danger"
              >
                Yes, cancel it
              </Button>
              <Button
                onClick={() => {
                  setConfirming(false);
                }}
                size="sm"
                variant="outline"
              >
                Keep it
              </Button>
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
      </Show>
    </>
  );
}

/**
 * The selected delivery in a native modal dialog: a side sheet on wide
 * screens, a bottom sheet on phones. The dialog brings focus trapping,
 * Escape and an inert page; closing it clears ?d=.
 */
export function DeliverySheet(props: {
  cancel: (deliveryId: DeliveryId) => Promise<string | undefined>;
  close: () => void;
  delivery: Delivery | undefined;
  online: boolean;
  revival: LinkRevival;
  setPassword: (deliveryId: DeliveryId, password: string | null) => Promise<string | undefined>;
}) {
  let dialog: HTMLDialogElement | undefined;
  // Keep the last delivery on screen while the sheet slides away.
  const shown = createMemo((previous: Delivery | undefined) => props.delivery ?? previous);

  createEffect(
    () => props.delivery !== undefined,
    (open) => {
      if (dialog === undefined) {
        return;
      }
      if (open && !dialog.open) {
        dialog.showModal();
      } else if (!open && dialog.open) {
        dialog.close();
      }
    },
  );

  return (
    <dialog
      aria-labelledby="sheet-title"
      class={cx(
        "sheet",
        css({
          _backdrop: { bg: "ink/30" },
          bg: "paper",
          borderTopRadius: { base: "card", md: "[0]" },
          bottom: { base: "0", md: "[auto]" },
          color: "ink",
          h: { base: "auto", md: "dvh" },
          insetInline: { base: "0", md: "[auto 0]" },
          m: "0",
          maxH: { base: "[92dvh]", md: "dvh" },
          maxW: "[none]",
          overflowY: "auto",
          overscrollBehavior: "contain",
          p: "0",
          pos: "fixed",
          shadow: "paper",
          top: { base: "[auto]", md: "0" },
          w: { base: "full", md: "sheet" },
        }),
      )}
      onClick={(event) => {
        // A click on the dialog itself, not its content, is the backdrop.
        if (event.target === event.currentTarget) {
          props.close();
        }
      }}
      onClose={() => {
        props.close();
      }}
      ref={(element) => {
        dialog = element;
      }}
    >
      <Show when={shown()}>
        {(delivery) => (
          <div class={css({ minH: "full" })}>
            <header
              class={css({
                alignItems: "start",
                bg: "paper",
                display: "flex",
                gap: "4",
                justifyContent: "space-between",
                pb: "4",
                pos: "sticky",
                pt: "6",
                px: { base: "5", sm: "7" },
                top: "0",
                zIndex: 1,
              })}
            >
              <div class={css({ minW: "0" })}>
                <h2
                  class={css({
                    fontSize: "26",
                    fontWeight: "semibold",
                    letterSpacing: "snug",
                    lineHeight: "compact",
                    overflowWrap: "anywhere",
                  })}
                  id="sheet-title"
                >
                  {delivery().title}
                </h2>
                <p class={css({ color: "mut", fontFamily: "mono", fontSize: "13", mt: "1.5" })}>
                  <Show
                    when={delivery().uploader}
                    fallback={<>sent {sentAt(delivery().createdAt)}</>}
                  >
                    {(uploader) => (
                      <>
                        received {sentAt(delivery().createdAt)} from {uploader().name}
                        <Show when={uploader().email}>{(email) => <> ({email()})</>}</Show>
                      </>
                    )}
                  </Show>{" "}
                  · kept {delivery().retentionDays}{" "}
                  {delivery().retentionDays === 1 ? "day" : "days"} after upload
                  {delivery().version > 1 ? ` · version ${delivery().version}` : ""}
                </p>
              </div>
              <button
                aria-label="Close"
                class={css({
                  _active: { scale: "[.96]" },
                  _hover: { bg: "ink/6" },
                  borderRadius: "full",
                  boxSize: "10",
                  display: "grid",
                  flexShrink: 0,
                  placeItems: "center",
                  transitionDuration: "fast",
                  transitionProperty: "[background-color,scale]",
                })}
                onClick={() => {
                  props.close();
                }}
                type="button"
              >
                <PhXBold class={css({ boxSize: "4" })} />
              </button>
            </header>
            <Details
              cancel={props.cancel}
              delivery={delivery()}
              online={props.online}
              revival={props.revival}
              setPassword={props.setPassword}
            />
          </div>
        )}
      </Show>
    </dialog>
  );
}
