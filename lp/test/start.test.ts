import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey } from "viem/accounts";
import { CHAIN_ID, LOCK, NETWORK, REGISTRY, RELAY, USDC } from "../src/mainnet.js";
import { type LpOptions, mustAct, startLp } from "../src/run.js";

// An RPC URL nothing answers on: every case below must be refused before anything is read.
const base: LpOptions = {
  network: NETWORK,
  chainId: CHAIN_ID,
  lock: LOCK,
  usdc: USDC,
  spreadBps: 20,
  minUsdc: "10",
  maxUsdc: "200",
  maxOpen: 4,
  stateFile: "/nonexistent/lp-state.json",
  rpcUrl: "http://127.0.0.1:9",
  coreKey: generatePrivateKey(),
  log: () => undefined,
};

test("startLp refuses options that cannot run, before it reads anything", async () => {
  await assert.rejects(startLp({ ...base, relay: RELAY, endpoint: "https://lp.example.com/", registry: REGISTRY }), /exclude each other/);
  await assert.rejects(startLp({ ...base, registry: REGISTRY, port: 18000 }), /registry goes with endpoint or relay/);
  await assert.rejects(startLp({ ...base, endpoint: "https://lp.example.com/", port: 18000 }), /endpoint goes with a registry/);
  await assert.rejects(startLp({ ...base, relay: "http://relay.example.com", registry: REGISTRY }), /relay must use https/);
  await assert.rejects(startLp({ ...base, relay: `${RELAY}/x`, registry: REGISTRY }), /bare origin/);
  await assert.rejects(startLp({ ...base, host: "127.0.0.1" }), /host needs a port/);
  await assert.rejects(startLp(base), /needs host and port/);
});

test("a relay LP without a registry passes the option checks: it runs unlisted", async () => {
  await assert.rejects(startLp({ ...base, relay: RELAY }), (e: Error) => !/exclude|goes with|needs|relay must|bare origin/.test(e.message));
});

test("mustAct counts the swaps an LP must still act on in time", () => {
  const swaps = [
    { dir: "toCore", stage: "quoted" },
    { dir: "toCore", stage: "held" },
    { dir: "toElysium", stage: "escrowed" },
    { dir: "toElysium", stage: "locked" },
    { dir: "toElysium", stage: "settling" },
    { dir: "toCore", stage: "claimed" },
    { dir: "toCore", stage: "refunding" },
    { dir: "toCore", stage: "stuck" },
    { dir: "toElysium", stage: "done" },
    { dir: "toCore", stage: "refunded" },
    { dir: "toElysium", stage: "failed" },
  ];
  assert.deepEqual(
    mustAct(swaps).map((s) => `${s.dir} ${s.stage}`),
    ["toCore held", "toElysium escrowed", "toElysium locked", "toElysium settling", "toCore refunding"],
  );
});
