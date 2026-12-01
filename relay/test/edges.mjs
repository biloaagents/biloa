// Edge cases of the relay and the LP's link: connects without the LP's signature are refused, large bodies stop at
// the Worker, and an LP survives a relay that sends junk or goes silent (fake relay on 127.0.0.1).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const lpRequire = createRequire(new URL("../../lp/package.json", import.meta.url));
const { generatePrivateKey, privateKeyToAccount } = await import(lpRequire.resolve("viem/accounts"));
const { connectRelay } = await import(new URL("../../lp/dist/src/relay.js", import.meta.url));
const { WebSocketServer } = createRequire(import.meta.url)("ws");

const RELAY = "http://127.0.0.1:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lp = privateKeyToAccount(generatePrivateKey());
const room = lp.address.toLowerCase();

// A connect without a valid signature never becomes a socket: refused before the room.
const bare = new WebSocket(`ws://127.0.0.1:8787/connect/${room}`);
const outcome = await new Promise((r) => {
  bare.addEventListener("open", () => r("open"));
  bare.addEventListener("error", () => r("refused"));
});
assert.equal(outcome, "refused");
assert.equal((await fetch(`http://127.0.0.1:8787/connect/${room}`)).status, 400);
const ts = Date.now();
const forged = await privateKeyToAccount(generatePrivateKey()).signMessage({ message: `biloa-relay-v2\n127.0.0.1:8787\n${room}\n${ts}` });
assert.deepEqual(await (await fetch(`http://127.0.0.1:8787/connect/${room}?ts=${ts}&sig=${forged}`)).json(), { error: "signature is not the LP's" });
const old = Date.now() - 120_000;
const stale = await lp.signMessage({ message: `biloa-relay-v2\n127.0.0.1:8787\n${room}\n${old}` });
assert.match((await (await fetch(`http://127.0.0.1:8787/connect/${room}?ts=${old}&sig=${stale}`)).json()).error, /clock is off by -12\d s/);
console.log("UNAUTH_REFUSED_OK");

// Bodies over 16 KB stop at the Worker, declared or streamed.
const big = "x".repeat(20_000);
assert.equal((await fetch(`${RELAY}/lp/${room}/quote`, { method: "POST", body: big })).status, 413);
const stream = new ReadableStream({ start(c) { for (let i = 0; i < 40; i++) c.enqueue(new TextEncoder().encode("y".repeat(1_000))); c.close(); } });
assert.equal((await fetch(`${RELAY}/lp/${room}/quote`, { method: "POST", body: stream, duplex: "half" })).status, 413);
console.log("BIG_BODY_OK");

// A fake relay: the first socket gets junk and then silence, later ones are counted.
const wss = new WebSocketServer({ host: "127.0.0.1", port: 8799 });
let sockets = 0;
wss.on("connection", (s) => {
  sockets++;
  if (sockets === 1) {
    s.send("null");
    s.send("[1]");
    s.send("{}");
    // Then never "ready": the LP must give up on this socket by itself.
  }
});
const lines = [];
const link = connectRelay({ relay: "http://127.0.0.1:8799", account: lp, handle: async () => ({}), log: (l) => lines.push(l) });
await sleep(25_000);
assert.ok(sockets >= 2, `the LP opened ${sockets} socket(s); it should have restarted after 15 s`);
console.log(`JUNK_AND_SILENCE_OK process alive, ${sockets} sockets opened; log: ${lines[0]}`);
link.close();
wss.close();
process.exit(0);
