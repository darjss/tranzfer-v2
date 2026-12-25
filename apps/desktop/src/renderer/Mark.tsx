import { css } from "styled-system/css";

/** docs/design/logo/tranzfer-mark.svg, the still version of the web's Brand. */
export const Mark = () => (
  <svg
    aria-hidden="true"
    class={css({ boxSize: "7" })}
    fill="none"
    stroke-linecap="round"
    stroke-linejoin="round"
    stroke-width="2.8"
    viewBox="0 0 32 32"
  >
    <path
      d="M14 14.5A3.5 3.5 0 0 0 10.5 11h-5A3.5 3.5 0 0 0 2 14.5v5A3.5 3.5 0 0 0 5.5 23h5a3.5 3.5 0 0 0 3.5-3.5"
      stroke="var(--colors-blue)"
      stroke-opacity=".4"
    />
    <path
      d="M18 17.5a3.5 3.5 0 0 0 3.5 3.5h5a3.5 3.5 0 0 0 3.5-3.5v-5A3.5 3.5 0 0 0 26.5 9h-5A3.5 3.5 0 0 0 18 12.5"
      stroke="var(--colors-blue)"
    />
    <path d="M6 16h20M23.2 13.2 26 16l-2.8 2.8" stroke="currentColor" />
  </svg>
);
