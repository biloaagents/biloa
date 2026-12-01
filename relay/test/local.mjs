// Local run of the relay (wrangler dev on 127.0.0.1:8787) with the LP's real relay link and the
// SDK's real transport: answers pass through unchanged and verify, and only the LP's key attaches.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const lpRequire = createRequire(new URL("../../lp/package.json", import.meta.url));
const { MAINNET, lpTransport, signAnswer } = await import(lpRequire.resolve("@biloa/sdk"));
const S = { chainId: MAINNET.chainId, lock: MAINNET.lock };
const { generatePrivateKey, privateKeyToAccount } = await import(lpRequire.resolve("viem/accounts"));
const { connectRelay } = await import(new URL("../../lp/dist/src/relay.js", import.meta.url));

const RELAY = "http://127.0.0.1:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => {
  for (let i = 0; i < 100; i++) {
    if (await f()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
};
const lines = [];
const log = (l) => lines.push(l);
const post = async (url, body) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status !== 200) throw new Error(`endpoint answered HTTP ${r.status}`);
  return r.json();
};
const status = async (a) => (await (await fetch(`${RELAY}/lp/${a.address.toLowerCase()}`)).json()).connected;

const lp = privateKeyToAccount(generatePrivateKey());
const handle = (path, body, client, raw) => signAnswer(lp, S, path, raw, { path, got: body, client, lp: { elysium: lp.address } });
const endpoint = `${RELAY}/lp/${lp.address.toLowerCase()}`;
const send = lpTransport("https://relay.example.com/lp/x", { ...S, lp: lp.address }, (url, body) => post(endpoint + new URL(url).pathname.replace("/lp/x", ""), body));

// Not connected yet: the relay says so.
assert.equal(await status(lp), false);
await assert.rejects(send("/quote", { a: 1 }), /HTTP 503/);
console.log("NOT_CONNECTED_OK");

// A key that is not the LP's cannot take its room.
const intruder = privateKeyToAccount(generatePrivateKey());
const fake = { ...intruder, address: lp.address };
const bad = connectRelay({ relay: RELAY, account: fake, handle, log });
await sleep(1500);
assert.equal(bad.ready(), false);
assert.equal(await status(lp), false);
bad.close();
console.log("WRONG_KEY_REFUSED_OK");

// The LP itself attaches; a request goes through and its signed answer verifies.
const link = connectRelay({ relay: RELAY, account: lp, handle, log });
await until(() => link.ready(), "the relay link");
assert.equal(await status(lp), true);
const a = await send("/quote", { dir: "toCore", usdc: "10" });
assert.deepEqual(a.got, { dir: "toCore", usdc: "10" });
assert.equal(a.path, "/quote");
console.log(`RELAYED_OK client seen by the LP: ${JSON.stringify(a.client)}`);

// Unknown operations and other spellings of the endpoint stop at the relay; refusals come back as { error }.
assert.equal((await fetch(`${endpoint}/other`, { method: "POST", body: "{}" })).status, 404);
for (const alt of [`${RELAY}/lp/${lp.address}/quote`, `${RELAY}//lp/${lp.address.toLowerCase()}/quote`, `${RELAY}/lp//${lp.address.toLowerCase()}/quote`, `${endpoint}/quote/`]) {
  assert.equal((await fetch(alt, { method: "POST", body: "{}" })).status, 404, alt);
}
const notJson = await (await fetch(`${endpoint}/hold`, { method: "POST", body: "nope" })).json();
assert.deepEqual(notJson, { error: "body is not JSON" });
console.log("REFUSALS_OK");

// Many requests at once each get their own answer.
const many = await Promise.all(Array.from({ length: 20 }, (_, i) => send("/hold", { i })));
many.forEach((r, i) => assert.equal(r.got.i, i));
console.log("PARALLEL_OK 20");

// A second connection of the same LP replaces the first; requests keep working.
const link2 = connectRelay({ relay: RELAY, account: lp, handle, log });
await until(() => link2.ready(), "the second link");
await sleep(500);
assert.equal((await send("/presig", { n: 2 })).got.n, 2);
console.log("REPLACED_OK");

link.close();
link2.close();
await until(async () => !(await status(lp)), "the room to see the LP gone");
await assert.rejects(send("/quote", { a: 1 }), /HTTP 503/);
console.log("CLOSED_OK");
console.log(lines.join("\n"));
