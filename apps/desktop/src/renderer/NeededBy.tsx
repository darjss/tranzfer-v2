import { untrack } from "solid-js";
import { css } from "styled-system/css";

const pad = (value: number) => String(value).padStart(2, "0");

/** A moment the way a datetime-local input wants it, by this computer's clock. */
const local = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** When a delivery has to be done. Empty is no such time. */
export const NeededBy = (props: { at: number | null; onChange: (at: number | null) => void }) => {
  // The browser reports a change at every key that makes a whole date, so typing
  // 2027 passes through the year 2. The time counts once the person is done with
  // the field, and until then nothing but the person writes in it.
  let chosen = untrack(() => (props.at === null ? "" : local(props.at)));
  const settle = (input: HTMLInputElement) => {
    if (input.validity.badInput) {
      // Half a date says nothing.
      input.value = chosen;
    } else if (input.value !== chosen) {
      chosen = input.value;
      props.onChange(chosen === "" ? null : new Date(chosen).getTime());
    }
  };
  return (
    <label class={css({ alignItems: "center", display: "flex", gap: "2", textStyle: "sm" })}>
      Needed by
      <input
        class={css({ bg: "panel", borderRadius: "lg", px: "2", py: "1", shadow: "ring" })}
        min={local(Date.now())}
        onBlur={(event) => {
          settle(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            settle(event.currentTarget);
          }
        }}
        type="datetime-local"
        value={untrack(() => chosen)}
      />
    </label>
  );
};
