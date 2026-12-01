// Runs the LP agent from its config file until SIGTERM or SIGINT.
import { readFileSync } from "node:fs";
import { Clock, DEFAULT_TIMING, type Network, REGISTRY_ABI, checkEndpoint, signAnswer } from "@biloa/sdk";
import { type Address, createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysiumChain, key, secret } from "./config.js";
import { LpEngine } from "./engine.js";
import { connectRelay, relayEndpoint } from "./relay.js";
import { clean, startServer } from "./server.js";

export interface FileConfig {
  network: Network;
  chainId: number;
  rpcFile: string;
  coreKeyFile: string;
  elysiumKeyFile: string;
  lock: Address;
  usdc: Address;
  spreadBps: number;
  minUsdc: string;
  maxUsdc: string;
  maxOpen: number;
  usdcOnly?: boolean;
  stateFile: string;
  /** Local HTTP server; optional when the LP is reached through a relay. */
  host?: string;
  port?: number;
  /** Public https URL of this LP, or a relay (https://relay.biloaagents.xyz) that gives it one; at most one. */
  endpoint?: string;
  relay?: string;
  /** The BiloaRegistry the endpoint is listed in; required with endpoint or relay. */
  registry?: Address;
  /** True when the LP is reached only through a Cloudflare Tunnel on this machine. */
  behindTunnel?: boolean;
}

const log = (line: string) => console.log(`${new Date().toISOString()} ${line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]")}`);

export async function runLp(path: string) {
  const c = JSON.parse(readFileSync(path, "utf8")) as FileConfig;
  const url = secret(c.rpcFile);
  const chain = elysiumChain(c.chainId, url);
  const publicClient = createPublicClient({ chain, transport: http(url) });
  if ((await publicClient.getChainId()) !== c.chainId) throw new Error("RPC serves another chain");
  const elysium = createWalletClient({ account: privateKeyToAccount(key(c.elysiumKeyFile)), chain, transport: http(url) });
  const engine = new LpEngine({
    network: c.network,
    coreKey: key(c.coreKeyFile),
    elysium,
    publicClient,
    lock: c.lock,
    usdc: c.usdc,
    clock: await Clock.of(c.network),
    timing: DEFAULT_TIMING,
    spreadBps: BigInt(c.spreadBps),
    minUsdc: c.minUsdc,
    maxUsdc: c.maxUsdc,
    maxOpen: c.maxOpen,
    usdcOnly: c.usdcOnly ?? false,
    stateFile: c.stateFile,
    log,
  });
  await engine.init();
  if (c.endpoint && c.relay) throw new Error("endpoint and relay exclude each other");
  const listing = c.relay ? relayEndpoint(c.relay, elysium.account.address) : c.endpoint;
  if (!listing !== !c.registry) throw new Error("registry goes with endpoint or relay");
  // Checked before anything starts: a listing must be a public https URL.
  const endpoint = listing ? checkEndpoint(listing).toString() : undefined;
  if (c.host !== undefined && c.port === undefined) throw new Error("host needs a port");
  if (c.port === undefined && !c.relay) throw new Error("an LP without a relay needs host and port");
  // Answers carry the signature of the listed key, so a relay or proxy in between cannot change them.
  const answer = async (p: string, b: unknown, ip: string, raw: Buffer) => signAnswer(elysium.account, { chainId: c.chainId, lock: c.lock }, p, raw, (await engine.handle(p, b, ip)) as object);
  const server = c.port === undefined ? undefined : await startServer(answer, { host: c.host ?? "127.0.0.1", port: c.port, log, behindTunnel: c.behindTunnel ?? false });
  const link = c.relay ? connectRelay({ relay: c.relay, account: elysium.account, handle: answer, log }) : undefined;
  // A relay listing is written only once takers can reach this LP through it.
  if (link) {
    // Long enough for a refused timestamp to pass (60 s clock window plus the longest backoff).
    await link.whenReady(120_000).catch((e) => {
      link.close();
      server?.close();
      throw e;
    });
  }
  if (endpoint && c.registry) {
    // Takers refuse a registry bound to another lock, so a listing there would never be used.
    const bound = await publicClient.readContract({ address: c.registry, abi: REGISTRY_ABI, functionName: "lock" });
    if (bound.toLowerCase() !== c.lock.toLowerCase()) throw new Error(`registry ${c.registry} is bound to ${bound}, not this LP's lock`);
    const listed = await publicClient.readContract({ address: c.registry, abi: REGISTRY_ABI, functionName: "endpointOf", args: [elysium.account.address] });
    if (listed !== endpoint) {
      const hash = await elysium.writeContract({ address: c.registry, abi: REGISTRY_ABI, functionName: "register", args: [endpoint] });
      if ((await publicClient.waitForTransactionReceipt({ hash })).status !== "success") throw new Error("registry listing reverted");
      log(`listed ${endpoint} in the registry (tx ${hash})`);
    }
  }
  const timer = setInterval(() => void engine.tick(), 3_000);
  if (server) log(`LP ${engine.core.address} listening on ${c.host ?? "127.0.0.1"}:${c.port}`);
  const stop = () => {
    clearInterval(timer);
    server?.close();
    link?.close();
    log("LP stopped");
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

export function lpFailed(e: unknown): never {
  log(`LP failed: ${clean(e)}`);
  process.exit(1);
}
