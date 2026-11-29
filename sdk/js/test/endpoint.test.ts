import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEndpoint, isPrivateIp, safeFetchJson, sendAgainOnLoss } from "../src/index.js";

test("public https endpoints pass", () => {
  assert.equal(checkEndpoint("https://lp.example.com/quote").hostname, "lp.example.com");
  assert.equal(checkEndpoint("https://8.8.8.8/quote").hostname, "8.8.8.8");
});

test("unsafe endpoints are refused", () => {
  for (const url of [
    "http://lp.example.com/quote",
    "ftp://lp.example.com",
    "not a url",
    "https://user:pass@lp.example.com/",
    "https://localhost/",
    "https://api.localhost/",
    "https://127.0.0.1/",
    "https://0x7f.1/",
    "https://2130706433/",
    "https://10.1.2.3/",
    "https://172.16.0.1/",
    "https://192.168.1.1/",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/",
    "https://0.0.0.0/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://localhost./",
    "https://foo.localhost./",
    "https://metadata.google.internal/",
    "https://printer.local/",
    "https://[::7f00:1]/",
    "https://[::127.0.0.1]/",
    "https://[::ffff:0:7f00:1]/",
    "https://[64:ff9b::7f00:1]/",
    "https://[2002:7f00:1::]/",
    "https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
    "https://[fec0::1]/",
    "https://[2001:db8::1]/",
    "https://192.0.0.8/",
  ]) {
    assert.throws(() => checkEndpoint(url), Error, url);
  }
});

test("private address ranges", () => {
  assert.equal(isPrivateIp("172.31.255.255"), true);
  assert.equal(isPrivateIp("172.32.0.0"), false);
  assert.equal(isPrivateIp("198.19.0.1"), true);
  assert.equal(isPrivateIp("1.1.1.1"), false);
  assert.equal(isPrivateIp("2606:4700::1111"), false);
  assert.equal(isPrivateIp("2002:808:808::"), false); // 6to4 of 8.8.8.8
  assert.equal(isPrivateIp("::ffff:8.8.8.8"), false);
  assert.equal(isPrivateIp("::ffff:10.0.0.1"), true);
  for (const ip of ["100::1", "192.0.2.1", "198.51.100.7", "203.0.113.9", "192.88.99.1", "3fff::1"]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  assert.equal(isPrivateIp("100:1::1"), false);
});

// These reach the internet, so they run only where it is allowed (the VPS run sets the flag).
const net = process.env.BILOA_NETWORK_TESTS === "1";

test("safeFetchJson reads a real public JSON API", { skip: !net }, async () => {
  const meta = (await safeFetchJson("https://api.hyperliquid-testnet.xyz/info", { type: "meta" })) as { universe?: unknown[] };
  assert.ok(Array.isArray(meta.universe) && meta.universe.length > 0);
});

test("safeFetchJson refuses a public name that resolves to loopback", { skip: !net }, async () => {
  await assert.rejects(safeFetchJson("https://localtest.me/quote", {}), /private address/);
});

test("safeFetchJson refuses non-200 answers and oversized bodies", { skip: !net }, async () => {
  await assert.rejects(safeFetchJson("https://api.hyperliquid-testnet.xyz/not-a-route", {}), /answered HTTP/);
  await assert.rejects(safeFetchJson("https://api.hyperliquid-testnet.xyz/info", { type: "meta" }, { maxBytes: 100 }), /too large/);
});

test("a lost or busy /refund is sent again; other refusals end it", async () => {
  const answers: (Error | object)[] = [new Error("endpoint answered HTTP 524"), new Error("LP refused: swap is busy"), { presig: "0x01" }];
  const sent: unknown[] = [];
  const send = async (_path: string, body: unknown) => {
    sent.push(body);
    const next = answers.shift()!;
    if (next instanceof Error) throw next;
    return next;
  };
  assert.deepEqual(await sendAgainOnLoss(send, "/refund", { id: "x" }, () => {}, 60_000, 1), { presig: "0x01" });
  assert.deepEqual(sent, [{ id: "x" }, { id: "x" }, { id: "x" }]);
  const refused = async () => {
    throw new Error("LP refused: swap is escrowed");
  };
  await assert.rejects(sendAgainOnLoss(refused, "/refund", {}, () => {}, 60_000, 1), /swap is escrowed/);
  const lost = async () => {
    throw new Error("endpoint timed out");
  };
  await assert.rejects(sendAgainOnLoss(lost, "/refund", {}, () => {}, 0, 1), /timed out/);
});
