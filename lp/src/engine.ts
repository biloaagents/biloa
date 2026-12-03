// LP agent: quotes swaps and settles them. State is saved (and synced) after every change, the
// toCore secrets included: the LP signs each toCore lock's terms, so a secret lost in a restart
// would leave a signed lock it cannot claim, and that counts against its record.
// Before a taker pays anything (the toCore escrow's activation, or the toElysium escrow), the LP
// sets aside what the swap will take from it (/hold or /escrow) and checks its live balances
// cover every swap it has set funds aside for, gas on Elysium included.
import { createHash, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import {
  type Clock,
  DAY_MS,
  type Direction,
  HYPE,
  LOCK_ABI,
  LockState,
  type Log,
  MIN_CLAIM_WINDOW,
  ACTIVATION_DUST,
  CLAIM_GAS,
  type Network,
  type Quote,
  type QuoteRequest,
  type Signature,
  type Timing,
  addressOf,
  assertFreshNonce,
  claimGasCost,
  claimSafely,
  complete,
  compressKey,
  drainUnconverted,
  escrowReady,
  field,
  freshHead,
  headIsStale,
  approveAndLock,
  heldUsdc,
  info,
  innerDigest,
  isAddr,
  isAmount,
  isHex,
  isNonce,
  CLAIM_NONCES,
  CLAIM_RETRY_MS,
  MULTISIG_SETTLE_MS,
  claimNonces,
  isPresigs,
  isRefusal,
  isWait,
  isSig,
  isStandard,
  lockDeadline,
  lockId,
  multiSigSigners,
  netOfFee,
  newSecret,
  openEscrow,
  pastDeadline,
  pointOf,
  presign,
  readLock,
  revealedSecret,
  sendUsdc,
  signInner,
  signTerms,
  submitRefundWhenOpen,
  submitTransfer,
  verifyPresig,
  withdrawable,
} from "@biloa/sdk";
import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
  type WalletClient,
  erc20Abi,
  formatEther,
  formatUnits,
  parseEther,
  parseUnits,
  recoverAddress,
  serializeSignature,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export interface LpConfig {
  network: Network;
  /** HyperCore key: escrow signer and leader for claims and refunds. */
  coreKey: Hex;
  elysium: WalletClient<Transport, Chain, Account>;
  publicClient: PublicClient;
  lock: Address;
  usdc: Address;
  clock: Clock;
  timing: Timing;
  /** Spread over the HyperCore mid price, in basis points. */
  spreadBps: bigint;
  /** Smallest and largest swap in USDC. */
  minUsdc: string;
  maxUsdc: string;
  /** Open swaps at once. */
  maxOpen: number;
  /** Refuse HYPE on Elysium, so the LP holds only USDC there (HYPE pays its gas). */
  usdcOnly?: boolean;
  /**
   * Prices USDC swaps by the LP's stock: the share of its USDC it aims to keep on Elysium, in
   * percent. Without it both directions take spreadBps.
   */
  skewShare?: number;
  stateFile: string;
  log: Log;
}

/**
 * toCore: quoted, held (funds set aside), opening (funding the escrow), escrowed (pre-signature
 * given), claimed (paid on Elysium; the escrow is the taker's), refunding. toElysium: quoted,
 * escrowed (refund signed, funds set aside), locked (HYPE/USDC locked for the taker), settling
 * (taking the escrow).
 */
type Stage =
  | "quoted"
  | "held"
  | "opening"
  | "escrowed"
  | "claimed"
  | "locked"
  | "settling"
  | "refunding"
  | "done"
  | "refunded"
  | "failed"
  | "stuck";

interface Swap {
  id: string;
  dir: Direction;
  token: Address;
  usdc: string;
  amount: string;
  taker: QuoteRequest["taker"];
  refundNonce: number;
  createdAt: number;
  expiresAt: number;
  startBlock: string;
  stage: Stage;
  escrow?: Address;
  point?: Hex;
  /** toCore: held until the escrow is converted. */
  escrowKey?: Hex;
  /** toCore: the secret behind the point, dropped once claimed or no longer safe to reveal. */
  secret?: Hex;
  /** toElysium: when the LP signed the escrow's refund. */
  escrowedAt?: number;
  /** toCore: when the hold was granted. */
  heldAt?: number;
  /** The taker's payment was seen (the toCore escrow activated, the toElysium escrow funded). */
  paid?: boolean;
  /** Refunds of the LP's own lock tried. */
  refundTries?: number;
  /** Who set the swap's funds aside (/hold or /escrow): a hash of the caller's address. */
  client?: string;
  /** toCore: the taker's signature on the LP's refund. */
  refundSig?: Signature;
  /** toElysium: the taker's pre-signature on the LP's claim. */
  presig?: Hex;
  /** toElysium: the taker's pre-signatures for every nonce of the LP's claim (presig is the first). */
  presigs?: Hex[];
  /** toCore: the LP's pre-signature on the taker's claim, kept to answer a repeated /refund. */
  lpPresig?: Hex;
  /** toCore: the LP's pre-signatures for every nonce of the taker's claim (lpPresig is the first). */
  lpPresigs?: Hex[];
  /** toCore: the LP's signature on the lock's terms, so the lock counts toward its record. */
  lockSig?: Hex;
  /** Nonce of the claim, picked by its leader (the taker for toCore, the LP for toElysium). */
  claimNonce?: number;
  lockId?: Hex;
  deadline?: string;
  tries?: number;
  refundAt?: number;
  /** Future nonces this swap's refund used up (probes and submissions). */
  futureNonces?: number;
  /** toElysium: when the LP saw the escrow converted; its claim is sent MULTISIG_SETTLE_MS later. */
  readyAt?: number;
  /** toElysium: HyperCore asked to wait (too recent, or the nonce held back); no claim before this. */
  claimAt?: number;
  /** toElysium: which of the claim's nonces is sent next. */
  claimTry?: number;
  /** toCore: when the LP started funding the escrow (its clock), so later claims count its nonces. */
  fundedAt?: number;
  /** toCore: a clock time after the LP's last funding send; unset while funding may still send. */
  fundedTo?: number;
  /** toElysium: the taker held its claim's gas after the lock, or the LP sent it (or gave up). */
  gasSent?: boolean;
  /** toElysium: failed tries to send the claim's gas. */
  gasTries?: number;
  note?: string;
}

const OPEN: Stage[] = ["quoted", "held", "opening", "escrowed", "claimed", "locked", "settling", "refunding"];
/** Claims are never sent with less than this left before a lock's deadline. */
const MARGIN = 30n;
/** HyperCore keeps a leader's 100 highest nonces and refuses a new one below all of them. */
export const LEADER_NONCES = 100;
/** Current-time nonces of the LP a toCore swap may use: the escrow's funding sends. */
export const FUND_NONCES = 2;
const NONCE_MARGIN = 4;
const PROBES = 4;
/** Future nonces one refund attempt can use: every probe plus three submissions. */
export const PER_ATTEMPT = PROBES + 3;
/** Refund attempts of a toCore swap before it is left to the operator. */
export const REFUND_TRIES = 3;
/**
 * Every LP refund uses future nonces (probes and the refund); once all 100 of the leader's highest
 * are future ones, normal nonces are refused. New toCore swaps stop before that, each one that may
 * still refund counted at its worst case (REFUND_TRIES attempts): four fit.
 */
const FUTURE_NONCE_BUDGET = REFUND_TRIES * PER_ATTEMPT * 4;
/** submitRefundWhenOpen probes from refundNonce + 1 up to 9,990 + PROBES above it. */
export const PROBE_SPAN_MS = 10_000 + PROBES;
/** How far a toCore refund nonce may move to stay clear of other refunds' probes; takers allow 120 s. */
const MAX_NONCE_SHIFT_MS = 60_000;
/** How long a quote can be taken (a toCore quote held). */
const QUOTE_LIFE_MS = 60_000;
/**
 * Funds set aside cost the caller nothing until the taker pays (activates the toCore escrow, or
 * funds the toElysium one), so unpaid they stay aside only this long. Activating or funding an
 * escrow took 4 to 5 seconds on testnet (29 Nov 2026). Once the LP sees the payment, the funds
 * stay aside until the swap's deadline (fundBy, presigBy). A /refund or /presig that comes after
 * its funds lapsed is still taken when the LP can set them aside again then.
 */
const PAY_WINDOW_MS = 30_000;
/** One address may have funds set aside for this many swaps at once. */
const HOLDS_PER_CLIENT = 4;
/** A pre-signature not sent this long after /escrow is no longer taken; the taker's refund still holds. */
const WAITING_MS = 5 * 60_000;
/** A toCore escrow is funded only with this much time left before its lock must be sent. */
const FUND_MARGIN_MS = 2 * 60_000;
/**
 * A lock is sent only with this much time to spare beyond the claim window: more than the taker's
 * own check may differ by (its RPC head may lag 15 s).
 */
const LOCK_MARGIN_MS = 30_000;
/** Holds left to lapse unpaid this many times in STRIKE_MS keep an address from holding more. */
const STRIKES = 3;
const STRIKE_MS = 10 * 60_000;
/** Untaken quotes held at once; they hold no funds and do not count toward maxOpen. */
const MAX_QUOTED = 64;
/** Refunded toCore swaps one taker may cause per day. */
const WALKAWAYS_PER_TAKER = 3;
/**
 * Gas each Elysium transaction of the LP may use: about 1.5 times the most seen on Elysium
 * testnet (29 Nov 2026: lock 195,527, claim 95,811, approve 56,368, refund 47,944, a transaction
 * of nothing 21,012). The testnet run checks the LP's locks, claims and approvals against these.
 */
export const GAS = { lock: 300_000n, claim: 150_000n, approve: 90_000n, refund: 75_000n, poke: 35_000n };
/**
 * toElysium: HYPE sent to a taker short of its claim's gas, counted in gas units: the taker is
 * topped up to twice CLAIM_GAS at the fee cap (fees may rise before it claims), plus the send.
 */
export const GAS_DROP = 2n * CLAIM_GAS + GAS.poke;
/** The most HYPE sent to one taker for its claim; above it (fees far up) quotes stop offering gas. */
export const MAX_GAS_DROP = parseEther("0.003");

/** What a swap may still take from the LP: USDC on HyperCore (8 decimals), HYPE and USDC on Elysium, gas. */
export interface Need {
  core: bigint;
  hype: bigint;
  usdc: bigint;
  gas: bigint;
}
const NONE: Need = { core: 0n, hype: 0n, usdc: 0n, gas: 0n };

/**
 * Why balances `have` cannot cover `sum` with gas at `feeCap` wei, or null. Only the balances
 * `uses` draws on are judged (gas is HYPE), so a swap is never turned away over another balance.
 */
export function lacking(sum: Need, have: { core: bigint; hype: bigint; usdc: bigint }, feeCap: bigint, uses: Need = sum): string | null {
  const gas = sum.gas * feeCap;
  if (uses.core > 0n && have.core < sum.core) return "LP lacks USDC on HyperCore";
  if (uses.gas > 0n || uses.hype > 0n) {
    if (have.hype < gas) return "LP lacks HYPE for gas on Elysium";
    if (have.hype < gas + sum.hype) return "LP lacks HYPE on Elysium";
  }
  if (uses.usdc > 0n && have.usdc < sum.usdc) return "LP lacks USDC on Elysium";
  return null;
}

/**
 * Spreads of the two directions for an LP holding `core` USDC free on HyperCore and `ely` on
 * Elysium (6 decimals each), aiming at `share` percent on Elysium. The direction that drains the
 * short side costs more and the one that refills it less, by up to `spread` in proportion to the
 * shortfall: never below zero, never above twice the spread.
 */
export function skewedSpreads(spread: bigint, core: bigint, ely: bigint, share: number): { toCore: bigint; toElysium: bigint } {
  const total = core + ely;
  const wantEly = (total * BigInt(Math.round(share * 100))) / 10_000n;
  const wantCore = total - wantEly;
  if (wantEly > 0n && ely < wantEly) {
    const d = (spread * (wantEly - ely)) / wantEly;
    return { toCore: spread - d, toElysium: spread + d };
  }
  if (wantCore > 0n && core < wantCore) {
    const d = (spread * (wantCore - core)) / wantCore;
    return { toCore: spread + d, toElysium: spread - d };
  }
  return { toCore: spread, toElysium: spread };
}

/** Why a quote for `token` is refused (lower-case address), or null when the LP swaps it. */
export function tokenRefusal(token: Address, usdc: Address, usdcOnly: boolean): string | null {
  if (token === HYPE) return usdcOnly ? "this LP swaps USDC only" : null;
  return token === usdc.toLowerCase() ? null : "unsupported token";
}

/** All a swap takes from the LP once it is taken: toCore its escrow's USDC and the claim; toElysium the lock and its refund. */
export function setAside(dir: Direction, token: Address, usdc: string, amount: bigint): Need {
  // Each path may send two transactions of nothing for a fresh block on an idle chain.
  if (dir === "toCore") return { ...NONE, core: parseUnits(usdc, 8), gas: GAS.claim + 2n * GAS.poke };
  const hype = token === HYPE;
  return { ...NONE, hype: hype ? amount : 0n, usdc: hype ? 0n : amount, gas: (hype ? 0n : GAS.approve) + GAS.lock + GAS.refund + 2n * GAS.poke + GAS_DROP };
}

/** What claimRoom reads of a swap; refundLeft is the future nonces its refund may still use. */
export interface NonceUse {
  id: string;
  dir: Direction;
  stage: string;
  claimNonce?: number;
  fundedAt?: number;
  fundedTo?: number;
  refundNonce?: number;
  futureNonces?: number;
  refundLeft?: number;
  /** Current-time nonces this funding may use, when not FUND_NONCES (the LP moving its own funds). */
  coreNonces?: number;
}

/**
 * A toElysium claim's nonces are kept from /escrow until the claim is sent, minutes later. Every
 * nonce the LP uses above them (escrow funding, later claims, refund nonces, which are a day
 * ahead) pushes them toward the bottom of the leader's 100 highest, below which HyperCore refuses
 * them. Returns the fewest nonces any pending claim can still take above it (Infinity with none).
 */
export function claimRoom(swaps: NonceUse[]): number {
  let room = Infinity;
  for (const s of swaps) {
    if (s.dir !== "toElysium" || !s.claimNonce || !["escrowed", "locked", "settling"].includes(s.stage)) continue;
    let later = 0;
    for (const x of swaps) {
      if (x.id === s.id) continue;
      if (x.dir === "toCore") {
        // Funding still under way may send after the claim's nonces were kept.
        if (x.fundedAt !== undefined && (x.fundedTo ?? Infinity) > s.claimNonce) later += x.coreNonces ?? FUND_NONCES;
        if ((x.refundNonce ?? 0) + PROBE_SPAN_MS > s.claimNonce) later += (x.futureNonces ?? 0) + (x.refundLeft ?? 0);
      }
      // A claim that was never sent (failed, or its lock refunded) used none of its nonces.
      if (x.dir === "toElysium" && (x.claimNonce ?? 0) > s.claimNonce && !["failed", "refunded"].includes(x.stage)) later += CLAIM_NONCES;
    }
    room = Math.min(room, LEADER_NONCES - later);
  }
  return room;
}

/**
 * A toCore refund nonce more than PROBE_SPAN_MS from every one `taken`, so a refund's probes never
 * use another's refund nonce; the earliest at or after `want`, or null when it would move too far.
 */
export function clearRefundNonce(want: number, taken: number[]): number | null {
  let n = want;
  for (let moved = true; moved; ) {
    moved = false;
    for (const r of taken) {
      if (Math.abs(n - r) <= PROBE_SPAN_MS) {
        n = r + PROBE_SPAN_MS + 1;
        moved = true;
      }
    }
  }
  return n - want > MAX_NONCE_SHIFT_MS ? null : n;
}

export class LpEngine {
  private swaps = new Map<string, Swap>();
  private busy = new Set<string>();
  private chainId = 0;
  /** Swaps being taken right now (quote taken, or pre-signature being locked), each counted once. */
  private taking = new Set<string>();
  /** /hold and /escrow calls in progress and the client each came from: their funds count as set aside. */
  private asking = new Map<string, string>();
  /** Times each address let a reservation lapse unpaid, and the swaps already counted. */
  private strikes = new Map<string, number[]>();
  private struck = new Set<string>();
  private caps: { hype: bigint; usdc: bigint } = { hype: 0n, usdc: 0n };
  private sending: Promise<unknown> = Promise.resolve();
  /** toElysium swaps whose taker is being sent its claim gas now. */
  private sendingGas = new Set<string>();
  /** The last HYPE a claim needed, kept 10 s: quotes do not each ask the RPC for fees. */
  private claimCostSeen?: { at: number; cost: bigint };
  /** HyperCore nonces of the LP's own fund moves, counted like a toCore funding; kept two hours. */
  private ownMoves: NonceUse[] = [];
  /** USDC the LP's own fund moves set aside while they send it, counted like a swap's. */
  private ownHold = { core: 0n, usdc: 0n };
  /** The LP's stock, kept 5 s so quotes do not each read it. */
  private stockSeen?: { at: number; core: bigint; usdc: bigint };
  /** USDC of the LP's own moves on its way to each side (6 decimals), as its rebalancer counts it. */
  private transitSeen = { toCore: 0n, toElysium: 0n };
  private halted = false;
  readonly core;

  constructor(private cfg: LpConfig) {
    this.core = privateKeyToAccount(cfg.coreKey);
    if (existsSync(cfg.stateFile)) {
      for (const s of JSON.parse(readFileSync(cfg.stateFile, "utf8")) as Swap[]) this.swaps.set(s.id, s);
    }
  }

  async init(): Promise<void> {
    const read = (functionName: "maxHype" | "maxUsdc") =>
      this.cfg.publicClient.readContract({ address: this.cfg.lock, abi: LOCK_ABI, functionName });
    this.caps = { hype: await read("maxHype"), usdc: await read("maxUsdc") };
    const usdc = await this.cfg.publicClient.readContract({ address: this.cfg.lock, abi: LOCK_ABI, functionName: "usdc" });
    if (usdc.toLowerCase() !== this.cfg.usdc.toLowerCase()) throw new Error("lock's USDC differs from the configured one");
    if (this.cfg.elysium.account.type !== "local") throw new Error("the Elysium account must be a local key (it signs lock terms)");
    const t = this.cfg.timing;
    if (t.refundAfterMs - t.lockSeconds * 1000 - t.claimWindowMs - LOCK_MARGIN_MS - FUND_MARGIN_MS < QUOTE_LIFE_MS + PAY_WINDOW_MS + 60_000) {
      throw new Error("the timing leaves no time to fund a held swap's escrow");
    }
    // In standard mode a usdSend pays from perp, so perp's withdrawable is what the LP can fund escrows with.
    if (!(await isStandard(this.cfg.network, this.core.address))) throw new Error("the LP's HyperCore account must be in standard mode, its USDC on perp");
    this.chainId = await this.cfg.publicClient.getChainId();
  }

  private save() {
    const tmp = `${this.cfg.stateFile}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    writeSync(fd, JSON.stringify([...this.swaps.values()], null, 1));
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.cfg.stateFile);
    const dir = openSync(dirname(this.cfg.stateFile), "r");
    fsyncSync(dir);
    closeSync(dir);
  }

  private set(s: Swap, change: Partial<Swap>) {
    Object.assign(s, change);
    this.save();
  }

  /** Sends an Elysium transaction of the LP's own (such as its listing) in turn with the swaps' ones. */
  transact(fn: () => Promise<Hex | null>): Promise<Hex | null> {
    return this.serial(fn);
  }

  /** Starts no more swap steps; resolves once the running steps and queued transactions have ended (receipt waits can take minutes). */
  async halt(): Promise<void> {
    this.halted = true;
    while (this.busy.size) await new Promise((r) => setTimeout(r, 200));
    await this.sending;
  }

  /** Sends Elysium transactions one at a time and waits for each, so no two take the same nonce. */
  private serial(fn: () => Promise<Hex | null>): Promise<Hex | null> {
    const send = async () => {
      const hash = await fn();
      if (!hash) return null; // nothing to send after all
      const r = await this.cfg.publicClient.waitForTransactionReceipt({ hash });
      if (r.status !== "success") throw new Error(`transaction ${hash} reverted`);
      return hash;
    };
    const run = this.sending.then(send, send);
    this.sending = run.catch(() => undefined);
    return run;
  }

  /** Runs one swap's steps one at a time. */
  private async exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(id)) throw new Error("swap is busy");
    this.busy.add(id);
    try {
      return await fn();
    } finally {
      this.busy.delete(id);
    }
  }

  private swap(body: unknown, stage: Stage | Stage[], dir: Direction): Swap {
    const id = field<string>(body, "id", (v) => typeof v === "string" && /^[0-9a-f]{32}$/.test(v));
    const s = this.swaps.get(id);
    if (!s || s.dir !== dir) throw new Error("unknown swap");
    if (!(Array.isArray(stage) ? stage : [stage]).includes(s.stage)) throw new Error(`swap is ${s.stage}`);
    return s;
  }

  /** `client` identifies the caller (its address, hashed before it is stored). */
  async handle(path: string, body: unknown, client = "local"): Promise<unknown> {
    // An IPv6 client comes as its /64; a host commonly holds a whole /48.
    const group = client.endsWith("::/64") ? `${client.split(":").slice(0, 3).join(":")}::/48` : client;
    const hashed = () => createHash("sha256").update(group).digest("hex").slice(0, 16);
    switch (path) {
      case "/quote":
        return this.quote(body);
      case "/hold":
        return this.onHold(body, hashed());
      case "/refund":
        return this.onRefund(body);
      case "/locked":
        return this.onLocked(body);
      case "/escrow":
        return this.onEscrow(body, hashed());
      case "/presig":
        return this.onPresig(body);
      default:
        throw new Error("unknown path");
    }
  }

  private async head() {
    return this.cfg.publicClient.getBlock();
  }

  /** The latest block, made fresh with a transaction of nothing when the chain is idle. */
  private freshHead() {
    const me = this.cfg.elysium.account.address;
    const client = this.cfg.publicClient;
    // Checked again in the queue, so swaps that all saw an old head send one transaction, not one each.
    return freshHead(client, () => this.serial(async () => ((await headIsStale(client)) ? this.cfg.elysium.sendTransaction({ to: me, value: 0n }) : null)));
  }

  /** True while a swap's funds are set aside: being asked for, being taken, or held and not lapsed. */
  private holding(s: Swap, now: number): boolean {
    if (this.taking.has(s.id) || this.asking.has(s.id)) return true;
    if (s.stage === "held") return now <= (s.paid ? this.lastFunding(s) : (s.heldAt ?? s.createdAt) + PAY_WINDOW_MS);
    if (s.dir !== "toElysium" || s.stage !== "escrowed") return false;
    return now <= (s.paid ? this.presigBy(s) : (s.escrowedAt ?? s.createdAt) + PAY_WINDOW_MS);
  }

  /** Swaps holding a room: those with funds set aside, being taken, or holding the LP's funds. */
  private rooms(except?: string): number {
    const now = this.cfg.clock.now();
    let n = 0;
    for (const s of this.swaps.values()) {
      if (s.id === except) continue;
      const waiting = s.stage === "quoted" || s.stage === "held" || (s.dir === "toElysium" && s.stage === "escrowed");
      if (waiting ? this.holding(s, now) : OPEN.includes(s.stage)) n++;
    }
    return n;
  }

  /** Swaps one client has funds set aside for. */
  private holdsOf(client: string): number {
    const now = this.cfg.clock.now();
    return [...this.swaps.values()].filter((s) => (this.asking.get(s.id) ?? s.client) === client && this.holding(s, now)).length;
  }

  /** What a swap may still take from the LP. Funds already sent or locked have left its balances. */
  private need(s: Swap, now: number): Need {
    const all = setAside(s.dir, s.token, s.usdc, BigInt(s.amount));
    if (s.dir === "toCore") {
      // Set aside from the hold until the escrow is funded (counted twice while funding, never less).
      if (s.stage === "opening" || ((s.stage === "quoted" || s.stage === "held") && this.holding(s, now))) return all;
      return s.stage === "escrowed" && s.secret ? { ...NONE, gas: all.gas } : NONE;
    }
    // A lock being sent still counts until its receipt, after its tokens left the LP's balance.
    if ((s.stage === "quoted" || s.stage === "escrowed" || s.stage === "locked") && this.holding(s, now)) return all;
    return s.stage === "locked" ? { ...NONE, gas: GAS.refund + GAS.poke + (s.gasSent ? 0n : GAS_DROP) } : NONE;
  }

  /** The LP's live balances: perp USDC on HyperCore (8 decimals), HYPE and USDC on Elysium, and the fee cap. */
  private async balances(uses: Need) {
    const me = this.cfg.elysium.account.address;
    const [core, hype, usdc, fees] = await Promise.all([
      uses.core > 0n ? withdrawable(this.cfg.network, this.core.address).then((v) => parseUnits(v, 8)) : 0n,
      this.cfg.publicClient.getBalance({ address: me }),
      uses.usdc > 0n ? this.cfg.publicClient.readContract({ address: this.cfg.usdc, abi: erc20Abi, functionName: "balanceOf", args: [me] }) : 0n,
      this.cfg.publicClient.estimateFeesPerGas(),
    ]);
    return { have: { core, hype, usdc }, feeCap: fees.maxFeePerGas };
  }

  /**
   * Before a taker pays: why the LP's balances cannot cover every swap it set funds aside for, plus
   * `extra` (a swap not yet in the book); null when they can. Only the balances `uses` draws on are judged.
   */
  private async shortfall(uses: Need, extra: Need = NONE): Promise<string | null> {
    const now = this.cfg.clock.now();
    const sum = { ...extra, core: extra.core + this.ownHold.core, usdc: extra.usdc + this.ownHold.usdc };
    for (const s of this.swaps.values()) {
      const n = this.need(s, now);
      sum.core += n.core;
      sum.hype += n.hype;
      sum.usdc += n.usdc;
      sum.gas += n.gas;
    }
    const { have, feeCap } = await this.balances(uses);
    return lacking(sum, have, feeCap, uses);
  }

  private ownNeed(s: Swap): Need {
    return setAside(s.dir, s.token, s.usdc, BigInt(s.amount));
  }

  /**
   * Near the end of an unpaid reservation (`payBy`), looks once a tick for the taker's payment:
   * the escrow holding at least `paid` (the activation, or the whole toElysium amount). Seen in
   * time, the funds stay set aside; a reservation that lapses unpaid is a strike for its address.
   */
  private async lookForPayment(s: Swap, now: number, paid: bigint, payBy: number) {
    if (now > payBy) {
      if (!this.struck.has(s.id) && !this.taking.has(s.id) && s.client) {
        // Old strikes and swaps no longer kept are dropped on the way.
        for (const id of this.struck) if (!this.swaps.has(id)) this.struck.delete(id);
        for (const [c, times] of this.strikes) if (!times.some((t) => t > now - STRIKE_MS)) this.strikes.delete(c);
        this.struck.add(s.id);
        this.strikes.set(s.client, [...(this.strikes.get(s.client) ?? []).filter((t) => t > now - STRIKE_MS), now]);
      }
      return;
    }
    if (now < payBy - 6_000) return;
    const seen = (await heldUsdc(this.cfg.network, s.escrow!)) >= paid;
    // Only a payment seen before the reservation lapsed keeps it; a later one is admitted again on arrival.
    if (seen && this.cfg.clock.now() <= payBy) this.set(s, { paid: true });
  }

  /** True while an address has let too many holds lapse unpaid. */
  private struckOut(client: string, now: number): boolean {
    return (this.strikes.get(client) ?? []).filter((t) => t > now - STRIKE_MS).length >= STRIKES;
  }

  /** The latest a toCore escrow is funded: its lock must still fit before the LP's refund opens. */
  private lastFunding(s: Swap): number {
    const t = this.cfg.timing;
    return s.refundNonce - DAY_MS - t.lockSeconds * 1000 - t.claimWindowMs - LOCK_MARGIN_MS - FUND_MARGIN_MS;
  }

  /** The latest a toElysium pre-signature is taken: the lock and the LP's claim must fit before the taker's refund opens. */
  private presigBy(s: Swap): number {
    const t = this.cfg.timing;
    const fits = s.refundNonce - DAY_MS - t.lockSeconds * 1000 - t.claimWindowMs - LOCK_MARGIN_MS;
    return Math.min((s.escrowedAt ?? s.createdAt) + WAITING_MS, fits);
  }

  /**
   * After the taker paid: the swap's funds were set aside then, and every other swap takes only
   * what it set aside, so only the swap's own funds are checked. This fails only when a balance
   * changed from outside the LP (a withdrawal).
   */
  private async ownShortfall(s: Swap): Promise<string | null> {
    const own = this.ownNeed(s);
    const { have, feeCap } = await this.balances(own);
    return lacking(own, have, feeCap);
  }

  /** Future nonces a toCore swap's refund may still use: every attempt left, each at its worst case. */
  private refundLeft(s: Swap, now: number): number {
    if (s.dir !== "toCore") return 0;
    if (s.stage === "held" || s.stage === "quoted") return this.holding(s, now) ? REFUND_TRIES * PER_ATTEMPT : 0;
    if (s.stage === "opening" || s.stage === "escrowed") return REFUND_TRIES * PER_ATTEMPT;
    // The attempt under way counts whole, as do the ones after it.
    if (s.stage === "refunding") return Math.min(REFUND_TRIES, Math.max(0, REFUND_TRIES - (s.tries ?? 0)) + 1) * PER_ATTEMPT;
    return 0;
  }

  /** Refund nonces of the other toCore swaps that may refund, or did: their probes must miss a new one. */
  private refundable(now: number, self: string): number[] {
    const may = (x: Swap) => (x.stage === "held" ? this.holding(x, now) : ["opening", "escrowed", "refunding", "refunded", "stuck"].includes(x.stage));
    return [...this.swaps.values()].filter((x) => x.id !== self && x.dir === "toCore" && may(x)).map((x) => x.refundNonce);
  }

  /** The LP's nonce uses of every swap but `self`, and of its own fund moves. */
  private nonceUses(now: number, self?: string): NonceUse[] {
    this.ownMoves = this.ownMoves.filter((m) => m.fundedTo === undefined || m.fundedTo > now - 2 * 60 * 60_000);
    return [...this.swaps.values(), ...this.ownMoves].filter((s) => s.id !== self).map((s) => ("taker" in s ? { ...s, refundLeft: this.refundLeft(s, now) } : s));
  }

  /**
   * Runs one move of the LP's own funds that sends up to `nonces` HyperCore actions, counted against
   * pending claims like a toCore funding. Null when it would leave a pending claim too little room.
   */
  async ownMove<T>(nonces: number, fn: (clock: Clock) => Promise<T>): Promise<T | null> {
    const now = this.cfg.clock.now();
    const m: NonceUse = { id: `own-${now}`, dir: "toCore", stage: "opening", fundedAt: now, coreNonces: nonces, futureNonces: 0, refundLeft: 0 };
    if (claimRoom([...this.nonceUses(now), m]) < NONCE_MARGIN) return null;
    this.ownMoves.push(m);
    try {
      return await fn(this.cfg.clock);
    } finally {
      m.fundedTo = this.cfg.clock.now();
    }
  }

  /** True once the LP was told to stop. */
  stopped(): boolean {
    return this.halted;
  }

  /**
   * The LP's balances less what its swaps and its own moves set aside: USDC on HyperCore perp (8
   * decimals), USDC and HYPE on Elysium (HYPE net of the gas the swaps keep), and the fee cap used.
   * `free` counts every set-aside and may go negative; `stock` counts only swaps a taker has paid
   * into, so a reservation that costs nothing cannot steer prices or the LP's moves.
   */
  async free(): Promise<{ core: bigint; usdc: bigint; hype: bigint; feeCap: bigint; stock: { core: bigint; usdc: bigint } }> {
    const now = this.cfg.clock.now();
    const sum = { ...NONE, core: this.ownHold.core, usdc: this.ownHold.usdc };
    const paid = { core: this.ownHold.core, usdc: this.ownHold.usdc };
    for (const s of this.swaps.values()) {
      const n = this.need(s, now);
      sum.core += n.core;
      sum.hype += n.hype;
      sum.usdc += n.usdc;
      sum.gas += n.gas;
      if (s.paid || !["quoted", "held", "escrowed"].includes(s.stage)) {
        paid.core += n.core;
        paid.usdc += n.usdc;
      }
    }
    const { have, feeCap } = await this.balances({ core: 1n, hype: 1n, usdc: 1n, gas: 1n });
    return {
      core: have.core - sum.core,
      usdc: have.usdc - sum.usdc,
      hype: have.hype - sum.hype - sum.gas * feeCap,
      feeCap,
      stock: { core: have.core - paid.core, usdc: have.usdc - paid.usdc },
    };
  }

  /**
   * Sets `amount` aside for a move of the LP's own funds (core in 8 decimals, usdc in 6) while it
   * is sent, then checks nothing else needs it. Returns the release, or null (nothing set aside)
   * when the LP no longer holds it free.
   */
  async setAsideOwn(amount: { core?: bigint; usdc?: bigint }): Promise<(() => void) | null> {
    const core = amount.core ?? 0n;
    const usdc = amount.usdc ?? 0n;
    // Set before the balances are read: a swap asking meanwhile counts it, and this check counts that swap.
    this.ownHold.core += core;
    this.ownHold.usdc += usdc;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.ownHold.core -= core;
      this.ownHold.usdc -= usdc;
    };
    try {
      const f = await this.free();
      // Only the sides this sets aside are judged.
      if ((core > 0n && f.core < 0n) || (usdc > 0n && f.usdc < 0n)) {
        release();
        return null;
      }
    } catch (e) {
      release();
      throw e;
    }
    return release;
  }

  /** Set by the rebalancer: its moves on their way, which the skew counts on the side they go to. */
  setTransit(t: { toCore: bigint; toElysium: bigint }) {
    this.transitSeen = t;
  }

  /** Spreads of the two directions now: skewed by the LP's stock (its moves on their way included) when configured. */
  async spreads(): Promise<{ toCore: bigint; toElysium: bigint }> {
    const spread = this.cfg.spreadBps;
    const share = this.cfg.skewShare;
    if (share === undefined) return { toCore: spread, toElysium: spread };
    if (!this.stockSeen || Date.now() - this.stockSeen.at > 5_000) {
      // Stock that cannot be read prices at the plain spread; a short LP still refuses below.
      const f = await this.free().catch(() => null);
      if (!f) return { toCore: spread, toElysium: spread };
      const pos = (v: bigint) => (v > 0n ? v : 0n);
      this.stockSeen = { at: Date.now(), core: pos(f.stock.core) / 100n, usdc: pos(f.stock.usdc) };
    }
    return skewedSpreads(spread, this.stockSeen.core + this.transitSeen.toCore, this.stockSeen.usdc + this.transitSeen.toElysium, share);
  }

  /** Why a new toCore swap from `taker` is refused, or null. `self` is the swap asking, when it already exists. */
  private toCoreRefusal(taker: Address, now: number, self?: string): string | null {
    const uses = this.nonceUses(now, self).filter((s) => s.dir === "toCore");
    // Future nonces stay above the current time until it passes them.
    const future = uses.reduce((n, s) => n + (now <= s.refundNonce! + PROBE_SPAN_MS ? (s.futureNonces ?? 0) : 0) + s.refundLeft!, 0);
    if (future + REFUND_TRIES * PER_ATTEMPT > FUTURE_NONCE_BUDGET) return "LP is not quoting toCore swaps for now";
    const mine = [...this.swaps.values()].filter(
      (s) => s.id !== self && s.dir === "toCore" && (s.refundAt ?? 0) > now - DAY_MS && s.taker.core.toLowerCase() === taker.toLowerCase(),
    ).length;
    if (mine >= WALKAWAYS_PER_TAKER) return "too many unfinished swaps from this taker";
    return this.nonceRefusal("toCore", now, self);
  }

  /**
   * Why a swap that would use more of the LP's nonces must wait: with it counted at its worst case,
   * every pending claim, a new one too, must keep NONCE_MARGIN of room.
   */
  private nonceRefusal(dir: Direction, now: number, self?: string): string | null {
    const added: NonceUse =
      dir === "toCore"
        ? { id: "", dir, stage: "opening", fundedAt: now, refundNonce: now + DAY_MS, refundLeft: REFUND_TRIES * PER_ATTEMPT }
        : { id: "", dir, stage: "escrowed", claimNonce: now };
    return claimRoom([...this.nonceUses(now, self), added]) < NONCE_MARGIN ? "LP is busy" : null;
  }


  /** Runs the taking of a quote while holding a room for it; only maxOpen swaps are open at once. */
  private async withRoom<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.rooms(id) >= this.cfg.maxOpen) throw new Error("LP is busy");
    this.taking.add(id);
    try {
      return await fn();
    } finally {
      this.taking.delete(id);
    }
  }

  /** True while a claim can still be sent with MARGIN left, by both the chain's and the local clock. */
  private async canClaim(deadline: bigint): Promise<boolean> {
    const head = (await this.head()).timestamp;
    const local = BigInt(Math.floor(Date.now() / 1000));
    return (head > local ? head : local) + MARGIN < deadline;
  }

  // --- pricing ---

  private async price(dir: Direction, token: Address, usdc: string): Promise<bigint> {
    const usdc8 = parseUnits(usdc, 8);
    // Only USDC is priced by the LP's USDC stock; HYPE keeps the plain spread.
    const spread = token === HYPE ? this.cfg.spreadBps : (await this.spreads())[dir];
    let base: bigint;
    if (token === HYPE) {
      const mids = (await info(this.cfg.network, { type: "allMids" })) as Record<string, string>;
      const mid = mids.HYPE;
      if (!mid || !isAmount(mid)) throw new Error("no HYPE price");
      base = (usdc8 * 10n ** 18n) / parseUnits(mid, 8);
    } else {
      base = usdc8 / 100n; // 8 to 6 decimals; quote() refuses more than 6
    }
    // toCore: the taker pays the spread and the protocol fee the LP's claim gives up.
    if (dir === "toCore") return (base * (10_000n + spread) + 9_996n) / 9_997n;
    return (base * (10_000n - spread)) / 10_000n;
  }

  // --- quotes ---

  private async quote(body: unknown): Promise<Quote> {
    const dir = field<Direction>(body, "dir", (v) => v === "toCore" || v === "toElysium");
    const token = field<Address>(body, "token", isAddr).toLowerCase() as Address;
    const refused = tokenRefusal(token, this.cfg.usdc, this.cfg.usdcOnly ?? false);
    if (refused) throw new Error(refused);
    const usdc = field<string>(body, "usdc", isAmount);
    if (token !== HYPE && /\.\d{7,}$/.test(usdc)) throw new Error("USDC amounts have at most 6 decimals");
    const u8 = parseUnits(usdc, 8);
    if (u8 < parseUnits(this.cfg.minUsdc, 8) || u8 > parseUnits(this.cfg.maxUsdc, 8)) throw new Error("amount outside the LP's range");
    const t = field<Record<string, unknown>>(body, "taker", (v) => !!v && typeof v === "object");
    const taker = { core: field<Address>(t, "core", isAddr), key: field<Hex>(t, "key", isHex(33)), elysium: field<Address>(t, "elysium", isAddr) };
    if (addressOf(taker.key).toLowerCase() !== taker.core.toLowerCase()) throw new Error("taker key does not match its address");
    const now = this.cfg.clock.now();
    const all = [...this.swaps.values()];
    if (this.rooms() >= this.cfg.maxOpen) throw new Error("LP is busy");
    if (all.filter((s) => s.stage === "quoted" && s.expiresAt > now).length >= MAX_QUOTED) throw new Error("LP is busy");
    const refusal = dir === "toCore" ? this.toCoreRefusal(taker.core, now) : this.nonceRefusal(dir, now);
    if (refusal) throw new Error(refusal);

    // toCore: the taker's activation leaves ACTIVATION_DUST in the escrow, so the LP funds the rest.
    if (dir === "toCore" && u8 <= parseUnits(ACTIVATION_DUST, 8)) throw new Error("amount too small");
    const priced = dir === "toCore" ? formatUnits(u8 - parseUnits(ACTIVATION_DUST, 8), 8) : usdc;
    const amount = await this.price(dir, token, priced);
    if (amount > (token === HYPE ? this.caps.hype : this.caps.usdc)) throw new Error("amount above the lock's cap");
    // A quote sets nothing aside (takers ask many LPs); it is only given when the funds are there now.
    const own = setAside(dir, token, usdc, amount);
    const short = await this.shortfall(own, own);
    if (short) throw new Error(short);
    const s: Swap = {
      id: randomBytes(16).toString("hex"),
      dir,
      token,
      usdc,
      amount: amount.toString(),
      taker,
      refundNonce: now + DAY_MS + this.cfg.timing.refundAfterMs,
      createdAt: now,
      expiresAt: now + QUOTE_LIFE_MS,
      startBlock: (await this.cfg.publicClient.getBlockNumber({ cacheTime: 0 })).toString(),
      stage: "quoted",
    };
    if (dir === "toCore") {
      const secret = newSecret();
      s.secret = secret;
      s.point = pointOf(secret);
      s.escrowKey = generatePrivateKey();
      s.escrow = privateKeyToAccount(s.escrowKey).address;
      // Chosen with no await before it is kept, so two quotes cannot pick the same one.
      const clear = clearRefundNonce(s.refundNonce, this.refundable(now, s.id));
      if (clear === null) throw new Error("LP is busy");
      s.refundNonce = clear;
    }
    this.swaps.set(s.id, s);
    this.save();
    this.cfg.log(`quote ${s.id} ${dir} ${usdc} USDC for ${amount} of ${token}`);
    return {
      id: s.id,
      dir,
      token,
      usdc,
      amount: s.amount,
      lp: { core: this.core.address, key: compressKey(this.core.publicKey), elysium: this.cfg.elysium.account.address },
      expiresAt: s.expiresAt,
      timing: this.cfg.timing,
      refundNonce: s.refundNonce,
      ...(dir === "toCore" ? { escrow: s.escrow, point: s.point } : { gasDrop: 2n * (await this.claimCost()) <= MAX_GAS_DROP }),
    };
  }

  // --- toCore: the LP funds an escrow on HyperCore and is paid on Elysium ---

  /** Sets the swap's USDC aside, before the taker pays the escrow's activation; asked while the quote lasts. */
  private async onHold(body: unknown, client: string) {
    const s = this.swap(body, ["quoted", "held"], "toCore");
    return this.exclusive(s.id, async () => {
      const now = this.cfg.clock.now();
      // A repeated /hold (its answer lost on the way) gets the same answer.
      if (s.stage === "held") {
        if (s.client !== client || !this.holding(s, now)) throw new Error("swap is held");
        return { payBy: (s.heldAt ?? s.createdAt) + PAY_WINDOW_MS, fundBy: this.lastFunding(s) };
      }
      if (now > s.expiresAt) throw new Error("quote expired");
      // Counted from here on, so holds asked at once all see each other; kept out of the state
      // file until it is granted.
      this.asking.set(s.id, client);
      try {
        if (this.rooms(s.id) >= this.cfg.maxOpen) throw new Error("LP is busy");
        if (this.holdsOf(client) > HOLDS_PER_CLIENT) throw new Error("too many open swaps from this address");
        if (this.struckOut(client, now)) throw new Error("too many unpaid holds from this address");
        const refusal = this.toCoreRefusal(s.taker.core, now, s.id);
        if (refusal) throw new Error(refusal);
        const short = await this.shortfall(this.ownNeed(s));
        if (short) throw new Error(short);
        // Another swap held since this quote may have a refund nonce too close; checked before the taker pays.
        if (clearRefundNonce(s.refundNonce, this.refundable(this.cfg.clock.now(), s.id)) !== s.refundNonce) throw new Error("LP is busy");
        this.set(s, { stage: "held", client, heldAt: this.cfg.clock.now() });
      } finally {
        this.asking.delete(s.id);
      }
      this.cfg.log(`swap ${s.id} holds ${s.usdc} USDC`);
      return { payBy: s.heldAt! + PAY_WINDOW_MS, fundBy: this.lastFunding(s) };
    });
  }

  private async onRefund(body: unknown) {
    // "opening" passes here so a resend made while the escrow is being funded hears "swap is busy".
    const s = this.swap(body, ["held", "opening", "escrowed"], "toCore");
    return this.exclusive(s.id, async () => {
      const sig = field<Signature>(body, "signature", isSig);
      // The taker leads its claim, so it picks the claim's nonce.
      const claimNonce = field<number>(body, "claimNonce", isNonce);
      if (s.stage === "escrowed") {
        // The answer to an earlier /refund was lost on the way: the same request gets the same answer.
        const same = s.refundSig && s.refundSig.r === sig.r && s.refundSig.s === sig.s && s.refundSig.v === sig.v;
        if (!s.lpPresig || !s.lockSig || !s.deadline || !same || s.claimNonce !== claimNonce) throw new Error("swap is escrowed");
        // Without the secret the LP cannot claim, so the taker is not asked to lock.
        if (!s.secret) throw new Error("swap can no longer be claimed");
        return { presig: s.lpPresig, presigs: s.lpPresigs ?? [s.lpPresig], deadline: s.deadline, lockSig: s.lockSig };
      }
      if (s.stage !== "held") throw new Error(`swap is ${s.stage}`);
      const now = this.cfg.clock.now();
      if (now > this.lastFunding(s)) throw new Error("too late to fund the escrow");
      // A /refund after its hold lapsed (a slow activation) is taken when the funds can be set aside again.
      const lapsed = !this.holding(s, now);
      if (lapsed) {
        const refusal = this.toCoreRefusal(s.taker.core, now, s.id);
        if (refusal) throw new Error(refusal);
      }
      return this.withRoom(s.id, async () => {
        assertFreshNonce(claimNonce, this.cfg.clock.now());
        const refund = sendUsdc(this.cfg.network, this.core.address, s.usdc, s.refundNonce);
        const signer = await recoverAddress({
          hash: innerDigest(refund, s.escrow!, this.core.address),
          signature: serializeSignature({ r: sig.r, s: sig.s, v: BigInt(sig.v) }),
        });
        if (signer.toLowerCase() !== s.taker.core.toLowerCase()) throw new Error("refund signature is not the taker's");
        if (!s.secret) throw new Error("secret lost");
        // The taker pays the escrow's new-account fee; an escrow it did not activate is not funded.
        // The LP funds usdc - dust, so an activation that left less than the dust is refused.
        if ((await heldUsdc(this.cfg.network, s.escrow!)) < parseUnits(ACTIVATION_DUST, 8)) throw new Error("escrow is not activated");
        if (await multiSigSigners(this.cfg.network, s.escrow!)) throw new Error("escrow already exists");
        const short = lapsed ? await this.shortfall(this.ownNeed(s)) : await this.ownShortfall(s);
        if (short) throw new Error(short);
        const busy = this.nonceRefusal("toCore", this.cfg.clock.now(), s.id);
        if (busy) throw new Error(busy);
        if (clearRefundNonce(s.refundNonce, this.refundable(this.cfg.clock.now(), s.id)) !== s.refundNonce) throw new Error("LP is busy");
        // Saved before any USDC moves: without it the escrow could not come back.
        this.set(s, { refundSig: sig, claimNonce, stage: "opening", paid: true, fundedAt: this.cfg.clock.now() });
        await openEscrow({
          network: this.cfg.network,
          funder: this.core,
          escrowKey: s.escrowKey!,
          users: [this.core.address, s.taker.core],
          amount: s.usdc,
          clock: this.cfg.clock,
          log: this.cfg.log,
        });
        this.set(s, { fundedTo: this.cfg.clock.now() });
        // One pre-signature for each nonce of the taker's claim; only one can take the escrow.
        const presigs = claimNonces(claimNonce).map((n) =>
          presign(this.cfg.coreKey, s.point!, innerDigest(sendUsdc(this.cfg.network, s.taker.core, s.usdc, n), s.escrow!, s.taker.core)),
        );
        const presig = presigs[0]!;
        // The lock's deadline counts from now; the LP signs its terms so it can only be claimed or
        // count against the LP's record when the LP really agreed to it.
        const head = await this.freshHead();
        const { deadline, endsMs } = lockDeadline(head.timestamp, this.cfg.clock, this.cfg.timing.lockSeconds);
        // Stricter than the taker's own check, so a lock the LP agrees to is one the taker sends.
        if (endsMs + this.cfg.timing.claimWindowMs + LOCK_MARGIN_MS > s.refundNonce - DAY_MS) {
          this.set(s, { stage: "escrowed", escrowKey: undefined, secret: undefined });
          throw new Error("too late to lock");
        }
        const amount = BigInt(s.amount);
        const point = addressOf(s.point!);
        const me = this.cfg.elysium.account.address;
        const terms = { payer: s.taker.elysium, token: s.token, amount, point, deadline };
        const lockSig = await signTerms(this.cfg.elysium.account as LocalAccount, this.chainId, this.cfg.lock, terms);
        const id = lockId(s.taker.elysium, me, s.token, amount, point, deadline);
        this.set(s, { stage: "escrowed", escrowKey: undefined, lpPresig: presig, lpPresigs: presigs, lockSig, lockId: id, deadline: deadline.toString() });
        return { presig, presigs, deadline: deadline.toString(), lockSig };
      });
    });
  }

  /** The taker's notice that it locked: the LP claims at once instead of on its next tick. */
  private async onLocked(body: unknown) {
    const s = this.swap(body, "escrowed", "toCore");
    return this.exclusive(s.id, async () => {
      // The LP signed one set of terms; only the lock with those terms is claimed.
      if (!s.lockId) throw new Error("no lock terms for this swap");
      if (!s.secret) return { ok: true };
      if ((await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state !== LockState.Locked) throw new Error("no such lock");
      return this.claimToCore(s);
    });
  }

  /** Claims the taker's lock while it is safely open; past that the secret is dropped, never revealed. */
  private async claimToCore(s: Swap) {
    const secret = s.secret;
    if (!secret || !s.lockId || !s.deadline) throw new Error("nothing to claim");
    if (!(await this.canClaim(BigInt(s.deadline)))) {
      this.set(s, { secret: undefined });
      throw new Error("lock is too close to its deadline; it will not be claimed");
    }
    const id = s.lockId;
    const hash = await this.serial(() =>
      claimSafely(this.cfg.publicClient, this.cfg.elysium, this.cfg.lock, id, secret, {
        marginSeconds: MARGIN,
        expect: { token: s.token, minNet: netOfFee(BigInt(s.amount)) },
      }),
    );
    this.set(s, { stage: "claimed", secret: undefined });
    this.cfg.log(`swap ${s.id} claimed on Elysium (${hash})`);
    return { tx: hash };
  }

  private async stepToCore(s: Swap, now: number) {
    if (s.stage === "opening") {
      // A restart or a failure while funding: nothing was pre-signed, so an unconverted escrow
      // comes back at once; a converted one waits for its refund.
      // Funding is not running now, so its sends are all behind this time.
      this.set(s, { secret: undefined, fundedTo: s.fundedTo ?? this.cfg.clock.now() });
      if (await multiSigSigners(this.cfg.network, s.escrow!)) return this.set(s, { stage: "escrowed", escrowKey: undefined, tries: 0 });
      if ((s.tries ?? 0) >= 5) return this.set(s, { stage: "stuck", note: "could not return the unconverted escrow" });
      this.set(s, { tries: (s.tries ?? 0) + 1 });
      const back = await drainUnconverted({ network: this.cfg.network, escrowKey: s.escrowKey!, to: this.core.address, clock: this.cfg.clock, log: this.cfg.log });
      return this.set(s, back ? { stage: "refunded", note: "escrow returned before conversion" } : { stage: "escrowed", escrowKey: undefined, tries: 0 });
    }
    const left = parseUnits(await withdrawable(this.cfg.network, s.escrow!), 8);
    if (s.stage === "claimed") {
      // Paid on Elysium: the escrow is the taker's to take, so it is never refunded.
      if (left < parseUnits(s.usdc, 8)) return this.set(s, { stage: "done" });
      if (now > s.refundNonce) this.set(s, { stage: "stuck", note: "taker never took the escrow" });
      return;
    }
    if (s.stage === "escrowed") {
      if (s.lockId) {
        const state = (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state;
        if (state === LockState.Claimed) return this.set(s, { stage: "claimed" });
        if (state === LockState.Locked && s.secret) {
          await this.claimToCore(s).catch((e) => this.cfg.log(`swap ${s.id} claim: ${String(e)}`));
          return;
        }
      }
      if (now < s.refundNonce - DAY_MS) return;
      // Last look before refunding: a lock the LP can still claim was claimed above, and after
      // the refund it never claims, so a late lock only comes back to its taker.
      if (s.lockId && (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state === LockState.Claimed) {
        return this.set(s, { stage: "claimed" });
      }
    }
    // Not paid: take the escrow back once the refund nonce is valid.
    if (now < s.refundNonce - DAY_MS) return;
    if (left < parseUnits(s.usdc, 8)) return this.set(s, { stage: "refunded", secret: undefined });
    if ((s.tries ?? 0) >= REFUND_TRIES) return this.set(s, { stage: "stuck", note: "refund failed three times" });
    this.set(s, { stage: "refunding", refundAt: s.refundAt ?? now, tries: (s.tries ?? 0) + 1 });
    const spent = () => this.set(s, { futureNonces: (s.futureNonces ?? 0) + 1 });
    const escrow = s.escrow!;
    const action = sendUsdc(this.cfg.network, this.core.address, s.usdc, s.refundNonce);
    const own = await signInner(this.core, action, escrow, this.core.address);
    try {
      await submitRefundWhenOpen({
        network: this.cfg.network,
        leader: this.core,
        escrow,
        users: [this.core.address, s.taker.core],
        action,
        signatures: [s.refundSig!, own],
        clock: this.cfg.clock,
        log: this.cfg.log,
        maxProbes: PROBES,
        spent,
      });
    } catch (e) {
      // Only a refusal of the refund itself is final; a failed probe is retried (within tries).
      if (parseUnits(await withdrawable(this.cfg.network, escrow), 8) >= parseUnits(s.usdc, 8)) {
        if (isRefusal(e)) this.set(s, { stage: "stuck", note: `refund refused: ${String(e).slice(0, 200)}` });
        throw e;
      }
    }
    this.set(s, { stage: "refunded", secret: undefined });
    this.cfg.log(`swap ${s.id} refunded on HyperCore`);
  }

  // --- toElysium: the taker funds the escrow; the LP locks on Elysium ---

  private async onEscrow(body: unknown, client: string) {
    const s = this.swap(body, "quoted", "toElysium");
    return this.exclusive(s.id, async () => {
      if (this.cfg.clock.now() > s.expiresAt) throw new Error("quote expired");
      // The swap's tokens are set aside from here, so a full or short LP turns the taker away
      // before it funds an escrow.
      this.asking.set(s.id, client);
      try {
        if (this.rooms(s.id) >= this.cfg.maxOpen) throw new Error("LP is busy");
        if (this.holdsOf(client) > HOLDS_PER_CLIENT) throw new Error("too many open escrows from this address");
        if (this.struckOut(client, this.cfg.clock.now())) throw new Error("too many unpaid holds from this address");
        const escrow = field<Address>(body, "escrow", isAddr);
        const point = field<Hex>(body, "point", isHex(33));
        addressOf(point);
        // The LP signs for each escrow once: a signature for one swap must never move another's escrow.
        const lower = escrow.toLowerCase();
        if ([this.core.address, s.taker.core].some((a) => a.toLowerCase() === lower)) throw new Error("bad escrow");
        if ([...this.swaps.values()].some((x) => x.escrow?.toLowerCase() === lower)) throw new Error("escrow was used before");
        if (await multiSigSigners(this.cfg.network, escrow)) throw new Error("escrow already exists");
        const short = await this.shortfall(this.ownNeed(s));
        if (short) throw new Error(short);
        const refund = sendUsdc(this.cfg.network, s.taker.core, s.usdc, s.refundNonce);
        const refundSignature = await signInner(this.core, refund, escrow, s.taker.core);
        // Checked and kept with no await between, so two swaps cannot both pass on the same room.
        const busy = this.nonceRefusal("toElysium", this.cfg.clock.now(), s.id);
        if (busy) throw new Error(busy);
        // The LP leads the claim, so it picks the claim's nonce.
        // The claim's later tries use the next nonces, kept from the clock for it.
        const claimNonce = this.cfg.clock.now(CLAIM_NONCES);
        this.set(s, { escrow, point, claimNonce, stage: "escrowed", escrowedAt: this.cfg.clock.now(), client });
        return { refundSignature, claimNonce, payBy: s.escrowedAt! + PAY_WINDOW_MS, presigBy: this.presigBy(s) };
      } finally {
        this.asking.delete(s.id);
      }
    });
  }

  private async onPresig(body: unknown) {
    const s = this.swap(body, ["escrowed", "locked"], "toElysium");
    return this.exclusive(s.id, async () => {
      const presigs = field<Hex[]>(body, "presigs", isPresigs);
      const presig = presigs[0]!;
      if (s.stage === "locked") {
        // The answer to an earlier /presig was lost on the way: the same request gets the same answer.
        if ((s.presigs ?? [s.presig]).join() !== presigs.join() || !s.deadline) throw new Error("swap is locked");
        return { deadline: s.deadline };
      }
      if (s.stage !== "escrowed") throw new Error(`swap is ${s.stage}`);
      const now = this.cfg.clock.now();
      if (now > this.presigBy(s)) throw new Error("pre-signature came too late");
      // A pre-signature after the escrow's funds were no longer set aside is taken when they can be again.
      const lapsed = !this.holding(s, now);
      // Locking commits the LP's funds, so it needs a room.
      return this.withRoom(s.id, async () => {
        if ((s.tries ?? 0) >= 3) throw new Error("too many attempts");
        claimNonces(s.claimNonce!).forEach((n, i) => {
          const digest = innerDigest(sendUsdc(this.cfg.network, this.core.address, s.usdc, n), s.escrow!, this.core.address);
          if (!verifyPresig(s.taker.key, s.taker.core, s.point!, digest, presigs[i]!)) throw new Error("pre-signature does not verify");
        });
        await escrowReady(this.cfg.network, s.escrow!, [this.core.address, s.taker.core], s.usdc);
        // Before any gas is spent, so a busy or short LP can be asked again at no cost.
        const short = lapsed ? await this.shortfall(this.ownNeed(s)) : await this.ownShortfall(s);
        if (short) throw new Error(short);
        // Counted from here: refusals for a busy or short LP do not use up the tries.
        this.set(s, { tries: (s.tries ?? 0) + 1, paid: true, readyAt: this.cfg.clock.now() });
        const head = await this.freshHead();
        const { deadline, endsMs } = lockDeadline(head.timestamp, this.cfg.clock, this.cfg.timing.lockSeconds);
        // After the taker claims, the LP needs claimWindowMs to take the escrow before its refund opens.
        if (endsMs + this.cfg.timing.claimWindowMs > s.refundNonce - DAY_MS) throw new Error("too late to lock");
        const amount = BigInt(s.amount);
        const point = addressOf(s.point!);
        const id = lockId(this.cfg.elysium.account.address, s.taker.elysium, s.token, amount, point, deadline);
        // Approval and lock are one job of the queue, so another swap's approval cannot land in
        // between. Saved as locked before the lock is sent: a lock that lands unseen is still
        // watched and refunded.
        await this.serial(() =>
          approveAndLock(this.cfg.publicClient, this.cfg.elysium, this.cfg.lock, { payee: s.taker.elysium, token: s.token, amount, point, deadline, payeeSig: "0x" }, (approvedAt) => {
            if (approvedAt !== null && approvedAt + MIN_CLAIM_WINDOW > deadline) throw new Error("too late to lock");
            this.set(s, { presig, presigs, lockId: id, deadline: deadline.toString(), stage: "locked" });
          }),
        );
        this.cfg.log(`swap ${s.id} locked ${amount} for ${s.taker.elysium} until ${deadline}`);
        // Not waited on: the taker learns of the lock at once and claims when the gas is there. A
        // send that fails is tried again by the swap's next step.
        void this.sendClaimGas(s).catch((e) => this.cfg.log(`swap ${s.id} claim gas: ${String(e).slice(0, 200)}`));
        return { deadline: deadline.toString() };
      });
    });
  }

  /**
   * The taker sends its own claim, which reveals the secret the LP needs for the escrow: a taker
   * short of the claim's gas gets it from the LP, topped up to twice what a claim needs now. Its
   * balance is read first, so a send that landed before a restart is not sent again.
   */
  /** What a claim needs now, from fees at most 10 s old; when the RPC fails, from fees at most 60 s old. */
  private async claimCost(): Promise<bigint> {
    const now = Date.now();
    if (this.claimCostSeen && now - this.claimCostSeen.at < 10_000) return this.claimCostSeen.cost;
    try {
      const cost = await claimGasCost(this.cfg.publicClient);
      this.claimCostSeen = { at: now, cost };
      return cost;
    } catch (e) {
      if (this.claimCostSeen && now - this.claimCostSeen.at < 60_000) return this.claimCostSeen.cost;
      throw e;
    }
  }

  private async sendClaimGas(s: Swap) {
    // One send per swap at a time: the answer to /presig and the swap's step may both get here.
    if (s.gasSent || this.sendingGas.has(s.id)) return;
    this.sendingGas.add(s.id);
    try {
      const to = s.taker.elysium;
      const need = await this.claimCost();
      const have = await this.cfg.publicClient.getBalance({ address: to });
      if (have < need) {
        // Fees far up since the quote: a send the cap keeps below a claim's cost would only be lost.
        if (need - have > MAX_GAS_DROP) {
          this.cfg.log(`swap ${s.id} claim gas: ${formatEther(need)} HYPE a claim needs now is above the cap; none sent`);
          this.set(s, { gasSent: true, note: "claim gas above the cap, none sent" });
          return;
        }
        const value = 2n * need - have < MAX_GAS_DROP ? 2n * need - have : MAX_GAS_DROP;
        // In the LP's queue of Elysium transactions, which waits for each receipt.
        await this.serial(() => this.cfg.elysium.sendTransaction({ to, value }));
        this.cfg.log(`swap ${s.id} sent ${formatEther(value)} HYPE to ${to} for its claim`);
      }
      this.set(s, { gasSent: true });
    } finally {
      this.sendingGas.delete(s.id);
    }
  }

  private async stepToElysium(s: Swap, now: number) {
    if (s.stage === "escrowed") {
      // No pre-signature before the taker's refund opened: the escrow goes back to the taker.
      if (now >= s.refundNonce - DAY_MS) return this.set(s, { stage: "failed", note: "taker never sent the pre-signature" });
      // A funded escrow still comes back to its taker with the refund the LP signed.
      if (now > this.presigBy(s)) return this.set(s, { stage: "failed", note: "no pre-signature in time" });
      if (!s.paid) await this.lookForPayment(s, now, parseUnits(s.usdc, 8), (s.escrowedAt ?? s.createdAt) + PAY_WINDOW_MS);
      return;
    }
    if (!s.lockId || !s.deadline || !s.presig) return;
    let state = (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state;
    // Only while a claim can still land; a send that fails never holds up the refund below, and
    // after three failures the LP stops trying.
    if (state === LockState.Locked && !s.gasSent && BigInt(Math.floor(Date.now() / 1000)) + MARGIN < BigInt(s.deadline)) {
      await this.sendClaimGas(s).catch((e) => {
        const tries = (s.gasTries ?? 0) + 1;
        this.cfg.log(`swap ${s.id} claim gas (try ${tries}): ${String(e).slice(0, 200)}`);
        this.set(s, tries >= 3 ? { gasTries: tries, gasSent: true, note: "claim gas not sent after 3 tries" } : { gasTries: tries });
      });
    }
    if (state === LockState.Claimed) {
      const usdc = parseUnits(s.usdc, 8);
      if (parseUnits(await withdrawable(this.cfg.network, s.escrow!), 8) < usdc) {
        // Empty after a send of ours (before a restart), or taken back by the taker's refund.
        // Once the taker's refund can be sent, an empty escrow may be its refund, not the LP's claim.
        if (s.stage === "settling" && now >= s.refundNonce - DAY_MS) {
          return this.set(s, { stage: "stuck", note: "escrow empty after the taker's refund opened: the LP's claim or the refund took it" });
        }
        return this.set(
          s,
          s.stage === "settling"
            ? { stage: "done", note: "escrow empty after a claim sent before a restart (unconfirmed)" }
            : { stage: "failed", note: "escrow was refunded before the LP's claim" },
        );
      }
      // A new escrow refuses actions at first, and a refused claim's nonce is held back for minutes.
      if (now < Math.max((s.readyAt ?? 0) + MULTISIG_SETTLE_MS, s.claimAt ?? 0)) return;
      const secret = await revealedSecret(this.cfg.publicClient, this.cfg.lock, s.lockId, BigInt(s.startBlock));
      if (!secret) throw new Error("claimed lock without a secret");
      const presigs = s.presigs ?? [s.presig];
      const k = (s.claimTry ?? 0) % presigs.length;
      const claim = sendUsdc(this.cfg.network, this.core.address, s.usdc, claimNonces(s.claimNonce!)[k]!);
      const takerSig = complete(presigs[k]!, secret, innerDigest(claim, s.escrow!, this.core.address), s.taker.core);
      const own = await signInner(this.core, claim, s.escrow!, this.core.address);
      this.set(s, { stage: "settling" });
      try {
        await submitTransfer({
          network: this.cfg.network,
          leader: this.core,
          escrow: s.escrow!,
          users: [this.core.address, s.taker.core],
          action: claim,
          signatures: [takerSig, own],
        });
      } catch (e) {
        // The next try uses the claim's next nonce: HyperCore holds a refused one back for minutes.
        if (isWait(e)) this.set(s, { claimAt: now + CLAIM_RETRY_MS, claimTry: k + 1 });
        else if (isRefusal(e) && parseUnits(await withdrawable(this.cfg.network, s.escrow!), 8) >= usdc) {
          this.set(s, { stage: "stuck", note: `claim refused: ${String(e).slice(0, 200)}` });
        }
        throw e;
      }
      this.set(s, { stage: "done" });
      this.cfg.log(`swap ${s.id} settled on HyperCore`);
      return;
    }
    // An idle chain's head stays old, so expiry is judged by the local clock, then a fresh block
    // (past the deadline too) lets the refund's gas estimate see the lock expired.
    const expired = pastDeadline(BigInt(s.deadline));
    if (expired && state !== LockState.Refunded) {
      await this.freshHead();
      state = (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state;
    }
    if (state === LockState.None && expired) return this.set(s, { stage: "failed", note: "lock never landed" });
    if (state === LockState.Locked && expired) {
      // Each try may cost gas, so a refund that keeps failing is left to the operator.
      if ((s.refundTries ?? 0) >= 5) return this.set(s, { stage: "stuck", note: "lock refund failed five times" });
      this.set(s, { refundTries: (s.refundTries ?? 0) + 1 });
      const id = s.lockId;
      await this.serial(() => this.cfg.elysium.writeContract({ address: this.cfg.lock, abi: LOCK_ABI, functionName: "refund", args: [id] })).catch(
        (e) => this.cfg.log(`swap ${s.id} lock refund: ${String(e).slice(0, 200)}`),
      );
      state = (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state;
    }
    if (state === LockState.Refunded) {
      this.set(s, { stage: "refunded" });
      this.cfg.log(`swap ${s.id} expired; lock refunded`);
    }
  }

  // --- background work ---

  /** Moves every open swap forward. Call it every few seconds. */
  async tick(): Promise<void> {
    if (this.halted) return;
    for (const s of this.swaps.values()) {
      if (!OPEN.includes(s.stage) || this.busy.has(s.id)) continue;
      this.exclusive(s.id, () => this.step(s)).catch((e) => {
        this.cfg.log(`swap ${s.id}: ${String(e).slice(0, 300)}`);
      });
    }
  }

  private async step(s: Swap): Promise<void> {
    const now = this.cfg.clock.now();
    if (s.stage === "quoted" || s.stage === "held") {
      // An untaken quote or hold holds no signature, and no funds once it lapsed.
      const end = s.stage === "held" ? this.lastFunding(s) : s.expiresAt;
      if (now > end + 120_000 && !this.taking.has(s.id)) {
        this.swaps.delete(s.id);
        this.save();
        return;
      }
      if (s.stage === "held" && !s.paid) await this.lookForPayment(s, now, parseUnits(ACTIVATION_DUST, 8), (s.heldAt ?? s.createdAt) + PAY_WINDOW_MS);
      return;
    }
    return s.dir === "toCore" ? this.stepToCore(s, now) : this.stepToElysium(s, now);
  }

  /** Swaps and their stages, for status output. */
  status() {
    return [...this.swaps.values()].map((s) => ({ id: s.id, dir: s.dir, usdc: s.usdc, stage: s.stage, note: s.note }));
  }
}
