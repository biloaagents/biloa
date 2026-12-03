// The agent's LP: started as its own process (biloa-lp start), which keeps running after this
// server and its client close, and read back from its directory and from the chain.
import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAINNET, REGISTRY_ABI, elysiumMainnet, elysiumTransport } from "@biloa/sdk";
import { type FileConfig, mustAct, rebalanceStatus, relayEndpoint } from "@biloa/lp";
import { key, secret } from "@biloa/lp/dist/src/config.js";
import { holderOf } from "@biloa/lp/dist/src/lock.js";
import { createPublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { balances } from "./agent.js";
import { tail } from "./swaps.js";

const CLI = fileURLToPath(import.meta.resolve("@biloa/lp/dist/src/cli.js"));
/** How long lp_start waits for the LP to report it is running; lp_status follows a slower start. */
const START_MS = 40_000;

function lpDir(v: unknown): string {
  if (v !== undefined && (typeof v !== "string" || !v)) throw new Error("dir is a directory path");
  return resolve((v as string | undefined) ?? join(homedir(), ".biloa", "lp"));
}

export async function lpStatus(a: Record<string, unknown>): Promise<string> {
  const dir = lpDir(a.dir);
  if (!existsSync(`${dir}/lp.key`)) throw new Error(`no LP at ${dir}: start one with npx @biloa/lp start in a terminal`);
  const cfg = existsSync(`${dir}/lp.json`) ? (JSON.parse(readFileSync(`${dir}/lp.json`, "utf8")) as Partial<FileConfig>) : {};
  const address = privateKeyToAccount(key(cfg.elysiumKeyFile ?? `${dir}/lp.key`)).address;
  const stateFile = cfg.stateFile ?? `${dir}/lp-state.json`;
  const state = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as { dir: string; stage: string }[]) : [];
  // The LP's own RPC if it keeps one, with the public RPC behind it.
  const rpcFile = cfg.rpcFile ?? `${dir}/rpc_url`;
  const url = existsSync(rpcFile) ? secret(rpcFile) : undefined;
  const client = createPublicClient({ chain: elysiumMainnet(url), transport: elysiumTransport(url) });
  const listed = await client.readContract({ address: MAINNET.registry, abi: REGISTRY_ABI, functionName: "endpointOf", args: [address] });
  // The relay answers whether the LP's link is up; a listing elsewhere is not asked.
  const viaRelay = !!cfg.relay && listed === relayEndpoint(cfg.relay, address);
  const relay = viaRelay ? ((await fetch(listed, { signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null)) as { connected?: boolean } | null) : null;
  const pid = holderOf(dir);
  return JSON.stringify(
    {
      dir,
      address,
      running: pid ? { pid } : false,
      prepared: existsSync(`${dir}/prepared`),
      listed: listed || false,
      relayConnected: viaRelay ? relay?.connected === true : undefined,
      settings: { spreadBps: cfg.spreadBps, minUsdc: cfg.minUsdc, maxUsdc: cfg.maxUsdc, maxOpen: cfg.maxOpen },
      // Off when null or missing; withdraw: whether USDC comes back from Elysium by itself (about a day).
      rebalance: cfg.rebalance ?? null,
      rebalanceMoves: rebalanceStatus(stateFile),
      balances: await balances({ publicClient: client }, address),
      swapsItMustStillActOn: mustAct(state).length,
      log: tail(`${dir}/lp.log`, 12),
    },
    null,
    1,
  );
}

/** The bytes a file gained after `from`, as text. */
function since(file: string, from: number): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.max(0, fstatSync(fd).size - from));
    readSync(fd, buf, 0, buf.length, from);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const starting = new Map<string, Promise<string>>();

/** One start per directory at a time; a second call waits for the first one's answer. */
export function lpStart(a: Record<string, unknown>): Promise<string> {
  const dir = lpDir(a.dir);
  const now = starting.get(dir) ?? start(dir, a.dir !== undefined).finally(() => starting.delete(dir));
  starting.set(dir, now);
  return now;
}

async function start(dir: string, named: boolean): Promise<string> {
  const pid = holderOf(dir);
  if (pid) return `the LP in ${dir} already runs (pid ${pid}); lp_status shows how it does`;
  // The first run moves funds and lists the LP, each after the operator's typed yes.
  if (!existsSync(`${dir}/prepared`) || !existsSync(`${dir}/lp.json`)) {
    throw new Error(
      `the LP in ${dir} is not prepared. Its first run asks before it moves funds, so it runs in a terminal: npx @biloa/lp start${named ? ` --dir ${dir}` : ""} (it makes the wallet, waits for USDC on HyperCore, splits it between HyperCore and Elysium and lists the LP). Stop it with Ctrl-C once it says RUNNING, then call lp_start to run it in the background`,
    );
  }
  const logFile = `${dir}/lp.log`;
  const from = existsSync(logFile) ? statSync(logFile).size : 0;
  const fd = openSync(logFile, "a", 0o600);
  // Its own session: it keeps running when this server or its client exits.
  const child = spawn(process.execPath, [CLI, "start", "--dir", dir], { detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  let exited: number | null = null;
  child.on("exit", (code) => (exited = code ?? 1));
  child.on("error", () => (exited = 1));
  child.unref();
  for (const end = Date.now() + START_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 1_000))) {
    const out = since(logFile, from);
    if (/^RUNNING /m.test(out) || /^BILOA_LP_STOP/m.test(out) || exited !== null) break;
  }
  const lines = since(logFile, from).trimEnd().split("\n").filter(Boolean);
  const ok = lines.some((l) => l.startsWith("RUNNING "));
  if (!ok && exited === null) return `the LP in ${dir} is still starting (pid ${child.pid}); lp_status shows when it runs\n${lines.slice(-8).join("\n")}`;
  if (!ok) throw new Error(`the LP did not start (exit ${exited}):\n${lines.slice(-12).join("\n")}`);
  return `the LP in ${dir} runs in the background (pid ${child.pid}, log ${logFile}); it keeps running after this session. It does not start again by itself after a reboot.\n${lines.slice(-8).join("\n")}`;
}
