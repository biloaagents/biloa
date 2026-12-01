// The LP restarts a link that went quiet after it was up (a dead peer never sends its close).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const lpRequire = createRequire(new URL("../../lp/package.json", import.meta.url));
const { generatePrivateKey, privateKeyToAccount } = await import(lpRequire.resolve("viem/accounts"));
const { connectRelay } = await import(new URL("../../lp/dist/src/relay.js", import.meta.url));
const { WebSocketServer } = createRequire(import.meta.url)("ws");

const lp = privateKeyToAccount(generatePrivateKey());
const wss = new WebSocketServer({ host: "127.0.0.1", port: 8798 });
let sockets = 0;
wss.on("connection", (s) => {
  sockets++;
  s.send(JSON.stringify({ t: "ready" }));
  // Pings are never answered, and the socket is never closed from this side.
});
const lines = [];
const t0 = Date.now();
const link = connectRelay({ relay: "http://127.0.0.1:8798", account: lp, handle: async () => ({}), log: (l) => lines.push(`${((Date.now() - t0) / 1000).toFixed(0)}s ${l}`) });
await link.whenReady(5_000);
await new Promise((r) => setTimeout(r, 90_000));
assert.ok(sockets >= 2, "the LP never restarted the quiet link");
console.log(`QUIET_RESTART_OK ${sockets} sockets\n${lines.join("\n")}`);
link.close();
wss.close();
process.exit(0);
