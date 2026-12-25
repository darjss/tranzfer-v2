/**
 * Starts a packaged app and passes once its window shows the sign-in and says
 * the engine answered. `node scripts/smoke.ts <executable> [arguments]`
 */
import { spawn } from "node:child_process";
import { once } from "node:events";

import * as Schema from "effect/Schema";

const PORT = 9334;
const EXPECTED = ["Sign in to Tranzfer.", "The background engine is running."];
/** A packaged app must not listen to this, so it must never show up either. */
const DECOY = "smoke-decoy.invalid";

const [executable = "", ...args] = process.argv.slice(2);

const decodeTargets = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ type: Schema.String, webSocketDebuggerUrl: Schema.String })),
);
const decodeReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ result: Schema.Struct({ result: Schema.Struct({ value: Schema.String }) }) }),
  ),
);

const windowText = async () => {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const page = decodeTargets(await response.json()).find((target) => target.type === "page");
  if (page === undefined) {
    throw new Error("No window yet");
  }
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  const params = { expression: "document.body.innerText", returnByValue: true };
  const reply = await new Promise<unknown>((resolve, reject) => {
    socket.addEventListener("message", ({ data }: { data: unknown }) => {
      resolve(data);
    });
    setTimeout(reject, 5000, new Error("The window didn't answer"));
    socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params }));
  });
  socket.close();
  return decodeReply(reply).result.result.value;
};

const app = spawn(executable, [...args, `--remote-debugging-port=${PORT}`], {
  env: { ...process.env, TRANZFER_SERVER: `https://${DECOY}` },
  stdio: "inherit",
});

let seen = "";
const deadline = Date.now() + 60_000;
while (Date.now() < deadline && !EXPECTED.every((line) => seen.includes(line))) {
  await new Promise((resolve) => {
    setTimeout(resolve, 500);
  });
  seen = await windowText().catch(String);
}
app.kill();

console.log(seen);
const passed = EXPECTED.every((line) => seen.includes(line)) && !seen.includes(DECOY);
console.log(passed ? "Smoke check passed" : "Smoke check failed");
process.exit(passed ? 0 : 1);
