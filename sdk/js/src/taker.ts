// Taker side of a swap, in both directions. Every check that protects the taker's funds runs
// before anything is locked or funded, and everything needed to finish or refund a swap is
// written to the journal first, so resumeSwaps() can complete it after a crash.
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  erc20Abi,
  parseUnits,
  recoverAddress,
  serializeSignature,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { type Signature, addressOf, complete, compressKey, newSecret, pointOf, presign, verifyPresig } from "./core.js";
import { type AnswerScope, checkAnswer } from "./answer.js";
import { endpointBase, safeFetchJson } from "./endpoint.js";
import { type Network, escrowReady, innerDigest, multiSigSigners, sendUsdc, signInner, withdrawable } from "./hypercore.js";
import {
  HYPE,
  LOCK_ABI,
  LockState,
  MIN_CLAIM_WINDOW,
  approveAndLock,
  claimGasCost,
  claimSafely,
  freshHead,
  headIsStale,
  lockId,
  netOfFee,
  pastDeadline,
  readLock,
  revealedSecret,
  termsSigner,
} from "./lock.js";
import {
  type Clock,
  DAY_MS,
  type Log,
  type Quote,
  type QuoteRequest,
  type Timing,
  activateEscrow,
  drainUnconverted,
  field,
  isAddr,
  isHex,
  isNonce,
  isRefusal,
  isSig,
  isUint,
  lockEndsMs,
  openEscrow,
  CLAIM_NONCES,
  CLAIM_RETRY_MS,
  MULTISIG_SETTLE_MS,
  claimNonces,
  isPresigs,
  isWait,
  submitRefundWhenOpen,
  submitTransfer,
} from "./swap.js";

export type Send = (path: string, body: unknown) => Promise<unknown>;

/** How long a claim keeps waiting out HyperCore before a later run takes over. */
const WAIT_LIMIT_MS = 20 * 60_000;

/** The LP that must sign an answer: its listed address, or read from the answer (a quote names its LP). */
export type AnswerSigner = Address | ((answer: Record<string, unknown>) => Address | undefined);

/**
 * Talks to an LP agent at its listed endpoint. LP refusals come back as { error } and are thrown
 * here; every other answer must carry the LP's signature for this chain and lock, so a relay in
 * between cannot change it. A quote must name the LP that signed it.
 */
export function lpTransport(
  endpoint: string,
  o: AnswerScope & { lp: AnswerSigner },
  post: (url: string, body: unknown, o: { timeoutMs: number }) => Promise<unknown> = safeFetchJson,
): Send {
  const base = endpointBase(endpoint);
  const fixed = typeof o.lp === "string" ? o.lp : undefined;
  const expect = fixed ? () => fixed : (o.lp as Exclude<AnswerSigner, Address>);
  const scope = { chainId: o.chainId, lock: o.lock };
  return async (path, body) => {
    // The bytes safeFetchJson sends; the LP signs over the bytes it received.
    const request = JSON.stringify(body);
    const res = await post(base + path, body, { timeoutMs: 180_000 });
    if (res && typeof res === "object" && "error" in res) throw new Error(`LP refused: ${String((res as { error: unknown }).error).slice(0, 300)}`);
    const answer = await checkAnswer(scope, path, request, res, expect);
    const named = (answer.lp as { elysium?: unknown } | undefined)?.elysium;
    if (path === "/quote" && fixed && (typeof named !== "string" || named.toLowerCase() !== fixed.toLowerCase())) throw new Error("quote names another LP than the one that signed it");
    return answer;
  };
}

/**
 * Sends a request the LP answers alike when it comes twice (/refund) and sends it again when the
 * answer was lost on the way (a proxy cuts long requests) or the LP is still busy with it. Any
 * other LP refusal ends it.
 */
export async function sendAgainOnLoss(
  send: Send,
  path: string,
  body: unknown,
  log: Log,
  withinMs = 5 * 60_000,
  pauseMs = 5_000,
  /** Other refusals worth asking again, such as a full LP while its deadline for this swap lasts. */
  retry: (msg: string) => boolean = () => false,
): Promise<unknown> {
  const end = Date.now() + withinMs;
  for (;;) {
    try {
      return await send(path, body);
    } catch (e) {
      const msg = String((e as Error).message ?? e);
      const again = !msg.startsWith("LP refused:") || msg === "LP refused: swap is busy" || retry(msg);
      if (!again || Date.now() > end) throw e;
      log(`${path} sent again after: ${msg.slice(0, 120)}`);
      await sleep(pauseMs);
    }
  }
}

export interface TakerConfig {
  network: Network;
  /** HyperCore key: escrow signer and leader. Use a key for nothing else (its nonces must stay low). */
  coreKey: Hex;
  elysium: WalletClient<Transport, Chain, Account>;
  publicClient: PublicClient;
  lock: Address;
  clock: Clock;
  send: Send;
  log: Log;
  /** Journal file (kept 0600): escrow keys, secrets and signatures of every swap. Never delete it. */
  journal: string;
  /** Bounds the taker accepts for a quote's timing. */
  limits?: { maxRefundAfterMs: number; maxLockSeconds: number; minClaimWindowMs: number };
  /** How long after seeing the escrow converted its first claim is sent (tests set it lower). */
  settleMs?: number;
}

// --- journal ---

export interface ToCoreRecord {
  dir: "toCore";
  id: string;
  /**
   * lost: the escrow was empty before the taker's claim was sent (it came too late).
   * unconfirmed: a claim was sent before a restart and the escrow is empty; whether that claim
   * or the LP's refund took it is not known here.
   */
  stage: "locking" | "claiming" | "done" | "refunded" | "abandoned" | "lost" | "unconfirmed";
  escrow: Address;
  lpCore: Address;
  usdc: string;
  refundNonce: number;
  claimNonce: number;
  presig: Hex;
  /** The LP's pre-signatures for every nonce of the claim (claimNonces); presig is the first. */
  presigs?: Hex[];
  lockId: Hex;
  deadline: string;
  fromBlock: string;
  claimSent?: boolean;
  /** When the taker saw the escrow converted (escrowReady); the claim is sent MULTISIG_SETTLE_MS later. */
  readyAt?: number;
  /** Which of the claim's nonces is sent next: a later run goes on from there, not from the first. */
  claimTry?: number;
}

export interface ToElysiumRecord {
  dir: "toElysium";
  id: string;
  stage: "opening" | "funded" | "presigned" | "done" | "refunded";
  escrow: Address;
  escrowKey: Hex;
  secret: Hex;
  usdc: string;
  refundNonce: number;
  lpCore: Address;
  refundSigs: [Signature, Signature];
  /** Nonce the LP picked for its claim, and its deadline for the pre-signature. */
  claimNonce: number;
  presigBy?: number;
  token: Address;
  minNet: string;
  fromBlock: string;
  lockId?: Hex;
  deadline?: string;
}

/** Written before the taker signs anything for an escrow, so no escrow is ever signed for twice. */
export interface SigningRecord {
  dir: "signing";
  id: string;
  stage: "abandoned";
  escrow: Address;
}

export type TakerRecord = ToCoreRecord | ToElysiumRecord | SigningRecord;
const FINAL = ["done", "refunded", "abandoned", "lost", "unconfirmed"];

export function readJournal(path: string): TakerRecord[] {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as TakerRecord[]) : [];
}

/** Adds or replaces a record; the file is replaced atomically and synced before this returns. */
export function saveRecord(path: string, rec: TakerRecord) {
  const all = readJournal(path).filter((r) => r.id !== rec.id);
  all.push(rec);
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  writeSync(fd, JSON.stringify(all, null, 1));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(tmp, path);
  const dir = openSync(dirname(path), "r");
  fsyncSync(dir);
  closeSync(dir);
}

/**
 * Records `escrow` for swap `id` before any signature for it or its address leaves the taker. An
 * escrow already in the journal is refused: a signature for one swap must never move another's.
 */
export function reserveEscrow(path: string, id: string, escrow: Address) {
  const all = readJournal(path);
  // Quote ids come from the LP; a reused one must never replace an earlier record.
  if (all.some((r) => r.id === id)) throw new Error("quote id was used before");
  if (all.some((r) => r.escrow.toLowerCase() === escrow.toLowerCase())) throw new Error("escrow was used before");
  saveRecord(path, { dir: "signing", id, stage: "abandoned", escrow });
}

// --- helpers ---

const LIMITS = { maxRefundAfterMs: 30 * 60_000, maxLockSeconds: 600, minClaimWindowMs: 4 * 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const units = (v: string) => parseUnits(v, 8);
const sending = new WeakMap<object, Promise<unknown>>();

/** Sends one Elysium transaction at a time per wallet and waits for it to be mined. */
function serialTx(cfg: TakerBase, fn: () => Promise<Hex | null>): Promise<Hex | null> {
  const send = async () => {
    const hash = await fn();
    if (!hash) return null; // nothing to send after all
    const r = await cfg.publicClient.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`transaction ${hash} reverted`);
    return hash;
  };
  const run = (sending.get(cfg.elysium) ?? Promise.resolve()).then(send, send);
  sending.set(cfg.elysium, run.catch(() => undefined));
  return run;
}

/** A transaction of nothing in the taker's queue: a new block on an idle chain. */
const poke = (cfg: TakerBase) => () =>
  serialTx(cfg, async () =>
    (await headIsStale(cfg.publicClient)) ? cfg.elysium.sendTransaction({ to: cfg.elysium.account.address, value: 0n }) : null,
  );

/** A quote must have this long left when it is held. */
const MIN_QUOTE_LIFE_MS = 30_000;
/**
 * Before the taker pays, the LP must leave it this long to pay (activation and escrow funding took
 * a few seconds on testnet) and this long until its deadline for the swap's next step.
 */
const MIN_PAY_MS = 15_000;
const MIN_DEADLINE_MS = 60_000;
/** Refusals that a full or short LP gives while other swaps' funds are set aside; they pass. */
const transient = (msg: string) => /^LP refused: (LP is busy|LP lacks )/.test(msg);

/** A swap given up before the taker paid or signed anything that moves its funds; another LP can be tried. */
export class NotTaken extends Error {}

/** Runs the steps before the taker pays; any failure there is a NotTaken. */
async function beforePaying<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw e instanceof NotTaken ? e : new NotTaken(String((e as Error).message ?? e));
  }
}

/** What the LP holds on Elysium of `token`. */
const elysiumBalance = (cfg: TakerBase, token: Address, owner: Address) =>
  token.toLowerCase() === HYPE
    ? cfg.publicClient.getBalance({ address: owner })
    : cfg.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner] });

function readQuote(raw: unknown, req: QuoteRequest, now: number, limits: typeof LIMITS): Quote {
  const lp = field<Quote["lp"]>(raw, "lp", (v) => !!v && typeof v === "object");
  const timing = field<Timing>(raw, "timing", (v) => !!v && typeof v === "object");
  const q: Quote = {
    id: field(raw, "id", (v) => typeof v === "string" && /^[0-9a-f]{32}$/.test(v)),
    dir: field(raw, "dir", (v) => v === req.dir),
    token: field(raw, "token", (v) => typeof v === "string" && v.toLowerCase() === req.token.toLowerCase()),
    usdc: field(raw, "usdc", (v) => v === req.usdc),
    amount: field(raw, "amount", isUint),
    lp: {
      core: field(lp, "core", isAddr),
      key: field(lp, "key", isHex(33)),
      elysium: field(lp, "elysium", isAddr),
    },
    expiresAt: field(raw, "expiresAt", isNonce),
    timing: {
      refundAfterMs: field(timing, "refundAfterMs", isNonce),
      lockSeconds: field(timing, "lockSeconds", isNonce),
      claimWindowMs: field(timing, "claimWindowMs", isNonce),
    },
    refundNonce: field(raw, "refundNonce", isNonce),
  };
  if (req.dir === "toElysium" && raw && typeof raw === "object" && "gasDrop" in raw) q.gasDrop = field(raw, "gasDrop", (v) => typeof v === "boolean");
  if (req.dir === "toCore") {
    q.escrow = field(raw, "escrow", isAddr);
    q.point = field(raw, "point", isHex(33));
    addressOf(q.point!); // a valid point
  }
  if (addressOf(q.lp.key).toLowerCase() !== q.lp.core.toLowerCase()) throw new Error("LP key does not match its address");
  if (q.expiresAt <= now) throw new Error("quote expired");
  const t = q.timing;
  if (t.refundAfterMs > limits.maxRefundAfterMs || t.lockSeconds > limits.maxLockSeconds || t.claimWindowMs < limits.minClaimWindowMs) {
    throw new Error("quote timing outside the taker's limits");
  }
  if (t.lockSeconds * 1000 + t.claimWindowMs > t.refundAfterMs) throw new Error("quote leaves no claim window");
  const opens = q.refundNonce - DAY_MS;
  if (Math.abs(opens - (now + t.refundAfterMs)) > 120_000) throw new Error("refund nonce does not match the quote timing");
  return q;
}

function request(cfg: TakerBase, dir: QuoteRequest["dir"], token: Address, usdc: string): QuoteRequest & { nonce: string } {
  const core = privateKeyToAccount(cfg.coreKey);
  // The nonce makes each request, and so each signed quote, unique: an old one cannot be served again.
  const nonce = randomBytes(16).toString("hex");
  return { dir, token, usdc, taker: { core: core.address, key: compressKey(core.publicKey), elysium: cfg.elysium.account.address }, nonce };
}

/** Everything a taker needs except the LP it talks to. */
export type TakerBase = Omit<TakerConfig, "send">;

/** Asks one LP for a quote and checks it against the request and the taker's limits. */
export async function quoteFrom(cfg: TakerBase, send: Send, dir: QuoteRequest["dir"], token: Address, usdc: string): Promise<Quote> {
  const req = request(cfg, dir, token, usdc);
  return readQuote(await send("/quote", req), req, cfg.clock.now(), cfg.limits ?? LIMITS);
}

// --- toCore: pay on Elysium, receive USDC on HyperCore ---

/**
 * Pays `token` on Elysium and receives `usdc` on HyperCore. Returns "swapped" when the USDC
 * arrived, or "refunded" when the LP never claimed and the lock came back.
 */
export async function swapToCore(cfg: TakerConfig, o: { token: Address; usdc: string; maxAmount: bigint }): Promise<string> {
  return takeToCore(cfg, await quoteFrom(cfg, cfg.send, "toCore", o.token, o.usdc), o);
}

/** Takes a toCore quote from the LP behind cfg.send. */
export async function takeToCore(cfg: TakerConfig, q: Quote, o: { token: Address; maxAmount: bigint }): Promise<string> {
  const core = privateKeyToAccount(cfg.coreKey);
  const amount = BigInt(q.amount);
  const escrow = q.escrow!;
  let fundBy = 0;
  await beforePaying(async () => {
    if (q.dir !== "toCore" || q.token.toLowerCase() !== o.token.toLowerCase()) throw new Error("quote is for another swap");
    if (amount > o.maxAmount) throw new Error(`quote asks ${amount}, more than ${o.maxAmount}`);
    if (escrow.toLowerCase() === core.address.toLowerCase()) throw new Error("bad escrow");
    if (await multiSigSigners(cfg.network, escrow)) throw new Error("the quoted escrow already exists");
    if (q.expiresAt - cfg.clock.now() < MIN_QUOTE_LIFE_MS) throw new Error("quote expires too soon to take");
    // The LP sets its USDC aside for this swap before the taker pays the escrow's activation.
    const held = await cfg.send("/hold", { id: q.id });
    const now = cfg.clock.now();
    if (field<number>(held, "payBy", isNonce) - now < MIN_PAY_MS) throw new Error("hold ends too soon to take");
    fundBy = field<number>(held, "fundBy", isNonce);
    if (fundBy - now < MIN_DEADLINE_MS) throw new Error("LP's funding deadline is too soon");
    if (units(await withdrawable(cfg.network, q.lp.core)) < units(q.usdc)) throw new Error("LP lacks USDC on HyperCore");
    reserveEscrow(cfg.journal, q.id, escrow);
  });
  // The taker pays the escrow's new-account fee; the LP funds only an activated escrow.
  await activateEscrow({ network: cfg.network, funder: core, escrow, clock: cfg.clock, log: cfg.log });

  // The refund lets the LP take its own USDC back after τ; nothing more of the taker's is at stake yet.
  // The taker leads the claim, so it picks the claim's nonce.
  const refund = sendUsdc(cfg.network, q.lp.core, q.usdc, q.refundNonce);
  // The claim's later tries use the next nonces, kept from the clock for it.
  const claimNonce = cfg.clock.now(CLAIM_NONCES);
  const body = { id: q.id, signature: await signInner(core, refund, escrow, q.lp.core), claimNonce };
  // A busy or short LP is asked again until its funding deadline: other holds lapse within seconds.
  const res = await sendAgainOnLoss(cfg.send, "/refund", body, cfg.log, 5 * 60_000, 5_000, (m) => transient(m) && cfg.clock.now() < fundBy);
  const presigs = field<Hex[]>(res, "presigs", isPresigs);
  const presig = presigs[0]!;
  // The LP signs the lock's terms, so the lock counts toward its record in BiloaLock.
  const deadline = BigInt(field<string>(res, "deadline", isUint));
  const lockSig = field<Hex>(res, "lockSig", isHex(65));
  claimNonces(claimNonce).forEach((n, i) => {
    const claim = sendUsdc(cfg.network, core.address, q.usdc, n);
    if (!verifyPresig(q.lp.key, q.lp.core, q.point!, innerDigest(claim, escrow, core.address), presigs[i]!)) {
      throw new Error("LP pre-signature does not verify");
    }
  });
  const point = addressOf(q.point!);
  const terms = { payer: cfg.elysium.account.address, token: o.token, amount, point, deadline };
  const signer = await termsSigner(await cfg.publicClient.getChainId(), cfg.lock, terms, lockSig);
  if (signer?.toLowerCase() !== q.lp.elysium.toLowerCase()) throw new Error("LP lock signature does not verify");
  await escrowReady(cfg.network, escrow, [q.lp.core, core.address], q.usdc);
  const readyAt = Date.now();

  const head = await freshHead(cfg.publicClient, poke(cfg));
  // The lock must land with the contract's claim window left (with a minute to spare), must not
  // hold the taker's funds longer than quoted, and must end with time for the taker's claim
  // before the LP's refund.
  if (head.timestamp + MIN_CLAIM_WINDOW + 60n > deadline) throw new Error("too late to lock safely");
  if (deadline > head.timestamp + BigInt(q.timing.lockSeconds) + 60n) throw new Error("LP deadline is later than quoted");
  if (lockEndsMs(head.timestamp, cfg.clock, deadline) + q.timing.claimWindowMs > q.refundNonce - DAY_MS) throw new Error("too late to lock safely");
  const rec: ToCoreRecord = {
    dir: "toCore",
    id: q.id,
    stage: "locking",
    escrow,
    lpCore: q.lp.core,
    usdc: q.usdc,
    refundNonce: q.refundNonce,
    claimNonce,
    presig,
    presigs,
    lockId: lockId(cfg.elysium.account.address, q.lp.elysium, o.token, amount, point, deadline),
    deadline: deadline.toString(),
    fromBlock: head.number.toString(),
    readyAt,
  };
  let sending = false;
  try {
    // Approval and lock are one job of the queue, so no other swap's approval lands in between.
    await serialTx(cfg, () =>
      approveAndLock(cfg.publicClient, cfg.elysium, cfg.lock, { payee: q.lp.elysium, token: o.token, amount, point, deadline, payeeSig: lockSig }, (approvedAt) => {
        // The approval took a block; the lock must still land inside the claim window.
        if (approvedAt !== null && approvedAt + MIN_CLAIM_WINDOW + 15n > deadline) throw new Error("too late to lock safely");
        saveRecord(cfg.journal, rec);
        sending = true;
      }),
    );
    cfg.log(`locked ${amount} for ${q.lp.elysium} until ${deadline} (lock ${rec.lockId})`);
  } catch (e) {
    if (!sending) throw e;
    // The lock may still have landed; the lock's state decides what happens next.
    cfg.log(`lock transaction: ${String(e).slice(0, 200)}`);
  }
  // The LP also finds the lock on its own; a failed notice changes nothing.
  await cfg.send("/locked", { id: q.id, deadline: rec.deadline }).catch((e) => cfg.log(`LP notice failed: ${String(e)}`));
  return finishToCore(cfg, rec);
}

/** Waits for the LP's claim and takes the escrow, or refunds the lock after its deadline. */
export async function finishToCore(cfg: TakerBase, rec: ToCoreRecord): Promise<string> {
  const core = privateKeyToAccount(cfg.coreKey);
  const set = (stage: ToCoreRecord["stage"]) => saveRecord(cfg.journal, Object.assign(rec, { stage }));
  if (rec.stage === "locking") {
    for (;;) {
      const state = (await readLock(cfg.publicClient, cfg.lock, rec.lockId)).state;
      if (state === LockState.Claimed) break;
      if (state === LockState.Refunded) {
        set("refunded");
        cfg.log("LP did not claim; lock refunded");
        return "refunded";
      }
      if (pastDeadline(BigInt(rec.deadline))) {
        // Past the deadline the lock can only be refunded; a lock that never landed stays None.
        // A fresh block is past the deadline too, so the refund's gas estimate sees it expired.
        await freshHead(cfg.publicClient, poke(cfg));
        // Read twice, 10 s apart: one node behind the others must not make a lock look absent.
        const none = async () => (await readLock(cfg.publicClient, cfg.lock, rec.lockId)).state === LockState.None;
        if ((await none()) && (await sleep(10_000), await none())) {
          set("abandoned");
          return "abandoned";
        }
        const id = rec.lockId;
        await serialTx(cfg, () => cfg.elysium.writeContract({ address: cfg.lock, abi: LOCK_ABI, functionName: "refund", args: [id] })).catch(
          (e) => cfg.log(`lock refund: ${String(e).slice(0, 200)}`),
        );
      }
      await sleep(2_000);
    }
    set("claiming");
  }
  if (rec.stage !== "claiming") return rec.stage;

  const secret = await revealedSecret(cfg.publicClient, cfg.lock, rec.lockId, BigInt(rec.fromBlock));
  if (!secret) throw new Error("claimed lock without a secret");
  const users = [rec.lpCore, core.address];
  const nonces = claimNonces(rec.claimNonce).slice(0, rec.presigs?.length ?? 1);
  const presigs = rec.presigs ?? [rec.presig];
  // A new escrow refuses actions at first, and a refused claim's nonce is held back for minutes:
  // the first send waits until the escrow is settled, and each wait HyperCore asks for moves on to
  // the claim's next nonce after CLAIM_RETRY_MS. Transport errors are tried again at once with the
  // same one; past WAIT_LIMIT_MS a later run takes over.
  await sleep((rec.readyAt ?? Date.now()) + (cfg.settleMs ?? MULTISIG_SETTLE_MS) - Date.now());
  const waitEnd = Date.now() + WAIT_LIMIT_MS;
  for (let k = rec.claimTry ?? 0; ; ) {
    const claim = sendUsdc(cfg.network, core.address, rec.usdc, nonces[k % nonces.length]!);
    const lpSig = complete(presigs[k % nonces.length]!, secret, innerDigest(claim, rec.escrow, core.address), rec.lpCore);
    const own = await signInner(core, claim, rec.escrow, core.address);
    if (units(await withdrawable(cfg.network, rec.escrow)) < units(rec.usdc)) {
      if (rec.claimSent) {
        set("unconfirmed");
        cfg.log("escrow already empty after a claim sent before a restart");
        return "unconfirmed";
      }
      set("lost");
      throw new Error("the escrow was emptied before the claim was sent");
    }
    if (!rec.claimSent) saveRecord(cfg.journal, Object.assign(rec, { claimSent: true }));
    try {
      await submitTransfer({ network: cfg.network, leader: core, escrow: rec.escrow, users, action: claim, signatures: [lpSig, own] });
      break;
    } catch (e) {
      const wait = isWait(e);
      if (isRefusal(e) && !wait) throw e;
      if (wait && Date.now() > waitEnd) throw e;
      if (wait) saveRecord(cfg.journal, Object.assign(rec, { claimTry: ++k }));
      cfg.log(`claim submit: ${String(e).slice(0, 200)}; retrying${wait ? ` with nonce ${nonces[k % nonces.length]}` : ""}`);
      await sleep(wait ? CLAIM_RETRY_MS : 3_000);
    }
  }
  const end = Date.now() + 90_000;
  while (units(await withdrawable(cfg.network, rec.escrow)) >= units(rec.usdc)) {
    if (Date.now() > end) throw new Error("escrow still full after the claim");
    await sleep(2_000);
  }
  set("done");
  cfg.log(`received ${rec.usdc} USDC on HyperCore`);
  return "swapped";
}

// --- toElysium: pay USDC on HyperCore, receive on Elysium ---

/**
 * Pays `usdc` on HyperCore and receives `token` on Elysium. Returns "swapped" when the token
 * was claimed, or "refunded" when the LP never locked and the escrow came back.
 */
export async function swapToElysium(cfg: TakerConfig, o: { token: Address; usdc: string; minNet: bigint }): Promise<string> {
  return takeToElysium(cfg, await quoteFrom(cfg, cfg.send, "toElysium", o.token, o.usdc), o);
}

/** Takes a toElysium quote from the LP behind cfg.send. */
export async function takeToElysium(cfg: TakerConfig, q: Quote, o: { token: Address; minNet: bigint }): Promise<string> {
  if (q.dir !== "toElysium" || q.token.toLowerCase() !== o.token.toLowerCase()) throw new NotTaken("quote is for another swap");
  if (netOfFee(BigInt(q.amount)) < o.minNet) throw new NotTaken("quote pays less than the minimum");
  // The taker sends the claim itself: it holds the gas, or the LP sends it when it locks.
  if (!q.gasDrop && (await cfg.publicClient.getBalance({ address: cfg.elysium.account.address })) < (await claimGasCost(cfg.publicClient))) {
    throw new NotTaken("the wallet lacks HYPE for the claim and this LP sends none");
  }
  const rec = await openToElysium(cfg, q, o.token, o.minNet);
  if (rec.stage !== "funded") return finishToElysium(cfg, rec);

  // The LP leads the claim and picked its nonce in /escrow.
  // One pre-signature for each nonce of the LP's claim; only one can take the escrow.
  const pres = claimNonces(rec.claimNonce).map((n) =>
    presign(cfg.coreKey, pointOf(rec.secret), innerDigest(sendUsdc(cfg.network, q.lp.core, q.usdc, n), rec.escrow, q.lp.core)),
  );
  try {
    // A busy or short LP is asked again until its pre-signature deadline.
    const by = rec.presigBy ?? 0;
    const locked = await sendAgainOnLoss(cfg.send, "/presig", { id: q.id, presig: pres[0], presigs: pres }, cfg.log, 5 * 60_000, 5_000, (m) => transient(m) && cfg.clock.now() < by);
    const deadline = field<string>(locked, "deadline", isUint);
    const id = lockId(q.lp.elysium, cfg.elysium.account.address, o.token, BigInt(q.amount), addressOf(pointOf(rec.secret)), BigInt(deadline));
    saveRecord(cfg.journal, Object.assign(rec, { stage: "presigned", lockId: id, deadline }));
  } catch (e) {
    cfg.log(`LP did not lock: ${String(e).slice(0, 200)}`);
  }
  return finishToElysium(cfg, rec);
}

/**
 * Takes a toElysium quote up to a funded 2-of-2 escrow: the LP's refund signature is checked
 * and journaled with the escrow key and the secret before any USDC moves. Exported for tests
 * that stop a swap at this point.
 */
export async function openToElysium(
  cfg: TakerConfig,
  q: Quote,
  token: Address,
  minNet: bigint,
): Promise<ToElysiumRecord> {
  const core = privateKeyToAccount(cfg.coreKey);
  const escrowKey = generatePrivateKey();
  const escrow = privateKeyToAccount(escrowKey).address;
  const secret = newSecret();
  const refund = sendUsdc(cfg.network, core.address, q.usdc, q.refundNonce);
  // The LP sets its tokens aside for this swap in /escrow, before the taker funds the escrow.
  const { lpSig, claimNonce, presigBy } = await beforePaying(async () => {
    reserveEscrow(cfg.journal, q.id, escrow);
    const res = await cfg.send("/escrow", { id: q.id, escrow, point: pointOf(secret) });
    const lpSig = field<Signature>(res, "refundSignature", isSig);
    const claimNonce = field<number>(res, "claimNonce", isNonce);
    const now = cfg.clock.now();
    if (field<number>(res, "payBy", isNonce) - now < MIN_PAY_MS) throw new Error("escrow window ends too soon to fund");
    const presigBy = field<number>(res, "presigBy", isNonce);
    if (presigBy - now < MIN_DEADLINE_MS) throw new Error("LP's pre-signature deadline is too soon");
    const digest = innerDigest(refund, escrow, core.address);
    const signer = await recoverAddress({ hash: digest, signature: serializeSignature({ r: lpSig.r, s: lpSig.s, v: BigInt(lpSig.v) }) });
    if (signer.toLowerCase() !== q.lp.core.toLowerCase()) throw new Error("LP refund signature does not verify");
    if ((await elysiumBalance(cfg, token, q.lp.elysium)) < BigInt(q.amount)) throw new Error("LP lacks the token on Elysium");
    return { lpSig, claimNonce, presigBy };
  });
  const rec = {
    dir: "toElysium" as const,
    id: q.id,
    stage: "opening" as ToElysiumRecord["stage"],
    escrow,
    escrowKey,
    secret,
    usdc: q.usdc,
    refundNonce: q.refundNonce,
    lpCore: q.lp.core,
    refundSigs: [lpSig, await signInner(core, refund, escrow, core.address)] as [Signature, Signature],
    token,
    minNet: minNet.toString(),
    fromBlock: (await cfg.publicClient.getBlockNumber({ cacheTime: 0 })).toString(),
    claimNonce,
    presigBy,
  };
  saveRecord(cfg.journal, rec);
  try {
    await openEscrow({ network: cfg.network, funder: core, escrowKey, users: [q.lp.core, core.address], amount: q.usdc, clock: cfg.clock, log: cfg.log });
  } catch (e) {
    cfg.log(`escrow setup failed: ${String(e).slice(0, 200)}`);
    return rec;
  }
  saveRecord(cfg.journal, Object.assign(rec, { stage: "funded" }));
  return rec;
}

/** Claims the LP's lock, or brings the escrow back: at once if it was never converted, else after τ. */
export async function finishToElysium(cfg: TakerBase, rec: ToElysiumRecord): Promise<string> {
  const core = privateKeyToAccount(cfg.coreKey);
  const set = (stage: ToElysiumRecord["stage"]) => saveRecord(cfg.journal, Object.assign(rec, { stage }));
  if (rec.stage === "opening") {
    // Nothing was pre-signed yet, so an unconverted escrow comes back right away.
    if (await drainUnconverted({ network: cfg.network, escrowKey: rec.escrowKey, to: core.address, clock: cfg.clock, log: cfg.log })) {
      set("refunded");
      return "refunded";
    }
    set("funded");
  }
  if (rec.stage === "presigned" && rec.lockId && rec.deadline) {
    const deadline = BigInt(rec.deadline);
    for (;;) {
      const lock = await readLock(cfg.publicClient, cfg.lock, rec.lockId);
      if (lock.state === LockState.Claimed) {
        set("done");
        return "swapped";
      }
      if (lock.state === LockState.Locked) {
        try {
          const id = rec.lockId;
          const secret = rec.secret;
          await serialTx(cfg, () =>
            claimSafely(cfg.publicClient, cfg.elysium, cfg.lock, id, secret, { marginSeconds: 30n, expect: { token: rec.token, minNet: BigInt(rec.minNet) } }),
          );
          set("done");
          cfg.log(`claimed ${netOfFee(lock.amount)} on Elysium`);
          return "swapped";
        } catch (e) {
          // A refused claim sends nothing; a sent one shows up as Claimed on the next read.
          cfg.log(`claim: ${String(e).slice(0, 200)}`);
        }
      }
      // An idle chain's head is old, so the local clock counts too.
      const head = (await cfg.publicClient.getBlock()).timestamp;
      const local = BigInt(Math.floor(Date.now() / 1000));
      if ((head > local ? head : local) + 30n >= deadline) break;
      await sleep(2_000);
    }
  }
  if (rec.stage === "done" || rec.stage === "refunded") return rec.stage;

  // Not claimed: the pre-signed refund brings the escrow back once τ has passed.
  if (units(await withdrawable(cfg.network, rec.escrow)) >= units(rec.usdc)) {
    cfg.log("taking the escrow back after the refund window");
    const refund = sendUsdc(cfg.network, core.address, rec.usdc, rec.refundNonce);
    const users = [rec.lpCore, core.address];
    try {
      await submitRefundWhenOpen({ network: cfg.network, leader: core, escrow: rec.escrow, users, action: refund, signatures: rec.refundSigs, clock: cfg.clock, log: cfg.log });
    } catch (e) {
      if (units(await withdrawable(cfg.network, rec.escrow)) >= units(rec.usdc)) throw e;
    }
  }
  set("refunded");
  return "refunded";
}

/** Finishes every swap in the journal that a crash or an error left open, on chain: the LP is not needed. */
export async function resumeSwaps(cfg: TakerBase): Promise<{ id: string; result: string }[]> {
  const open = readJournal(cfg.journal).filter((r): r is ToCoreRecord | ToElysiumRecord => r.dir !== "signing" && !FINAL.includes(r.stage));
  const done = await Promise.allSettled(open.map((r) => (r.dir === "toCore" ? finishToCore(cfg, r) : finishToElysium(cfg, r))));
  return done.map((d, i) => ({ id: open[i]!.id, result: d.status === "fulfilled" ? d.value : `failed: ${String(d.reason).slice(0, 200)}` }));
}
