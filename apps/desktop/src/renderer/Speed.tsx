import { Show } from "solid-js";
import { css } from "styled-system/css";

import { FASTEST, SLOWEST } from "../shared/pace";
import type { Limits, Pace } from "../shared/pace";
import { Intent } from "../shared/snapshot";
import { limitWords } from "./words";

const quiet = css({ color: "mut", textStyle: "sm" });
const line = css({ alignItems: "center", display: "flex", gap: "2", mt: "2", textStyle: "sm" });
const field = css({ bg: "panel", borderRadius: "lg", px: "2", py: "1", shadow: "ring" });

const OFFICE = { from: 9 * 60, to: 18 * 60 };

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

const Mbps = (props: {
  label: string;
  onChange: (mbps: number | null) => void;
  value: number | null;
}) => (
  <label class={line}>
    <span class={css({ w: "20" })}>{props.label}</span>
    <input
      class={[field, css({ w: "24" })]}
      max={FASTEST}
      min={SLOWEST}
      onChange={(event) => {
        const input = event.currentTarget;
        // The browser says what is wrong with it, and the old limit stays.
        if (input.reportValidity()) {
          props.onChange(input.value === "" ? null : input.valueAsNumber);
        }
      }}
      placeholder="no limit"
      step="any"
      type="number"
      value={props.value ?? ""}
    />
    Mbps
  </label>
);

const Time = (props: { label: string; minute: number; onChange: (minute: number) => void }) => (
  <input
    aria-label={props.label}
    class={field}
    onChange={(event) => {
      const [hours = Number.NaN, minutes = Number.NaN] = event.currentTarget.value
        .split(":")
        .map(Number);
      if (!Number.isNaN(hours + minutes)) {
        props.onChange(hours * 60 + minutes);
      }
    }}
    required
    type="time"
    value={clock(props.minute)}
  />
);

const LimitForm = (props: { limits: Limits; send: (intent: Intent) => void }) => {
  const change = (part: Partial<Limits>) => {
    props.send(Intent.cases.SetLimits.make({ limits: { ...props.limits, ...part } }));
  };
  return (
    <details class={css({ mt: "3" })}>
      <summary class={css({ cursor: "pointer", textStyle: "sm" })}>
        {limitWords(props.limits)}
      </summary>
      <Mbps
        label="Sending"
        onChange={(sendMbps) => {
          change({ sendMbps });
        }}
        value={props.limits.sendMbps}
      />
      <Mbps
        label="Receiving"
        onChange={(receiveMbps) => {
          change({ receiveMbps });
        }}
        value={props.limits.receiveMbps}
      />
      <label class={line}>
        <input
          checked={props.limits.hours !== null}
          class={css({ accentColor: "blue" })}
          onChange={(event) => {
            change({ hours: event.currentTarget.checked ? OFFICE : null });
          }}
          type="checkbox"
        />
        Only at certain hours
      </label>
      <Show when={props.limits.hours}>
        {(hours) => (
          <div class={line}>
            From
            <Time
              label="Limit from"
              minute={hours().from}
              onChange={(from) => {
                change({ hours: { ...hours(), from } });
              }}
            />
            to
            <Time
              label="Limit until"
              minute={hours().to}
              onChange={(to) => {
                change({ hours: { ...hours(), to } });
              }}
            />
          </div>
        )}
      </Show>
    </details>
  );
};

/** How fast this computer moves files, and whether it stays awake for them. */
export const Speed = (props: {
  /** Something is left to do, which is when a night's work can be asked for. */
  busy: boolean;
  onBattery: boolean;
  pace: Pace;
  send: (intent: Intent) => void;
}) => (
  <section aria-labelledby="speed-title" class={css({ mt: "6" })}>
    <h2 class={css({ fontSize: "17", fontWeight: "semibold" })} id="speed-title">
      Speed
    </h2>
    <Show when={props.busy || props.pace.overnight}>
      <label class={line}>
        <input
          checked={props.pace.overnight}
          class={css({ accentColor: "blue" })}
          onChange={(event) => {
            props.send(Intent.cases.SetOvernight.make({ on: event.currentTarget.checked }));
          }}
          type="checkbox"
        />
        Finish everything overnight
      </label>
      <p class={quiet}>
        Full speed, and this computer stays awake until everything is done. After that it can sleep
        again and your limits are back. Leave a laptop open: closing the lid still puts most of them
        to sleep.
      </p>
      <Show when={props.pace.overnight && props.onBattery}>
        <p class={css({ color: "rust", mt: "1", textStyle: "sm" })} role="alert">
          This computer is on battery. Plug it in, or it may run out before everything is done.
        </p>
      </Show>
    </Show>
    <LimitForm limits={props.pace.limits} send={props.send} />
  </section>
);
