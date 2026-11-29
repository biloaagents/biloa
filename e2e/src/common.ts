// Shared setup for the testnet run: files under DIR, clients and the testnet constants.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { elysiumChain, key, secret } from "@biloa/lp/dist/src/config.js";
import { type Address, type Hex, type PublicClient, createPublicClient, createWalletClient, formatEther, http, parseEther, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const DIR = process.env.BILOA_TESTNET_DIR ?? "/etc/biloa/testnet";
export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const CHAIN_ID = 99801;
export const USDC: Address = "0x7d29d8047b905000459c0e80c34a26ceedcb47b2";
export const FEE_RECIPIENT: Address = "0xCd270Fc54539265414E11E34137ec7F51AA1Cd94";

/** 2: lock terms signed by the payee and records per payee (29 Nov 2026). */
export const LOCK_VERSION = 2;

export interface Deployment {
  chainId: number;
  /** Absent in deployments of version 1. */
  lockVersion?: number;
  lock: Address;
  registry: Address;
  usdc: Address;
  feeRecipient: Address;
  maxUsdc: string;
  maxHype: string;
  hypeMid: string;
  block: string;
  txs: Hex[];
}

export const keyOf = (name: "l" | "u" | "m") => key(`${DIR}/${name}.key`);

export function clients(k: Hex) {
  const url = secret(`${DIR}/rpc_url`);
  const chain = elysiumChain(CHAIN_ID, url);
  const publicClient = createPublicClient({ chain, transport: http(url) });
  const wallet = createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(url) });
  return { publicClient, wallet };
}

export const readDeployment = () => JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as Deployment;

export const say = (line: string) => console.log(line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]"));

export function fail(why: string): never {
  say(`BILOA_FAIL ${why}`);
  process.exit(1);
}

/**
 * Perp USDC each side needs on HyperCore. L (the LP) funds the three toCore escrows (C, A and
 * C-USDC) after the taker activated them (0.99 each). U (the taker) activates them (1.01 each) and
 * funds the three toElysium escrows (D, B and D-USDC) itself (1 USDC each plus the 1 USDC
 * new-account fee).
 */
export const ESCROW_FUNDS = { L: "3.1", U: "9.2" };

/** Elysium testnet USDC (6 decimals) each side locks once: U for C-USDC, L for D-USDC. */
export const TOKEN_FUNDS = { L: parseUnits("1.2", 6), U: parseUnits("1.2", 6) };

/**
 * Testnet HYPE each account needs on Elysium (about 0.0155 per account per run before the record
 * checks): L deploys both contracts on a new lock version, lists itself, locks D and D-USDC (with
 * its approval) and claims C and C-USDC; U locks C, A, C-USDC (with its approval) and G, refunds A
 * and G, claims D and D-USDC, lists and unlists itself and sends the fees. Either may also send a
 * transaction of nothing when Elysium is idle, to get a fresh block.
 */
export const GAS = { L: parseEther("0.05"), U: parseEther("0.065") };

/** Stops the run unless every account holds its share of testnet HYPE on Elysium (fund.js adds it). */
export async function assertGas(client: PublicClient, accounts: [keyof typeof GAS, Address][]) {
  const lines = [];
  for (const [name, a] of accounts) {
    const have = await client.getBalance({ address: a });
    if (have < GAS[name]) fail(`${name} ${a} holds ${formatEther(have)} HYPE on Elysium, needs ${formatEther(GAS[name])}`);
    lines.push(`${name} ${formatEther(have)}`);
  }
  say(`ELYSIUM_GAS_OK ${lines.join(" ")} HYPE`);
}
