import { defineConfig } from "@pandacss/dev";
import presetBase from "@pandacss/preset-base";
import pandaPreset from "@pandacss/preset-panda";
import { paper } from "@tranzfer/theme";

export default defineConfig({
  exclude: [],
  include: ["./src/renderer/**/*.{ts,tsx}"],
  jsxFramework: "solid",
  jsxStyleProps: "none",
  outdir: "styled-system",
  preflight: true,
  presets: [presetBase, pandaPreset, paper],
  strictTokens: true,
});
