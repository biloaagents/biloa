// Ranking of LP offers and grouping of endpoints: pure functions, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address } from "viem";
import { type LpRecord, type Offer, type Quote, endpointBase, rankOffers } from "../src/index.js";

const NOW = 1_800_000_000n;
const DAY = 86_400n;

function offer(n: number, amount: bigint, record: Partial<LpRecord> = {}): Offer {
  const lp = `0x${n.toString(16).padStart(40, "0")}` as Address;
  return {
    lp,
    endpoint: `https://lp${n}.example.com/`,
    send: async () => ({}),
    quote: { amount: amount.toString() } as Quote,
    record: { claimed: 0n, expired: 0n, lastExpiry: 0n, ...record },
  };
}
const order = (offers: Offer[], dir: "toCore" | "toElysium") => rankOffers(offers, dir, NOW).map((o) => Number(BigInt(o.lp)));

test("the better price wins among LPs without a recent expiry", () => {
  const offers = [offer(1, 105n), offer(2, 100n), offer(3, 103n)];
  assert.deepEqual(order(offers, "toCore"), [2, 3, 1]); // pays less
  assert.deepEqual(order(offers, "toElysium"), [1, 3, 2]); // receives more
});

test("a recent expiry puts an LP after every LP without one, whatever its price", () => {
  const offers = [offer(1, 90n, { claimed: 500n, expired: 1n, lastExpiry: NOW - DAY }), offer(2, 100n), offer(3, 110n)];
  assert.deepEqual(order(offers, "toCore"), [2, 3, 1]);
  // Older than the window, the expiry no longer outranks the price.
  const old = [offer(1, 90n, { claimed: 500n, expired: 1n, lastExpiry: NOW - 8n * DAY }), offer(2, 100n)];
  assert.deepEqual(order(old, "toCore"), [1, 2]);
});

test("equal prices go to more claims, then fewer expiries, then the address", () => {
  const offers = [
    offer(5, 100n), // no history: never ahead of a proven LP at the same price
    offer(4, 100n, { claimed: 9n, expired: 2n, lastExpiry: NOW - 30n * DAY }),
    offer(3, 100n, { claimed: 9n }),
    offer(2, 100n, { claimed: 5n }),
    offer(1, 100n, { claimed: 5n }),
  ];
  assert.deepEqual(order(offers, "toCore"), [3, 4, 1, 2, 5]);
});

test("among LPs with recent expiries the price still decides", () => {
  const offers = [offer(1, 100n, { expired: 1n, lastExpiry: NOW - 60n }), offer(2, 95n, { expired: 3n, lastExpiry: NOW - DAY })];
  assert.deepEqual(order(offers, "toCore"), [2, 1]);
});

test("endpoints keep their path; slash, query, fragment and host dot make no other endpoint", () => {
  const same = ["https://lp.example.com/", "https://lp.example.com?b=1", "https://lp.example.com/#x", "https://LP.example.com.", "https://lp.example.com:443/"];
  assert.deepEqual([...new Set(same.map((u) => endpointBase(u)))], ["https://lp.example.com"]);
  assert.equal(endpointBase("https://relay.example.com/lp/0xAb/"), "https://relay.example.com/lp/0xAb");
  assert.notEqual(endpointBase("https://relay.example.com/lp/1"), endpointBase("https://relay.example.com/lp/2"));
  assert.equal(endpointBase("https://lp.example.com:8443/q"), "https://lp.example.com:8443/q");
  assert.throws(() => endpointBase("http://lp.example.com"), /https/);
});
