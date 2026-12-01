// Picks the LP for a swap: the LPs listed in BiloaRegistry are asked for quotes, and the offers
// are ranked by price and by each LP's record in BiloaLock. A record counts only locks the LP
// signed, so nobody can give an LP failures it never agreed to. Claims can be inflated by an LP
// trading with itself, so they only break ties; a recent expiry cannot be undone.
import type { Address } from "viem";
import { endpointBase, safeFetchJson } from "./endpoint.js";
import { type LpRecord, listLps, netOfFee, readRecord } from "./lock.js";
import type { Direction, Quote } from "./swap.js";
import { NotTaken, type Send, type TakerBase, lpTransport, quoteFrom, takeToCore, takeToElysium } from "./taker.js";

export interface Offer {
  lp: Address;
  endpoint: string;
  send: Send;
  quote: Quote;
  record: LpRecord;
}

export interface Refusal {
  lp: Address;
  endpoint: string;
  why: string;
}

export interface PickOptions {
  registry: Address;
  /** An LP with an expired lock this recent goes after every LP without one (default 7 days). */
  recentSeconds?: bigint;
  /** Registry entries read (default 200). */
  maxListed?: bigint;
  /** Time for all quotes; an endpoint not asked or not answering by then is skipped (default 8 s). */
  windowMs?: number;
  /** Endpoints asked at once (default 16). */
  parallel?: number;
  /** Wraps the transport of the chosen LP, e.g. to log. */
  wrap?: (send: Send) => Send;
}

export type SwapOrder =
  | { dir: "toCore"; token: Address; usdc: string; maxAmount: bigint }
  | { dir: "toElysium"; token: Address; usdc: string; minNet: bigint };

const DAY = 86_400n;

const recent = (r: LpRecord, now: bigint, window: bigint) => r.lastExpiry > 0n && r.lastExpiry + window > now;

/** Record order: no recent expiry first, then more claims, then fewer expiries. */
function byRecord(a: LpRecord, b: LpRecord, now: bigint, window: bigint): number {
  const ra = recent(a, now, window);
  if (ra !== recent(b, now, window)) return ra ? 1 : -1;
  if (a.claimed !== b.claimed) return a.claimed > b.claimed ? -1 : 1;
  if (a.expired !== b.expired) return a.expired < b.expired ? -1 : 1;
  return 0;
}

/**
 * Best offer first: an LP with a recent expiry goes after the rest; then the better price (less
 * to pay toCore, more to receive toElysium); then the record; then the address.
 */
export function rankOffers(offers: Offer[], dir: Direction, now: bigint, recentSeconds = 7n * DAY): Offer[] {
  return [...offers].sort((a, b) => {
    const ra = recent(a.record, now, recentSeconds);
    if (ra !== recent(b.record, now, recentSeconds)) return ra ? 1 : -1;
    const pa = BigInt(a.quote.amount);
    const pb = BigInt(b.quote.amount);
    if (pa !== pb) return (dir === "toCore" ? pa < pb : pa > pb) ? -1 : 1;
    return byRecord(a.record, b.record, now, recentSeconds) || a.lp.toLowerCase().localeCompare(b.lp.toLowerCase());
  });
}

/**
 * Quotes from the listed LPs, checked and ranked. Each endpoint (host and path) is asked once,
 * best records first; its quote must be signed by the listed address it names, and other entries
 * listing the same endpoint are refused.
 */
export async function findOffers(
  cfg: TakerBase,
  order: SwapOrder,
  { registry, recentSeconds = 7n * DAY, maxListed = 200n, windowMs = 8_000, parallel = 16, wrap }: PickOptions,
): Promise<{ offers: Offer[]; refused: Refusal[] }> {
  const listed = await listLps(cfg.publicClient, registry, { max: maxListed, lock: cfg.lock });
  const scope = { chainId: await cfg.publicClient.getChainId(), lock: cfg.lock };
  const block = await cfg.publicClient.getBlock();
  const now = block.timestamp;
  const records: LpRecord[] = [];
  for (let i = 0; i < listed.length; i += 20) {
    records.push(...(await Promise.all(listed.slice(i, i + 20).map((e) => readRecord(cfg.publicClient, cfg.lock, e.lp, block.number)))));
  }
  const entries = listed.map((e, i) => ({ lp: e.lp, endpoint: endpointBase(e.endpoint), record: records[i]! }));
  entries.sort((a, b) => byRecord(a.record, b.record, now, recentSeconds));
  const byEndpoint = new Map<string, typeof entries>();
  for (const e of entries) byEndpoint.set(e.endpoint, [...(byEndpoint.get(e.endpoint) ?? []), e]);

  const offers: Offer[] = [];
  const refused: Refusal[] = [];
  const refuse = (list: typeof entries, why: string) => list.forEach((e) => refused.push({ lp: e.lp, endpoint: e.endpoint, why }));
  const end = Date.now() + windowMs;
  const queue = [...byEndpoint.entries()];
  const ask = async ([endpoint, list]: [string, typeof entries]) => {
    const left = end - Date.now();
    if (left < 1_000) return refuse(list, "not asked in time");
    try {
      // Signed by the LP the quote names, which must be one listed at this endpoint.
      const named = (a: Record<string, unknown>) => {
        const lp = (a.lp as { elysium?: unknown } | undefined)?.elysium;
        return typeof lp === "string" && list.some((e) => e.lp.toLowerCase() === lp.toLowerCase()) ? (lp as Address) : undefined;
      };
      const post = lpTransport(endpoint, { ...scope, lp: named }, (url, body) => safeFetchJson(url, body, { timeoutMs: left }));
      const quote = await quoteFrom(cfg, post, order.dir, order.token, order.usdc);
      // The record read is the listed address's, so the quote must pay that address.
      const owner = list.find((e) => e.lp.toLowerCase() === quote.lp.elysium.toLowerCase());
      refuse(list.filter((e) => e !== owner), "quote names another LP");
      if (!owner) return;
      const amount = BigInt(quote.amount);
      if (order.dir === "toCore" && amount > order.maxAmount) return refuse([owner], `asks ${amount}, more than ${order.maxAmount}`);
      if (order.dir === "toElysium" && netOfFee(amount) < order.minNet) return refuse([owner], `pays ${netOfFee(amount)}, less than ${order.minNet}`);
      const send = lpTransport(endpoint, { ...scope, lp: owner.lp });
      offers.push({ lp: owner.lp, endpoint, send: wrap ? wrap(send) : send, quote, record: owner.record });
    } catch (err) {
      refuse(list, String((err as Error).message ?? err).slice(0, 200));
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(parallel, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await ask(next);
    }),
  );
  return { offers: rankOffers(offers, order.dir, now, recentSeconds), refused };
}

/**
 * Swaps with the best LP in the registry that sets its funds aside for the swap. An LP that turns
 * the swap down before the taker pays anything (busy, short of funds) is passed over for the next
 * offer; once the taker has paid, the swap stays with that LP.
 */
export async function swapBest(
  cfg: TakerBase,
  order: SwapOrder,
  pick: PickOptions,
): Promise<{ result: string; lp: Address; amount: string; offers: number; refused: Refusal[] }> {
  const { offers, refused } = await findOffers(cfg, order, pick);
  return takeBest(cfg, order, offers, refused);
}

/** Takes the first of the ranked `offers` that does not turn the swap down before the taker pays. */
export async function takeBest(
  cfg: TakerBase,
  order: SwapOrder,
  offers: Offer[],
  refused: Refusal[] = [],
): Promise<{ result: string; lp: Address; amount: string; offers: number; refused: Refusal[] }> {
  for (const offer of offers) {
    cfg.log(`chose LP ${offer.lp} at ${offer.quote.amount} (claimed ${offer.record.claimed}, expired ${offer.record.expired}) of ${offers.length} offers`);
    const c = { ...cfg, send: offer.send };
    try {
      const result =
        order.dir === "toCore"
          ? await takeToCore(c, offer.quote, { token: order.token, maxAmount: order.maxAmount })
          : await takeToElysium(c, offer.quote, { token: order.token, minNet: order.minNet });
      return { result, lp: offer.lp, amount: offer.quote.amount, offers: offers.length, refused };
    } catch (e) {
      if (!(e instanceof NotTaken)) throw e;
      refused.push({ lp: offer.lp, endpoint: offer.endpoint, why: e.message.slice(0, 200) });
      cfg.log(`LP ${offer.lp} not taken: ${e.message.slice(0, 200)}`);
    }
  }
  throw new Error(`no LP offered an acceptable quote (${refused.map((r) => `${r.lp}: ${r.why}`).join("; ") || "none listed"})`);
}
