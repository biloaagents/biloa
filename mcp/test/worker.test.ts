import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { holderOf } from "@biloa/lp/dist/src/lock.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKER = join(HERE, "../src/worker.js");
const MAIN = join(HERE, "../src/main.js");

function agentDir() {
  const dir = join(mkdtempSync(join(tmpdir(), "biloa-agent-")), "agent");
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}
const job = (kind: string, id: string) => JSON.stringify({ id, kind, direction: "toCore", usdc: "10", started: new Date().toISOString(), state: "running" });
const readJob = (dir: string, id: string) => JSON.parse(readFileSync(join(dir, "jobs", `${id}.json`), "utf8"));

test("a worker that cannot set up its chain client records the failure, shows no URL and lets go of the wallet", () => {
  const dir = agentDir();
  const r = spawnSync(process.execPath, [WORKER, job("finish", "aaaaaaaaaaaa")], {
    env: { PATH: process.env.PATH ?? "", HOME: dir, BILOA_AGENT_DIR: dir, BILOA_RPC_URL: "http://127.0.0.1:9/v2/SECRETKEY123" },
    encoding: "utf8",
  });
  assert.equal(r.status, 1);
  const j = readJob(dir, "aaaaaaaaaaaa");
  assert.equal(j.state, "failed");
  assert.equal(j.pid, r.pid);
  assert.doesNotMatch(JSON.stringify(j) + r.stdout, /SECRETKEY123/);
  assert.equal(holderOf(dir), 0);
  assert.equal(existsSync(join(dir, "lp.pid")), false);
});

test("a second process never takes a wallet another one holds", async () => {
  const dir = agentDir();
  const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
  try {
    writeFileSync(join(dir, "lp.pid"), `${sleeper.pid}\n`, { mode: 0o600 });
    assert.equal(holderOf(dir), sleeper.pid);
    const r = spawnSync(process.execPath, [WORKER, job("swap", "bbbbbbbbbbbb")], {
      env: { PATH: process.env.PATH ?? "", HOME: dir, BILOA_AGENT_DIR: dir, BILOA_RPC_URL: "http://127.0.0.1:9/x" },
      encoding: "utf8",
    });
    assert.equal(r.status, 3);
    assert.match(readJob(dir, "bbbbbbbbbbbb").error, /another process uses the wallet/);
    // The swap tool refuses before it touches the chain.
    const s = spawn(process.execPath, [MAIN], { env: { PATH: process.env.PATH ?? "", HOME: dir, BILOA_AGENT_DIR: dir }, stdio: ["pipe", "pipe", "ignore"] });
    const answer = new Promise<string>((ok) => s.stdout.once("data", (d) => ok(String(d))));
    s.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "swap", arguments: { direction: "toCore", usdc: "10" } } })}\n`);
    const m = JSON.parse(await answer);
    s.kill();
    assert.equal(m.result.isError, true);
    assert.match(m.result.content[0].text, new RegExp(`runs now \\(pid ${sleeper.pid}\\)`));
  } finally {
    sleeper.kill();
  }
});

test("a swap job is done only when its journal record is done, and never failed while paid and open", async () => {
  const { jobFromJournal } = await import("../src/swaps.js");
  const dir = agentDir();
  const journal = join(dir, "journal.json");
  writeFileSync(journal, JSON.stringify([
    { id: "r-done", dir: "toCore", stage: "done" },
    { id: "r-back", dir: "toElysium", stage: "refunded" },
    { id: "r-open", dir: "toCore", stage: "claiming" },
  ]));
  const j = { id: "cccccccccccc", kind: "swap" as const, started: "", state: "running" as const };
  assert.equal(jobFromJournal({ ...j, record: "r-done", error: "x" }, journal).state, "done");
  assert.match(jobFromJournal({ ...j, record: "r-back" }, journal).error!, /ended refunded; the funds came back/);
  const open = jobFromJournal({ ...j, record: "r-open", error: "claim timed out" }, journal);
  assert.equal(open.state, "running");
  assert.equal(open.stage, "claiming");
  assert.equal(jobFromJournal({ ...j, error: "no LP offered" }, journal).state, "failed");
  // A worker killed before it noted its record: the record added since it started, in its direction.
  const found = jobFromJournal({ ...j, direction: "toCore", known: ["r-done", "r-back"] }, journal);
  assert.equal(found.record, "r-open");
  assert.equal(found.state, "running");
  assert.equal(jobFromJournal({ ...j, direction: "toElysium", known: ["r-done", "r-back"] }, journal).error, "stopped before the swap was recorded, before anything was paid");
  writeFileSync(journal, JSON.stringify([{ id: "r-sent", dir: "toCore", stage: "unconfirmed" }]));
  assert.equal(jobFromJournal({ ...j, record: "r-sent" }, journal).state, "unconfirmed");
});
