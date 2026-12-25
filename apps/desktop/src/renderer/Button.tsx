import type { JSX } from "@solidjs/web";
import { cva } from "styled-system/css";

const button = cva({
  base: {
    _active: { translate: "[0 1px]" },
    _disabled: { opacity: 0.5, pointerEvents: "none" },
    borderRadius: "xl",
    fontSize: "15",
    fontWeight: "semibold",
    px: "5",
    py: "2.5",
  },
  variants: {
    look: {
      fill: { _hover: { bg: "blue/90" }, bg: "blue", color: "white" },
      outline: { _hover: { bg: "white" }, bg: "panel", color: "ink", shadow: "ring" },
      quiet: { _hover: { color: "ink" }, color: "mut", fontSize: "13", px: "0", py: "1" },
      small: {
        _hover: { bg: "white" },
        bg: "panel",
        borderRadius: "lg",
        color: "ink",
        fontSize: "13",
        px: "3",
        py: "1",
        shadow: "ring",
      },
    },
  },
});

export const Button = (props: {
  "aria-label"?: string;
  children: JSX.Element;
  disabled?: boolean;
  look: "fill" | "outline" | "quiet" | "small";
  onClick: () => void;
}) => (
  <button
    aria-label={props["aria-label"]}
    class={button({ look: props.look })}
    disabled={props.disabled}
    onClick={() => {
      props.onClick();
    }}
    type="button"
  >
    {props.children}
  </button>
);
