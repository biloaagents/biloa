// The LP agent as a library (startLp) and as a process run from its config file (runLp).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Clock, DEFAULT_TIMING, ELYSIUM_PUBLIC_RPC, type Network, REGISTRY_ABI, checkEndpoint, elysiumTransport, signAnswer } from "@biloa/sdk";
import { type Address, type Hex, createPublicClient, createWalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysiumChain, key, secret } from "./config.js";
import { LpEngine } from "./engine.js";
import { holdDir } from "./lock.js";
import { LOCK, USDC } from "./mainnet.js";
import { type RebalanceSettings, Rebalancer, rebalanceMoves } from "./rebalance.js";
import { connectRelay, relayEndpoint } from "./relay.js";
import { clean, startServer } from "./server.js";

/** The settings an LP runs with, whether from a file or from code. */
export interface LpSettings {
  network: Network;
  chainId: number;
  lock: Address;
  usdc: Address;
  spreadBps: number;
  minUsdc: string;
  maxUsdc: string;
  maxOpen: number;
  usdcOnly?: boolean;
  /** Where the LP keeps its swaps (0600). Its swaps must survive a restart: never delete it. */
  stateFile: string;
  /** Local HTTP server; optional when the LP is reached through a relay. */
  host?: string;
  port?: number;
  /** Public https URL of this LP, or a relay (https://relay.biloaagents.xyz) that gives it one; at most one. */
  endpoint?: string;
  relay?: string;
  /** The BiloaRegistry the LP is listed in; required with endpoint, optional with relay (unlisted without). */
  registry?: Address;
  /** True when the LP is reached only through a Cloudflare Tunnel on this machine. */
  behindTunnel?: boolean;
  /**
   * Mainnet only: quotes skewed by the LP's stock, and its own funds moved between the sides as it
   * runs (see rebalance.ts). Left out, the LP takes its plain spread and moves nothing.
   */
  rebalance?: RebalanceSettings | null;
}

/** The config file of a running LP: its settings, with its keys and RPC URL in 0600 files. */
export interface FileConfig extends LpSettings {
  rpcFile: string;
  coreKeyFile: string;
  elysiumKeyFile: string;
}

export interface LpOptions extends LpSettings {
  /** An own Elysium RPC (with its API key); the public RPC serves without one and backs it up with one. */
  rpcUrl?: string;
  /** HyperCore key: funds and signs escrows. */
  coreKey: Hex;
  /** Elysium key, the address the LP is listed under; the HyperCore key when left out. */
  elysiumKey?: Hex;
  log?: (line: string) => void;
  /** Asked before each listing try; false stops them (the operator unlisted the LP meanwhile). */
  stillListing?: () => boolean;
}

export interface LpHandle {
  /** The address takers see: the Elysium key's, listed in BiloaRegistry. */
  address: Address;
  /** Where takers reach the LP, as listed; undefined when it is not listed. */
  endpoint?: string;
  /** Swaps and their stages. */
  swaps(): { id: string; dir: string; usdc: string; stage: string; note?: string }[];
  /** Swaps the LP must still act on in time; stopping while there are any can lose funds. */
  openSwaps(): number;
  /** True while takers can reach the LP through its relay link (always true without one). */
  reachable(): boolean;
  /** True once BiloaRegistry lists the LP at its endpoint; a relay LP lists itself when the relay answers. */
  listed(): boolean;
  /** Stops answering and starts no more swap steps; resolves once the running steps have ended. */
  stop(): Promise<void>;
}

/** How long a stopping LP waits for its running steps before it exits anyway. */
export const STOP_WAIT_MS = 60_000;
/** State files of the LPs this process runs. */
const running = new Set<string>();
const logLine = (line: string) => console.log(`${new Date().toISOString()} ${line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]")}`);
/**
 * Swaps the LP must still act on in time; stopping while there are any can lose funds. Claimed
 * toCore swaps and stuck ones may wait while it is stopped.
 */
export function mustAct<S extends { dir: string; stage: string }>(swaps: S[]): S[] {
  return swaps.filter((s) => !["quoted", "done", "refunded", "failed", "stuck"].includes(s.stage) && !(s.dir === "toCore" && s.stage === "claimed"));
}

/**
 * Starts an LP: it answers takers, settles its swaps every 3 s and, with an endpoint or a relay
 * and a registry, lists itself once takers can reach it. Resolves when it is live.
 */
export async function startLp(o: LpOptions): Promise<LpHandle> {
  const log = o.log ?? logLine;
  const account = privateKeyToAccount(o.elysiumKey ?? o.coreKey);
  // The options are checked before anything is read or started.
  if (o.endpoint && o.relay) throw new Error("endpoint and relay exclude each other");
  const listing = o.relay ? relayEndpoint(o.relay, account.address) : o.endpoint;
  // Without a registry a relay LP is reachable but unlisted: it settles its swaps, takers do not find it.
  if (o.registry && !listing) throw new Error("registry goes with endpoint or relay");
  if (o.endpoint && !o.registry) throw new Error("endpoint goes with a registry");
  // A listing must be a public https URL.
  const endpoint = listing ? checkEndpoint(listing).toString() : undefined;
  if (o.host !== undefined && o.port === undefined) throw new Error("host needs a port");
  if (o.port === undefined && !o.relay) throw new Error("an LP without a relay needs host and port");
  const r = o.rebalance;
  if (r) {
    if (o.network !== "Mainnet" || o.lock.toLowerCase() !== LOCK.toLowerCase() || o.usdc.toLowerCase() !== USDC.toLowerCase()) throw new Error("rebalance moves funds over mainnet bridges: it runs with the mainnet lock only");
    if (!(r.share >= 10 && r.share <= 90) || typeof r.withdraw !== "boolean") throw new Error("rebalance takes a share from 10 to 90 and withdraw true or false");
    if (o.elysiumKey && o.elysiumKey.toLowerCase() !== o.coreKey.toLowerCase()) throw new Error("rebalance moves funds between the LP's own accounts: it needs one key for HyperCore and Elysium");
  }
  const chain = elysiumChain(o.chainId, o.rpcUrl ?? ELYSIUM_PUBLIC_RPC);
  const transport = elysiumTransport(o.rpcUrl);
  const publicClient = createPublicClient({ chain, transport });
  if ((await publicClient.getChainId()) !== o.chainId) throw new Error("RPC serves another chain");
  const elysium = createWalletClient({ account, chain, transport });
  if (endpoint && o.registry) {
    // Takers refuse a registry bound to another lock, so a listing there would never be used.
    const bound = await publicClient.readContract({ address: o.registry, abi: REGISTRY_ABI, functionName: "lock" });
    if (bound.toLowerCase() !== o.lock.toLowerCase()) throw new Error(`registry ${o.registry} is bound to ${bound}, not this LP's lock`);
  }
  // One engine per state: a second one on the same file would undo the first one's records.
  const state = resolve(o.stateFile);
  if (running.has(state)) throw new Error(`an LP already runs on ${state} in this process; await its stop() first`);
  holdDir(dirname(state));
  running.add(state);
  let engine: LpEngine;
  let rebalancer: Rebalancer | undefined;
  try {
    engine = new LpEngine({
      network: o.network,
      coreKey: o.coreKey,
      elysium,
      publicClient,
      lock: o.lock,
      usdc: o.usdc,
      clock: await Clock.of(o.network),
      timing: DEFAULT_TIMING,
      spreadBps: BigInt(o.spreadBps),
      minUsdc: o.minUsdc,
      maxUsdc: o.maxUsdc,
      maxOpen: o.maxOpen,
      usdcOnly: o.usdcOnly ?? false,
      skewShare: r ? r.share : undefined,
      stateFile: o.stateFile,
      log,
    });
    await engine.init();
    const opts = { engine, account, elysium: publicClient, minUsdc: o.minUsdc, maxUsdc: o.maxUsdc, stateFile: o.stateFile, log };
    if (r) rebalancer = new Rebalancer({ ...opts, settings: r });
    else if (rebalanceMoves(o.stateFile).length) {
      // Turned off with moves of its own under way: those are carried to their end, and no new one starts.
      const mainnet = o.network === "Mainnet" && o.lock.toLowerCase() === LOCK.toLowerCase() && o.usdc.toLowerCase() === USDC.toLowerCase();
      if (mainnet && (!o.elysiumKey || o.elysiumKey.toLowerCase() === o.coreKey.toLowerCase())) {
        rebalancer = new Rebalancer({ ...opts, settings: { share: 50, withdraw: false }, finishOnly: true });
        log(`rebalance is off; finishing the moves already under way: ${rebalanceMoves(o.stateFile).map((m) => m.what).join(", ")}`);
      } else log(`rebalance is off and its record lists moves this LP cannot finish here: ${rebalanceMoves(o.stateFile).map((m) => m.what).join(", ")}`);
    }
  } catch (e) {
    running.delete(state);
    throw e;
  }
  // Swaps a restart left open are settled from now on, while the relay or the listing may still wait.
  const timer = setInterval(() => void engine.tick(), 3_000);
  rebalancer?.start();
  // Answers carry the signature of the listed key, so a relay or proxy in between cannot change them.
  const answer = async (p: string, b: unknown, ip: string, raw: Buffer) => signAnswer(elysium.account, { chainId: o.chainId, lock: o.lock }, p, raw, (await engine.handle(p, b, ip)) as object);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let link: ReturnType<typeof connectRelay> | undefined;
  let listed = false;
  let retry: ReturnType<typeof setInterval> | undefined;
  let reverts = 0;
  const failed = (e: unknown) => {
    // A listing that reverts would revert again: after three it stops paying gas for it.
    if (/reverted/.test(String(e)) && ++reverts >= 3) {
      clearInterval(retry);
      return `reverted ${reverts} times, not trying again until the LP restarts (${clean(e)})`;
    }
    return clean(e);
  };
  // The listing goes through the engine's queue, so it never takes the nonce of a swap's transaction.
  const list = async () => {
    if (!endpoint || !o.registry || listed) return;
    if (o.stillListing && !o.stillListing()) {
      clearInterval(retry);
      log("not listing: the config no longer lists this LP");
      return;
    }
    const now = await publicClient.readContract({ address: o.registry, abi: REGISTRY_ABI, functionName: "endpointOf", args: [elysium.account.address] });
    if (now !== endpoint) {
      const registry = o.registry;
      const hash = await engine.transact(() => elysium.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: "register", args: [endpoint] }));
      log(`listed ${endpoint} in the registry (tx ${hash})`);
    } else log(`listed ${endpoint} in the registry (tx before this start)`);
    listed = true;
  };
  const stop = async () => {
    clearInterval(timer);
    clearInterval(retry);
    link?.close();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
    await Promise.all([engine.halt(), rebalancer?.stop()]);
    running.delete(state);
  };
  try {
    server = o.port === undefined ? undefined : await startServer(answer, { host: o.host ?? "127.0.0.1", port: o.port, log, behindTunnel: o.behindTunnel ?? false });
    link = o.relay ? connectRelay({ relay: o.relay, account: elysium.account, handle: answer, log }) : undefined;
  } catch (e) {
    await stop();
    throw e;
  }
  // A relay listing is written only once takers can reach this LP through it. The first try waits
  // long enough for a refused timestamp to pass (60 s clock window plus the longest backoff); after
  // that the LP keeps settling its swaps and tries again every 30 s.
  const ready = link ? await link.whenReady(120_000).then(() => true, () => false) : true;
  const firstTry = ready ? await list().then(() => "", failed) : "the relay does not answer yet";
  if (endpoint && o.registry && !listed && !(o.stillListing && !o.stillListing())) {
    log(`not listed yet: ${firstTry}; the LP settles its swaps meanwhile and tries again every 30 s`);
    let trying = false;
    retry = setInterval(() => {
      if (trying || listed || (link && !link.ready())) return;
      trying = true;
      list()
        .then(
          () => clearInterval(retry),
          (e) => {
            const why = failed(e);
            log(reverts >= 3 ? `listing failed: ${why}` : `listing failed: ${why}; trying again in 30 s`);
          },
        )
        .finally(() => (trying = false));
    }, 30_000);
  }
  if (server) log(`LP ${engine.core.address} listening on ${o.host ?? "127.0.0.1"}:${o.port}`);
  const swaps = () => engine.status();
  return {
    address: elysium.account.address,
    endpoint: endpoint && o.registry ? endpoint : undefined,
    swaps,
    openSwaps: () => mustAct(swaps()).length,
    reachable: () => (link ? link.ready() : true),
    listed: () => listed,
    stop,
  };
}

/** Options for startLp from a config file: its keys and RPC URL read from their 0600 files. */
export function fromFile(c: FileConfig): LpOptions {
  const { rpcFile, coreKeyFile, elysiumKeyFile, ...settings } = c;
  return { ...settings, rpcUrl: secret(rpcFile), coreKey: key(coreKeyFile), elysiumKey: key(elysiumKeyFile), log: logLine };
}

/** Runs the LP from its config file until SIGTERM or SIGINT. */
export async function runLp(path: string) {
  const read = () => JSON.parse(readFileSync(path, "utf8")) as FileConfig;
  let lp: LpHandle | undefined;
  // Installed first, so a stop while the LP starts still exits cleanly (and frees its directory).
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Steps under way finish first (within systemd's 90 s stop timeout), so none is cut in the middle.
    void Promise.race([lp?.stop(), new Promise((r) => setTimeout(r, STOP_WAIT_MS))]).finally(() => {
      logLine("LP stopped");
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  // An unlist rewrites the config without the registry: a listing still being retried then stops.
  lp = await startLp({ ...fromFile(read()), stillListing: () => !!read().registry });
}

export function lpFailed(e: unknown): never {
  logLine(`LP failed: ${clean(e)}`);
  process.exit(1);
}
