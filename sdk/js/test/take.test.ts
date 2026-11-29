// takeBest passes over an LP that turns a swap down before the taker pays, against Hyperliquid
// testnet's real API (fresh addresses: no escrow exists and no LP holds any USDC there).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Clock, HYPE, type Offer, type Quote, type Send, readJournal, takeBest } from "../src/index.js";

const net = process.env.BILOA_NETWORK_TESTS === "1";
const chain = defineChain({ id: 99801, name: "unused", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["http://127.0.0.1:1"] } } });

test("an LP that refuses the hold, or holds no USDC, is passed over before the taker pays", { skip: !net }, async () => {
  const clock = await Clock.of("Testnet");
  const journal = join(mkdtempSync(join(tmpdir(), "biloa-take-")), "journal.json");
  const account = privateKeyToAccount(generatePrivateKey());
  const cfg = {
    network: "Testnet" as const,
    coreKey: generatePrivateKey(),
    elysium: createWalletClient({ chain, account, transport: http() }),
    publicClient: createPublicClient({ chain, transport: http() }),
    lock: account.address,
    clock,
    journal,
    log: () => {},
  };
  const calls: string[] = [];
  const offer = (n: number, hold: () => unknown): Offer => {
    const lp = privateKeyToAccount(generatePrivateKey());
    const send: Send = async (path) => {
      calls.push(`${n} ${path}`);
      if (path !== "/hold") throw new Error(`unexpected ${path}`);
      return hold();
    };
    const quote = {
      id: n.toString(16).padStart(32, "0"),
      dir: "toCore",
      token: HYPE,
      usdc: "5",
      amount: "1",
      lp: { core: lp.address, key: "0x", elysium: lp.address },
      expiresAt: clock.now() + 60_000,
      escrow: privateKeyToAccount(generatePrivateKey()).address,
    } as unknown as Quote;
    return { lp: lp.address, endpoint: `https://lp${n}.example.com`, send, quote, record: { claimed: 0n, expired: 0n, lastExpiry: 0n } };
  };
  const busy = offer(1, () => {
    throw new Error("LP refused: LP is busy");
  });
  const empty = offer(2, () => ({ payBy: clock.now() + 30_000, fundBy: clock.now() + 180_000 }));
  await assert.rejects(
    takeBest(cfg, { dir: "toCore", token: HYPE, usdc: "5", maxAmount: 10n }, [busy, empty]),
    (e: Error) => e.message.includes("LP refused: LP is busy") && e.message.includes("LP lacks USDC on HyperCore"),
  );
  assert.deepEqual(calls, ["1 /hold", "2 /hold"]);
  // Nothing was journaled, so nothing was signed or paid.
  assert.deepEqual(readJournal(journal), []);
});
