// BiloaLock and BiloaRegistry on Elysium.
import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  encodeAbiParameters,
  keccak256,
  parseAbi,
} from "viem";
import { addressOf, pointOf } from "./core.js";
import { checkEndpoint } from "./endpoint.js";

export const LOCK_ABI = parseAbi([
  "function lock(address payee, address token, uint256 amount, address point, uint256 deadline) payable returns (bytes32 id)",
  "function claim(bytes32 id, uint256 secret)",
  "function refund(bytes32 id)",
  "function sendFees(address token)",
  "function pointOf(uint256 secret) pure returns (address)",
  "function locks(bytes32 id) view returns (address payer, uint48 deadline, uint8 state, address payee, address token, uint256 amount, address point)",
  "function fees(address token) view returns (uint256)",
  "function usdc() view returns (address)",
  "function maxUsdc() view returns (uint256)",
  "function maxHype() view returns (uint256)",
  "function FEE_BPS() view returns (uint256)",
  "event Locked(bytes32 indexed id, address indexed payer, address indexed payee, address token, uint256 amount, address point, uint256 deadline)",
  "event Claimed(bytes32 indexed id, uint256 secret, uint256 fee)",
  "event Refunded(bytes32 indexed id)",
  "event FeesSent(address indexed token, uint256 amount)",
]);

export const REGISTRY_ABI = parseAbi([
  "function register(string endpoint)",
  "function unregister()",
  "function count() view returns (uint256)",
  "function list(uint256 start, uint256 limit) view returns (address[] lps, string[] endpoints)",
  "function endpointOf(address lp) view returns (string)",
]);

export const HYPE = "0x0000000000000000000000000000000000000000" as const;
export const FEE_BPS = 3n;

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
  const [payer, deadline, state, payee, token, amount, point] = await client.readContract({
    address: lock,
    abi: LOCK_ABI,
    functionName: "locks",
    args: [id],
    blockNumber,
  });
  return { payer, deadline: BigInt(deadline), state: state as LockState, payee, token, amount, point };
}

export interface ClaimOptions {
  /** Refuse to send when fewer seconds than this remain before the deadline. */
  marginSeconds: bigint;
  /** The terms the claimer agreed to; a lock with other terms is never claimed. */
  expect: { token: Address; minNet: bigint };
  /** Refuse when the RPC's head block is older than this (default 15 s). */
  maxHeadLagSeconds?: bigint;
}

/**
 * Claims a lock by revealing `secret`. A claim that lands late still reveals the secret in its
 * calldata, so it is only sent to a lock that pays the claimer the agreed terms, with
 * `marginSeconds` left by both the chain's and the local clock, after a successful simulation.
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
  const head = await client.getBlock();
  const local = BigInt(Math.floor(Date.now() / 1000));
  if (local - head.timestamp > maxHeadLagSeconds) throw new Error("RPC head is stale");
  const now = head.timestamp > local ? head.timestamp : local;
  if (now + marginSeconds >= info.deadline) throw new Error("too close to the deadline to claim safely");
  const { request } = await client.simulateContract({
    account: wallet.account,
    address: lock,
    abi: LOCK_ABI,
    functionName: "claim",
    args: [id, BigInt(secret)],
  });
  const gas = await client.estimateContractGas(request);
  return wallet.writeContract({ ...request, gas: gas * 2n });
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
 * Anyone can register, so entries past `max` are ignored and unsafe endpoints are dropped.
 */
export async function listLps(
  client: PublicClient,
  registry: Address,
  { pageSize = 100n, max = 1000n }: { pageSize?: bigint; max?: bigint } = {},
): Promise<{ lp: Address; endpoint: URL }[]> {
  if (pageSize <= 0n) throw new Error("pageSize must be positive");
  const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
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
