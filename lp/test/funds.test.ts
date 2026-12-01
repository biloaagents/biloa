import assert from "node:assert/strict";
import { test } from "node:test";
import { HYPE } from "@biloa/sdk";
import { GAS, GAS_DROP, lacking, setAside } from "../src/engine.js";

const USDC = "0x7d29d8047b905000459c0e80c34a26ceedcb47b2";
// Elysium testnet's fee cap on 29 Nov 2026: 0.1 gwei base fee.
const FEE = 120_000_000n;

test("a swap sets aside what it will take from the LP", () => {
  assert.deepEqual(setAside("toCore", HYPE, "200", 3n), { core: 20_000_000_000n, hype: 0n, usdc: 0n, gas: GAS.claim + 2n * GAS.poke });
  const hype = setAside("toElysium", HYPE, "200", 5n * 10n ** 18n);
  // toElysium also counts the claim gas the LP may send to its taker.
  assert.deepEqual(hype, { core: 0n, hype: 5n * 10n ** 18n, usdc: 0n, gas: GAS.lock + GAS.refund + 2n * GAS.poke + GAS_DROP });
  const usdc = setAside("toElysium", USDC, "200", 199_600_000n);
  assert.deepEqual(usdc, { core: 0n, hype: 0n, usdc: 199_600_000n, gas: GAS.approve + GAS.lock + GAS.refund + 2n * GAS.poke + GAS_DROP });
});

test("two swaps on one side do not fit where one does", () => {
  const one = setAside("toCore", HYPE, "200", 0n);
  const two = { ...one, core: one.core * 2n, gas: one.gas * 2n };
  const have = { core: 25_000_000_000n, hype: 10n ** 16n, usdc: 0n };
  assert.equal(lacking(one, have, FEE), null);
  assert.equal(lacking(two, have, FEE), "LP lacks USDC on HyperCore");
});

test("gas is counted apart from the HYPE a swap locks", () => {
  const need = setAside("toElysium", HYPE, "200", 3n * 10n ** 18n);
  const gas = need.gas * FEE;
  assert.equal(lacking(need, { core: 0n, hype: gas - 1n, usdc: 0n }, FEE), "LP lacks HYPE for gas on Elysium");
  assert.equal(lacking(need, { core: 0n, hype: gas + 3n * 10n ** 18n - 1n, usdc: 0n }, FEE), "LP lacks HYPE on Elysium");
  assert.equal(lacking(need, { core: 0n, hype: gas + 3n * 10n ** 18n, usdc: 0n }, FEE), null);
  // A USDC swap still needs HYPE for its gas.
  const u = setAside("toElysium", USDC, "200", 199_600_000n);
  assert.equal(lacking(u, { core: 0n, hype: 0n, usdc: 199_600_000n }, FEE), "LP lacks HYPE for gas on Elysium");
  assert.equal(lacking(u, { core: 0n, hype: u.gas * FEE, usdc: 199_599_999n }, FEE), "LP lacks USDC on Elysium");
});

test("a swap is judged only on the balances it draws on", () => {
  // The book is short of HyperCore USDC (another swap's funding is counted twice for a moment).
  const book = { core: 30_000_000_000n, hype: 0n, usdc: 199_600_000n, gas: GAS.approve + GAS.lock + GAS.refund + 2n * GAS.poke };
  const have = { core: 10_000_000_000n, hype: 10n ** 16n, usdc: 199_600_000n };
  const toElysium = setAside("toElysium", USDC, "200", 199_600_000n);
  assert.equal(lacking(book, have, FEE, toElysium), null);
  assert.equal(lacking(book, have, FEE, setAside("toCore", HYPE, "200", 0n)), "LP lacks USDC on HyperCore");
});
