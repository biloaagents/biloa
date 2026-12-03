import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LEADER_NONCES, claimRoom, skewedSpreads } from "../src/engine.js";
import { nextMove, rebalanceFile, rebalanceMoves, rebalanceStatus } from "../src/rebalance.js";

const usdc = (v: number) => BigInt(v) * 10n ** 6n;
const HOUR = 60 * 60_000;

test("quotes follow the stock: the short side costs more, the refill costs less, never below zero", () => {
  assert.deepEqual(skewedSpreads(20n, usdc(100), usdc(100), 50), { toCore: 20n, toElysium: 20n });
  // Elysium empty: refilling it (toCore) is free of spread, draining it costs twice.
  assert.deepEqual(skewedSpreads(20n, usdc(200), 0n, 50), { toCore: 0n, toElysium: 40n });
  assert.deepEqual(skewedSpreads(20n, usdc(150), usdc(50), 50), { toCore: 10n, toElysium: 30n });
  assert.deepEqual(skewedSpreads(20n, usdc(50), usdc(150), 50), { toCore: 30n, toElysium: 10n });
  assert.deepEqual(skewedSpreads(20n, 0n, usdc(200), 50), { toCore: 40n, toElysium: 0n });
  // At its own share the LP is balanced, and an empty LP takes its plain spread.
  assert.deepEqual(skewedSpreads(20n, usdc(30), usdc(70), 70), { toCore: 20n, toElysium: 20n });
  assert.deepEqual(skewedSpreads(20n, 0n, 0n, 50), { toCore: 20n, toElysium: 20n });
});

const base = { share: 50, minUsdc: usdc(10), maxUsdc: usdc(200), withdraw: false, toCore: 0n, toElysium: 0n };
/** An LP holding `core` and `ely` USDC (6 decimals), all of it free unless said otherwise. */
const lp = (core: bigint, ely: bigint, o: Partial<Parameters<typeof nextMove>[0]> = {}) => ({ ...base, core, usdc: ely, freeCore: core, freeUsdc: ely, ...o });

test("Elysium is topped up to its share when it cannot take the largest swap", () => {
  assert.deepEqual(nextMove(lp(usdc(368), 0n), 0), { kind: "topup", amount: usdc(184) });
  assert.deepEqual(nextMove(lp(usdc(250), usdc(150)), 0), { kind: "topup", amount: usdc(50) });
  // Able to take the largest swap: nothing moves.
  assert.equal(nextMove(lp(usdc(200), usdc(200)), 0), null);
  // One move at a time: USDC already on its way counts.
  assert.equal(nextMove(lp(usdc(200), usdc(100), { toElysium: usdc(100) }), 0), null);
  // HyperCore keeps its smallest swap and the USDC for gas; a move below the smallest swap is not made.
  assert.deepEqual(nextMove(lp(usdc(60), 0n), 0), { kind: "topup", amount: usdc(30) });
  assert.deepEqual(nextMove(lp(usdc(40), 0n), 0), { kind: "topup", amount: usdc(19) });
  assert.equal(nextMove(lp(usdc(30), usdc(10)), 0), null);
});

test("a move is at least a tenth of the stock, and never more than is free", () => {
  // A small LP is always below its largest swap on both sides: it moves only when well off its share.
  assert.equal(nextMove(lp(usdc(194), usdc(174)), 0), null);
  assert.deepEqual(nextMove(lp(usdc(225), usdc(143)), 0), { kind: "topup", amount: usdc(41) });
  // Swaps set aside part of HyperCore: the move takes only what is free.
  assert.deepEqual(nextMove(lp(usdc(368), 0n, { freeCore: usdc(100) }), 0), { kind: "topup", amount: usdc(79) });
});

test("USDC comes back from Elysium only when allowed and after HyperCore stayed short an hour", () => {
  const short = lp(0n, usdc(368));
  assert.equal(nextMove(short, 2 * HOUR), null);
  assert.equal(nextMove({ ...short, withdraw: true }, HOUR - 1), null);
  assert.deepEqual(nextMove({ ...short, withdraw: true }, HOUR), { kind: "exit", amount: usdc(184) });
  assert.equal(nextMove({ ...short, withdraw: true, toCore: usdc(184) }, 2 * HOUR), null);
  // Elysium keeps its smallest swap, and USDC swaps set aside there stays.
  assert.deepEqual(nextMove({ ...short, withdraw: true, freeUsdc: usdc(100) }, HOUR), { kind: "exit", amount: usdc(90) });
});

test("the LP's own moves count against a pending claim like a funding", () => {
  const T = 1_796_063_000_000;
  const claim = { id: "a", dir: "toElysium" as const, stage: "locked", claimNonce: T };
  const own = { id: "own", dir: "toCore" as const, stage: "opening", fundedAt: T + 1, coreNonces: 6, futureNonces: 0, refundLeft: 0 };
  assert.equal(claimRoom([claim, own]), LEADER_NONCES - 6);
  // Over before the claim's nonces were kept: none of its nonces are above them.
  assert.equal(claimRoom([claim, { ...own, fundedAt: T - 10, fundedTo: T - 1 }]), LEADER_NONCES);
});

test("the status reads the record next to the state file", () => {
  const dir = mkdtempSync(join(tmpdir(), "rebalance-"));
  const stateFile = join(dir, "lp-state.json");
  assert.deepEqual(rebalanceStatus(stateFile), []);
  const at = Date.UTC(2026, 11, 3, 1, 0);
  writeFileSync(
    rebalanceFile(stateFile),
    JSON.stringify({
      topUp: { amount: "50000000", at, status: "bridging" },
      done: [{ kind: "exit", amount: "184000000", at }],
      seen: { at, core: "10", usdc: "300", hype: "0.05", toCore: "30", toElysium: "10" },
    }),
  );
  assert.deepEqual(rebalanceStatus(stateFile), [
    "STOCK 10 USDC on HyperCore, 300 USDC on Elysium, 0.05 HYPE free for Elysium gas; spreads toCore 30 bps, toElysium 10 bps (2026-12-03 01:00 UTC)",
    "MOVING 50 USDC from HyperCore to Elysium, bridging since 2026-12-03 01:00 UTC",
    "MOVED 184 USDC to HyperCore at 2026-12-03 01:00 UTC",
  ]);
  // A top-up sending funds stops moves by hand, and so does a withdrawal for its whole day; a deposit looked for late does not.
  assert.deepEqual(rebalanceMoves(stateFile), [{ what: "USDC to Elysium (bridging)", sending: true }]);
  writeFileSync(rebalanceFile(stateFile), JSON.stringify({ topUp: { amount: "1", at, status: "unseen" }, exit: { amount: "1", at, status: "waiting" }, done: [] }));
  assert.deepEqual(
    rebalanceMoves(stateFile).map((m) => m.sending),
    [false, true],
  );
  writeFileSync(rebalanceFile(stateFile), JSON.stringify({ exit: { amount: "1", at, status: "waiting", exec: { raws: [], at } }, done: [] }));
  assert.deepEqual(rebalanceMoves(stateFile), [{ what: "USDC back from Elysium (taking it from the outbox, about a day)", sending: true }]);
});
