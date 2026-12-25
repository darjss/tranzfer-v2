import solid from "@solidjs/vite-plugin";
import { defineConfig } from "vite-plus";
import type { PackUserConfig } from "vite-plus/pack";

// The one server a packaged app talks to. Building with TRANZFER_SERVER set
// makes a staging or preview build, which keeps its data apart (src/main/index.ts).
const server = new URL(process.env.TRANZFER_SERVER ?? "https://tranzfer.app").origin;

const node = {
  clean: true,
  deps: { alwaysBundle: [/./u], neverBundle: ["electron", /^node:/u] },
  dts: false,
  platform: "node",
} satisfies PackUserConfig;

export default defineConfig({
  build: {
    assetsInlineLimit: 0,
    emptyOutDir: true,
    outDir: `${import.meta.dirname}/dist/renderer`,
    target: "esnext",
  },
  // Main and the engine are ES modules. A sandboxed preload has to be CommonJS.
  pack: [
    {
      ...node,
      define: { BUILD_SERVER: JSON.stringify(server) },
      entry: ["src/main/index.ts"],
      format: "esm",
      outDir: "dist/main",
    },
    {
      ...node,
      entry: ["src/engine/index.ts", "src/engine/hash-worker.ts"],
      format: "esm",
      outDir: "dist/engine",
    },
    { ...node, entry: ["src/preload/index.ts"], format: "cjs", outDir: "dist/preload" },
  ],
  plugins: [solid({ extensions: [".jsx", ".tsx"] })],
  resolve: {
    alias: { "styled-system": `${import.meta.dirname}/styled-system` },
  },
  root: `${import.meta.dirname}/src/renderer`,
});
