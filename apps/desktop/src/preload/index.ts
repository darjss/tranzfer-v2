import { contextBridge, ipcRenderer } from "electron";

import { INTENT, SNAPSHOT } from "../shared/channels";
import type { Intent, Snapshot } from "../shared/snapshot";

// The whole surface the window gets. Main decodes every intent and the window
// decodes every snapshot, so these types are a promise neither side relies on.
const bridge = {
  onSnapshot: (listener: (snapshot: Snapshot) => void) => {
    ipcRenderer.on(SNAPSHOT, (_event, snapshot: Snapshot) => {
      listener(snapshot);
    });
  },
  send: (intent: Intent) => {
    ipcRenderer.send(INTENT, intent);
  },
};
export type Bridge = typeof bridge;

contextBridge.exposeInMainWorld("tranzfer", bridge);
