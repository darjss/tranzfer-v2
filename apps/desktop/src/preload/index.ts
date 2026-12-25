import { contextBridge, ipcRenderer, webUtils } from "electron";

import { DROPPED, INTENT, SNAPSHOT } from "../shared/channels";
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

// Paths come from files somebody really dropped, read here and not in the page:
// the page has no way to name one. Without this a drop opens the file.
window.addEventListener("dragover", (event) => {
  event.preventDefault();
});
window.addEventListener("drop", (event) => {
  event.preventDefault();
  const paths = [...(event.dataTransfer?.files ?? [])].flatMap((file) => {
    const path = webUtils.getPathForFile(file);
    return path === "" ? [] : [path];
  });
  if (paths.length > 0) {
    ipcRenderer.send(DROPPED, paths);
  }
});
