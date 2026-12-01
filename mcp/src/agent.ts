// The agent's wallet and taker setup, kept in one directory of its user (0700): its key, made once
// and never printed, and the journal its swaps need to finish after a restart.
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Clock, MAINNET, type TakerBase, elysiumMainnet, elysiumTransport, heldUsdc } from "@biloa/sdk";
import { key, secret } from "@biloa/lp/dist/src/config.js";
import { type Address, type Hex, createPublicClient, createWalletClient, erc20Abi, formatEther, formatUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export interface AgentPaths {
  dir: string;
  keyFile: string;
  journal: string;
}

/** BILOA_AGENT_DIR (default ~/.biloa/agent), and BILOA_KEY_FILE for a key kept elsewhere. */
export function agentPaths(env: NodeJS.ProcessEnv = process.env): AgentPaths {
  const dir = resolve(env.BILOA_AGENT_DIR ?? join(homedir(), ".biloa", "agent"));
  return { dir, keyFile: env.BILOA_KEY_FILE ? resolve(env.BILOA_KEY_FILE) : join(dir, "key"), journal: join(dir, "journal.json") };
}

/**
 * An own Elysium RPC URL, optional: BILOA_RPC_URL, else the 0600 file BILOA_RPC_FILE. Without
 * one the public RPC serves; with one, the public RPC is its fallback.
 */
export function rpcUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.BILOA_RPC_URL || (env.BILOA_RPC_FILE ? secret(resolve(env.BILOA_RPC_FILE)) : undefined);
  if (url !== undefined && !/^https:\/\/\S+$/.test(url)) throw new Error("BILOA_RPC_URL (or BILOA_RPC_FILE) must be an Elysium mainnet RPC URL starting with https://");
  return url;
}

/** The agent's key: made here on first use (0600) unless BILOA_KEY_FILE names one kept elsewhere. */
export function agentKey(p: AgentPaths, env: NodeJS.ProcessEnv = process.env): Hex {
  if (!existsSync(p.keyFile)) {
    if (env.BILOA_KEY_FILE) throw new Error(`BILOA_KEY_FILE ${p.keyFile} does not exist`);
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    if (statSync(p.dir).mode & 0o077) throw new Error(`${p.dir} must be 0700: chmod 700 ${p.dir}`);
    // Written whole beside it, then linked: a key is never replaced, and never half written.
    const tmp = `${p.keyFile}.${process.pid}`;
    const fd = openSync(tmp, "w", 0o600);
    writeSync(fd, `${generatePrivateKey()}\n`);
    fsyncSync(fd);
    closeSync(fd);
    try {
      linkSync(tmp, p.keyFile);
    } catch (e) {
      if ((e as { code?: string }).code !== "EEXIST") throw e;
    } finally {
      unlinkSync(tmp);
    }
  }
  return key(p.keyFile);
}

let made: Promise<TakerBase> | undefined;

/** One taker for the whole process: its clock keeps every nonce it signs unique. */
export function taker(log: (line: string) => void, env: NodeJS.ProcessEnv = process.env): Promise<TakerBase> {
  made ??= (async () => {
    const p = agentPaths(env);
    const url = rpcUrl(env);
    const coreKey = agentKey(p, env);
    // The journal holds escrow keys and refund signatures: its directory is the agent's alone.
    mkdirSync(p.dir, { recursive: true, mode: 0o700 });
    if (statSync(p.dir).mode & 0o077) throw new Error(`${p.dir} must be 0700: chmod 700 ${p.dir}`);
    const chain = elysiumMainnet(url);
    const transport = elysiumTransport(url);
    const publicClient = createPublicClient({ chain, transport });
    if ((await publicClient.getChainId()) !== MAINNET.chainId) throw new Error("the RPC does not serve Elysium mainnet (chain 99901)");
    const elysium = createWalletClient({ account: privateKeyToAccount(coreKey), chain, transport });
    return { network: MAINNET.network, coreKey, elysium, publicClient, lock: MAINNET.lock, clock: await Clock.of(MAINNET.network), log, journal: p.journal };
  })().catch((e) => {
    made = undefined;
    throw e;
  });
  return made;
}

export interface Balances {
  hyperCoreUsdc: string;
  elysiumUsdc: string;
  elysiumHype: string;
}

export async function balances(t: Pick<TakerBase, "publicClient">, who: Address): Promise<Balances> {
  const [core, usdc, hype] = await Promise.all([
    heldUsdc(MAINNET.network, who),
    t.publicClient.readContract({ address: MAINNET.usdc, abi: erc20Abi, functionName: "balanceOf", args: [who] }),
    t.publicClient.getBalance({ address: who }),
  ]);
  return { hyperCoreUsdc: formatUnits(core, 8), elysiumUsdc: formatUnits(usdc, 6), elysiumHype: formatEther(hype) };
}
