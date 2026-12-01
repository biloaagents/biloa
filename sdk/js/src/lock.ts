// BiloaLock and BiloaRegistry on Elysium.
import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
  type WalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  hashTypedData,
  keccak256,
  parseAbi,
  recoverAddress,
} from "viem";
import { addressOf, pointOf } from "./core.js";
import { checkEndpoint } from "./endpoint.js";

export const LOCK_ABI = parseAbi([
  "function lock(address payee, address token, uint256 amount, address point, uint256 deadline, bytes payeeSig) payable returns (bytes32 id)",
  "function claim(bytes32 id, uint256 secret)",
  "function refund(bytes32 id)",
  "function sendFees(address token)",
  "function pointOf(uint256 secret) pure returns (address)",
  "function locks(bytes32 id) view returns (address payer, uint48 deadline, uint8 state, bool signed, address payee, address token, uint256 amount, address point)",
  "function records(address payee) view returns (uint64 claimed, uint64 expired, uint48 lastExpiry)",
  "function hashTerms(address payer, address token, uint256 amount, address point, uint256 deadline) view returns (bytes32)",
  "function MIN_CLAIM_WINDOW() view returns (uint256)",
  "function fees(address token) view returns (uint256)",
  "function usdc() view returns (address)",
  "function maxUsdc() view returns (uint256)",
  "function maxHype() view returns (uint256)",
  "function FEE_BPS() view returns (uint256)",
  "event Locked(bytes32 indexed id, address indexed payer, address indexed payee, address token, uint256 amount, address point, uint256 deadline, bool signed)",
  "event Claimed(bytes32 indexed id, uint256 secret, uint256 fee)",
  "event Refunded(bytes32 indexed id)",
  "event FeesSent(address indexed token, uint256 amount)",
  "error BadAddress()",
  "error UnsupportedToken()",
  "error BadAmount()",
  "error OverCap()",
  "error BadDeadline()",
  "error Exists()",
  "error NotLocked()",
  "error Expired()",
  "error NotExpired()",
  "error BadSecret()",
  "error BadSignature()",
  "error TransferFailed()",
]);

export const REGISTRY_ABI = parseAbi([
  "function register(string endpoint)",
  "function unregister()",
  "function count() view returns (uint256)",
  "function list(uint256 start, uint256 limit) view returns (address[] lps, string[] endpoints)",
  "function endpointOf(address lp) view returns (string)",
  "function lock() view returns (address)",
]);

export const HYPE = "0x0000000000000000000000000000000000000000" as const;
export const FEE_BPS = 3n;
/** Seconds a signed lock must leave its payee to claim (BiloaLock.MIN_CLAIM_WINDOW). */
export const MIN_CLAIM_WINDOW = 120n;
/**
 * Gas a payee's claim on Elysium may take: claimSafely sends the claim with twice its estimate and
 * may first send transactions of nothing for a fresh block. The claim's estimate was about 96,000
 * on Elysium testnet; an Arbitrum Orbit chain adds its parent chain's data cost to the gas units,
 * so this leaves room several times over.
 */
export const CLAIM_GAS = 1_000_000n;
/** HYPE a claim needs at the chain's fee cap now: what the payee must hold to claim. */
export async function claimGasCost(client: PublicClient): Promise<bigint> {
  return CLAIM_GAS * (await client.estimateFeesPerGas()).maxFeePerGas;
}
const HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export enum LockState {
  None = 0,
  Locked = 1,
  Claimed = 2,
  Refunded = 3,
}

export interface LockInfo {
  payer: Address;
  deadline: bigint;
  state: LockState;
  signed: boolean;
  payee: Address;
  token: Address;
  amount: bigint;
  point: Address;
}

/** Same id BiloaLock.lock computes. */
export function lockId(payer: Address, payee: Address, token: Address, amount: bigint, point: Address, deadline: bigint): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }],
      [payer, payee, token, amount, point, deadline],
    ),
  );
}

/** What the payee receives after the protocol fee. */
export function netOfFee(amount: bigint): bigint {
  return amount - (amount * FEE_BPS) / 10_000n;
}

export async function readLock(client: PublicClient, lock: Address, id: Hex, blockNumber?: bigint): Promise<LockInfo> {
  const [payer, deadline, state, signed, payee, token, amount, point] = await client.readContract({
    address: lock,
    abi: LOCK_ABI,
    functionName: "locks",
    args: [id],
    blockNumber,
  });
  return { payer, deadline: BigInt(deadline), state: state as LockState, signed, payee, token, amount, point };
}

/** The terms a payee signs so that a lock counts toward its record. */
export interface LockTerms {
  payer: Address;
  token: Address;
  amount: bigint;
  point: Address;
  deadline: bigint;
}

function typedTerms(chainId: number, lock: Address, t: LockTerms) {
  return {
    domain: { name: "BiloaLock", version: "1", chainId, verifyingContract: lock },
    types: {
      Terms: [
        { name: "payer", type: "address" },
        { name: "token", type: "address" },
        { name: "amount", type: "uint256" },
        { name: "point", type: "address" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Terms",
    message: t,
  } as const;
}

/** Same digest as BiloaLock.hashTerms. */
export const termsDigest = (chainId: number, lock: Address, t: LockTerms): Hex => hashTypedData(typedTerms(chainId, lock, t));

export function signTerms(account: LocalAccount, chainId: number, lock: Address, t: LockTerms): Promise<Hex> {
  return account.signTypedData(typedTerms(chainId, lock, t));
}

/** Signer of `sig` over the terms, with the contract's rules (65 bytes, low s, v 27 or 28); null if it breaks them. */
export async function termsSigner(chainId: number, lock: Address, t: LockTerms, sig: Hex): Promise<Address | null> {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) return null;
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = parseInt(sig.slice(130), 16);
  if (s > HALF_N || (v !== 27 && v !== 28)) return null;
  return recoverAddress({ hash: termsDigest(chainId, lock, t), signature: sig });
}

/** A payee's record in BiloaLock: signed locks it claimed, and those left to expire. */
export interface LpRecord {
  claimed: bigint;
  expired: bigint;
  /** Deadline (unix seconds) of its latest expired lock, 0 if none. */
  lastExpiry: bigint;
}

export async function readRecord(client: PublicClient, lock: Address, payee: Address, blockNumber?: bigint): Promise<LpRecord> {
  const [claimed, expired, lastExpiry] = await client.readContract({ address: lock, abi: LOCK_ABI, functionName: "records", args: [payee], blockNumber });
  return { claimed: BigInt(claimed), expired: BigInt(expired), lastExpiry: BigInt(lastExpiry) };
}

const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));

/** Sends a transaction of nothing to the wallet's own address and waits for it: a new block. */
export async function selfTx(client: PublicClient, wallet: WalletClient<Transport, Chain, Account>): Promise<void> {
  const hash = await wallet.sendTransaction({ to: wallet.account.address, value: 0n });
  if ((await client.waitForTransactionReceipt({ hash, timeout: 60_000 })).status !== "success") throw new Error("self transaction failed");
}

/**
 * Locks `amount` of `token` for `payee`. An ERC-20 is first approved for exactly `amount`, and
 * `beforeLock` runs between the two with the approval's block time (null for HYPE). Run the whole
 * call as one job of the wallet's transaction queue: an approval sets the allowance, so another
 * approval landing in between would leave this lock short. Returns the lock's transaction hash.
 */
export async function approveAndLock(
  client: PublicClient,
  wallet: WalletClient<Transport, Chain, Account>,
  lock: Address,
  a: { payee: Address; token: Address; amount: bigint; point: Address; deadline: bigint; payeeSig: Hex },
  beforeLock: (approvedAt: bigint | null) => void | Promise<void> = () => {},
): Promise<Hex> {
  const hype = a.token.toLowerCase() === HYPE;
  let approvedAt: bigint | null = null;
  if (!hype) {
    const hash = await wallet.writeContract({ address: a.token, abi: erc20Abi, functionName: "approve", args: [lock, a.amount] });
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`approval ${hash} reverted`);
    approvedAt = (await client.getBlock({ blockNumber: r.blockNumber })).timestamp;
  }
  await beforeLock(approvedAt);
  return wallet.writeContract({
    address: lock,
    abi: LOCK_ABI,
    functionName: "lock",
    args: [a.payee, a.token, a.amount, a.point, a.deadline, a.payeeSig],
    value: hype ? a.amount : 0n,
  });
}

/** Seconds a head block may lag the local clock before a fresh one is asked for. */
export const HEAD_LAG = 15n;

/** True while the latest block is older than `maxLagSeconds`; a queued poke checks it again before sending. */
export async function headIsStale(client: PublicClient, maxLagSeconds = HEAD_LAG): Promise<boolean> {
  return nowSeconds() - (await client.getBlock()).timestamp > maxLagSeconds;
}

/**
 * The latest block, made fresh when it is older than `maxLagSeconds`. Elysium, an Arbitrum chain,
 * makes blocks only for transactions, so an idle chain's head can be minutes old; `poke` sends one
 * to make a new block. An RPC that is itself behind stays behind and is refused.
 */
export async function freshHead(client: PublicClient, poke: () => Promise<unknown>, maxLagSeconds = HEAD_LAG) {
  let head = await client.getBlock();
  if (nowSeconds() - head.timestamp <= maxLagSeconds) return head;
  await poke();
  head = await client.getBlock();
  if (nowSeconds() - head.timestamp > maxLagSeconds) throw new Error("RPC head is stale");
  return head;
}

/** True once a lock with `deadline` can be refunded in the next block: the local clock is well past it. */
export const pastDeadline = (deadline: bigint, slackSeconds = 20n) => nowSeconds() >= deadline + slackSeconds;

export interface ClaimOptions {
  /** Refuse to send when fewer seconds than this remain before the deadline. */
  marginSeconds: bigint;
  /** The terms the claimer agreed to; a lock with other terms is never claimed. */
  expect: { token: Address; minNet: bigint };
  /** Refuse when the RPC's head block is older than this after a fresh block was asked for (default 15 s). */
  maxHeadLagSeconds?: bigint;
}

/**
 * Claims a lock by revealing `secret`. A claim that lands late still reveals the secret in its
 * calldata, so it is only sent to a lock that pays the claimer the agreed terms, with
 * `marginSeconds` left by both the chain's and the local clock, after a successful simulation.
 * On an idle chain it first sends a transaction of nothing to get a fresh block.
 */
export async function claimSafely(
  client: PublicClient,
  wallet: WalletClient<Transport, Chain, Account>,
  lock: Address,
  id: Hex,
  secret: Hex,
  { marginSeconds, expect, maxHeadLagSeconds = 15n }: ClaimOptions,
): Promise<Hex> {
  const info = await readLock(client, lock, id);
  if (info.state !== LockState.Locked) throw new Error(`lock is not open (state ${info.state})`);
  if (addressOf(pointOf(secret)).toLowerCase() !== info.point.toLowerCase()) throw new Error("secret does not match the lock");
  if (info.payee.toLowerCase() !== wallet.account.address.toLowerCase()) throw new Error("lock does not pay this account");
  if (info.token.toLowerCase() !== expect.token.toLowerCase()) throw new Error("lock holds another token");
  if (netOfFee(info.amount) < expect.minNet) throw new Error("lock pays less than agreed");
  // Sent within the caller's one-at-a-time queue, so the extra transaction cannot race a claim.
  const head = await freshHead(client, () => selfTx(client, wallet), maxHeadLagSeconds);
  // The chain's time as best known: its head, moved on by the local clock since it was read.
  const readAt = nowSeconds();
  const now = () => {
    const local = nowSeconds();
    const chain = head.timestamp + (local - readAt);
    return chain > local ? chain : local;
  };
  if (now() + marginSeconds >= info.deadline) throw new Error("too close to the deadline to claim safely");
  const { request } = await client.simulateContract({
    account: wallet.account,
    address: lock,
    abi: LOCK_ABI,
    functionName: "claim",
    args: [id, BigInt(secret)],
  });
  const gas = await client.estimateContractGas(request);
  // Signed here, then checked against the deadline once more just before it is sent: the calls
  // above may take long on a slow RPC, and a claim landing after the deadline reverts with the
  // secret in its calldata, which hands the counterparty both sides.
  const prepared = await wallet.prepareTransactionRequest({
    account: wallet.account,
    to: lock,
    data: encodeFunctionData({ abi: LOCK_ABI, functionName: "claim", args: [id, BigInt(secret)] }),
    gas: gas * 2n,
    chain: wallet.chain,
  });
  const signed = await wallet.signTransaction(prepared as Parameters<typeof wallet.signTransaction>[0]);
  if (now() + marginSeconds >= info.deadline) throw new Error("too close to the deadline to claim safely");
  return client.sendRawTransaction({ serializedTransaction: signed });
}

/** Reads events in block ranges the RPC accepts: a refused range is halved, down to one block. */
export async function eventsInRange<T>(
  read: (from: bigint, to: bigint) => Promise<T[]>,
  from: bigint,
  to: bigint,
  step = 1000n,
): Promise<T[]> {
  const out: T[] = [];
  let size = step;
  for (let start = from; start <= to; ) {
    const end = start + size - 1n < to ? start + size - 1n : to;
    try {
      out.push(...(await read(start, end)));
      start = end + 1n;
    } catch (e) {
      if (size === 1n) throw e;
      size /= 2n;
    }
  }
  return out;
}

/** The secret revealed by a claim of lock `id`, checked against the lock's point; null while it is open. */
export async function revealedSecret(client: PublicClient, lock: Address, id: Hex, fromBlock: bigint): Promise<Hex | null> {
  const info = await readLock(client, lock, id);
  if (info.state === LockState.Locked) return null;
  if (info.state !== LockState.Claimed) throw new Error(`lock was not claimed (state ${info.state})`);
  const head = await client.getBlockNumber({ cacheTime: 0 });
  const logs = await eventsInRange(
    (from, to) => client.getContractEvents({ address: lock, abi: LOCK_ABI, eventName: "Claimed", args: { id }, fromBlock: from, toBlock: to }),
    fromBlock,
    head,
  );
  const log = logs[0];
  if (!log) throw new Error("lock is claimed but its Claimed log was not found from that block");
  const secret = `0x${log.args.secret!.toString(16).padStart(64, "0")}` as Hex;
  if (addressOf(pointOf(secret)).toLowerCase() !== info.point.toLowerCase()) throw new Error("claimed secret does not match");
  return secret;
}

/**
 * Registered LPs with a usable endpoint, read at one block so pages cannot shift between calls.
 * Anyone can register, so entries past `max` are ignored and unsafe endpoints are dropped. With
 * `lock`, a registry that lists LPs for another lock is refused.
 */
export async function listLps(
  client: PublicClient,
  registry: Address,
  { pageSize = 100n, max = 1000n, lock }: { pageSize?: bigint; max?: bigint; lock?: Address } = {},
): Promise<{ lp: Address; endpoint: URL }[]> {
  if (pageSize <= 0n) throw new Error("pageSize must be positive");
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
  if (lock) {
    const bound = await client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "lock", blockNumber });
    if (bound.toLowerCase() !== lock.toLowerCase()) throw new Error(`registry ${registry} lists LPs for another lock (${bound})`);
  }
  const count = await client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "count", blockNumber });
  const total = count < max ? count : max;
  const out: { lp: Address; endpoint: URL }[] = [];
  for (let start = 0n; start < total; start += pageSize) {
    const [lps, endpoints] = await client.readContract({
      address: registry,
      abi: REGISTRY_ABI,
      functionName: "list",
      args: [start, total - start < pageSize ? total - start : pageSize],
      blockNumber,
    });
    lps.forEach((lp, i) => {
      try {
        out.push({ lp, endpoint: checkEndpoint(endpoints[i]!) });
      } catch {
        // skipped: not a public https endpoint
      }
    });
  }
  return out;
}
