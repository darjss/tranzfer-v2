import { render } from "@solidjs/web";
import * as Schema from "effect/Schema";
import { createSignal, Show } from "solid-js";

import type { Bridge } from "../preload/index";
import { Intent, Snapshot } from "../shared/snapshot";
import { App } from "./App";
import "@fontsource-variable/archivo/wght.css";
import "@fontsource/ibm-plex-mono/400.css";
import "./index.css";

declare global {
  interface Window {
    readonly tranzfer: Bridge;
  }
}

const decode = Schema.decodeUnknownSync(Snapshot);

const Root = () => {
  const [snapshot, setSnapshot] = createSignal<Snapshot>();
  window.tranzfer.onSnapshot((next) => {
    setSnapshot(decode(next));
  });
  window.tranzfer.send(Intent.cases.Ready.make({}));
  return (
    <Show when={snapshot()}>
      {(shown) => <App send={window.tranzfer.send} snapshot={shown()} />}
    </Show>
  );
};

const root = document.querySelector("#app");
if (root !== null) {
  render(() => <Root />, root);
}
