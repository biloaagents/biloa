// LP agent: quotes swaps and settles them. State is saved (and synced) after every change, except
// the toCore secrets, which stay in memory: losing one only means the taker's lock and the
// escrow both time out and come back to their owners.
import { randomBytes } from "node:crypto";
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
  ACTIVATION_DUST,
  type Network,
  type Quote,
  type QuoteRequest,
  type Signature,
  type Timing,
  addressOf,
  assertFreshNonce,
  claimSafely,
  complete,
  compressKey,
  drainUnconverted,
  escrowReady,
  eventsInRange,
  field,
  heldUsdc,
  info,
  innerDigest,
  isAddr,
  isAmount,
  isHex,
  isNonce,
  isRefusal,
  isSig,
  isUint,
  lockDeadline,
  lockId,
  multiSigSigners,
  netOfFee,
  newSecret,
  openEscrow,
  pointOf,
  presign,
  readLock,
  revealedSecret,
  sendUsdc,
  signInner,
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
  type PublicClient,
  type Transport,
  type WalletClient,
  erc20Abi,
  formatUnits,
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
  stateFile: string;
  log: Log;
}

/**
 * toCore: quoted, opening (funding the escrow), escrowed (pre-signature given), claimed (paid on
 * Elysium; the escrow is the taker's), refunding. toElysium: quoted, escrowed (refund signed),
 * locked (HYPE/USDC locked for the taker), settling (taking the escrow).
 */
type Stage =
  | "quoted"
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
  /** toCore: the taker's signature on the LP's refund. */
  refundSig?: Signature;
  /** toElysium: the taker's pre-signature on the LP's claim. */
  presig?: Hex;
  /** toCore: the LP's pre-signature on the taker's claim, kept to answer a repeated /refund. */
  lpPresig?: Hex;
  /** Nonce of the claim, picked by its leader (the taker for toCore, the LP for toElysium). */
  claimNonce?: number;
  lockId?: Hex;
  deadline?: string;
  tries?: number;
  refundAt?: number;
  /** Future nonces this swap's refund used up (probes and submissions). */
  futureNonces?: number;
  note?: string;
}

const OPEN: Stage[] = ["quoted", "opening", "escrowed", "claimed", "locked", "settling", "refunding"];
/** Claims are never sent with less than this left before a lock's deadline. */
const MARGIN = 30n;
/**
 * Every LP refund uses future nonces (probes and the refund), which stay among the leader's 100
 * highest for a day; once all 100 are future ones, normal nonces are refused. New toCore swaps
 * stop well before that: each open one is counted at its worst case.
 */
const FUTURE_NONCE_BUDGET = 80;
const PROBES = 4;
/** Future nonces one refund attempt can use: every probe plus three submissions. */
const PER_ATTEMPT = PROBES + 3;
/** Refunded toCore swaps one taker may cause per day. */
const WALKAWAYS_PER_TAKER = 3;

export class LpEngine {
  private swaps = new Map<string, Swap>();
  private secrets = new Map<string, Hex>();
  private busy = new Set<string>();
  /** Next block to scan for each escrowed swap's lock. */
  private scanned = new Map<string, bigint>();
  private caps: { hype: bigint; usdc: bigint } = { hype: 0n, usdc: 0n };
  private sending: Promise<unknown> = Promise.resolve();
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

  /** Sends Elysium transactions one at a time and waits for each, so no two take the same nonce. */
  private serial(fn: () => Promise<Hex>): Promise<Hex> {
    const send = async () => {
      const hash = await fn();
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

  async handle(path: string, body: unknown): Promise<unknown> {
    switch (path) {
      case "/quote":
        return this.quote(body);
      case "/refund":
        return this.onRefund(body);
      case "/locked":
        return this.onLocked(body);
      case "/escrow":
        return this.onEscrow(body);
      case "/presig":
        return this.onPresig(body);
      default:
        throw new Error("unknown path");
    }
  }

  private async head() {
    return this.cfg.publicClient.getBlock();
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
    const spread = this.cfg.spreadBps;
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
    if (token !== HYPE && token !== this.cfg.usdc.toLowerCase()) throw new Error("unsupported token");
    const usdc = field<string>(body, "usdc", isAmount);
    if (token !== HYPE && /\.\d{7,}$/.test(usdc)) throw new Error("USDC amounts have at most 6 decimals");
    const u8 = parseUnits(usdc, 8);
    if (u8 < parseUnits(this.cfg.minUsdc, 8) || u8 > parseUnits(this.cfg.maxUsdc, 8)) throw new Error("amount outside the LP's range");
    const t = field<Record<string, unknown>>(body, "taker", (v) => !!v && typeof v === "object");
    const taker = { core: field<Address>(t, "core", isAddr), key: field<Hex>(t, "key", isHex(33)), elysium: field<Address>(t, "elysium", isAddr) };
    if (addressOf(taker.key).toLowerCase() !== taker.core.toLowerCase()) throw new Error("taker key does not match its address");
    const now = this.cfg.clock.now();
    const all = [...this.swaps.values()];
    if (all.filter((s) => OPEN.includes(s.stage) && (s.stage !== "quoted" || s.expiresAt > now)).length >= this.cfg.maxOpen) {
      throw new Error("LP is busy");
    }
    if (dir === "toCore") {
      const pending = (s: Swap) => ["opening", "escrowed", "refunding"].includes(s.stage);
      const recent = all.filter((s) => s.dir === "toCore" && ((s.refundAt ?? 0) > now - DAY_MS || pending(s)));
      // Nonces already used, plus one more attempt for every swap that may still refund (and this one).
      const used = recent.reduce((n, s) => n + (s.futureNonces ?? 0), 0) + (recent.filter(pending).length + 1) * PER_ATTEMPT;
      if (used > FUTURE_NONCE_BUDGET) throw new Error("LP is not quoting toCore swaps for now");
      const mine = recent.filter((s) => s.refundAt && s.taker.core.toLowerCase() === taker.core.toLowerCase()).length;
      if (mine >= WALKAWAYS_PER_TAKER) throw new Error("too many unfinished swaps from this taker");
    }

    // toCore: the taker's activation leaves ACTIVATION_DUST in the escrow, so the LP funds the rest.
    if (dir === "toCore" && u8 <= parseUnits(ACTIVATION_DUST, 8)) throw new Error("amount too small");
    const priced = dir === "toCore" ? formatUnits(u8 - parseUnits(ACTIVATION_DUST, 8), 8) : usdc;
    const amount = await this.price(dir, token, priced);
    if (amount > (token === HYPE ? this.caps.hype : this.caps.usdc)) throw new Error("amount above the lock's cap");
    const s: Swap = {
      id: randomBytes(16).toString("hex"),
      dir,
      token,
      usdc,
      amount: amount.toString(),
      taker,
      refundNonce: now + DAY_MS + this.cfg.timing.refundAfterMs,
      createdAt: now,
      expiresAt: now + 30_000,
      startBlock: (await this.cfg.publicClient.getBlockNumber({ cacheTime: 0 })).toString(),
      stage: "quoted",
    };
    if (dir === "toCore") {
      const secret = newSecret();
      this.secrets.set(s.id, secret);
      s.point = pointOf(secret);
      s.escrowKey = generatePrivateKey();
      s.escrow = privateKeyToAccount(s.escrowKey).address;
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
      ...(dir === "toCore" ? { escrow: s.escrow, point: s.point } : {}),
    };
  }

  // --- toCore: the LP funds an escrow on HyperCore and is paid on Elysium ---

  private async onRefund(body: unknown) {
    // "opening" passes here so a resend made while the escrow is being funded hears "swap is busy".
    const s = this.swap(body, ["quoted", "opening", "escrowed"], "toCore");
    return this.exclusive(s.id, async () => {
      const sig = field<Signature>(body, "signature", isSig);
      // The taker leads its claim, so it picks the claim's nonce.
      const claimNonce = field<number>(body, "claimNonce", isNonce);
      if (s.stage === "escrowed") {
        // The answer to an earlier /refund was lost on the way: the same request gets the same answer.
        const same = s.refundSig && s.refundSig.r === sig.r && s.refundSig.s === sig.s && s.refundSig.v === sig.v;
        if (!s.lpPresig || !same || s.claimNonce !== claimNonce) throw new Error("swap is escrowed");
        return { presig: s.lpPresig };
      }
      if (s.stage !== "quoted") throw new Error(`swap is ${s.stage}`);
      if (this.cfg.clock.now() > s.expiresAt) throw new Error("quote expired");
      assertFreshNonce(claimNonce, this.cfg.clock.now());
      const refund = sendUsdc(this.cfg.network, this.core.address, s.usdc, s.refundNonce);
      const signer = await recoverAddress({
        hash: innerDigest(refund, s.escrow!, this.core.address),
        signature: serializeSignature({ r: sig.r, s: sig.s, v: BigInt(sig.v) }),
      });
      if (signer.toLowerCase() !== s.taker.core.toLowerCase()) throw new Error("refund signature is not the taker's");
      const secret = this.secrets.get(s.id);
      if (!secret) throw new Error("secret lost (restart)");
      // The taker pays the escrow's new-account fee; an escrow it did not activate is not funded.
      // The LP funds usdc - dust, so an activation that left less than the dust is refused.
      if ((await heldUsdc(this.cfg.network, s.escrow!)) < parseUnits(ACTIVATION_DUST, 8)) throw new Error("escrow is not activated");
      if (await multiSigSigners(this.cfg.network, s.escrow!)) throw new Error("escrow already exists");
      // Saved before any USDC moves: without it the escrow could not come back.
      this.set(s, { refundSig: sig, claimNonce, stage: "opening" });
      await openEscrow({
        network: this.cfg.network,
        funder: this.core,
        escrowKey: s.escrowKey!,
        users: [this.core.address, s.taker.core],
        amount: s.usdc,
        clock: this.cfg.clock,
        log: this.cfg.log,
      });
      const claim = sendUsdc(this.cfg.network, s.taker.core, s.usdc, claimNonce);
      const presig = presign(this.cfg.coreKey, s.point!, innerDigest(claim, s.escrow!, s.taker.core));
      this.set(s, { stage: "escrowed", escrowKey: undefined, lpPresig: presig });
      return { presig };
    });
  }

  private async onLocked(body: unknown) {
    const s = this.swap(body, "escrowed", "toCore");
    const deadline = BigInt(field<string>(body, "deadline", isUint));
    return this.exclusive(s.id, async () => {
      if (s.lockId) return { ok: true };
      const id = lockId(s.taker.elysium, this.cfg.elysium.account.address, s.token, BigInt(s.amount), addressOf(s.point!), deadline);
      // A notice is only trusted once the lock it names exists.
      if ((await readLock(this.cfg.publicClient, this.cfg.lock, id)).state !== LockState.Locked) throw new Error("no such lock");
      this.set(s, { lockId: id, deadline: deadline.toString() });
      return this.claimToCore(s);
    });
  }

  /** Claims the taker's lock while it is safely open; past that the secret is dropped, never revealed. */
  private async claimToCore(s: Swap) {
    const secret = this.secrets.get(s.id);
    if (!secret || !s.lockId || !s.deadline) throw new Error("nothing to claim");
    if (!(await this.canClaim(BigInt(s.deadline)))) {
      this.secrets.delete(s.id);
      throw new Error("lock is too close to its deadline; it will not be claimed");
    }
    const id = s.lockId;
    const hash = await this.serial(() =>
      claimSafely(this.cfg.publicClient, this.cfg.elysium, this.cfg.lock, id, secret, {
        marginSeconds: MARGIN,
        expect: { token: s.token, minNet: netOfFee(BigInt(s.amount)) },
      }),
    );
    this.secrets.delete(s.id);
    this.set(s, { stage: "claimed" });
    this.cfg.log(`swap ${s.id} claimed on Elysium (${hash})`);
    return { tx: hash };
  }

  /** Finds the taker's lock for an escrowed swap from its Locked event. */
  private async findLock(s: Swap, from: bigint): Promise<bigint | null> {
    const head = await this.cfg.publicClient.getBlockNumber({ cacheTime: 0 });
    if (from > head) return null;
    const logs = await eventsInRange(
      (fromBlock, toBlock) =>
        this.cfg.publicClient.getContractEvents({
          address: this.cfg.lock,
          abi: LOCK_ABI,
          eventName: "Locked",
          args: { payee: this.cfg.elysium.account.address },
          fromBlock,
          toBlock,
        }),
      from,
      head,
    );
    this.scanned.set(s.id, head + 1n);
    for (const l of logs) {
      const a = l.args;
      if (
        a.payer?.toLowerCase() === s.taker.elysium.toLowerCase() &&
        a.token?.toLowerCase() === s.token &&
        a.amount === BigInt(s.amount) &&
        a.point?.toLowerCase() === addressOf(s.point!).toLowerCase()
      ) {
        return a.deadline!;
      }
    }
    return null;
  }

  private async noteLock(s: Swap, from: bigint) {
    const deadline = await this.findLock(s, from);
    if (deadline === null) return;
    const id = lockId(s.taker.elysium, this.cfg.elysium.account.address, s.token, BigInt(s.amount), addressOf(s.point!), deadline);
    this.set(s, { lockId: id, deadline: deadline.toString() });
  }

  private async stepToCore(s: Swap, now: number) {
    if (s.stage === "opening") {
      // A restart or a failure while funding: nothing was pre-signed, so an unconverted escrow
      // comes back at once; a converted one waits for its refund.
      this.secrets.delete(s.id);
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
      if (!s.lockId) await this.noteLock(s, this.scanned.get(s.id) ?? BigInt(s.startBlock));
      if (s.lockId) {
        const state = (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state;
        if (state === LockState.Claimed) return this.set(s, { stage: "claimed" });
        if (state === LockState.Locked && this.secrets.has(s.id)) {
          await this.claimToCore(s).catch((e) => this.cfg.log(`swap ${s.id} claim: ${String(e)}`));
          return;
        }
      }
      if (now < s.refundNonce - DAY_MS) return;
      // Last look before refunding: a lock the LP can still claim was claimed above, and after
      // the refund it never claims, so a late lock only comes back to its taker.
      if (!s.lockId) await this.noteLock(s, BigInt(s.startBlock));
      if (s.lockId && (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state === LockState.Claimed) {
        return this.set(s, { stage: "claimed" });
      }
    }
    // Not paid: take the escrow back once the refund nonce is valid.
    if (now < s.refundNonce - DAY_MS) return;
    if (left < parseUnits(s.usdc, 8)) return this.set(s, { stage: "refunded" });
    if ((s.tries ?? 0) >= 3) return this.set(s, { stage: "stuck", note: "refund failed three times" });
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
    this.set(s, { stage: "refunded" });
    this.cfg.log(`swap ${s.id} refunded on HyperCore`);
  }

  // --- toElysium: the taker funds the escrow; the LP locks on Elysium ---

  private async onEscrow(body: unknown) {
    const s = this.swap(body, "quoted", "toElysium");
    return this.exclusive(s.id, async () => {
      if (this.cfg.clock.now() > s.expiresAt) throw new Error("quote expired");
      const escrow = field<Address>(body, "escrow", isAddr);
      const point = field<Hex>(body, "point", isHex(33));
      addressOf(point);
      // The LP signs for each escrow once: a signature for one swap must never move another's escrow.
      const lower = escrow.toLowerCase();
      if ([this.core.address, s.taker.core].some((a) => a.toLowerCase() === lower)) throw new Error("bad escrow");
      if ([...this.swaps.values()].some((x) => x.escrow?.toLowerCase() === lower)) throw new Error("escrow was used before");
      if (await multiSigSigners(this.cfg.network, escrow)) throw new Error("escrow already exists");
      const refund = sendUsdc(this.cfg.network, s.taker.core, s.usdc, s.refundNonce);
      const refundSignature = await signInner(this.core, refund, escrow, s.taker.core);
      // The LP leads the claim, so it picks the claim's nonce.
      const claimNonce = this.cfg.clock.now();
      this.set(s, { escrow, point, claimNonce, stage: "escrowed" });
      return { refundSignature, claimNonce };
    });
  }

  private async onPresig(body: unknown) {
    const s = this.swap(body, ["escrowed", "locked"], "toElysium");
    return this.exclusive(s.id, async () => {
      const presig = field<Hex>(body, "presig", isHex(162));
      if (s.stage === "locked") {
        // The answer to an earlier /presig was lost on the way: the same request gets the same answer.
        if (s.presig !== presig || !s.deadline) throw new Error("swap is locked");
        return { deadline: s.deadline };
      }
      if (s.stage !== "escrowed") throw new Error(`swap is ${s.stage}`);
      if ((s.tries ?? 0) >= 3) throw new Error("too many attempts");
      this.set(s, { tries: (s.tries ?? 0) + 1 });
      const claim = sendUsdc(this.cfg.network, this.core.address, s.usdc, s.claimNonce!);
      const digest = innerDigest(claim, s.escrow!, this.core.address);
      if (!verifyPresig(s.taker.key, s.taker.core, s.point!, digest, presig)) throw new Error("pre-signature does not verify");
      await escrowReady(this.cfg.network, s.escrow!, [this.core.address, s.taker.core], s.usdc);
      const head = await this.head();
      const { deadline, endsMs } = lockDeadline(head.timestamp, this.cfg.clock, this.cfg.timing.lockSeconds);
      // After the taker claims, the LP needs claimWindowMs to take the escrow before its refund opens.
      if (endsMs + this.cfg.timing.claimWindowMs > s.refundNonce - DAY_MS) throw new Error("too late to lock");
      const amount = BigInt(s.amount);
      if (s.token !== HYPE) {
        await this.serial(() =>
          this.cfg.elysium.writeContract({ address: s.token, abi: erc20Abi, functionName: "approve", args: [this.cfg.lock, amount] }),
        );
      }
      const point = addressOf(s.point!);
      const id = lockId(this.cfg.elysium.account.address, s.taker.elysium, s.token, amount, point, deadline);
      // Saved as locked before sending: a lock that lands unseen is still watched and refunded.
      this.set(s, { presig, lockId: id, deadline: deadline.toString(), stage: "locked" });
      await this.serial(() =>
        this.cfg.elysium.writeContract({
          address: this.cfg.lock,
          abi: LOCK_ABI,
          functionName: "lock",
          args: [s.taker.elysium, s.token, amount, point, deadline],
          value: s.token === HYPE ? amount : 0n,
        }),
      );
      this.cfg.log(`swap ${s.id} locked ${amount} for ${s.taker.elysium} until ${deadline}`);
      return { deadline: deadline.toString() };
    });
  }

  private async stepToElysium(s: Swap, now: number) {
    if (s.stage === "escrowed") {
      // No pre-signature before the taker's refund opened: the escrow goes back to the taker.
      if (now >= s.refundNonce - DAY_MS) this.set(s, { stage: "failed", note: "taker never sent the pre-signature" });
      return;
    }
    if (!s.lockId || !s.deadline || !s.presig) return;
    let state = (await readLock(this.cfg.publicClient, this.cfg.lock, s.lockId)).state;
    if (state === LockState.Claimed) {
      const usdc = parseUnits(s.usdc, 8);
      if (parseUnits(await withdrawable(this.cfg.network, s.escrow!), 8) < usdc) {
        // Empty after a send of ours (before a restart), or taken back by the taker's refund.
        return this.set(
          s,
          s.stage === "settling"
            ? { stage: "done", note: "escrow empty after a claim sent before a restart (unconfirmed)" }
            : { stage: "failed", note: "escrow was refunded before the LP's claim" },
        );
      }
      const secret = await revealedSecret(this.cfg.publicClient, this.cfg.lock, s.lockId, BigInt(s.startBlock));
      if (!secret) throw new Error("claimed lock without a secret");
      const claim = sendUsdc(this.cfg.network, this.core.address, s.usdc, s.claimNonce!);
      const takerSig = complete(s.presig, secret, innerDigest(claim, s.escrow!, this.core.address), s.taker.core);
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
        if (isRefusal(e) && parseUnits(await withdrawable(this.cfg.network, s.escrow!), 8) >= usdc) {
          this.set(s, { stage: "stuck", note: `claim refused: ${String(e).slice(0, 200)}` });
        }
        throw e;
      }
      this.set(s, { stage: "done" });
      this.cfg.log(`swap ${s.id} settled on HyperCore`);
      return;
    }
    const expired = (await this.head()).timestamp >= BigInt(s.deadline);
    if (state === LockState.None && expired) return this.set(s, { stage: "failed", note: "lock never landed" });
    if (state === LockState.Locked && expired) {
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
    for (const s of this.swaps.values()) {
      if (!OPEN.includes(s.stage) || this.busy.has(s.id)) continue;
      this.exclusive(s.id, () => this.step(s)).catch((e) => {
        this.cfg.log(`swap ${s.id}: ${String(e).slice(0, 300)}`);
      });
    }
  }

  private async step(s: Swap): Promise<void> {
    const now = this.cfg.clock.now();
    if (s.stage === "quoted") {
      // An untaken quote holds no signature and no funds.
      if (now > s.expiresAt + 120_000) {
        this.swaps.delete(s.id);
        this.secrets.delete(s.id);
        this.save();
      }
      return;
    }
    return s.dir === "toCore" ? this.stepToCore(s, now) : this.stepToElysium(s, now);
  }

  /** Swaps and their stages, for status output. */
  status() {
    return [...this.swaps.values()].map((s) => ({ id: s.id, dir: s.dir, usdc: s.usdc, stage: s.stage, note: s.note }));
  }
}
