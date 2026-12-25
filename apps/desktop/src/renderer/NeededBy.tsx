import { css } from "styled-system/css";

const pad = (value: number) => String(value).padStart(2, "0");

/** A moment the way a datetime-local input wants it, by this computer's clock. */
const local = (at: number) => {
  const date = new Date(at);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** When a delivery has to be done. Empty is no such time. */
export const NeededBy = (props: { at: number | null; onChange: (at: number | null) => void }) => (
  <label class={css({ alignItems: "center", display: "flex", gap: "2", textStyle: "sm" })}>
    Needed by
    <input
      class={css({ bg: "panel", borderRadius: "lg", px: "2", py: "1", shadow: "ring" })}
      min={local(Date.now())}
      onChange={(event) => {
        const at = new Date(event.currentTarget.value).getTime();
        props.onChange(Number.isNaN(at) ? null : at);
      }}
      type="datetime-local"
      value={props.at === null ? "" : local(props.at)}
    />
  </label>
);
