// Swap building blocks shared by the taker client and the LP agent: protocol messages, the
// HyperCore escrow, claims and time-locked refunds.
import { type Address, type Hex, type LocalAccount, formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Signature } from "./core.js";
import {
  type MultiSig,
  type Network,
  type SendAsset,
  convertToMultiSig,
  inOrder,
  info,
  multiSig,
  multiSigSigners,
  nonceBound,
  orderSignatures,
  serverOffsetMs,
  setStandardMode,
  signConvert,
  signNoop,
  signOuter,
  signSetAbstraction,
  signUsdClassTransfer,
  signUsdSend,
  spotUsdc,
  submit,
  usdClassTransfer,
  usdSend,
  withdrawable,
} from "./hypercore.js";

export const DAY_MS = 86_400_000;

export type Direction = "toCore" | "toElysium";

/** Timing of a swap. The refund opens refundAfterMs after the quote; the lock ends well before. */
export interface Timing {
  /** τ: a pre-signed escrow refund becomes valid this long after the quote. */
  refundAfterMs: number;
  /** τ_lock: BiloaLock deadline, counted from the lock. */
  lockSeconds: number;
  /** Time the claimer keeps after a lock's deadline before the refund opens. */
  claimWindowMs: number;
}

export const DEFAULT_TIMING: Timing = { refundAfterMs: 15 * 60_000, lockSeconds: 300, claimWindowMs: 5 * 60_000 };

/**
 * HyperCore's clock. now() never repeats a value, so nonces taken from it stay unique; now(span)
 * keeps the next span - 1 values for the caller too (the nonces of a claim's later tries).
 */
export class Clock {
  private last = 0;
  constructor(public offsetMs: number) {}
  static async of(network: Network): Promise<Clock> {
    return new Clock(await serverOffsetMs(network));
  }
  now(span = 1): number {
    const t = Math.max(Math.floor(Date.now() + this.offsetMs), this.last + 1);
    this.last = t + span - 1;
    return t;
  }
}

export type Log = (line: string) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs = 90_000, everyMs = 2_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const units = (amount: string) => parseUnits(amount, 8);

/**
 * USDC HyperCore takes out of the first send to a new account (Hyperliquid docs, "Activation gas
 * fee"). Testnet ledger, 28 Nov 2026: sends of 5 and 12 USDC to new accounts credited 4 and 11, and
 * a 1 USDC send was refused with "Usd transfer is smaller than fee."
 */
export const NEW_ACCOUNT_FEE = "1";
/** What an activation send leaves in the new account, so the activation shows as a balance. */
export const ACTIVATION_DUST = "0.01";

/** USDC an account holds on perp and spot together, in 8-decimal units. */
export async function heldUsdc(network: Network, user: Address): Promise<bigint> {
  return units(await withdrawable(network, user)) + units(await spotUsdc(network, user));
}

/**
 * Activates a toCore escrow before the LP funds it: the taker pays the new-account fee, so a
 * taker who walks away pays for it. Does nothing when the escrow already holds USDC.
 */
export async function activateEscrow(o: { network: Network; funder: LocalAccount; escrow: Address; clock: Clock; log: Log }) {
  if ((await heldUsdc(o.network, o.escrow)) > 0n) return;
  const amount = formatUnits(units(NEW_ACCOUNT_FEE) + units(ACTIVATION_DUST), 8);
  await inOrder(o.funder.address, async () => {
    const send = usdSend(o.network, o.escrow, amount, o.clock.now());
    await submit(o.network, send, send.time, await signUsdSend(o.funder, send));
  });
  await waitFor("escrow activation", async () => (await heldUsdc(o.network, o.escrow)) > 0n);
  o.log(`escrow ${o.escrow} activated with ${amount} USDC`);
}

/** True when the account keeps perp and spot apart (standard mode): its usdSend then pays from perp. */
export const isStandard = async (network: Network, user: Address) =>
  (await info(network, { type: "userAbstraction", user: user.toLowerCase() })) === "disabled";

/**
 * Puts an account in standard mode and moves its free spot USDC to perp, signed by its own key.
 * Escrows go through it; a taker calls it once on its own HyperCore account before swapping.
 */
export async function toStandardPerp(network: Network, key: Hex, clock: Clock) {
  const account = privateKeyToAccount(key);
  if (!(await isStandard(network, account.address))) {
    const mode = setStandardMode(network, account.address, clock.now());
    await submit(network, mode, mode.nonce, await signSetAbstraction(account, mode));
    await waitFor("standard mode", () => isStandard(network, account.address));
  }
  const spot = await spotUsdc(network, account.address);
  if (units(spot) > 0n) {
    const move = usdClassTransfer(network, spot, true, clock.now());
    await submit(network, move, move.nonce, await signUsdClassTransfer(account, move));
    await waitFor("spot to perp", async () => units(await spotUsdc(network, account.address)) === 0n);
  }
}

/**
 * Funds a fresh escrow account, puts it in standard mode with its USDC on perp and converts it to
 * the 2-of-2 of `users`. Each step checks the account first, so calling it again after a failure
 * continues from the step that failed.
 */
export async function openEscrow(o: {
  network: Network;
  funder: LocalAccount;
  escrowKey: Hex;
  users: [Address, Address];
  amount: string;
  clock: Clock;
  log: Log;
}): Promise<Address> {
  const escrow = privateKeyToAccount(o.escrowKey);
  const want = o.users.map((u) => u.toLowerCase()).sort();
  const signers = await multiSigSigners(o.network, escrow.address);
  if (signers) {
    if (signers.threshold !== 2 || signers.users.join() !== want.join()) throw new Error("escrow already belongs to other users");
    return escrow.address;
  }
  // A send to a new account may land on spot or perp; both count until it is in standard mode.
  const held = () => heldUsdc(o.network, escrow.address);
  for (let attempt = 0; attempt < 2; attempt++) {
    const have = await held();
    if (have >= units(o.amount)) break;
    // The first send creates the account and HyperCore keeps its fee out of the amount.
    const fee = have === 0n && attempt === 0 ? units(NEW_ACCOUNT_FEE) : 0n;
    const amount = formatUnits(units(o.amount) - have + fee, 8);
    await inOrder(o.funder.address, async () => {
      const send = usdSend(o.network, escrow.address, amount, o.clock.now());
      await submit(o.network, send, send.time, await signUsdSend(o.funder, send));
    });
    o.log(`escrow ${escrow.address} funded with ${amount} USDC`);
    await waitFor("escrow balance", async () => (await held()) > have);
  }
  await toStandardPerp(o.network, o.escrowKey, o.clock);
  if (units(await withdrawable(o.network, escrow.address)) < units(o.amount)) throw new Error("escrow perp balance short after funding");
  const convert = convertToMultiSig(o.network, o.users, 2, o.clock.now());
  await submit(o.network, convert, convert.nonce, await signConvert(escrow, convert));
  await waitFor("multisig conversion", async () => (await multiSigSigners(o.network, escrow.address)) !== null);
  const now = await multiSigSigners(o.network, escrow.address);
  if (!now || now.threshold !== 2 || now.users.join() !== want.join()) throw new Error("escrow converted to unexpected signers");
  o.log(`escrow ${escrow.address} is now 2-of-2`);
  return escrow.address;
}

/**
 * Sends everything in an escrow that was never converted back to `to`, signed by the escrow's
 * own key. Returns false when the escrow is already a multisig (its key no longer signs).
 */
export async function drainUnconverted(o: { network: Network; escrowKey: Hex; to: Address; clock: Clock; log: Log }): Promise<boolean> {
  const escrow = privateKeyToAccount(o.escrowKey);
  if (await multiSigSigners(o.network, escrow.address)) return false;
  const held = units(await withdrawable(o.network, escrow.address)) + units(await spotUsdc(o.network, escrow.address));
  if (held === 0n) return true; // never funded
  await toStandardPerp(o.network, o.escrowKey, o.clock);
  const left = await withdrawable(o.network, escrow.address);
  if (units(left) > 0n) {
    const amount = formatUnits(units(left), 8);
    await inOrder(escrow.address, async () => {
      const send = usdSend(o.network, o.to, amount, o.clock.now());
      await submit(o.network, send, send.time, await signUsdSend(escrow, send));
    });
    await waitFor("escrow drain", async () => units(await withdrawable(o.network, escrow.address)) === 0n);
    o.log(`unconverted escrow ${escrow.address} sent ${amount} USDC back`);
  }
  return true;
}

/**
 * Deadline for a lock of `seconds`, counted from the later of Elysium's head and HyperCore's
 * clock, and `endsMs`: the HyperCore time by which it can no longer be claimed. A head behind
 * HyperCore (an idle chain, or a chain whose clock lags) may keep the lock open that much longer,
 * so the lag is added; more than `maxAheadMs` ahead or `maxBehindMs` behind is refused.
 */
export function lockDeadline(
  headTimestamp: bigint,
  clock: Clock,
  seconds: number,
  limits: { maxAheadMs?: number; maxBehindMs?: number } = {},
): { deadline: bigint; endsMs: number } {
  const core = BigInt(Math.floor(clock.now() / 1000));
  const deadline = (headTimestamp > core ? headTimestamp : core) + BigInt(seconds);
  return { deadline, endsMs: lockEndsMs(headTimestamp, clock, deadline, limits) };
}

/**
 * When a lock with `deadline` ends on HyperCore's clock: later than the deadline by as much as
 * Elysium's head lags behind. Refuses clocks too far apart to trust.
 */
export function lockEndsMs(
  headTimestamp: bigint,
  clock: Clock,
  deadline: bigint,
  { maxAheadMs = 15_000, maxBehindMs = 60_000 }: { maxAheadMs?: number; maxBehindMs?: number } = {},
): number {
  const ahead = Number(headTimestamp) * 1000 - clock.now();
  if (ahead > maxAheadMs) throw new Error(`Elysium's clock runs ${ahead} ms ahead of HyperCore's`);
  if (-ahead > maxBehindMs) throw new Error(`Elysium's head is ${-ahead} ms behind HyperCore's clock`);
  return Number(deadline) * 1000 + Math.max(0, -ahead);
}

/**
 * HyperCore refuses a new multisig's actions for a few seconds after its conversion ("too recent":
 * refused at 3 s, accepted at 7, 10 and 16 s on mainnet, 30 Nov 2026), and then holds the refused
 * nonce back for minutes, re-signed or not (still at 10 s, taken again at 646 s), while other
 * nonces work. So a claim is first sent MULTISIG_SETTLE_MS after the escrow was seen converted, and
 * it is pre-signed for CLAIM_NONCES consecutive nonces: a refusal moves on to the next nonce after
 * CLAIM_RETRY_MS. The escrow holds exactly the claim's amount, so only one of them can take it.
 */
export const MULTISIG_SETTLE_MS = 30_000;
export const CLAIM_RETRY_MS = 20_000;
export const CLAIM_NONCES = 4;
export const claimNonces = (first: number) => Array.from({ length: CLAIM_NONCES }, (_, i) => first + i);

/** True for an error HyperCore itself answered (a refusal), as opposed to a lost connection. */
export const isRefusal = (e: unknown) => String(e).startsWith("Error: HyperCore refused");

/** A refusal that passes: a new multisig, or a nonce HyperCore holds back after such a refusal. */
export const isWait = (e: unknown) =>
  isRefusal(e) && (String(e).includes("Multisig conversion too recent") || String(e).includes("Invalid nonce: duplicate nonce"));

/** Submits an escrow transfer as `leader` with every needed inner signature. */
export async function submitTransfer(o: {
  network: Network;
  leader: LocalAccount;
  escrow: Address;
  users: Address[];
  action: SendAsset;
  signatures: Signature[];
}): Promise<void> {
  const ordered = await orderSignatures(o.action, o.escrow, o.leader.address, o.signatures, o.users);
  if (ordered.length !== 2) throw new Error("a transfer needs both escrow signatures");
  const a: MultiSig = multiSig(o.escrow, o.leader.address, o.action, ordered);
  await submit(o.network, a, o.action.nonce, await signOuter(o.leader, o.network, a, o.action.nonce));
}

/** HyperCore's upper nonce bound trails its clock + 1 day by about 120 s (measured on testnet). */
const BOUND_LAG_MS = 120_000;

/**
 * Submits a pre-signed refund once its future nonce is inside the exchange's window. A refused
 * future nonce is spent, so the window is first confirmed with noop probes from the leader; the
 * refund itself is sent once (and again only after a transport error). A refusal throws an error
 * starting with "HyperCore refused"; the caller then checks the escrow before anything else.
 */
export async function submitRefundWhenOpen(o: {
  network: Network;
  leader: LocalAccount;
  escrow: Address;
  users: Address[];
  action: SendAsset;
  signatures: Signature[];
  clock: Clock;
  log: Log;
  maxProbes?: number;
  /** Called for every future nonce used up (each probe and each refund submission). */
  spent?: () => void;
}): Promise<void> {
  const nonce = o.action.nonce;
  const ordered = await orderSignatures(o.action, o.escrow, o.leader.address, o.signatures, o.users);
  if (ordered.length !== 2) throw new Error("a refund needs both escrow signatures");
  const action = multiSig(o.escrow, o.leader.address, o.action, ordered);
  const outer = await signOuter(o.leader, o.network, action, nonce);
  await sleep(nonce - DAY_MS + BOUND_LAG_MS + 30_000 - o.clock.now());
  // Every probe nonce is new (a refused one is spent too), so a later call never repeats one.
  let probe = nonce + 1 + Math.floor(Math.random() * 1_000) * 10;
  let open = false;
  for (let k = 0; k < (o.maxProbes ?? 8) && !open; k++, probe++) {
    try {
      o.spent?.();
      await submit(o.network, { type: "noop" }, probe, await signNoop(o.leader, o.network, probe));
      open = true; // the bound reached probe > nonce
    } catch (e) {
      const bound = nonceBound(String(e), probe);
      if (bound === null) throw new Error(`refund window probe failed: ${String(e).slice(0, 200)}`);
      o.log(`refund ${nonce}: exchange bound is ${probe - bound} ms short of the probe`);
      await sleep(probe - bound + 2_000);
    }
  }
  if (!open) throw new Error("refund window did not open within the probes");
  for (let attempt = 0; ; attempt++) {
    try {
      o.spent?.();
      await submit(o.network, action, nonce, outer);
      o.log(`refund ${nonce} accepted`);
      return;
    } catch (e) {
      // A refusal is final; only a lost connection is worth another try with the same nonce.
      if (isRefusal(e) || attempt >= 2) throw e;
      await sleep(3_000);
    }
  }
}

// --- protocol messages ---

export interface QuoteRequest {
  dir: Direction;
  /** Elysium token: HYPE (zero address) or USDC. */
  token: Address;
  /** USDC on HyperCore: received by the taker (toCore) or paid by the taker (toElysium). */
  usdc: string;
  taker: { core: Address; key: Hex; elysium: Address };
}

export interface Quote {
  id: string;
  dir: Direction;
  token: Address;
  usdc: string;
  /** Elysium amount in base units: locked by the taker (toCore) or by the LP (toElysium). */
  amount: string;
  lp: { core: Address; key: Hex; elysium: Address };
  expiresAt: number;
  timing: Timing;
  /** Nonce of the escrow refund (quote time + 1 day + τ). */
  refundNonce: number;
  /** toCore only: escrow the LP will open, and the point the claim is encrypted under. */
  escrow?: Address;
  point?: Hex;
  /** toElysium only: when it locks, the LP sends HYPE for the claim's gas to a taker short of it. */
  gasDrop?: boolean;
}

/** Checks the shape of a JSON message field by field. */
export function field<T>(obj: unknown, key: string, test: (v: unknown) => boolean): T {
  if (!obj || typeof obj !== "object" || !(key in obj)) throw new Error(`missing ${key}`);
  const v = (obj as Record<string, unknown>)[key];
  if (!test(v)) throw new Error(`bad ${key}`);
  return v as T;
}

export const isHex = (len?: number) => (v: unknown) =>
  typeof v === "string" && /^0x[0-9a-f]*$/i.test(v) && (len === undefined || v.length === 2 + len * 2);
export const isAddr = isHex(20);
export const isAmount = (v: unknown) => typeof v === "string" && /^(0|[1-9]\d*)(\.\d{1,8})?$/.test(v);
export const isUint = (v: unknown) => typeof v === "string" && /^(0|[1-9]\d{0,77})$/.test(v);
export const isNonce = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
/** One pre-signature for each of a claim's nonces. */
export const isPresigs = (v: unknown) => Array.isArray(v) && v.length === CLAIM_NONCES && v.every(isHex(162));
export const isSig = (v: unknown) =>
  !!v && typeof v === "object" && isHex()((v as Signature).r) && isHex()((v as Signature).s) && [27, 28].includes((v as Signature).v);
