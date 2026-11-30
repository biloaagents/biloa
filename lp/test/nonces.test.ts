import assert from "node:assert/strict";
import { test } from "node:test";
import { CLAIM_NONCES, DAY_MS } from "@biloa/sdk";
import { FUND_NONCES, LEADER_NONCES, PER_ATTEMPT, PROBE_SPAN_MS, REFUND_TRIES, claimRoom, clearRefundNonce } from "../src/engine.js";

const T = 1_796_063_000_000;
const claim = { id: "a", dir: "toElysium" as const, stage: "locked", claimNonce: T };

test("a pending claim counts only the LP's nonces above its own", () => {
  assert.equal(claimRoom([]), Infinity);
  // Before the claim's nonces: they stay below, so they take no room from it.
  const older = [
    { id: "b", dir: "toCore" as const, stage: "done", fundedAt: T - 2, fundedTo: T - 1, refundNonce: T - DAY_MS },
    { id: "c", dir: "toElysium" as const, stage: "done", claimNonce: T - CLAIM_NONCES },
  ];
  assert.equal(claimRoom([claim, ...older]), LEADER_NONCES);
  const later = [
    { id: "d", dir: "toCore" as const, stage: "done", fundedAt: T + 5, fundedTo: T + 6, refundNonce: T - DAY_MS },
    { id: "e", dir: "toElysium" as const, stage: "settling", claimNonce: T + 9 },
  ];
  assert.equal(claimRoom([claim, ...older, ...later]), LEADER_NONCES - FUND_NONCES - CLAIM_NONCES);
  // A claim already sent (done) holds no room.
  assert.equal(claimRoom([{ ...claim, stage: "done" }, ...later.map((x) => ({ ...x, stage: "done" }))]), Infinity);
  // A claim never sent (failed, or its lock refunded) used none of its nonces.
  assert.equal(claimRoom([claim, { ...later[1]!, stage: "failed" }, { ...later[1]!, id: "f", stage: "refunded" }]), LEADER_NONCES);
});

test("refund nonces count against a claim while they are above it, with every attempt left", () => {
  const refund = { id: "b", dir: "toCore" as const, stage: "refunding", refundNonce: T + DAY_MS, futureNonces: 5, refundLeft: 2 * PER_ATTEMPT };
  assert.equal(claimRoom([claim, refund]), LEADER_NONCES - 5 - 2 * PER_ATTEMPT);
  // Its last probes end PROBE_SPAN_MS above the refund nonce; past them nothing is above the claim.
  assert.equal(claimRoom([claim, { ...refund, refundNonce: T - PROBE_SPAN_MS + 1, refundLeft: 0 }]), LEADER_NONCES - 5);
  assert.equal(claimRoom([claim, { ...refund, refundNonce: T - PROBE_SPAN_MS, refundLeft: 0 }]), LEADER_NONCES);
});

test("the tightest pending claim decides", () => {
  const swaps = [
    { id: "a", dir: "toElysium" as const, stage: "locked", claimNonce: T },
    { id: "b", dir: "toElysium" as const, stage: "escrowed", claimNonce: T + 10 },
    { id: "c", dir: "toCore" as const, stage: "claimed", fundedAt: T + 20, fundedTo: T + 21 },
  ];
  // a sees b's claim and c's funding above it; b sees only c's funding.
  assert.equal(claimRoom(swaps), LEADER_NONCES - CLAIM_NONCES - FUND_NONCES);
});

test("funding that started before a claim's nonces still counts until it is over", () => {
  const pending = { ...claim, stage: "escrowed" };
  const funding = { id: "b", dir: "toCore" as const, stage: "opening", fundedAt: T - 5 };
  assert.equal(claimRoom([pending, funding]), LEADER_NONCES - FUND_NONCES);
  assert.equal(claimRoom([pending, { ...funding, stage: "escrowed", fundedTo: T + 3 }]), LEADER_NONCES - FUND_NONCES);
  assert.equal(claimRoom([pending, { ...funding, stage: "escrowed", fundedTo: T - 1 }]), LEADER_NONCES);
});

test("four toCore swaps at their worst case still leave a pending claim its margin", () => {
  const swaps = [0, 1, 2, 3].map((i) => ({
    id: `c${i}`,
    dir: "toCore" as const,
    stage: "escrowed",
    fundedAt: T + i,
    refundNonce: T + DAY_MS + i * (PROBE_SPAN_MS + 1),
    refundLeft: REFUND_TRIES * PER_ATTEMPT,
  }));
  assert.equal(claimRoom([claim, ...swaps]), LEADER_NONCES - 4 * (FUND_NONCES + REFUND_TRIES * PER_ATTEMPT));
  assert.ok(claimRoom([claim, ...swaps]) >= 4);
});

test("a toCore refund nonce keeps clear of every other refund's probes", () => {
  assert.equal(clearRefundNonce(T, []), T);
  assert.equal(clearRefundNonce(T, [T - PROBE_SPAN_MS - 1, T + PROBE_SPAN_MS + 1]), T);
  assert.equal(clearRefundNonce(T, [T - 3]), T - 3 + PROBE_SPAN_MS + 1);
  // Moved past one, it may land near the next and moves again.
  const next = T - 3 + PROBE_SPAN_MS + 1 + 500;
  assert.equal(clearRefundNonce(T, [next, T - 3]), next + PROBE_SPAN_MS + 1);
  // Never far: takers check the refund time against the quote.
  assert.equal(clearRefundNonce(T, Array.from({ length: 8 }, (_, i) => T + i * (PROBE_SPAN_MS + 1))), null);
});
