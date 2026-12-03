// HyperCore and HyperEVM steps shared by funding (fund.ts) and the LP's own moves while it runs
// (rebalance.ts): free spot balances, a HYPE purchase for gas, Elysium's USDC deposit ticket, and
// HyperEVM transactions that are recorded before they are sent.
import { USDC_TOKEN, info } from "@biloa/sdk";
import {
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type Transport,
  type WalletClient,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  formatUnits,
  http,
  keccak256,
  parseAbi,
  parseEther,
  parseTransaction,
  parseUnits,
  size,
} from "viem";
import { EVM_ROUTER, EVM_USDC, HYPEREVM_CHAIN_ID, HYPEREVM_RPC, INBOX, NETWORK } from "./mainnet.js";

export const hyperEvmChain: Chain = defineChain({
  id: HYPEREVM_CHAIN_ID,
  name: "HyperEVM",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [HYPEREVM_RPC] } },
});

export function hyperEvm(account: LocalAccount): { evm: PublicClient; wallet: WalletClient<Transport, Chain, LocalAccount> } {
  return {
    evm: createPublicClient({ chain: hyperEvmChain, transport: http(HYPEREVM_RPC) }),
    wallet: createWalletClient({ account, chain: hyperEvmChain, transport: http(HYPEREVM_RPC) }),
  };
}

export const u8 = (v: string) => parseUnits(v, 8);
/** HYPE in wei to HyperCore's 8 decimals, rounded up. */
export const weiTo8 = (wei: bigint) => (wei + 10n ** 10n - 1n) / 10n ** 10n;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Five significant figures and at most `decimals` decimals, without trailing zeros. */
const price = (x: number, decimals: number) => Number(Number(x.toPrecision(5)).toFixed(decimals)).toString();

/** HyperEVM gas units of the LP's own transactions there (budgets above what such calls use). */
export const EVM_GAS = { deposit: 150_000n, approve: 80_000n, outbound: 400_000n };
/** A HyperCore to HyperEVM transfer costs 200k gas at HyperEVM's base fee; room for three. */
export const CORE_TO_EVM_GAS = 200_000n;
export const SPOT_KEEP = parseUnits("0.01", 8);
/** HyperCore refuses spot orders below 10 USDC; more than this is never spent on gas. */
const MIN_ORDER_USDC = 10.5;
export const MAX_HYPE_USDC = 30;
export const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";
export const INBOX_ABI = parseAbi([
  "function depositEth() payable returns (uint256)",
  "function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)",
]);
export const ROUTER_ABI = parseAbi([
  "function getGateway(address token) view returns (address)",
  "function counterpartGateway() view returns (address)",
  "function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)",
  "function outboundTransfer(address token, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)",
  "function estimateRetryableTicket(address sender, uint256 deposit, address to, uint256 l2CallValue, address excessFeeRefundAddress, address callValueRefundAddress, bytes data)",
]);

/** A free (total minus hold) spot balance in HyperCore's 8 decimals. */
export async function spotFree(user: Address, coin: string): Promise<bigint> {
  const s = (await info(NETWORK, { type: "spotClearinghouseState", user: user.toLowerCase() })) as { balances: { coin: string; total: string; hold: string }[] };
  const b = s.balances.find((x) => x.coin === coin);
  return b ? u8(b.total) - u8(b.hold) : 0n;
}

export interface HypeMarket {
  token: { name: string; index: number; tokenId: string; szDecimals: number; weiDecimals: number };
  pair: { name: string; index: number };
  ask: number;
}

/** HYPE on HyperCore spot: its token, its USDC pair and the best ask, each checked against spotMeta. */
export async function hypeMarket(): Promise<HypeMarket> {
  const meta = (await info(NETWORK, { type: "spotMeta" })) as {
    tokens: { name: string; index: number; tokenId: string; szDecimals: number; weiDecimals: number }[];
    universe: { name: string; index: number; tokens: number[] }[];
  };
  const hype = meta.tokens.filter((t) => t.name === "HYPE");
  const usdc = meta.tokens.find((t) => t.name === "USDC");
  if (hype.length !== 1 || !usdc || hype[0]!.weiDecimals !== 8) throw new Error("spotMeta has no single 8-decimal HYPE token");
  if (`USDC:${usdc.tokenId}` !== USDC_TOKEN[NETWORK]) throw new Error(`spotMeta USDC is ${usdc.tokenId}`);
  const token = hype[0]!;
  const pair = meta.universe.find((x) => x.tokens[0] === token.index && x.tokens[1] === usdc.index);
  if (!pair) throw new Error("no HYPE/USDC spot pair");
  const book = (await info(NETWORK, { type: "l2Book", coin: pair.name })) as { levels: { px: string; sz: string }[][] };
  const ask = Number(book.levels[1]?.[0]?.px);
  if (!(ask > 0)) throw new Error(`no asks on ${pair.name}`);
  return { token, pair, ask };
}

/** An IOC buy of at least `missing` HYPE (8 decimals), at least HyperCore's 10 USDC minimum, 2% over the ask at most. */
export function hypeOrder(m: HypeMarket, missing: bigint): { size: string; limit: string; cost: number } {
  const stepSz = 10 ** m.token.szDecimals;
  const sz = Math.ceil(Math.max(Number(formatUnits(missing, 8)) * 1.01, MIN_ORDER_USDC / m.ask) * stepSz) / stepSz;
  const limit = price(m.ask * 1.02, 8 - m.token.szDecimals);
  let sizeStr = sz.toFixed(m.token.szDecimals);
  if (sizeStr.includes(".")) sizeStr = sizeStr.replace(/0+$/, "").replace(/\.$/, "");
  return { size: sizeStr, limit, cost: sz * Number(limit) };
}

/** The router's gateway for USDC on HyperEVM and its counterpart on Elysium. */
export async function usdcGateways(evm: PublicClient): Promise<{ gateway: Address; childGateway: Address }> {
  const gateway = (await evm.readContract({ address: EVM_ROUTER, abi: ROUTER_ABI, functionName: "getGateway", args: [EVM_USDC] })) as Address;
  const childGateway = (await evm.readContract({ address: gateway, abi: ROUTER_ABI, functionName: "counterpartGateway" })) as Address;
  return { gateway, childGateway };
}

/** A USDC deposit to Elysium is a retryable ticket paid in HYPE: its gas, bid and value. */
export async function ticket(evm: PublicClient, ely: PublicClient, from: Address, g: { gateway: Address; childGateway: Address }, amount: bigint) {
  const calldata = (await evm.readContract({ address: g.gateway, abi: ROUTER_ABI, functionName: "getOutboundCalldata", args: [EVM_USDC, from, from, amount, "0x"] })) as Hex;
  const parentFee = (await evm.getBlock()).baseFeePerGas ?? (await evm.getGasPrice());
  const submission = (await evm.readContract({ address: INBOX, abi: INBOX_ABI, functionName: "calculateRetryableSubmissionFee", args: [BigInt(size(calldata)), parentFee] })) * 4n;
  const estimate = await ely.estimateGas({
    to: NODE_INTERFACE,
    data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "estimateRetryableTicket", args: [g.gateway, parseEther("0.01"), g.childGateway, 0n, from, from, calldata] }),
  });
  const maxGas = estimate * 2n;
  const gasPriceBid = (await ely.getGasPrice()) * 3n;
  if (gasPriceBid === 0n) throw new Error("Elysium reports a zero gas price; a ticket bid of 0 cannot redeem by itself");
  return { maxGas, gasPriceBid, value: submission + maxGas * gasPriceBid };
}

/**
 * True once a recorded HyperEVM tx succeeded, false when it reverted. The signed tx is sent again
 * first, so one that never left can still be mined; a second tx is never signed for its nonce.
 */
export async function landed(evm: PublicClient, from: Address, raw: Hex): Promise<boolean> {
  const hash = keccak256(raw);
  const mined = await evm.getTransactionReceipt({ hash }).catch((e) => {
    if (e instanceof TransactionReceiptNotFoundError) return null;
    throw e;
  });
  if (mined) return mined.status === "success";
  const refusal = await evm.sendRawTransaction({ serializedTransaction: raw }).then(
    () => "",
    (e) => String((e as { details?: string }).details ?? e).slice(0, 160),
  );
  try {
    return (await evm.waitForTransactionReceipt({ hash, timeout: 120_000 })).status === "success";
  } catch (e) {
    if (!(e instanceof WaitForTransactionReceiptTimeoutError)) throw e;
    if ((await evm.getTransactionCount({ address: from, blockTag: "latest" })) > (parseTransaction(raw).nonce ?? 0)) {
      const late = await evm.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
      if (late) return late.status === "success";
      throw new Error(`the HyperEVM nonce of tx ${hash} is spent but its receipt is not found; check it on a HyperEVM explorer`);
    }
    throw new Error(`HyperEVM tx ${hash} is not mined and its nonce is still free${refusal ? ` (resend refused: ${refusal})` : ""}; try again later`);
  }
}
