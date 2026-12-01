// HyperCore actions for a 2-of-2 escrow account. Field order and encodings follow the official
// Hyperliquid Python SDK 0.24.1; test/vectors/hyperliquid.json is generated from it.
import { encode } from "@msgpack/msgpack";
import {
  type Address,
  type Hex,
  type LocalAccount,
  bytesToHex,
  concat,
  hashTypedData,
  keccak256,
  numberToHex,
  parseSignature,
  isAddress,
  formatUnits,
  parseUnits,
  recoverAddress,
  serializeSignature,
  zeroAddress,
} from "viem";
import type { Signature } from "./core.js";

export type Network = "Mainnet" | "Testnet";

export const API_URL: Record<Network, string> = {
  Mainnet: "https://api.hyperliquid.xyz",
  Testnet: "https://api.hyperliquid-testnet.xyz",
};

/** Perp USDC as listed by spotMeta (checked 27 Nov 2026). The escrow holds only this. */
export const USDC_TOKEN: Record<Network, string> = {
  Mainnet: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054",
  Testnet: "USDC:0xeb62eee3685fc4c43992febcd9e75443",
};

const SIGNATURE_CHAIN_ID = "0x66eee";

const DOMAIN = {
  name: "HyperliquidSignTransaction",
  version: "1",
  chainId: 0x66eee,
  verifyingContract: zeroAddress,
} as const;

function checkNonce(nonce: number): void {
  if (!Number.isSafeInteger(nonce) || nonce <= 0) throw new Error("nonce must be a positive safe integer");
}

// USDC has 8 decimals on HyperCore (weiDecimals in spotMeta).
function checkAmount(amount: string): void {
  if (!/^(0|[1-9]\d*)(\.\d{1,8})?$/.test(amount) || parseUnits(amount, 8) <= 0n) {
    throw new Error("amount must be a positive decimal with at most 8 decimals");
  }
}

function checkNetwork(network: Network): void {
  if (network !== "Mainnet" && network !== "Testnet") throw new Error("unknown network");
}

/**
 * A transfer nonce is its signing time in ms. HyperCore accepts it only within (now - 2 days,
 * now + 1 day) and above the leader's 100 most recent nonces, so a taker accepts a pre-signed
 * claim only with a fresh nonce, and submits it promptly from a key used for nothing else.
 */
export function assertFreshNonce(nonce: number, nowMs = Date.now(), maxAgeMs = 10 * 60_000, maxAheadMs = 60_000): void {
  checkNonce(nonce);
  if (nonce < nowMs - maxAgeMs || nonce > nowMs + maxAheadMs) throw new Error("transfer nonce is not fresh");
}

export interface SendAsset {
  type: "sendAsset";
  signatureChainId: string;
  hyperliquidChain: Network;
  destination: string;
  sourceDex: string;
  destinationDex: string;
  token: string;
  amount: string;
  fromSubAccount: string;
  nonce: number;
}

/** A transfer of perp USDC from the escrow to `destination`. */
export function sendUsdc(network: Network, destination: Address, amount: string, nonce: number): SendAsset {
  checkNetwork(network);
  if (!isAddress(destination, { strict: false })) throw new Error("destination is not an address");
  checkAmount(amount);
  checkNonce(nonce);
  return {
    type: "sendAsset",
    signatureChainId: SIGNATURE_CHAIN_ID,
    hyperliquidChain: network,
    destination: destination.toLowerCase(),
    sourceDex: "",
    destinationDex: "",
    token: USDC_TOKEN[network],
    amount,
    fromSubAccount: "",
    nonce,
  };
}

// Rebuilt from its fields so key order and extra keys cannot change what is signed or hashed.
function normalized(a: SendAsset): SendAsset {
  const out = sendUsdc(a.hyperliquidChain, a.destination as Address, a.amount, a.nonce);
  if (
    a.type !== "sendAsset" ||
    a.signatureChainId !== SIGNATURE_CHAIN_ID ||
    a.token !== out.token ||
    a.sourceDex ||
    a.destinationDex ||
    a.fromSubAccount
  ) {
    throw new Error("not a perp USDC transfer");
  }
  return out;
}

const SEND_ASSET_MULTISIG_TYPES = {
  "HyperliquidTransaction:SendAsset": [
    { name: "hyperliquidChain", type: "string" },
    { name: "payloadMultiSigUser", type: "address" },
    { name: "outerSigner", type: "address" },
    { name: "destination", type: "string" },
    { name: "sourceDex", type: "string" },
    { name: "destinationDex", type: "string" },
    { name: "token", type: "string" },
    { name: "amount", type: "string" },
    { name: "fromSubAccount", type: "string" },
    { name: "nonce", type: "uint64" },
  ],
} as const;

function innerTypedData(action: SendAsset, multiSigUser: Address, outerSigner: Address) {
  return {
    domain: DOMAIN,
    types: SEND_ASSET_MULTISIG_TYPES,
    primaryType: "HyperliquidTransaction:SendAsset",
    message: {
      ...normalized(action),
      payloadMultiSigUser: multiSigUser.toLowerCase() as Address,
      outerSigner: outerSigner.toLowerCase() as Address,
      nonce: BigInt(action.nonce),
    },
  } as const;
}

/** Digest each escrow signer signs. It binds the escrow account and the account that will submit it. */
export function innerDigest(action: SendAsset, multiSigUser: Address, outerSigner: Address): Hex {
  return hashTypedData(innerTypedData(action, multiSigUser, outerSigner));
}

/** Signature in the form the Python SDK posts: r and s as minimal hex. */
export function wire(sig: Signature): Signature {
  return { r: numberToHex(BigInt(sig.r)), s: numberToHex(BigInt(sig.s)), v: sig.v };
}

function split(hex: Hex): Signature {
  const { r, s, v } = parseSignature(hex);
  if (v === undefined) throw new Error("signature without v");
  return wire({ r, s, v: Number(v) });
}

/** An escrow signer's ordinary signature on a transfer from the escrow. */
export async function signInner(
  account: LocalAccount,
  action: SendAsset,
  multiSigUser: Address,
  outerSigner: Address,
): Promise<Signature> {
  return split(await account.signTypedData(innerTypedData(action, multiSigUser, outerSigner)));
}

/**
 * Puts inner signatures in the order of the escrow's sorted authorized users, after checking
 * each one recovers to a distinct authorized user.
 */
export async function orderSignatures(
  action: SendAsset,
  multiSigUser: Address,
  outerSigner: Address,
  sigs: Signature[],
  users: Address[],
): Promise<Signature[]> {
  const digest = innerDigest(action, multiSigUser, outerSigner);
  const sorted = users.map((u) => u.toLowerCase()).sort();
  const byUser = new Map<string, Signature>();
  for (const sig of sigs) {
    const signature = serializeSignature({ r: sig.r, s: sig.s, v: BigInt(sig.v) });
    const signer = (await recoverAddress({ hash: digest, signature })).toLowerCase();
    if (!sorted.includes(signer)) throw new Error(`signature from ${signer}, not an authorized user`);
    if (byUser.has(signer)) throw new Error(`two signatures from ${signer}`);
    byUser.set(signer, sig);
  }
  return sorted.filter((u) => byUser.has(u)).map((u) => byUser.get(u)!);
}

export interface MultiSig {
  type: "multiSig";
  signatureChainId: string;
  signatures: Signature[];
  payload: { multiSigUser: string; outerSigner: string; action: SendAsset };
}

/** The action the leader submits. Pass signatures through orderSignatures first. */
export function multiSig(multiSigUser: Address, outerSigner: Address, action: SendAsset, signatures: Signature[]): MultiSig {
  return {
    type: "multiSig",
    signatureChainId: SIGNATURE_CHAIN_ID,
    signatures: signatures.map(wire),
    payload: { multiSigUser: multiSigUser.toLowerCase(), outerSigner: outerSigner.toLowerCase(), action: normalized(action) },
  };
}

/** msgpack(action without type) || nonce || no vault, hashed with keccak256. */
export function multiSigActionHash(action: MultiSig, nonce: number): Hex {
  checkNonce(nonce);
  const { type: _type, ...rest } = action;
  return keccak256(concat([bytesToHex(encode(rest)), numberToHex(BigInt(nonce), { size: 8 }), "0x00"]));
}

/** The leader's own signature over the multisig action. The outer nonce must equal the transfer's. */
export async function signOuter(account: LocalAccount, network: Network, action: MultiSig, nonce: number): Promise<Signature> {
  if (action.payload.action.hyperliquidChain !== network) throw new Error("network differs from the transfer's");
  if (action.payload.outerSigner !== account.address.toLowerCase()) throw new Error("signer is not the action's outer signer");
  if (nonce !== action.payload.action.nonce) throw new Error("outer nonce must equal the transfer nonce");
  return split(
    await account.signTypedData({
      domain: DOMAIN,
      types: {
        "HyperliquidTransaction:SendMultiSig": [
          { name: "hyperliquidChain", type: "string" },
          { name: "multiSigActionHash", type: "bytes32" },
          { name: "nonce", type: "uint64" },
        ],
      },
      primaryType: "HyperliquidTransaction:SendMultiSig",
      message: { hyperliquidChain: network, multiSigActionHash: multiSigActionHash(action, nonce), nonce: BigInt(nonce) },
    }),
  );
}

export interface ConvertToMultiSig {
  type: "convertToMultiSigUser";
  signers: string;
  nonce: number;
  signatureChainId: string;
  hyperliquidChain: Network;
}

/** Turns the signing account into a `threshold`-of-n multisig of `users`. Signed by that account. */
export function convertToMultiSig(network: Network, users: Address[], threshold: number, nonce: number): ConvertToMultiSig {
  checkNonce(nonce);
  const sorted = users.map((u) => u.toLowerCase()).sort();
  if (new Set(sorted).size !== sorted.length) throw new Error("duplicate user");
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > sorted.length) throw new Error("bad threshold");
  // Same text as Python's json.dumps, which the signature covers.
  const signers = `{"authorizedUsers": [${sorted.map((u) => `"${u}"`).join(", ")}], "threshold": ${threshold}}`;
  return { type: "convertToMultiSigUser", signers, nonce, signatureChainId: SIGNATURE_CHAIN_ID, hyperliquidChain: network };
}

export async function signConvert(account: LocalAccount, action: ConvertToMultiSig): Promise<Signature> {
  return split(
    await account.signTypedData({
      domain: DOMAIN,
      types: {
        "HyperliquidTransaction:ConvertToMultiSigUser": [
          { name: "hyperliquidChain", type: "string" },
          { name: "signers", type: "string" },
          { name: "nonce", type: "uint64" },
        ],
      },
      primaryType: "HyperliquidTransaction:ConvertToMultiSigUser",
      message: { hyperliquidChain: action.hyperliquidChain, signers: action.signers, nonce: BigInt(action.nonce) },
    }),
  );
}

export interface SetAbstraction {
  type: "userSetAbstraction";
  user: string;
  abstraction: "disabled";
  nonce: number;
  signatureChainId: string;
  hyperliquidChain: Network;
}

/** Puts an account in standard mode, where its perp USDC balance is what the escrow checks read. */
export function setStandardMode(network: Network, user: Address, nonce: number): SetAbstraction {
  checkNonce(nonce);
  return {
    type: "userSetAbstraction",
    user: user.toLowerCase(),
    abstraction: "disabled",
    nonce,
    signatureChainId: SIGNATURE_CHAIN_ID,
    hyperliquidChain: network,
  };
}

export async function signSetAbstraction(account: LocalAccount, action: SetAbstraction): Promise<Signature> {
  return split(
    await account.signTypedData({
      domain: DOMAIN,
      types: {
        "HyperliquidTransaction:UserSetAbstraction": [
          { name: "hyperliquidChain", type: "string" },
          { name: "user", type: "address" },
          { name: "abstraction", type: "string" },
          { name: "nonce", type: "uint64" },
        ],
      },
      primaryType: "HyperliquidTransaction:UserSetAbstraction",
      message: {
        hyperliquidChain: action.hyperliquidChain,
        user: action.user as Address,
        abstraction: action.abstraction,
        nonce: BigInt(action.nonce),
      },
    }),
  );
}

export interface UsdSend {
  type: "usdSend";
  destination: string;
  amount: string;
  time: number;
  signatureChainId: string;
  hyperliquidChain: Network;
}

/** A plain perp USDC transfer from the signing account; `time` doubles as the nonce. */
export function usdSend(network: Network, destination: Address, amount: string, time: number): UsdSend {
  checkNetwork(network);
  if (!isAddress(destination, { strict: false })) throw new Error("destination is not an address");
  checkAmount(amount);
  checkNonce(time);
  return {
    type: "usdSend",
    destination: destination.toLowerCase(),
    amount,
    time,
    signatureChainId: SIGNATURE_CHAIN_ID,
    hyperliquidChain: network,
  };
}

export async function signUsdSend(account: LocalAccount, action: UsdSend): Promise<Signature> {
  return split(
    await account.signTypedData({
      domain: DOMAIN,
      types: {
        "HyperliquidTransaction:UsdSend": [
          { name: "hyperliquidChain", type: "string" },
          { name: "destination", type: "string" },
          { name: "amount", type: "string" },
          { name: "time", type: "uint64" },
        ],
      },
      primaryType: "HyperliquidTransaction:UsdSend",
      message: {
        hyperliquidChain: action.hyperliquidChain,
        destination: action.destination,
        amount: action.amount,
        time: BigInt(action.time),
      },
    }),
  );
}

export interface UsdClassTransfer {
  type: "usdClassTransfer";
  amount: string;
  toPerp: boolean;
  nonce: number;
  signatureChainId: string;
  hyperliquidChain: Network;
}

/** Moves the signing account's USDC between spot and perp (toPerp: spot to perp). */
export function usdClassTransfer(network: Network, amount: string, toPerp: boolean, nonce: number): UsdClassTransfer {
  checkNetwork(network);
  checkAmount(amount);
  checkNonce(nonce);
  return { type: "usdClassTransfer", amount, toPerp, nonce, signatureChainId: SIGNATURE_CHAIN_ID, hyperliquidChain: network };
}

export async function signUsdClassTransfer(account: LocalAccount, action: UsdClassTransfer): Promise<Signature> {
  return split(
    await account.signTypedData({
      domain: DOMAIN,
      types: {
        "HyperliquidTransaction:UsdClassTransfer": [
          { name: "hyperliquidChain", type: "string" },
          { name: "amount", type: "string" },
          { name: "toPerp", type: "bool" },
          { name: "nonce", type: "uint64" },
        ],
      },
      primaryType: "HyperliquidTransaction:UsdClassTransfer",
      message: { hyperliquidChain: action.hyperliquidChain, amount: action.amount, toPerp: action.toPerp, nonce: BigInt(action.nonce) },
    }),
  );
}

export interface Noop {
  type: "noop";
}

/** Signs an L1 action (no vault, no expiry) the way the exchange hashes it. */
async function signL1(account: LocalAccount, network: Network, action: object, nonce: number): Promise<Signature> {
  checkNetwork(network);
  checkNonce(nonce);
  const connectionId = keccak256(concat([bytesToHex(encode(action)), numberToHex(BigInt(nonce), { size: 8 }), "0x00"]));
  return split(
    await account.signTypedData({
      domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: zeroAddress },
      types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
      primaryType: "Agent",
      message: { source: network === "Mainnet" ? "a" : "b", connectionId },
    }),
  );
}

/**
 * Signs {"type":"noop"}, an L1 action that only uses up a nonce. It is how an account learns
 * whether HyperCore already accepts a future nonce, without any other effect.
 */
export function signNoop(account: LocalAccount, network: Network, nonce: number): Promise<Signature> {
  return signL1(account, network, { type: "noop" }, nonce);
}

export interface Order {
  type: "order";
  orders: { a: number; b: boolean; p: string; s: string; r: boolean; t: { limit: { tif: "Ioc" } } }[];
  grouping: "na";
}

/**
 * An immediate-or-cancel limit order for one asset (spot assets are 10000 + the pair index).
 * Price and size are decimal strings in the exchange's form: no trailing zeros.
 */
export function iocOrder(asset: number, isBuy: boolean, price: string, size: string): Order {
  if (!Number.isSafeInteger(asset) || asset < 0) throw new Error("bad asset");
  for (const v of [price, size]) if (!/^(0|[1-9]\d*)(\.\d*[1-9])?$/.test(v) || Number(v) <= 0) throw new Error(`bad order number ${v}`);
  // Key order is part of the signed hash; it matches the Python SDK's order wire.
  return { type: "order", orders: [{ a: asset, b: isBuy, p: price, s: size, r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na" };
}

export function signOrder(account: LocalAccount, network: Network, action: Order, nonce: number): Promise<Signature> {
  return signL1(account, network, action, nonce);
}

export interface SpotSend {
  type: "spotSend";
  signatureChainId: string;
  hyperliquidChain: Network;
  destination: string;
  token: string;
  amount: string;
  time: number;
}

/** Sends a spot token ("NAME:0xtokenId") from the signing account; `time` is the nonce. */
export function spotSend(network: Network, destination: Address, token: string, amount: string, time: number): SpotSend {
  checkNetwork(network);
  if (!isAddress(destination, { strict: false })) throw new Error("destination is not an address");
  if (!/^[A-Za-z0-9]+:0x[0-9a-f]{32}$/.test(token)) throw new Error("token must be NAME:0x<token id>");
  checkAmount(amount);
  checkNonce(time);
  return { type: "spotSend", signatureChainId: SIGNATURE_CHAIN_ID, hyperliquidChain: network, destination: destination.toLowerCase(), token, amount, time };
}

export async function signSpotSend(account: LocalAccount, action: SpotSend): Promise<Signature> {
  return split(
    await account.signTypedData({
      domain: DOMAIN,
      types: {
        "HyperliquidTransaction:SpotSend": [
          { name: "hyperliquidChain", type: "string" },
          { name: "destination", type: "string" },
          { name: "token", type: "string" },
          { name: "amount", type: "string" },
          { name: "time", type: "uint64" },
        ],
      },
      primaryType: "HyperliquidTransaction:SpotSend",
      message: {
        hyperliquidChain: action.hyperliquidChain,
        destination: action.destination,
        token: action.token,
        amount: action.amount,
        time: BigInt(action.time),
      },
    }),
  );
}

/** The exchange's upper nonce bound from a "nonce too high" refusal, or null for any other text. */
export function nonceBound(refusal: string, nonce: number): number | null {
  const m = refusal.match(/nonce too high (\d+) > (\d+)/);
  if (!m || Number(m[1]) !== nonce) return null;
  return Number(m[2]);
}

/** Server clock minus local clock in ms, from the API's Date header (1 s resolution). */
export async function serverOffsetMs(network: Network): Promise<number> {
  const t0 = Date.now();
  const res = await fetch(API_URL[network] + "/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "meta" }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const t1 = Date.now();
  await res.arrayBuffer();
  const date = res.headers.get("date");
  if (!date) throw new Error("HyperCore answer has no Date header");
  return Date.parse(date) + 500 - (t0 + t1) / 2;
}

/** Withdrawable perp USDC of an account, as the exchange's decimal string. */
export async function withdrawable(network: Network, user: Address): Promise<string> {
  const state = (await info(network, { type: "clearinghouseState", user: user.toLowerCase() })) as { withdrawable: string };
  return state.withdrawable;
}

/** Free spot USDC of an account (total minus hold), as a decimal string. */
export async function spotUsdc(network: Network, user: Address): Promise<string> {
  const state = (await info(network, { type: "spotClearinghouseState", user: user.toLowerCase() })) as {
    balances?: { coin: string; total: string; hold: string }[];
  };
  const b = state.balances?.find((x) => x.coin === "USDC");
  if (!b) return "0";
  return formatUnits(parseUnits(b.total, 8) - parseUnits(b.hold, 8), 8);
}

async function post(network: Network, path: string, body: unknown): Promise<unknown> {
  const res = await fetch(API_URL[network] + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HyperCore ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/**
 * Submits a signed action to /exchange. HyperCore answers errors with HTTP 200, so anything but
 * status "ok" throws. A refused future nonce is spent, so check the action before submitting.
 */
export async function submit(
  network: Network,
  action: MultiSig | ConvertToMultiSig | SetAbstraction | UsdSend | UsdClassTransfer | SpotSend | Order | Noop,
  nonce: number,
  signature: Signature,
): Promise<unknown> {
  checkNonce(nonce);
  const body = { action, nonce, signature: wire(signature), vaultAddress: null, expiresAfter: null };
  const res = (await post(network, "/exchange", body)) as { status?: string; response?: unknown };
  if (res?.status !== "ok") throw new Error(`HyperCore refused: ${JSON.stringify(res).slice(0, 300)}`);
  const data = (res.response as { data?: { statuses?: unknown[] } } | undefined)?.data;
  for (const s of data?.statuses ?? []) {
    if (s && typeof s === "object" && "error" in s) throw new Error(`HyperCore refused: ${JSON.stringify(s).slice(0, 300)}`);
  }
  return res.response;
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` once this process's earlier HyperCore actions for `account` were answered. HyperCore
 * refuses a USDC send older than one the account already carried out ("Nonce already used.",
 * mainnet, 1 Dec 2026), so an account's sends must arrive in nonce order: `fn` takes its nonce
 * inside, and two swaps of one account no longer race each other.
 */
export function inOrder<T>(account: Address, fn: () => Promise<T>): Promise<T> {
  const key = account.toLowerCase();
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  queues.set(key, tail);
  // Dropped once nothing waits behind it, so short-lived accounts (escrows) leave nothing behind.
  void tail.then(() => queues.get(key) === tail && queues.delete(key));
  return run;
}

export function info(network: Network, body: Record<string, unknown>) {
  return post(network, "/info", body);
}

/** Authorized users (sorted) and threshold of a multisig account, or null if it is not one. */
export async function multiSigSigners(network: Network, user: Address): Promise<{ users: Address[]; threshold: number } | null> {
  const res = (await info(network, { type: "userToMultiSigSigners", user: user.toLowerCase() })) as {
    authorizedUsers: Address[];
    threshold: number;
  } | null;
  if (!res) return null;
  return { users: res.authorizedUsers.map((u) => u.toLowerCase() as Address).sort(), threshold: res.threshold };
}

/**
 * Checks an escrow before anything is locked against it: exactly the 2-of-2 of `users`, standard
 * mode, no positions, orders or agent wallets, and at least `amount` withdrawable perp USDC.
 */
export async function escrowReady(network: Network, escrow: Address, users: Address[], amount: string): Promise<void> {
  checkAmount(amount);
  const user = escrow.toLowerCase();
  const want = users.map((u) => u.toLowerCase()).sort();
  if (want.length !== 2 || want[0] === want[1]) throw new Error("an escrow has exactly two distinct users");
  const [signers, mode, state, orders, agents] = await Promise.all([
    multiSigSigners(network, escrow),
    info(network, { type: "userAbstraction", user }),
    info(network, { type: "clearinghouseState", user }) as Promise<{ withdrawable: string; assetPositions: unknown[] }>,
    info(network, { type: "openOrders", user }) as Promise<unknown[]>,
    info(network, { type: "extraAgents", user }) as Promise<unknown[]>,
  ]);
  if (!signers || signers.threshold !== 2 || signers.users.join() !== want.join()) throw new Error("escrow is not the 2-of-2 of these users");
  if (mode !== "disabled") throw new Error(`escrow is not in standard mode (${JSON.stringify(mode)})`);
  if (state.assetPositions.length !== 0) throw new Error("escrow has open positions");
  if (orders.length !== 0) throw new Error("escrow has open orders");
  if (agents.length !== 0) throw new Error("escrow has agent wallets");
  if (parseUnits(state.withdrawable, 18) < parseUnits(amount, 18)) throw new Error(`escrow holds ${state.withdrawable} USDC, needs ${amount}`);
}
