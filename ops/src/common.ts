// Mainnet constants and clients for the operator's own accounts: the deployer (D), the LP (P) and
// the test taker (T). Keys live in DIR, 0600, and are never printed.
import { closeSync, existsSync, fsyncSync, linkSync, openSync, unlinkSync, writeSync } from "node:fs";
import { elysiumChain, key, secret } from "@biloa/lp/dist/src/config.js";
import { type Address, type Hex, createPublicClient, createWalletClient, defineChain, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/** The operator's keys; BILOA_KEYS_DIR points the tools at another set (e.g. to empty an old one). */
export const DIR = process.env.BILOA_KEYS_DIR ?? "/etc/biloa/mainnet";
export const NET = "Mainnet" as const;

/** Elysium mainnet (Kinetiq docs, "Contract addresses", checked on chain by check.js). */
export const ELYSIUM_CHAIN_ID = 99901;
export const ELYSIUM_USDC: Address = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
export const ELYSIUM_ROUTER: Address = "0x61EbbC3A29f1970aF2Ce862bA9c5364832E14d17";

/** HyperEVM mainnet (Hyperliquid docs) and Circle's USDC there (Circle docs). */
export const HYPEREVM_CHAIN_ID = 999;
export const HYPEREVM_RPC = "https://rpc.hyperliquid.xyz/evm";
export const EVM_USDC: Address = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";
/** Circle's CoreDepositWallet on HyperEVM, which links HyperCore's USDC to it (Circle docs). */
export const CORE_DEPOSIT_WALLET: Address = "0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24";

/** Elysium's bridge contracts on HyperEVM (Kinetiq docs). */
export const ROLLUP: Address = "0x508C173dFe5F737B3493195Bf785d71fA76fD217";
export const BRIDGE: Address = "0x503D572157113fAaaD4DbeD2647Bb10b949216B6";
export const INBOX: Address = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
export const OUTBOX: Address = "0xeC6B106DfA14428FE5Eec2a4065a7be599f02728";
export const EVM_ROUTER: Address = "0x5D24f760DD7664b4214bDD4B04a3f62B9edd68c0";

/** Where the protocol fee goes: the operator's own wallet, fixed in BiloaLock at deploy (decided 30 Nov 2026). */
export const FEE_RECIPIENT: Address = "0xCd270Fc54539265414E11E34137ec7F51AA1Cd94";

export type Role = "deployer" | "lp" | "taker";
export const ROLES: Role[] = ["deployer", "lp", "taker"];
const keyFile = (role: Role) => `${DIR}/${role}.key`;

/**
 * Creates a role's key once and never replaces it: written whole to a temporary file, synced, then
 * linked into place (the link fails if the key exists). Returns true when it was created now.
 */
export function ensureKey(role: Role): boolean {
  if (existsSync(keyFile(role))) return false;
  const tmp = `${keyFile(role)}.tmp`;
  if (existsSync(tmp)) unlinkSync(tmp); // left by a run stopped before the link
  const fd = openSync(tmp, "wx", 0o600);
  writeSync(fd, `${generatePrivateKey()}\n`);
  fsyncSync(fd);
  closeSync(fd);
  linkSync(tmp, keyFile(role));
  unlinkSync(tmp);
  return true;
}

export const keyOf = (role: Role): Hex => key(keyFile(role));

/** The role's address; an invalid key is named by its file, never shown. */
export function addressOf(role: Role): Address {
  try {
    return privateKeyToAccount(keyOf(role)).address;
  } catch {
    throw new Error(`${keyFile(role)} is not a valid key`);
  }
}

export function elysium(k?: Hex) {
  const url = secret("/etc/biloa/rpc_url");
  const chain = elysiumChain(ELYSIUM_CHAIN_ID, url);
  const publicClient = createPublicClient({ chain, transport: http(url) });
  const wallet = k ? createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(url) }) : null;
  return { publicClient, wallet };
}

export function hyperEvm(k?: Hex) {
  const chain = defineChain({
    id: HYPEREVM_CHAIN_ID,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [HYPEREVM_RPC] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(HYPEREVM_RPC) });
  const wallet = k ? createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(HYPEREVM_RPC) }) : null;
  return { publicClient, wallet };
}

export const say = (line: string) => console.log(line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]"));

export function fail(why: string): never {
  say(`BILOA_FAIL ${why}`);
  process.exit(1);
}
