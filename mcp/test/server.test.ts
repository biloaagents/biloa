import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { errorText } from "../src/rpc.js";

const MAIN = join(dirname(fileURLToPath(import.meta.url)), "../src/main.js");

/** The server as a client starts it, with a home of its own and no RPC set. */
function start(env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "biloa-mcp-"));
  const child = spawn(process.execPath, [MAIN], { env: { PATH: process.env.PATH ?? "", HOME: home, ...env }, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map<number, (m: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on("line", (l) => {
    const m = JSON.parse(l) as { id: number };
    waiting.get(m.id)?.(m);
  });
  let n = 0;
  const call = (method: string, params?: unknown) =>
    new Promise<Record<string, any>>((ok) => {
      const id = ++n;
      waiting.set(id, ok);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  const raw = (line: string) =>
    new Promise<Record<string, any>>((ok) => {
      waiting.set(-1, ok);
      createInterface({ input: child.stdout }).once("line", (l) => ok(JSON.parse(l)));
      child.stdin.write(`${line}\n`);
    });
  return { call, raw, home, stop: () => child.kill() };
}

test("initialize agrees on a protocol version and lists the five tools", async () => {
  const s = start();
  try {
    const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.deepEqual(init.result.capabilities, { tools: {} });
    const other = await s.call("initialize", { protocolVersion: "1999-01-01" });
    assert.equal(other.result.protocolVersion, "2025-11-25");
    const list = await s.call("tools/list");
    assert.deepEqual(list.result.tools.map((t: { name: string }) => t.name), ["quote", "swap", "swap_status", "lp_start", "lp_status"]);
    for (const t of list.result.tools) assert.equal(t.run, undefined);
    assert.deepEqual(await s.call("ping"), { jsonrpc: "2.0", id: 4, result: {} });
  } finally {
    s.stop();
  }
});

test("bad calls come back as errors, a tool's own failure as a tool error", async () => {
  // An RPC URL that is not https: refused before anything is asked of the chain.
  const s = start({ BILOA_RPC_URL: "http://127.0.0.1:9" });
  try {
    assert.equal((await s.call("resources/list")).error.code, -32601);
    assert.equal((await s.call("tools/call", { name: "nope", arguments: {} })).error.code, -32602);
    const bad = await s.call("tools/call", { name: "swap", arguments: { direction: "toCore", usdc: "1.1234567" } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /at most 6 decimals/);
    const badRpc = await s.call("tools/call", { name: "quote", arguments: { direction: "toElysium", usdc: "10" } });
    assert.equal(badRpc.result.isError, true);
    assert.match(badRpc.result.content[0].text, /must be an Elysium mainnet RPC URL starting with https/);
    const lp = await s.call("tools/call", { name: "lp_start", arguments: {} });
    assert.match(lp.result.content[0].text, /not prepared.*npx @biloa\/lp start/s);
  } finally {
    s.stop();
  }
});

test("a line that is not JSON gets a parse error and the server keeps serving", async () => {
  const s = start();
  try {
    assert.equal((await s.raw("{not json")).error.code, -32700);
    assert.equal((await s.call("ping")).result !== undefined, true);
  } finally {
    s.stop();
  }
});

test("errors never show a URL, which can carry an RPC API key", () => {
  assert.equal(errorText(new Error("HTTP request failed. URL: https://elysium.example/v2/SECRETKEY123 Details")), "HTTP request failed. URL: [url] Details");
  assert.equal(errorText({ shortMessage: "short", message: "long https://x.y/z" }), "short");
});
