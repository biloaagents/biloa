import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { clean, startServer } from "../src/server.js";

let url = "";
let close = () => {};
before(async () => {
  const server = await startServer(
    async (path, body) => {
      if (path === "/quote") return { echo: body };
      throw new Error("RPC failed: https://elysium-testnet.g.alchemy.com/v2/secretkey123\nmore detail");
    },
    { host: "127.0.0.1", port: 0, log: () => {}, quotesPerMinute: 2, callsPerMinute: 6 },
  );
  const addr = server.address() as { port: number };
  url = `http://127.0.0.1:${addr.port}`;
  close = () => server.close();
});
after(() => close());

const post = (path: string, body: string) =>
  fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body });

test("only POST to known paths", async () => {
  assert.equal((await fetch(url + "/quote")).status, 404);
  assert.equal((await post("/other", "{}")).status, 404);
});

test("refusals come back as { error } without URLs", async () => {
  const r = await post("/refund", "{}");
  assert.equal(r.status, 200);
  const { error } = (await r.json()) as { error: string };
  assert.equal(error, "RPC failed: [url]");
  assert.equal(clean(new Error("a\nb")), "a");
  assert.deepEqual(await (await post("/escrow", "not json")).json(), { error: "body is not JSON" });
});

test("large bodies and too many quotes are refused", async () => {
  assert.equal((await post("/refund", JSON.stringify({ x: "a".repeat(20_000) }))).status, 413);
  assert.deepEqual(await (await post("/quote", '{"a":1}')).json(), { echo: { a: 1 } });
  await post("/quote", "{}");
  assert.equal((await post("/quote", "{}")).status, 429);
  // Every POST counts toward the per-address limit: this is the seventh in this file.
  assert.equal((await post("/refund", "{}")).status, 429);
});

test("behind a tunnel each client gets its own limit; otherwise the header is ignored", async () => {
  const start = (behindTunnel: boolean) =>
    startServer(async () => ({ ok: true }), { host: "127.0.0.1", port: 0, log: () => {}, quotesPerMinute: 1, callsPerMinute: 10, behindTunnel });
  const quote = (port: number, client: string) =>
    fetch(`http://127.0.0.1:${port}/quote`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": client }, body: "{}" });
  const tunnel = await start(true);
  const direct = await start(false);
  try {
    const t = (tunnel.address() as { port: number }).port;
    assert.equal((await quote(t, "203.0.114.7")).status, 200);
    assert.equal((await quote(t, "203.0.114.8")).status, 200);
    assert.equal((await quote(t, "203.0.114.7")).status, 429);
    // One IPv6 /64 is one client.
    assert.equal((await quote(t, "2a01:4f8:1:2::10")).status, 200);
    assert.equal((await quote(t, "2a01:4f8:1:2:ffff::11")).status, 429);
    const d = (direct.address() as { port: number }).port;
    assert.equal((await quote(d, "203.0.114.7")).status, 200);
    assert.equal((await quote(d, "203.0.114.8")).status, 429);
  } finally {
    tunnel.close();
    direct.close();
  }
});

test("answers signed over the bytes received verify in the SDK; a changed one does not", async () => {
  const { MAINNET, lpTransport, signAnswer } = await import("@biloa/sdk");
  const S = { chainId: MAINNET.chainId, lock: MAINNET.lock };
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const lp = privateKeyToAccount(generatePrivateKey());
  const server = await startServer(async (path, body, _ip, raw) => signAnswer(lp, S, path, raw, { path, got: body, amount: "9980000", lp: { elysium: (body as { other?: string }).other ?? lp.address } }), {
    host: "127.0.0.1",
    port: 0,
    log: () => {},
  });
  const port = (server.address() as { port: number }).port;
  // Reaches the local server where a taker would reach the listed https endpoint; `tamper` stands for a relay in between.
  const via = (tamper: (a: Record<string, unknown>) => void) => async (url: string, body: unknown) => {
    const path = new URL(url).pathname.replace("/lp/1", "");
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const a = (await r.json()) as Record<string, unknown>;
    tamper(a);
    return a;
  };
  try {
    const send = lpTransport("https://relay.example.com/lp/1/", { ...S, lp: lp.address }, via(() => {}));
    assert.deepEqual(await send("/quote", { dir: "toCore", usdc: "10" }), { path: "/quote", got: { dir: "toCore", usdc: "10" }, amount: "9980000", lp: { elysium: lp.address } });
    const otherChain = lpTransport("https://relay.example.com/lp/1", { ...S, chainId: 99801, lp: lp.address }, via(() => {}));
    await assert.rejects(otherChain("/quote", { dir: "toCore" }), /does not verify/);
    // Signed by the LP but naming another one: refused, so a quote is always the signer's own.
    await assert.rejects(send("/quote", { other: privateKeyToAccount(generatePrivateKey()).address }), /names another LP/);
    const changed = lpTransport("https://relay.example.com/lp/1", { ...S, lp: lp.address }, via((a) => (a.amount = "1")));
    await assert.rejects(changed("/quote", { dir: "toCore", usdc: "10" }), /does not verify/);
    const stranger = lpTransport("https://relay.example.com/lp/1", { ...S, lp: privateKeyToAccount(generatePrivateKey()).address }, via(() => {}));
    await assert.rejects(stranger("/hold", { id: "x" }), /does not verify/);
  } finally {
    server.close();
  }
});
