// Starts the LP agent: node dist/src/main.js <config.json>
import { readFileSync } from "node:fs";
import { Clock, DEFAULT_TIMING, type Network, REGISTRY_ABI, checkEndpoint } from "@biloa/sdk";
import { type Address, createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysiumChain, key, secret } from "./config.js";
import { LpEngine } from "./engine.js";
import { clean, startServer } from "./server.js";

interface FileConfig {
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
  host: string;
  port: number;
  /** Public https URL of this LP and the BiloaRegistry it is listed in; both or neither. */
  endpoint?: string;
  registry?: Address;
  /** True when the LP is reached only through a Cloudflare Tunnel on this machine. */
  behindTunnel?: boolean;
}

const log = (line: string) => console.log(`${new Date().toISOString()} ${line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]")}`);

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error("usage: main.js <config.json>");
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
  if (!c.endpoint !== !c.registry) throw new Error("endpoint and registry go together");
  if (c.endpoint && c.registry) {
    const endpoint = checkEndpoint(c.endpoint).toString();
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
  const server = await startServer((p, b, ip) => engine.handle(p, b, ip), { host: c.host, port: c.port, log, behindTunnel: c.behindTunnel ?? false });
  const timer = setInterval(() => void engine.tick(), 3_000);
  log(`LP ${engine.core.address} listening on ${c.host}:${c.port}`);
  const stop = () => {
    clearInterval(timer);
    server.close();
    log("LP stopped");
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => {
  log(`LP failed: ${clean(e)}`);
  process.exit(1);
});
