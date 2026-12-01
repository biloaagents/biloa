// A flood of connect attempts signed by other keys (full signature cost) cannot keep the LP out,
// a connect URL that already attached is refused when sent again, and concurrent connects leave
// exactly one socket: the newest.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { createRequire } from "node:module";
const lpRequire = createRequire(new URL("../../lp/package.json", import.meta.url));
const { generatePrivateKey, privateKeyToAccount } = await import(lpRequire.resolve("viem/accounts"));
const { connectRelay } = await import(new URL("../../lp/dist/src/relay.js", import.meta.url));

const lp = privateKeyToAccount(generatePrivateKey());
const room = lp.address.toLowerCase();
// A real signature from a foreign key over a current timestamp, renewed every second, so each
// attempt costs the Worker a full recovery.
const foreign = privateKeyToAccount(generatePrivateKey());
let bad = { ts: 0, sig: "" };
const renew = async () => {
  const ts = Date.now();
  bad = { ts, sig: await foreign.signMessage({ message: `biloa-relay-v2\n127.0.0.1:8787\n${room}\n${ts}` }) };
};
await renew();
const renewer = setInterval(() => void renew(), 1_000);
let sent = 0;
let flooding = true;
const flood = async (worker) => {
  while (flooding) {
    await new Promise((resolve) => {
      const s = connect(8787, "127.0.0.1", () => {
        sent++;
        s.write(`GET /connect/${room}?ts=${bad.ts}&sig=${bad.sig} HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      s.on("data", () => s.destroy());
      s.on("close", resolve);
      s.on("error", resolve);
    });
  }
};
const floods = Array.from({ length: 32 }, (_, i) => flood(i));
await new Promise((r) => setTimeout(r, 2_000));
const t0 = Date.now();
const before = sent;
let ready = 0;
for (let i = 0; i < 5; i++) {
  const link = connectRelay({ relay: "http://127.0.0.1:8787", account: lp, handle: async () => ({}), log: () => {} });
  await link.whenReady(10_000).then(() => ready++, () => {});
  link.close();
  await new Promise((r) => setTimeout(r, 300));
}
const rate = Math.round(((sent - before) * 1000) / (Date.now() - t0));
assert.equal(ready, 5, `the LP attached ${ready}/5 times under the flood`);
console.log(`FLOOD_OK LP attached 5/5 times while about ${rate} bad attempts a second came in`);

flooding = false;
clearInterval(renewer);
await Promise.all(floods);

/** Status line of a raw upgrade, and the socket kept open when it was accepted. */
const upgrade = (path) =>
  new Promise((resolve) => {
    const s = connect(8787, "127.0.0.1", () => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    s.once("data", (d) => resolve({ s, status: Number(String(d).split(" ")[1]) }));
    s.on("error", () => resolve({ s, status: 0 }));
  });
const signed = async (ts) => `/connect/${room}?ts=${ts}&sig=${await lp.signMessage({ message: `biloa-relay-v2\n127.0.0.1:8787\n${room}\n${ts}` })}`;

// Replay: the exact URL that attached is refused once its socket is gone.
const first = await signed(Date.now());
const a = await upgrade(first);
assert.equal(a.status, 101);
a.s.destroy();
await new Promise((r) => setTimeout(r, 300));
assert.equal((await upgrade(first)).status, 409);
console.log("REPLAY_REFUSED_OK 409");

// Twenty signed connects at once, newest first: only the newest is taken.
const base = Date.now();
const paths = await Promise.all(Array.from({ length: 20 }, (_, i) => signed(base + 20 - i)));
const res = [];
for (const p of paths) res.push(await upgrade(p));
assert.equal(res[0].status, 101);
assert.ok(res.slice(1).every((r) => r.status === 409), res.map((r) => r.status).join(","));
assert.equal((await (await fetch(`http://127.0.0.1:8787/lp/${room}`)).json()).connected, true);
console.log("DESCENDING_OK newest taken, 19 refused with 409");

// The LP itself still comes back after all that.
for (const r of res) r.s.destroy();
const live = connectRelay({ relay: "http://127.0.0.1:8787", account: lp, handle: async () => ({}), log: () => {} });
await live.whenReady(10_000);
live.close();
console.log("LP_BACK_OK");
process.exit(0);
