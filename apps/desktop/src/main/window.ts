import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { app, BrowserWindow, net, protocol, session } from "electron";

const SCHEME = "app";
const page = `${SCHEME}://tranzfer/index.html`;
const files = resolve(import.meta.dirname, "../renderer");

// The window loads nothing but its own files and talks to nothing but main.
const contentSecurityPolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Must run before the app is ready. */
export const registerScheme = () => {
  protocol.registerSchemesAsPrivileged([
    { privileges: { secure: true, standard: true }, scheme: SCHEME },
  ]);
};

const serveFiles = () => {
  protocol.handle(SCHEME, async (request) => {
    const path = resolve(files, `.${new URL(request.url).pathname}`);
    if (!path.startsWith(files + sep)) {
      return new Response(null, { status: 404 });
    }
    const file = await net.fetch(pathToFileURL(path).toString());
    const headers = new Headers(file.headers);
    headers.set("content-security-policy", contentSecurityPolicy);
    headers.set("x-content-type-options", "nosniff");
    return new Response(file.body, { headers, status: file.status });
  });
};

/** Whether an IPC message came from our page's top frame. */
export const isOurs = (frame: Electron.WebFrameMain | null) =>
  frame !== null && frame.parent === null && frame.url === page;

/** Applies to every window. Call once, when the app is ready. */
export const lockDown = () => {
  serveFiles();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, answer) => {
    answer(false);
  });
  session.defaultSession.setPermissionCheckHandler(() => false);
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => {
      event.preventDefault();
    });
    contents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
  });
};

export const createWindow = (icon: string) => {
  const window = new BrowserWindow({
    backgroundColor: "#f3efe6",
    height: 560,
    icon,
    minHeight: 480,
    minWidth: 400,
    show: false,
    title: "Tranzfer",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      sandbox: true,
    },
    width: 480,
  });
  void window.loadURL(page);
  return window;
};
