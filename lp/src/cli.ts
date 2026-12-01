#!/usr/bin/env node
// biloa-lp: one command from a funded HyperCore account to a live, listed Biloa LP on mainnet.
//   biloa-lp setup  [--name N] [--rpc-file F]   wallet, RPC, settings, public URL, funding, services, listing
//   biloa-lp fund   [--name N]   moves HyperCore USDC to Elysium again; the LP pauses meanwhile
//   biloa-lp status [--name N]   service, listing, public URL and balances
//   biloa-lp unlist [--name N]   leaves BiloaRegistry
//   biloa-lp withdraw <address> [--name N]   after unlist: sends all the LP's funds to <address>
//                                (HyperCore and Elysium, no bridge) and turns the LP off
//   biloa-lp start <config.json> runs the agent in the foreground (what the service runs)
// Setup is safe to run again: it keeps what is in place, checks the public URL before any money
// moves, asks before moving funds and before listing, and restarts the LP if it stops on the way.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Clock,
  LOCK_ABI,
  NEW_ACCOUNT_FEE,
  REGISTRY_ABI,
  checkEndpoint,
  endpointBase,
  heldUsdc,
  info,
  lpTransport,
  quoteFrom,
  safeFetchJson,
  signSpotSend,
  signUsdClassTransfer,
  signUsdSend,
  spotSend,
  spotUsdc,
  submit,
  usdClassTransfer,
  usdSend,
  withdrawable,
} from "@biloa/sdk";
import { type Hex, createPublicClient, createWalletClient, defineChain, erc20Abi, formatEther, formatUnits, getAddress, http, isAddress, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { elysiumChain, key, secret } from "./config.js";
import { ensureStandard, fund } from "./fund.js";
import { CHAIN_ID, EVM_USDC, HYPEREVM_CHAIN_ID, HYPEREVM_RPC, LOCK, NETWORK, REGISTRY, USDC } from "./mainnet.js";
import { type FileConfig, lpFailed, runLp } from "./run.js";
import { clean } from "./server.js";

const MARKER = "# Written by biloa-lp setup.";
const hyperEvmChain = defineChain({
  id: HYPEREVM_CHAIN_ID,
  name: "HyperEVM",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [HYPEREVM_RPC] } },
});
const HERE = dirname(fileURLToPath(import.meta.url));
/** cloudflared reads its token from a file (--token-file) from this release on. */
const CLOUDFLARED_MIN = [2025, 4, 0];
const say = (line: string) => console.log(line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Stop extends Error {}
const stop = (why: string): never => {
  throw new Stop(why);
};

/** Paths of one LP on this machine; `name` names its directory, services and state. */
function paths(name: string) {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(name)) stop("--name takes lowercase letters, digits and dashes");
  return {
    name,
    service: `${name}.service`,
    tunnel: `${name}-tunnel.service`,
    dir: `/etc/${name}`,
    unit: `/etc/systemd/system/${name}.service`,
    tunnelUnit: `/etc/systemd/system/${name}-tunnel.service`,
    cred: `/run/credentials/${name}.service`,
    stateFile: `/var/lib/${name}/lp-state.json`,
    statePath: `/var/lib/private/${name}/lp-state.json`,
  };
}
type Paths = ReturnType<typeof paths>;

// --- the LP service: paused only between swaps, and started again however this run ends ---

let paused: Paths | null = null;
/** Deposits recorded by fund and not yet seen on Elysium: the LP must not spend before they land. */
const inTransit = (p: Paths) => existsSync(`${p.dir}/fund-hype-deposit.json`) || existsSync(`${p.dir}/fund-usdc-deposit.json`);

/** Starts a paused LP again; `wait` also waits for it to listen (not possible in a signal handler). */
async function resume(wait: boolean) {
  if (!paused) return;
  const p = paused;
  paused = null;
  if (inTransit(p)) return say(`PAUSED ${p.service} stays stopped until the recorded deposit lands; run biloa-lp fund --name ${p.name} again`);
  const since = Math.floor(Date.now() / 1000) - 1;
  if (spawnSync("systemctl", ["start", p.service]).status !== 0) return say(`${p.service} did not start again; start it: systemctl start ${p.service}`);
  if (!wait) return say(`STARTED ${p.service} again`);
  try {
    await waitListening(p, since);
    say(`RESUMED ${p.service}`);
  } catch (e) {
    say(`${p.service} was started again but does not listen: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Swaps the LP must still act on in time; claimed toCore and stuck ones may wait while it is stopped. */
function busySwaps(p: Paths): string[] {
  if (!existsSync(p.statePath)) return [];
  const swaps = JSON.parse(readFileSync(p.statePath, "utf8")) as { id: string; dir: string; stage: string }[];
  return swaps
    .filter((s) => !["quoted", "done", "refunded", "failed"].includes(s.stage))
    .filter((s) => !((s.dir === "toCore" && s.stage === "claimed") || s.stage === "stuck"))
    .map((s) => s.id);
}

const active = (unit: string) => spawnSync("systemctl", ["is-active", "--quiet", unit]).status === 0;

/**
 * Stops the LP when no swap needs it in time (read again after the stop, as a quote may land
 * meanwhile). Returns false, with the LP started again, when swaps are open.
 */
function tryPause(p: Paths): boolean {
  if (!active(p.service)) return true;
  execFileSync("systemctl", ["stop", p.service]);
  paused = p;
  if (busySwaps(p).length) {
    paused = null;
    spawnSync("systemctl", ["start", p.service]);
    return false;
  }
  say(`PAUSED ${p.service} while this runs`);
  return true;
}

function pause(p: Paths) {
  if (!tryPause(p)) stop(`the LP has open swaps (${busySwaps(p).join(", ")}); run this again once they are done`);
}

// --- terminal input ---

/**
 * Asks a question. Input typed before it appeared, escape sequences (arrow keys) and other control
 * characters are dropped; hidden input is not echoed; Ctrl-C stops the command.
 */
function ask(question: string, o: { hidden?: boolean; fallback?: string } = {}): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) stop("run this from a terminal: it asks before it changes anything");
  process.stdout.write(o.fallback !== undefined ? `${question} [${o.fallback}]: ` : `${question}: `);
  const shown = Date.now();
  return new Promise((resolve, reject) => {
    let buf = "";
    // 0: plain input; 1: after ESC; 2: inside an ESC [ or ESC O sequence, until its final letter.
    let escape = 0;
    const end = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: string) => {
      if (Date.now() - shown < 300) return;
      for (const ch of chunk) {
        if (escape === 2) {
          if (/[A-Za-z~]/.test(ch)) escape = 0;
          continue;
        }
        if (escape === 1) {
          escape = ch === "[" || ch === "O" ? 2 : 0;
          if (escape) continue;
        }
        if (ch === "\u001b") escape = 1;
        else if (ch === "\u0003") return (end(), reject(new Stop("cancelled")));
        else if (ch === "\r" || ch === "\n") return (end(), resolve(buf.trim() || (o.fallback ?? "")));
        else if (ch === "\u007f" || ch === "\b") {
          if (buf && !o.hidden) process.stdout.write("\b \b");
          buf = buf.slice(0, -1);
        } else if (ch >= " ") {
          buf += ch;
          if (!o.hidden) process.stdout.write(ch);
        }
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

const confirm = async (what: string) => (await ask(`CONFIRM type yes to ${what}; anything else stops here`)) === "yes";

async function askNumber(question: string, fallback: string, ok: (v: number) => boolean): Promise<string> {
  for (;;) {
    const v = await ask(question, { fallback });
    if (/^\d+(\.\d{1,6})?$/.test(v) && ok(Number(v))) return v;
    say(`  ${v} is not accepted here`);
  }
}

// --- files and system ---

/** Writes a file whole, 0600, and moves it into place. */
function writeSecretFile(path: string, text: string) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  writeSync(fd, text);
  fsyncSync(fd);
  closeSync(fd);
  renameSync(tmp, path);
}

/** Creates the LP key once and never replaces it (the link fails if one exists). */
function createKey(path: string, value: Hex) {
  const tmp = `${path}.new`;
  if (existsSync(tmp)) unlinkSync(tmp);
  const fd = openSync(tmp, "wx", 0o600);
  writeSync(fd, `${value}\n`);
  fsyncSync(fd);
  closeSync(fd);
  linkSync(tmp, path);
  unlinkSync(tmp);
}

const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const which = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).stdout.trim();
const journal = (p: Paths, since: number) => run("journalctl", ["-u", p.service, "--since", `@${since}`, "--no-pager", "-o", "cat"]);

/** Waits for the LP to log that it listens, from `since` (seconds since the epoch). */
async function waitListening(p: Paths, since: number) {
  for (let i = 0; i < 45; i++) {
    const log = journal(p, since);
    if (log.includes(" listening on ")) return;
    const failed = log.split("\n").find((l) => l.includes("LP failed"));
    if (failed) stop(failed.replace(/^\S+ /, ""));
    if (!active(p.service) && i > 3) stop(`${p.service} is not running; see journalctl -u ${p.service}`);
    await sleep(2_000);
  }
  stop(`${p.service} did not start listening; see journalctl -u ${p.service}`);
}

/** Starts (or restarts) the LP and waits until it listens. */
async function startLp(p: Paths) {
  const since = Math.floor(Date.now() / 1000) - 1;
  run("systemctl", ["restart", p.service]);
  paused = null;
  await waitListening(p, since);
}

function readConfig(p: Paths): FileConfig | null {
  return existsSync(`${p.dir}/lp.json`) ? (JSON.parse(readFileSync(`${p.dir}/lp.json`, "utf8")) as FileConfig) : null;
}

/** Writes lp.json; `listed` adds the endpoint and registry, so the agent lists itself when it starts. */
function writeConfig(p: Paths, cfg: FileConfig, listed: boolean) {
  const { endpoint, registry: _r, ...rest } = cfg;
  const out = listed ? { ...rest, endpoint: endpoint ?? stop("no endpoint to list"), registry: REGISTRY } : rest;
  writeSecretFile(`${p.dir}/lp.json`, `${JSON.stringify(out, null, 1)}\n`);
}

function clients(p: Paths) {
  const url = secret(`${p.dir}/rpc_url`);
  const chain = elysiumChain(CHAIN_ID, url);
  const k = key(`${p.dir}/lp.key`);
  return {
    account: privateKeyToAccount(k),
    publicClient: createPublicClient({ chain, transport: http(url) }),
    wallet: createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(url) }),
  };
}
type Clients = ReturnType<typeof clients>;

const listedAt = (c: Clients) => c.publicClient.readContract({ address: REGISTRY, abi: REGISTRY_ABI, functionName: "endpointOf", args: [c.account.address] });

/** A quote each way through the public URL, as any taker asks; it must come from this LP. */
async function quotesThrough(endpoint: string, c: Clients, usdc: string) {
  const probe = generatePrivateKey();
  const taker = {
    network: NETWORK,
    coreKey: probe,
    elysium: createWalletClient({ account: privateKeyToAccount(probe), chain: c.publicClient.chain!, transport: http() }),
    publicClient: c.publicClient,
    lock: LOCK,
    clock: await Clock.of(NETWORK),
    log: () => undefined,
    journal: "/dev/null",
  };
  for (const dir of ["toCore", "toElysium"] as const) {
    const q = await quoteFrom(taker, lpTransport(endpoint, { chainId: CHAIN_ID, lock: LOCK, lp: c.account.address }), dir, USDC, usdc);
    if (q.lp.core.toLowerCase() !== c.account.address.toLowerCase()) stop(`${new URL(endpoint).host} answers as LP ${q.lp.core}, not this one`);
    say(`QUOTE_OK ${dir} ${usdc} USDC through ${new URL(endpoint).host}: ${formatUnits(BigInt(q.amount), 6)} USDC on Elysium`);
  }
}

/**
 * Shows the public URL reaches this LP before any money moves: an empty quote request through it
 * must be refused by this LP, which logs the refusal (an unlisted LP gets no other traffic).
 */
async function reachable(p: Paths, endpoint: string): Promise<string> {
  let why = "";
  for (let i = 0; i < 24; i++) {
    const since = Math.floor(Date.now() / 1000) - 1;
    const res = await safeFetchJson(`${endpointBase(endpoint)}/quote`, {}, { timeoutMs: 15_000 }).catch((e) => ({ failed: String((e as Error).message ?? e) }));
    if (res && typeof res === "object" && "failed" in res) why = String(res.failed);
    else if ((res as { error?: unknown })?.error === "missing dir") {
      await sleep(1_000);
      if (journal(p, since).includes("/quote refused: missing dir")) return "";
      why = "the URL answers, but not from this LP (check the tunnel's route)";
    } else why = "the URL does not answer like a Biloa LP";
    if (i === 0) say("  waiting for the tunnel to route the URL to this LP");
    await sleep(5_000);
  }
  if (why.includes("HTTP 403")) why += "; turn off Cloudflare's Browser Integrity Check for this hostname (LP callers are agents, not browsers)";
  return why;
}

async function balances(c: Clients) {
  const a = c.account.address;
  const usdc = await c.publicClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  say(`FUNDS HyperCore perp ${await withdrawable(NETWORK, a)}, spot ${await spotUsdc(NETWORK, a)} USDC; Elysium ${formatUnits(usdc, 6)} USDC, ${formatEther(await c.publicClient.getBalance({ address: a }))} HYPE`);
}

/** Refuses a unit name that is taken by a unit this tool did not write. */
function checkUnit(unit: string, path: string) {
  const props = Object.fromEntries(
    run("systemctl", ["show", "-p", "LoadState", "-p", "FragmentPath", unit])
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  const [load, fragment] = [props.LoadState, props.FragmentPath];
  if (load === "not-found") return;
  if (fragment !== path || !existsSync(path) || !readFileSync(path, "utf8").includes(MARKER)) stop(`${unit} exists and was not written by biloa-lp; choose another --name`);
}

// --- setup ---

async function setup(p: Paths, rpcFrom?: string) {
  // --- this machine: root, systemd, node, cloudflared, and a sandbox the agent loads in ---
  if (process.getuid?.() !== 0) stop("run setup as root: it installs system services");
  if (!which("systemctl") || !which("journalctl") || !which("systemd-run")) stop("setup needs systemd");
  if (Number(process.versions.node.split(".")[0]) < 22) stop("Node 22 or newer is needed");
  if (HERE.includes("/_npx/")) stop("install the package first, then run biloa-lp setup: the service needs a lasting copy");
  checkUnit(p.service, p.unit);
  checkUnit(p.tunnel, p.tunnelUnit);
  const cloudflared = which("cloudflared");
  if (!cloudflared) stop("cloudflared is missing: install it (developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads), then run setup again");
  const version = (run(cloudflared, ["--version"]).match(/(\d+)\.(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
  const newer = version.length === 3 && (version[0]! - CLOUDFLARED_MIN[0]! || version[1]! - CLOUDFLARED_MIN[1]! || version[2]! - CLOUDFLARED_MIN[2]!) >= 0;
  if (!newer) stop(`cloudflared ${version.join(".") || "?"} is too old; ${CLOUDFLARED_MIN.join(".")} or newer reads the token from a file`);
  // The same sandbox the service runs in: a user of its own, no access to /home.
  const sandbox = spawnSync(
    "systemd-run",
    ["--quiet", "--wait", "--pipe", "--collect", "-p", "DynamicUser=yes", "-p", "ProtectHome=yes", "-p", "ProtectSystem=strict", "-p", "PrivateTmp=yes", "-p", "NoNewPrivileges=yes",
      process.execPath, "--input-type=module", "-e", `await import(${JSON.stringify(join(HERE, "run.js"))})`],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (sandbox.status !== 0) stop(`the service's sandbox cannot load the agent from ${HERE} (node and the package must not live under /home or /root): ${(sandbox.stderr.trim().split("\n")[0] ?? "").slice(0, 160)}`);

  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  if (statSync(p.dir).mode & 0o077) stop(`${p.dir} must be 0700`);
  say(`SETUP ${p.name}: files in ${p.dir}, services ${p.service} and ${p.tunnel}`);

  // --- the LP's wallet: one key for HyperCore and Elysium, never printed ---
  const keyFile = `${p.dir}/lp.key`;
  if (!existsSync(keyFile)) {
    const how = await ask("LP wallet: new for a fresh wallet (recommended), or import to paste a key used by nothing else", { fallback: "new" });
    if (how === "import") {
      const raw = await ask("Private key (hidden)", { hidden: true });
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) stop("that is not a 32-byte hex key");
      createKey(keyFile, (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
    } else if (how === "new") createKey(keyFile, generatePrivateKey());
    else stop("answer new or import");
  }
  const address = privateKeyToAccount(key(keyFile)).address;
  say(`WALLET ${address} (key in ${keyFile}; back it up, it holds the LP's funds)`);

  // --- Elysium RPC: checked before it is kept, as a secret (provider URLs carry an API key) ---
  const rpcFile = `${p.dir}/rpc_url`;
  while (!existsSync(rpcFile)) {
    // --rpc-file reads it from a file this machine already keeps (0600), so it is never pasted.
    const url = rpcFrom ? secret(rpcFrom) : await ask("Elysium mainnet RPC URL, e.g. from Alchemy (hidden)", { hidden: true });
    if (rpcFrom) rpcFrom = undefined;
    if (!/^https:\/\/\S+$/.test(url)) {
      say("  the RPC URL must start with https://; try again");
      continue;
    }
    const chain = await createPublicClient({ transport: http(url) })
      .getChainId()
      .catch((e) => clean(e));
    if (chain === CHAIN_ID) writeSecretFile(rpcFile, `${url}\n`);
    else say(`  that URL does not answer as Elysium mainnet (chain ${CHAIN_ID}): ${typeof chain === "number" ? `chain ${chain}` : chain}; try again`);
  }
  const c = clients(p);
  if ((await c.publicClient.getChainId()) !== CHAIN_ID) stop(`${rpcFile} no longer serves Elysium mainnet; delete it and run setup again`);
  const bound = await c.publicClient.readContract({ address: REGISTRY, abi: REGISTRY_ABI, functionName: "lock" });
  const lockUsdc = await c.publicClient.readContract({ address: LOCK, abi: LOCK_ABI, functionName: "usdc" });
  if (bound.toLowerCase() !== LOCK.toLowerCase() || lockUsdc.toLowerCase() !== USDC.toLowerCase()) stop("the Biloa contracts on chain differ from this package's; update it");
  const cap = Number(formatUnits(await c.publicClient.readContract({ address: LOCK, abi: LOCK_ABI, functionName: "maxUsdc" }), 6));
  say(`CHAIN_OK Elysium mainnet, BiloaLock ${LOCK}, BiloaRegistry ${REGISTRY}`);

  // --- settings, asked once and kept in lp.json ---
  let cfg = readConfig(p);
  if (cfg) {
    say(`SETTINGS from ${p.dir}/lp.json: spread ${cfg.spreadBps} bps, ${cfg.minUsdc} to ${cfg.maxUsdc} USDC a swap, up to ${cfg.maxOpen} at once, port ${cfg.port}`);
  } else {
    say("Settings (Enter keeps the value in brackets):");
    const spread = await askNumber("Spread taken on each swap, in basis points", "20", (v) => Number.isInteger(v) && v >= 1 && v <= 500);
    const min = await askNumber("Smallest swap, in USDC", "10", (v) => v >= 10 && v <= cap);
    const maxUsdc = await askNumber(`Largest swap, in USDC (the lock allows ${cap})`, String(Math.min(200, cap)), (v) => v >= Number(min) && v <= cap);
    const maxOpen = await askNumber("Swaps open at once", "4", (v) => Number.isInteger(v) && v >= 1 && v <= 4);
    const port = Number(await askNumber("Local port the tunnel forwards to", "18760", (v) => Number.isInteger(v) && v >= 1024 && v <= 65535));
    const free = await new Promise<boolean>((ok) => {
      const s = createServer()
        .once("error", () => ok(false))
        .listen(port, "127.0.0.1", () => s.close(() => ok(true)));
    });
    if (!free) stop(`port ${port} is in use; run setup again and choose another`);
    cfg = {
      network: NETWORK,
      chainId: CHAIN_ID,
      rpcFile: `${p.cred}/rpc`,
      coreKeyFile: `${p.cred}/key`,
      elysiumKeyFile: `${p.cred}/key`,
      lock: LOCK,
      usdc: USDC,
      spreadBps: Number(spread),
      minUsdc: min,
      maxUsdc,
      maxOpen: Number(maxOpen),
      usdcOnly: true,
      stateFile: p.stateFile,
      host: "127.0.0.1",
      port,
      behindTunnel: true,
    };
    writeConfig(p, cfg, false);
  }

  // --- the public HTTPS URL, served through a Cloudflare Tunnel on this machine ---
  const endpointFile = `${p.dir}/endpoint`;
  const tokenFile = `${p.dir}/tunnel.token`;
  while (!existsSync(endpointFile)) {
    const url = await ask(`Public HTTPS URL of this LP (its Cloudflare Tunnel sends it to http://127.0.0.1:${cfg.port})`);
    try {
      const u = checkEndpoint(url).toString();
      if (u.length > 256) throw new Error("the URL is longer than the registry takes (256)");
      writeSecretFile(endpointFile, `${u}\n`);
    } catch (e) {
      say(`  ${clean(e)}; try again`);
    }
  }
  const endpoint = checkEndpoint(readFileSync(endpointFile, "utf8").trim()).toString();
  const host = new URL(endpoint).host;
  while (!existsSync(tokenFile)) {
    const token = await ask("That tunnel's token (Cloudflare > Networks > Tunnels > the tunnel > the eyJ... part; hidden)", { hidden: true });
    let id = "";
    try {
      const d = JSON.parse(Buffer.from(token, "base64").toString("utf8")) as Record<string, unknown>;
      if (typeof d.t === "string" && typeof d.a === "string" && typeof d.s === "string") id = d.t;
    } catch {
      // not base64 JSON
    }
    if (id) {
      writeSecretFile(tokenFile, token);
      say(`TOKEN_OK tunnel ${id}`);
    } else say("  that is not a Cloudflare tunnel token; try again");
  }

  // --- no wallet listed elsewhere: an imported key must not take over another LP's listing ---
  const listed = await listedAt(c);
  if (listed && listed !== endpoint) stop(`${address} is already listed at another URL; use a wallet for this LP only`);
  cfg = { ...cfg, endpoint };

  // --- the HyperCore account: it exists once it holds USDC, and the agent needs it in standard mode ---
  const onEly = await c.publicClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  if (!inTransit(p) && (await heldUsdc(NETWORK, address)) === 0n && onEly === 0n) {
    say(`WAITING send USDC to ${address} on Hyperliquid (HyperCore), at least ${2 * Number(cfg.minUsdc) + 15} USDC, then run setup again`);
    say("  About 11 USDC buys HYPE for Elysium gas; the rest is shared between HyperCore and Elysium as you choose.");
    return;
  }
  if (!(await ensureStandard(c.account, await Clock.of(NETWORK), say, () => confirm("set standard mode")))) stop("the agent cannot start outside standard mode; run setup again when ready");

  // --- the services: unprivileged, restarted on failure, started at boot ---
  // An LP an earlier run left stopped for a deposit in transit is started again however this ends.
  if (inTransit(p) && !active(p.service)) paused = p;
  pause(p);
  writeConfig(p, cfg, listed === endpoint);
  writeFileSync(
    p.unit,
    `[Unit]
${MARKER}
Description=Biloa Agents LP agent (${p.name})
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
LoadCredential=config:${p.dir}/lp.json
LoadCredential=key:${keyFile}
LoadCredential=rpc:${rpcFile}
StateDirectory=${p.name}
StateDirectoryMode=0700
ExecStart=${process.execPath} ${join(HERE, "main.js")} \${CREDENTIALS_DIRECTORY}/config
Restart=on-failure
RestartSec=10s
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
`,
  );
  writeFileSync(
    p.tunnelUnit,
    `[Unit]
${MARKER}
Description=Cloudflare Tunnel for the Biloa Agents LP (${p.name})
After=network-online.target ${p.service}
Wants=network-online.target

[Service]
Type=notify
DynamicUser=yes
LoadCredential=token:${tokenFile}
ExecStart=${cloudflared} --no-autoupdate tunnel run --token-file \${CREDENTIALS_DIRECTORY}/token
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
`,
  );
  run("systemctl", ["daemon-reload"]);
  run("systemctl", ["enable", p.service, p.tunnel]);
  run("systemctl", ["restart", p.tunnel]);
  if (!inTransit(p)) {
    await startLp(p);
    say(`LP_STARTED ${p.service} listens on 127.0.0.1:${cfg.port}`);
    // --- the public URL must reach this LP before any money moves ---
    const why = await reachable(p, endpoint);
    if (why) {
      // A new LP's URL or token was likely wrong: asked again on the next run. A listed LP's are
      // kept (its tunnel still needs the token), and so are both after a refusal by Cloudflare.
      const retype = listed !== endpoint && !why.includes("HTTP 403");
      if (retype) {
        rmSync(endpointFile);
        rmSync(tokenFile);
      }
      stop(`${host} does not reach this LP: ${why}.${retype ? " Run setup again to enter the URL and token again" : ""}`);
    }
    say(`REACH_OK ${host} reaches this LP`);
  }

  // --- funds: USDC on both sides and HYPE for Elysium gas, moved with the LP paused ---
  pause(p);
  const share = Number(await askNumber("Share of the USDC to keep on Elysium, in percent", "50", (v) => v >= 10 && v <= 90));
  const funded = await fund({
    account: c.account,
    elysium: c.publicClient,
    clock: await Clock.of(NETWORK),
    dir: p.dir,
    elysiumShare: share,
    minUsdc: cfg.minUsdc,
    say,
    confirm: () => confirm("move these funds"),
  });
  if (funded === "declined") stop("no funds moved; run setup again when ready");
  await startLp(p);

  // --- quotes through the public URL, then the listing ---
  await quotesThrough(endpoint, c, cfg.minUsdc);
  if ((await listedAt(c)) !== endpoint) {
    say(`LISTING BiloaRegistry will list ${address} at ${host}; the LP pays the gas, and takers start finding it`);
    if (!(await confirm("list this LP and go live"))) stop("not listed; the LP runs, but no taker finds it. Run setup again to list it");
    writeConfig(p, cfg, true);
    await startLp(p);
    if ((await listedAt(c)) !== endpoint) stop(`the LP started but is not listed; see journalctl -u ${p.service}`);
  }
  say(`LISTED_OK ${address} at ${host}`);
  await balances(c);
  say("BILOA_LP_SETUP_OK");
}

// --- the other commands ---

async function fundAgain(p: Paths) {
  if (process.getuid?.() !== 0) stop("run fund as root: it pauses the LP service");
  const cfg = readConfig(p) ?? stop(`no LP at ${p.dir}; run biloa-lp setup first`);
  const c = clients(p);
  // An LP an earlier run left stopped for a deposit in transit is started again at the end.
  if (inTransit(p) && !active(p.service)) paused = p;
  pause(p);
  const share = Number(await askNumber("Share of the USDC to keep on Elysium, in percent", "50", (v) => v >= 10 && v <= 90));
  const funded = await fund({
    account: c.account,
    elysium: c.publicClient,
    clock: await Clock.of(NETWORK),
    dir: p.dir,
    elysiumShare: share,
    minUsdc: cfg.minUsdc,
    say,
    confirm: () => confirm("move these funds"),
  });
  if (funded === "declined") say("no funds moved");
}

async function status(p: Paths) {
  const cfg = readConfig(p) ?? stop(`no LP at ${p.dir}`);
  const c = clients(p);
  say(`LP ${c.account.address}: service ${active(p.service) ? "running" : "stopped"}, tunnel ${active(p.tunnel) ? "running" : "stopped"}; swaps it must still act on: ${busySwaps(p).length}`);
  const listed = await listedAt(c);
  say(listed ? `LISTED at ${new URL(listed).host}` : "NOT LISTED in BiloaRegistry");
  if (listed) await quotesThrough(listed, c, cfg.minUsdc).catch((e) => say(`QUOTE_FAILED ${clean(e)}`));
  await balances(c);
}

async function unlist(p: Paths) {
  if (process.getuid?.() !== 0) stop("run unlist as root");
  const cfg = readConfig(p) ?? stop(`no LP at ${p.dir}`);
  const c = clients(p);
  const listed = await listedAt(c);
  if (!listed) {
    writeConfig(p, cfg, false);
    return say("NOT LISTED nothing to do");
  }
  if (!(await confirm(`remove ${c.account.address} from BiloaRegistry`))) stop("still listed");
  // Out of the config first, so a restart never lists it again. The LP pauses for the transaction
  // when no swap needs it; with swaps open it keeps running (its own transactions may race this one).
  writeConfig(p, cfg, false);
  if (!tryPause(p)) say("swaps are open: unlisting while the LP runs");
  const hash = await c.wallet.writeContract({ address: REGISTRY, abi: REGISTRY_ABI, functionName: "unregister" });
  if ((await c.publicClient.waitForTransactionReceipt({ hash })).status !== "success") stop(`unregister reverted (tx ${hash})`);
  say(`UNLISTED_OK tx ${hash}; takers no longer find this LP`);
}

async function withdraw(p: Paths, toArg: string | undefined) {
  if (process.getuid?.() !== 0) stop("run withdraw as root");
  // Strict: a mixed-case address must carry a valid checksum, so a typo is caught here.
  if (!toArg || !isAddress(toArg)) stop("usage: biloa-lp withdraw <address> [--name NAME] (a mixed-case address needs a valid checksum)");
  const to = getAddress(toArg as string);
  const cfg = readConfig(p) ?? stop(`no LP at ${p.dir}`);
  const c = clients(p);
  const a = c.account.address;
  if (to.toLowerCase() === a.toLowerCase()) stop("that is the LP's own address");
  if (await listedAt(c)) stop("the LP is still listed: run biloa-lp unlist first, then withdraw once no swap is open");
  if (inTransit(p)) stop("a funding deposit is still in transit; run biloa-lp fund to finish it first");
  // Unlisted in the config too, so no restart lists it again.
  writeConfig(p, cfg, false);
  pause(p);

  const u8 = (v: string) => parseUnits(v, 8);
  const meta = (await info(NETWORK, { type: "spotMeta" })) as { tokens: { name: string; tokenId: string; weiDecimals: number }[] };
  const hype = meta.tokens.filter((t) => t.name === "HYPE");
  if (hype.length !== 1 || hype[0]!.weiDecimals !== 8) stop("spotMeta has no single 8-decimal HYPE token");
  const spot8 = async (coin: string) => {
    const s = (await info(NETWORK, { type: "spotClearinghouseState", user: a.toLowerCase() })) as { balances: { coin: string; total: string; hold: string }[] };
    const b = s.balances.find((x) => x.coin === coin);
    return b ? u8(b.total) - u8(b.hold) : 0n;
  };
  // USDC moves in whole micro-USDC, the unit transfers accept.
  const coreUsdc = ((u8(await withdrawable(NETWORK, a)) + u8(await spotUsdc(NETWORK, a))) / 100n) * 100n;
  const coreHype = await spot8("HYPE");
  const elyUsdc = await c.publicClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const toIsNew = (await heldUsdc(NETWORK, to)) === 0n;
  say(`WITHDRAW from LP ${a} to ${to}:`);
  if (coreUsdc > 0n) say(`PLAN send ${formatUnits(coreUsdc, 8)} USDC on HyperCore${toIsNew ? " (1 USDC of it pays HyperCore's fee for a new account)" : ""}`);
  if (coreHype > 0n) say(`PLAN send ${formatUnits(coreHype, 8)} HYPE on HyperCore spot`);
  if (elyUsdc > 0n) say(`PLAN send ${formatUnits(elyUsdc, 6)} USDC on Elysium`);
  say("PLAN send what funding left on HyperEVM (USDC, and HYPE less its gas)");
  say(`PLAN send the Elysium HYPE (now ${formatEther(await c.publicClient.getBalance({ address: a }))}) less this transfer's gas`);
  say(`PLAN turn off ${p.service} and ${p.tunnel}; the key and settings stay in ${p.dir}`);
  if (!(await confirm(`send everything to ${to}`))) stop("nothing sent");
  // The LP stays off from here on.
  paused = null;
  run("systemctl", ["disable", "--now", p.service, p.tunnel]);

  const clock = await Clock.of(NETWORK);
  const until = async (what: string, check: () => Promise<boolean>) => {
    for (const end = Date.now() + 60_000; !(await check()); await sleep(3_000)) if (Date.now() > end) stop(`timed out waiting for ${what}`);
  };
  const spot = (u8(await spotUsdc(NETWORK, a)) / 100n) * 100n;
  if (spot > 0n) {
    const perp0 = u8(await withdrawable(NETWORK, a));
    const m = usdClassTransfer(NETWORK, formatUnits(spot, 8), true, clock.now());
    await submit(NETWORK, m, m.nonce, await signUsdClassTransfer(c.account, m));
    await until("spot USDC on perp", async () => u8(await withdrawable(NETWORK, a)) >= perp0 + spot);
  }
  // A new recipient's fee is taken from the amount or on top: a second pass sends what the first held back.
  for (let i = 0; i < 3; i++) {
    const perp = (u8(await withdrawable(NETWORK, a)) / 100n) * 100n;
    const fresh = (await heldUsdc(NETWORK, to)) === 0n;
    const amount = fresh ? perp - u8(NEW_ACCOUNT_FEE) : perp;
    if (amount <= 0n) break;
    const m = usdSend(NETWORK, to, formatUnits(amount, 8), clock.now());
    await submit(NETWORK, m, m.time, await signUsdSend(c.account, m));
    await until("the USDC to leave", async () => u8(await withdrawable(NETWORK, a)) < perp);
    say(`SENT ${formatUnits(amount, 8)} USDC on HyperCore`);
  }
  const h = await spot8("HYPE");
  if (h > 0n) {
    const m = spotSend(NETWORK, to, `HYPE:${hype[0]!.tokenId}`, formatUnits(h, 8), clock.now());
    await submit(NETWORK, m, m.time, await signSpotSend(c.account, m));
    say(`SENT ${formatUnits(h, 8)} HYPE on HyperCore spot`);
  }
  const kept: string[] = [];
  // Elysium USDC, when there is gas for it: HyperCore funds above never wait on Elysium gas.
  const usdcNow = await c.publicClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  if (usdcNow > 0n) {
    const fee = (await c.publicClient.estimateContractGas({ account: a, address: USDC, abi: erc20Abi, functionName: "transfer", args: [to, usdcNow] })) * (await c.publicClient.estimateFeesPerGas()).maxFeePerGas;
    if ((await c.publicClient.getBalance({ address: a })) < fee) {
      kept.push(`${formatUnits(usdcNow, 6)} USDC on Elysium`);
      say(`KEPT ${formatUnits(usdcNow, 6)} USDC on Elysium: the LP has no HYPE there for the gas; send it a little HYPE and run withdraw again`);
    } else {
      const hash = await c.wallet.writeContract({ address: USDC, abi: erc20Abi, functionName: "transfer", args: [to, usdcNow] });
      if ((await c.publicClient.waitForTransactionReceipt({ hash })).status !== "success") stop(`the Elysium USDC transfer reverted (tx ${hash})`);
      say(`SENT ${formatUnits(usdcNow, 6)} USDC on Elysium (tx ${hash})`);
    }
  }
  // HyperEVM: what funding left there (bridge fee margins), USDC first while HYPE pays its gas.
  const evm = createPublicClient({ chain: hyperEvmChain, transport: http(HYPEREVM_RPC) });
  const evmWallet = createWalletClient({ account: c.account, chain: hyperEvmChain, transport: http(HYPEREVM_RPC) });
  const evmUsdc = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  if (evmUsdc > 0n) {
    const fee = (await evm.estimateContractGas({ account: a, address: EVM_USDC, abi: erc20Abi, functionName: "transfer", args: [to, evmUsdc] })) * (await evm.estimateFeesPerGas()).maxFeePerGas;
    if ((await evm.getBalance({ address: a })) < fee) {
      kept.push(`${formatUnits(evmUsdc, 6)} USDC on HyperEVM`);
      say(`KEPT ${formatUnits(evmUsdc, 6)} USDC on HyperEVM: no HYPE there for the gas`);
    } else {
      const hash = await evmWallet.writeContract({ address: EVM_USDC, abi: erc20Abi, functionName: "transfer", args: [to, evmUsdc] });
      if ((await evm.waitForTransactionReceipt({ hash })).status !== "success") stop(`the HyperEVM USDC transfer reverted (tx ${hash})`);
      say(`SENT ${formatUnits(evmUsdc, 6)} USDC on HyperEVM (tx ${hash})`);
    }
  }
  // HYPE stays where USDC was kept, so sending a little more HYPE later is enough to finish.
  if (!kept.some((k) => k.endsWith("on HyperEVM"))) {
    const fees = await evm.estimateFeesPerGas();
    const value = (await evm.getBalance({ address: a })) - 21_000n * fees.maxFeePerGas;
    if (value > 0n) {
      const hash = await evmWallet.sendTransaction({ to, value, gas: 21_000n, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
      if ((await evm.waitForTransactionReceipt({ hash })).status !== "success") stop(`the HyperEVM HYPE transfer reverted (tx ${hash})`);
      say(`SENT ${formatEther(value)} HYPE on HyperEVM (tx ${hash})`);
    }
  }
  // Elysium HYPE last: the node reserves gas * maxFeePerGas from the balance, so that is all that stays.
  const left = await c.publicClient.getBalance({ address: a });
  const { maxFeePerGas, maxPriorityFeePerGas } = await c.publicClient.estimateFeesPerGas();
  const gas = await c.publicClient.estimateGas({ account: a, to, value: 1n });
  const value = kept.some((k) => k.endsWith("on Elysium")) ? 0n : left - gas * maxFeePerGas;
  if (value > 0n) {
    const hash = await c.wallet.sendTransaction({ to, value, gas, maxFeePerGas, maxPriorityFeePerGas });
    if ((await c.publicClient.waitForTransactionReceipt({ hash })).status !== "success") stop(`the Elysium HYPE transfer reverted (tx ${hash})`);
    say(`SENT ${formatEther(value)} HYPE on Elysium (tx ${hash})`);
  }
  await balances(c);
  if (kept.length) say(`BILOA_LP_WITHDRAW_PARTIAL the LP is off; still held for want of gas: ${kept.join(", ")}`);
  else say("BILOA_LP_WITHDRAW_OK the LP is off; what is left above is gas dust");
}

const USAGE = `biloa-lp setup  [--name NAME] [--rpc-file FILE]   wallet, settings, public URL, funding, services, listing
biloa-lp fund   [--name NAME]   moves HyperCore USDC to Elysium again
biloa-lp status [--name NAME]   service, listing, public URL and balances
biloa-lp unlist [--name NAME]   leaves BiloaRegistry
biloa-lp withdraw <address> [--name NAME]   after unlist: sends all the LP's funds to <address>
biloa-lp start <config.json>   runs the agent in the foreground (what the service runs)`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return console.log(USAGE);
  if (cmd === "--version" || cmd === "-v") {
    return console.log((JSON.parse(readFileSync(join(HERE, "../../package.json"), "utf8")) as { version: string }).version);
  }
  if (cmd === "start") return runLp(rest[0] ?? stop("usage: biloa-lp start <config.json>"));
  const i = rest.indexOf("--name");
  const p = paths(i >= 0 ? (rest[i + 1] ?? stop("--name needs a value")) : "biloa-lp");
  // Ctrl-C, a closed terminal or a kill during a long wait still start a paused LP again.
  for (const [sig, code] of [["SIGINT", 130], ["SIGHUP", 129], ["SIGTERM", 143]] as const) {
    process.on(sig, () => {
      void resume(false);
      say(`BILOA_LP_STOP ${sig}`);
      process.exit(code);
    });
  }
  const r = rest.indexOf("--rpc-file");
  if (cmd === "setup") await setup(p, r >= 0 ? (rest[r + 1] ?? stop("--rpc-file needs a path")) : undefined);
  else if (cmd === "fund") await fundAgain(p);
  else if (cmd === "status") await status(p);
  else if (cmd === "unlist") await unlist(p);
  else if (cmd === "withdraw") await withdraw(p, rest.find((x, j) => !x.startsWith("--") && rest[j - 1] !== "--name"));
  else {
    console.log(USAGE);
    process.exitCode = 2;
  }
  await resume(true);
}

main().catch((e) => {
  if (process.argv[2] === "start") lpFailed(e);
  say(`BILOA_LP_STOP ${e instanceof Stop ? e.message : clean(e)}`);
  void resume(true).finally(() => process.exit(1));
});
