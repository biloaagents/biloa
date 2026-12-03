#!/usr/bin/env node
// biloa-lp: one command from a funded HyperCore account to a live, listed Biloa LP on mainnet.
//   biloa-lp setup  [--name N] [--rpc-file F]   wallet, RPC, settings, public URL, funding, services, listing
//   biloa-lp fund   [--name N]   moves HyperCore USDC to Elysium again; the LP pauses meanwhile
//   biloa-lp status [--name N]   service, listing, public URL, balances and the LP's own fund moves
//   biloa-lp unlist [--name N]   leaves BiloaRegistry
//   biloa-lp withdraw <address> [--name N]   after unlist: sends all the LP's funds to <address>
//                                (HyperCore and Elysium, no bridge) and turns the LP off
//   biloa-lp start [--dir D]     runs an LP from a directory of this user, reached through the
//                                Biloa relay: no root, domain or tunnel; prepares it on the first run
//   biloa-lp start <config.json> runs the agent in the foreground (what the service runs)
// fund, status, unlist and withdraw take --dir D for an LP run by start.
// Setup is safe to run again: it keeps what is in place, checks the public URL before any money
// moves, asks before moving funds and before listing, and restarts the LP if it stops on the way.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Clock,
  ELYSIUM_PUBLIC_RPC,
  LOCK_ABI,
  NEW_ACCOUNT_FEE,
  REGISTRY_ABI,
  checkEndpoint,
  elysiumTransport,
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
import { CHAIN_ID, EVM_USDC, HYPEREVM_CHAIN_ID, HYPEREVM_RPC, LOCK, NETWORK, REGISTRY, RELAY, USDC } from "./mainnet.js";
import { holdDir, holderOf } from "./lock.js";
import { type RebalanceSettings, rebalanceMoves, rebalanceStatus } from "./rebalance.js";
import { relayEndpoint } from "./relay.js";
import { type FileConfig, type LpHandle, STOP_WAIT_MS, fromFile, lpFailed, mustAct, runLp, startLp as startAgent } from "./run.js";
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
    home: false,
  };
}
type Paths = ReturnType<typeof paths>;

/** An LP run by `start` from a directory of this user: no services, its state next to its keys. */
function homePaths(dir: string): Paths {
  const d = resolve(dir);
  // A service LP's directory holds its public URL and tunnel token; its agent runs under systemd.
  let cfg: FileConfig | null = null;
  try {
    cfg = existsSync(`${d}/lp.json`) ? (JSON.parse(readFileSync(`${d}/lp.json`, "utf8")) as FileConfig) : null;
  } catch {
    stop(`${d}/lp.json is not valid JSON`);
  }
  if (existsSync(`${d}/endpoint`) || existsSync(`${d}/tunnel.token`) || cfg?.behindTunnel || cfg?.port !== undefined) stop(`${d} belongs to an LP that runs as a service: use --name instead of --dir`);
  return { name: d, service: "", tunnel: "", dir: d, unit: "", tunnelUnit: "", cred: d, stateFile: `${d}/lp-state.json`, statePath: `${d}/lp-state.json`, home: true };
}

const holder = (p: Paths) => holderOf(p.dir);
const hold = (p: Paths) => holdDir(p.dir);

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
  return mustAct(JSON.parse(readFileSync(p.statePath, "utf8")) as { id: string; dir: string; stage: string }[]).map((s) => s.id);
}

const active = (unit: string) => spawnSync("systemctl", ["is-active", "--quiet", unit]).status === 0;

/**
 * Stops the LP when no swap needs it in time (read again after the stop, as a quote may land
 * meanwhile). Returns false, with the LP started again, when swaps are open.
 */
function tryPause(p: Paths): boolean {
  // A home LP cannot be paused from here: false while it runs, else held by this command.
  if (p.home) {
    if (holder(p)) return false;
    hold(p);
    return true;
  }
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
  if (p.home) {
    if (!tryPause(p)) stop(`the LP runs from ${p.dir}; stop it first (Ctrl-C where it runs)`);
    // Stopped with swaps open, the LP needs its funds where they are to finish them.
    if (busySwaps(p).length) stop(`the LP has open swaps (${busySwaps(p).join(", ")}): start it again to finish them, then run this`);
    return;
  }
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

async function askYesNo(question: string, fallback: "yes" | "no"): Promise<boolean> {
  for (;;) {
    const a = await ask(`${question}? yes or no`, { fallback });
    if (a === "yes" || a === "no") return a === "yes";
    say("  answer yes or no");
  }
}

/**
 * The LP's rebalancing from a --rebalance or --no-rebalance switch and what it kept. It is chosen
 * in a terminal only: an LP that never chose keeps it off (undefined) until a run from one asks.
 */
async function rebalanceFrom(flag: "on" | "off" | undefined, kept: RebalanceSettings | null | undefined, share: number): Promise<RebalanceSettings | null | undefined> {
  if (flag === "off" || (flag === undefined && kept === null)) return null;
  if (flag === undefined && kept) return { share, withdraw: kept.withdraw };
  if (!process.stdin.isTTY) return flag === "on" ? stop("--rebalance asks whether USDC may come back from Elysium: run it from a terminal") : undefined;
  if (flag === undefined) {
    say("While it runs, the LP can keep its split by itself: its quotes follow its stock, and it moves USDC from HyperCore to Elysium when Elysium runs low (minutes).");
    if (!(await askYesNo("Let the LP keep both sides stocked by itself", "yes"))) return null;
  }
  say("When HyperCore runs low, the LP first prices swaps so takers refill it. It can also bring USDC back from Elysium by itself, through Elysium's bridge; that USDC reaches HyperCore about a day later.");
  return { share, withdraw: await askYesNo("Let the LP bring USDC back from Elysium by itself", "no") };
}

function sayRebalance(r: RebalanceSettings | null | undefined) {
  if (r === undefined) return say("REBALANCE not chosen yet, so off: a run from a terminal asks");
  if (!r) return say("REBALANCE off: the LP takes its plain spread and moves no funds by itself (--rebalance turns it on)");
  say(`REBALANCE on: quotes follow the LP's stock, Elysium is topped up from HyperCore when it runs low, ${r.share}% of the USDC aimed at Elysium; ${r.withdraw ? "USDC comes back from Elysium by itself when HyperCore stays short (about a day)" : "no USDC comes back from Elysium by itself"}`);
}

/**
 * The running LP's own moves between its sides: those sending funds now, or (`all`) any under
 * way. Funds are not moved by hand beside the first; withdrawing all waits for every one.
 */
function rebalancing(p: Paths, all = false): string[] {
  return rebalanceMoves(p.statePath)
    .filter((m) => all || m.sending)
    .map((m) => m.what);
}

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

/**
 * Writes lp.json; `listed` adds the registry (and the endpoint of an LP without a relay), so the
 * agent lists itself when it starts.
 */
function writeConfig(p: Paths, cfg: FileConfig, listed: boolean) {
  const { endpoint, registry: _r, ...rest } = cfg;
  const out = listed ? { ...rest, ...(cfg.relay ? {} : { endpoint: endpoint ?? stop("no endpoint to list") }), registry: REGISTRY } : rest;
  writeSecretFile(`${p.dir}/lp.json`, `${JSON.stringify(out, null, 1)}\n`);
}

function clients(p: Paths) {
  const url = secret(`${p.dir}/rpc_url`);
  const chain = elysiumChain(CHAIN_ID, url);
  const k = key(`${p.dir}/lp.key`);
  return {
    account: privateKeyToAccount(k),
    publicClient: createPublicClient({ chain, transport: elysiumTransport(url) }),
    wallet: createWalletClient({ account: privateKeyToAccount(k), chain, transport: elysiumTransport(url) }),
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

/**
 * Keeps the Elysium RPC URL, checked first, as a secret (provider URLs carry an API key). Enter
 * keeps the public RPC; an own one is asked first and the public RPC backs it up.
 */
async function keepRpc(p: Paths, rpcFrom?: string) {
  const rpcFile = `${p.dir}/rpc_url`;
  while (!existsSync(rpcFile)) {
    // --rpc-file reads it from a file this machine already keeps (0600), so it is never pasted.
    const url = rpcFrom ? secret(rpcFrom) : (await ask("Elysium mainnet RPC URL with your API key, e.g. from Alchemy (hidden), or Enter for the public RPC", { hidden: true })) || ELYSIUM_PUBLIC_RPC;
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
}

/** The LP's clients, once its RPC serves Elysium mainnet and the contracts there are this package's. */
async function chainChecked(p: Paths, rpcFrom?: string): Promise<Clients> {
  await keepRpc(p, rpcFrom);
  const c = clients(p);
  if ((await c.publicClient.getChainId()) !== CHAIN_ID) stop(`${p.dir}/rpc_url no longer serves Elysium mainnet; delete it and run this again`);
  const bound = await c.publicClient.readContract({ address: REGISTRY, abi: REGISTRY_ABI, functionName: "lock" });
  const lockUsdc = await c.publicClient.readContract({ address: LOCK, abi: LOCK_ABI, functionName: "usdc" });
  if (bound.toLowerCase() !== LOCK.toLowerCase() || lockUsdc.toLowerCase() !== USDC.toLowerCase()) stop("the Biloa contracts on chain differ from this package's; update it");
  say(`CHAIN_OK Elysium mainnet, BiloaLock ${LOCK}, BiloaRegistry ${REGISTRY}`);
  return c;
}

/** The largest swap BiloaLock takes, in USDC. */
const swapCap = async (c: Clients) => Number(formatUnits(await c.publicClient.readContract({ address: LOCK, abi: LOCK_ABI, functionName: "maxUsdc" }), 6));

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

async function setup(p: Paths, rpcFrom?: string, rebalanceFlag?: "on" | "off") {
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

  const rpcFile = `${p.dir}/rpc_url`;
  const c = await chainChecked(p, rpcFrom);
  const cap = await swapCap(c);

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
  // Read with the LP paused, so no move starts after the look.
  const moving = rebalancing(p);
  const share = Number(await askNumber("Share of the USDC to keep on Elysium, in percent", "50", (v) => v >= 10 && v <= 90));
  cfg = { ...cfg, rebalance: await rebalanceFrom(rebalanceFlag, cfg.rebalance, share) };
  sayRebalance(cfg.rebalance);
  writeConfig(p, cfg, (await listedAt(c)) === endpoint);
  // The settings and the listing still apply; only funding waits for the LP's own moves to end.
  if (moving.length) say(`FUND_SKIPPED the LP is moving funds between its sides (${moving.join(", ")}); run setup again to fund once biloa-lp status shows them done`);
  else {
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
  }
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

// --- start: an LP run from a directory of this user, reached through the relay ---

const DEFAULT_HOME = join(homedir(), ".biloa", "lp");

interface HomeFlags {
  /** The relay; the last run's, else Biloa's, when left out. */
  relay?: string;
  rpcFrom?: string;
  /** Move funds between the sides again, as on the first run. */
  fund: boolean;
  spread?: string;
  min?: string;
  max?: string;
  open?: string;
  share?: string;
  /** --rebalance or --no-rebalance. */
  rebalance?: "on" | "off";
}

/** A setting from its flag, else the last run's, else its default; refused when out of range. */
function setting(name: string, flag: string | undefined, kept: string | number | undefined, fallback: string, ok: (v: number) => boolean): string {
  const v = flag ?? (kept === undefined ? fallback : String(kept));
  if (!/^\d+(\.\d{1,6})?$/.test(v) || !ok(Number(v))) stop(`${name} ${v} is not accepted here; pass --${name} with another value`);
  return v;
}

/**
 * Runs an LP in the foreground: a wallet made here, funds split between HyperCore and Elysium on
 * the first run (each move after a yes), a listing at the relay after a yes, then live until Ctrl-C.
 */
async function startHome(p: Paths, f: HomeFlags) {
  if (Number(process.versions.node.split(".")[0]) < 22) stop("Node 22 or newer is needed");
  if (f.relay) relayEndpoint(f.relay, "0x");
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  if (statSync(p.dir).mode & 0o077) stop(`${p.dir} must be 0700: chmod 700 ${p.dir}`);
  hold(p);
  const kept = readConfig(p);
  const relay = f.relay ?? kept?.relay ?? RELAY;
  const prepared = `${p.dir}/prepared`;
  const preparing = !existsSync(prepared) || f.fund || inTransit(p);
  // Funds move only while no swap needs them where they are.
  if (preparing && busySwaps(p).length) stop(`the LP has open swaps (${busySwaps(p).join(", ")}); funds move only once they are settled`);
  if (preparing && rebalancing(p).length) stop(`the LP is moving funds between its sides (${rebalancing(p).join(", ")}); start it without --fund and let it finish`);

  // --- the LP's wallet: one key for HyperCore and Elysium, made here once and never printed ---
  const keyFile = `${p.dir}/lp.key`;
  if (!existsSync(keyFile)) createKey(keyFile, generatePrivateKey());
  const address = privateKeyToAccount(key(keyFile)).address;
  say(`WALLET ${address} (key in ${keyFile}; back it up, it holds the LP's funds)`);
  if (preparing && !process.stdin.isTTY) stop("this run moves funds after a yes: run it from a terminal");
  const c = await chainChecked(p, f.rpcFrom);
  const cap = await swapCap(c);

  const spreadBps = Number(setting("spread", f.spread, kept?.spreadBps, "20", (v) => Number.isInteger(v) && v >= 1 && v <= 500));
  const minUsdc = setting("min", f.min, kept?.minUsdc, "10", (v) => v >= 10 && v <= cap);
  const maxUsdc = setting("max", f.max, kept?.maxUsdc, String(Math.min(200, cap)), (v) => v >= Number(minUsdc) && v <= cap);
  const maxOpen = Number(setting("open", f.open, kept?.maxOpen, "4", (v) => Number.isInteger(v) && v >= 1 && v <= 4));
  let share = Number(setting("share", f.share, kept?.rebalance?.share, "50", (v) => v >= 10 && v <= 90));
  // An LP prepared before it kept its share is asked for it once, before it keeps that split; so is
  // one whose rebalancing was off (no share kept) and is turned on again.
  const askShare = (kept?.rebalance === undefined && !preparing && f.rebalance !== "off") || (kept?.rebalance === null && f.rebalance === "on");
  if (kept && askShare && f.share === undefined && process.stdin.isTTY) {
    share = Number(await askNumber("Share of the USDC the LP keeps on Elysium, in percent", "50", (v) => v >= 10 && v <= 90));
  }
  say(`SETTINGS spread ${spreadBps} bps, ${minUsdc} to ${maxUsdc} USDC a swap, up to ${maxOpen} at once`);
  const rebalance = await rebalanceFrom(f.rebalance, kept?.rebalance, share);
  sayRebalance(rebalance);

  // --- funds: the first run waits for USDC on HyperCore, then puts the chosen share on Elysium ---
  if (preparing) {
    const onEly = await c.publicClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] });
    if (!inTransit(p) && (await heldUsdc(NETWORK, address)) === 0n && onEly === 0n) {
      say(`WAITING send USDC to ${address} on Hyperliquid (HyperCore), at least ${2 * Number(minUsdc) + 15} USDC; this waits for it (Ctrl-C stops)`);
      say(`  About 11 USDC buys HYPE for Elysium gas; ${share}% of the rest goes to Elysium (--share), the rest stays on HyperCore.`);
      const arrived = async () => (await heldUsdc(NETWORK, address)) > 0n || (await c.publicClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [address] })) > 0n;
      for (let i = 1; !(await arrived()); i++) {
        if (i % 30 === 0) say("  still waiting for USDC on HyperCore");
        await sleep(10_000);
      }
      say(`RECEIVED ${formatUnits(await heldUsdc(NETWORK, address), 8)} USDC on HyperCore`);
    }
    if (!(await ensureStandard(c.account, await Clock.of(NETWORK), say, () => confirm("set standard mode")))) stop("the agent cannot start outside standard mode; run start again when ready");
    const funded = await fund({
      account: c.account,
      elysium: c.publicClient,
      clock: await Clock.of(NETWORK),
      dir: p.dir,
      elysiumShare: share,
      minUsdc,
      say,
      confirm: () => confirm("move these funds"),
    });
    if (funded === "declined") stop("no funds moved; run biloa-lp start again when ready");
    writeSecretFile(prepared, `${new Date().toISOString()}\n`);
  }

  // --- the listing: the relay gives the LP its URL, BiloaRegistry lets takers find it ---
  const endpoint = relayEndpoint(relay, address);
  const listed = await listedAt(c);
  if (listed && listed !== endpoint) stop(`${address} is listed at ${new URL(listed).host}; run biloa-lp unlist --dir ${p.dir} first, or give this LP a wallet of its own`);
  let list = listed === endpoint;
  if (!list && process.stdin.isTTY) {
    say(`LISTING BiloaRegistry will list ${address} at ${new URL(endpoint).host}; the LP pays the gas, and takers start finding it`);
    list = await confirm("list this LP and go live");
  }
  if (!list) say("UNLISTED the LP runs and settles its swaps, but takers do not find it; run start from a terminal to list it");
  writeConfig(
    p,
    { network: NETWORK, chainId: CHAIN_ID, rpcFile: `${p.dir}/rpc_url`, coreKeyFile: keyFile, elysiumKeyFile: keyFile, lock: LOCK, usdc: USDC, spreadBps, minUsdc, maxUsdc, maxOpen, usdcOnly: true, stateFile: p.stateFile, relay, rebalance },
    list,
  );
  // Stopping is safe while no swap needs the LP; with some open, a first Ctrl-C only warns.
  let lp: LpHandle | undefined;
  let warned = 0;
  let stopping = false;
  const end = (sig: string) => {
    if (stopping) process.exit(1);
    const open = lp ? lp.openSwaps() : busySwaps(p).length;
    if (open && sig === "SIGINT" && Date.now() - warned > 10_000) {
      warned = Date.now();
      say(`OPEN ${open} swap(s) still need this LP: if it stays off past their deadlines, it can lose their funds. Ctrl-C again within 10 s stops it anyway`);
      return;
    }
    stopping = true;
    if (open) say(`STOPPED with ${open} open swap(s): start it again soon, it picks them up where they are`);
    say("STOPPING running steps finish first (up to 60 s; Ctrl-C again exits at once)");
    void Promise.race([lp?.stop(), sleep(STOP_WAIT_MS)]).finally(() => {
      say(`BILOA_LP_STOP ${sig}`);
      process.exit(open ? 1 : 0);
    });
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => end(sig));
  lp = await startAgent({ ...fromFile(readConfig(p) ?? stop(`${p.dir}/lp.json is missing`)), stillListing: () => !!readConfig(p)?.registry });
  say(`LIVE ${address} through ${new URL(relay).host}, ${!list ? "not listed" : lp.listed() ? "listed in BiloaRegistry" : "to be listed once the relay answers"}`);
  if (lp.listed()) await quotesThrough(endpoint, c, minUsdc).catch((e) => say(`QUOTE_FAILED ${e instanceof Stop ? e.message : clean(e)}`));
  await balances(c).catch((e) => say(`BALANCES_FAILED ${clean(e)}`));
  say("RUNNING keep this open: the LP must stay online to settle its swaps. Ctrl-C stops it (with swaps open, it warns first)");
}

// --- the other commands ---

async function fundAgain(p: Paths) {
  if (!p.home && process.getuid?.() !== 0) stop("run fund as root: it pauses the LP service");
  const cfg = readConfig(p) ?? stop(`no LP at ${p.dir}; run biloa-lp setup first`);
  const c = clients(p);
  // An LP an earlier run left stopped for a deposit in transit is started again at the end.
  if (!p.home && inTransit(p) && !active(p.service)) paused = p;
  pause(p);
  // Read with the LP paused, so no move starts after the look.
  const moving = rebalancing(p);
  if (moving.length) stop(`the LP is moving funds between its sides (${moving.join(", ")}); biloa-lp status shows when it is done`);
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
  // The split just made is the one the LP keeps from now on.
  else if (cfg.rebalance && cfg.rebalance.share !== share) {
    writeConfig(p, { ...cfg, rebalance: { ...cfg.rebalance, share } }, !!cfg.registry);
    say(`REBALANCE the LP keeps ${share}% on Elysium from now on`);
  }
}

async function status(p: Paths) {
  const cfg = readConfig(p) ?? stop(`no LP at ${p.dir}`);
  const c = clients(p);
  const running = p.home ? (holder(p) ? `running (pid ${holder(p)})` : "stopped") : `service ${active(p.service) ? "running" : "stopped"}, tunnel ${active(p.tunnel) ? "running" : "stopped"}`;
  say(`LP ${c.account.address}: ${running}; swaps it must still act on: ${busySwaps(p).length}`);
  const listed = await listedAt(c);
  say(listed ? `LISTED at ${new URL(listed).host}` : "NOT LISTED in BiloaRegistry");
  if (listed) await quotesThrough(listed, c, cfg.minUsdc).catch((e) => say(`QUOTE_FAILED ${clean(e)}`));
  await balances(c);
  sayRebalance(cfg.rebalance);
  for (const line of rebalanceStatus(p.statePath)) say(line);
}

/**
 * A running service reads its config only when it starts: one still retrying its listing (logged
 * "not listed yet" and not listed since) is restarted on the unlisted config, its running steps
 * finishing first.
 */
async function stopListingRetries(p: Paths) {
  if (p.home || !active(p.service)) return;
  const id = run("systemctl", ["show", "-p", "InvocationID", "--value", p.service]).trim();
  if (!id) return;
  const log = run("journalctl", [`_SYSTEMD_INVOCATION_ID=${id}`, "--no-pager", "-o", "cat"]);
  const waiting = log.lastIndexOf("not listed yet");
  const done = Math.max(log.lastIndexOf(" in the registry (tx "), log.lastIndexOf("not trying again"), log.lastIndexOf("no longer lists this LP"));
  if (waiting < 0 || done > waiting) return;
  say(`RESTART ${p.service} was still trying to list itself: restarted on the unlisted config`);
  await startLp(p);
}

async function unlist(p: Paths) {
  if (!p.home && process.getuid?.() !== 0) stop("run unlist as root");
  // A running home LP's own transactions would race this one, and its start could list it again.
  if (p.home && !tryPause(p)) stop(`the LP runs from ${p.dir}; stop it first (Ctrl-C where it runs), then unlist`);
  const cfg = readConfig(p) ?? stop(`no LP at ${p.dir}`);
  const c = clients(p);
  const listed = await listedAt(c);
  if (!listed) {
    writeConfig(p, cfg, false);
    await stopListingRetries(p);
    return say("NOT LISTED nothing to do");
  }
  if (!(await confirm(`remove ${c.account.address} from BiloaRegistry`))) stop("still listed");
  // Out of the config first, so a restart never lists it again. The LP pauses for the transaction
  // when no swap needs it; with swaps open it keeps running (its own transactions may race this one).
  writeConfig(p, cfg, false);
  if (!p.home && !tryPause(p)) say("swaps are open: unlisting while the LP runs");
  const hash = await c.wallet.writeContract({ address: REGISTRY, abi: REGISTRY_ABI, functionName: "unregister" });
  if ((await c.publicClient.waitForTransactionReceipt({ hash })).status !== "success") stop(`unregister reverted (tx ${hash})`);
  say(`UNLISTED_OK tx ${hash}; takers no longer find this LP`);
  if (!paused) await stopListingRetries(p);
}

async function withdraw(p: Paths, toArg: string | undefined) {
  if (!p.home && process.getuid?.() !== 0) stop("run withdraw as root");
  // Strict: a mixed-case address must carry a valid checksum, so a typo is caught here.
  if (!toArg || !isAddress(toArg)) stop("usage: biloa-lp withdraw <address> [--dir DIR | --name NAME] (a mixed-case address needs a valid checksum)");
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
  const moving = rebalancing(p, true);
  if (moving.length) stop(`the LP is moving funds between its sides (${moving.join(", ")}); start it again and keep it running until biloa-lp status shows them done, then withdraw`);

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
  say(p.home ? `PLAN the key and settings stay in ${p.dir}` : `PLAN turn off ${p.service} and ${p.tunnel}; the key and settings stay in ${p.dir}`);
  if (!(await confirm(`send everything to ${to}`))) stop("nothing sent");
  // The LP stays off from here on.
  paused = null;
  if (!p.home) run("systemctl", ["disable", "--now", p.service, p.tunnel]);
  // A home LP's next start prepares it again, as a new one.
  else rmSync(`${p.dir}/prepared`, { force: true });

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

const USAGE = `biloa-lp start [--dir DIR] [--rpc-file FILE] [--spread BPS] [--min USDC] [--max USDC] [--open N] [--share PCT] [--fund] [--relay URL] [--rebalance | --no-rebalance]
    runs an LP in the foreground from DIR (default ~/.biloa/lp), reached through the Biloa relay.
    The first run makes its wallet, waits for USDC on HyperCore, splits it between HyperCore and
    Elysium (--share, default 50%) and lists the LP, each after a yes. --fund splits it again.
    While it runs, the LP keeps that split: quotes follow its stock, Elysium is topped up from
    HyperCore when it runs low, and USDC comes back from Elysium (about a day) only if allowed.
    --no-rebalance turns that off; --rebalance turns it on and asks again about bringing USDC back.
biloa-lp status   [--dir DIR | --name NAME]   listing, quotes, balances and the LP's own fund moves
biloa-lp fund     [--dir DIR | --name NAME]   moves HyperCore USDC to Elysium again (the LP stopped)
biloa-lp unlist   [--dir DIR | --name NAME]   leaves BiloaRegistry
biloa-lp withdraw <address> [--dir DIR | --name NAME]   after unlist: sends all the LP's funds to <address>
biloa-lp setup    [--name NAME] [--rpc-file FILE] [--rebalance | --no-rebalance]   as root: an LP as system
    services behind your own Cloudflare Tunnel and domain (wallet, settings, public URL, funding,
    services, listing); it keeps the split as start does
biloa-lp start <config.json>   runs the agent from a config file (what the service runs)
Without --dir or --name, commands use ~/.biloa/lp, or the service LP biloa-lp when it exists and this runs as root.`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return console.log(USAGE);
  if (cmd === "--version" || cmd === "-v") {
    return console.log((JSON.parse(readFileSync(join(HERE, "../../package.json"), "utf8")) as { version: string }).version);
  }
  if (rest.includes("--help") || rest.includes("-h")) return console.log(USAGE);
  if (cmd === "start" && rest[0] && !rest[0].startsWith("-")) {
    if (existsSync(rest[0]) && statSync(rest[0]).isDirectory()) stop(`${rest[0]} is a directory: biloa-lp start --dir ${rest[0]}`);
    if (rest.length > 1) stop("start <config.json> takes no other arguments");
    return runLp(rest[0]);
  }
  // Each command takes only its own flags, each value once and never another flag.
  const FLAGS: Record<string, string[]> = {
    start: ["--dir", "--rpc-file", "--spread", "--min", "--max", "--open", "--share", "--relay"],
    setup: ["--name", "--rpc-file"],
    fund: ["--dir", "--name"],
    status: ["--dir", "--name"],
    unlist: ["--dir", "--name"],
    withdraw: ["--dir", "--name"],
  };
  const valued = FLAGS[cmd ?? ""] ?? [];
  const switches = cmd === "start" ? ["--fund", "--rebalance", "--no-rebalance"] : cmd === "setup" ? ["--rebalance", "--no-rebalance"] : [];
  let positional = 0;
  for (const [i, x] of rest.entries()) {
    if (valued.includes(rest[i - 1] ?? "")) continue;
    if (!x.startsWith("-")) {
      // Only withdraw takes one: the address.
      if (cmd !== "withdraw" || ++positional > 1) stop(`${cmd} does not take ${x}; see biloa-lp --help`);
      continue;
    }
    if (!valued.includes(x) && !switches.includes(x)) stop(`${cmd} does not take ${x}; see biloa-lp --help`);
    if (rest.indexOf(x) !== i) stop(`${x} is given twice`);
  }
  const opt = (flag: string) => {
    const i = rest.indexOf(flag);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) stop(`${flag} needs a value`);
    return v;
  };
  const [dir, name] = [opt("--dir"), opt("--name")];
  if (rest.includes("--rebalance") && rest.includes("--no-rebalance")) stop("--rebalance and --no-rebalance exclude each other");
  const rebalanceFlag = rest.includes("--rebalance") ? "on" : rest.includes("--no-rebalance") ? "off" : undefined;
  if (dir !== undefined && name !== undefined) stop("--dir and --name exclude each other");
  // Without either: start uses ~/.biloa/lp; the other commands use whichever LP this machine has.
  let service = name !== undefined || cmd === "setup";
  if (dir === undefined && !service && cmd !== "start" && process.getuid?.() === 0 && existsSync("/etc/biloa-lp/lp.json")) {
    if (existsSync(`${DEFAULT_HOME}/lp.json`)) stop(`this machine has two LPs: pass --dir ${DEFAULT_HOME} or --name biloa-lp`);
    service = true;
  }
  const p = dir !== undefined ? homePaths(dir) : service ? paths(name ?? "biloa-lp") : homePaths(DEFAULT_HOME);
  if (cmd === "setup" && p.home) stop("setup runs an LP as system services; for an LP from a directory use biloa-lp start --dir");
  if (cmd === "start") {
    if (!p.home) stop("start takes --dir, or a config file; services run through biloa-lp setup");
    return startHome(p, { relay: opt("--relay"), rpcFrom: opt("--rpc-file"), fund: rest.includes("--fund"), spread: opt("--spread"), min: opt("--min"), max: opt("--max"), open: opt("--open"), share: opt("--share"), rebalance: rebalanceFlag });
  }
  // Ctrl-C, a closed terminal or a kill during a long wait still start a paused LP again.
  for (const [sig, code] of [["SIGINT", 130], ["SIGHUP", 129], ["SIGTERM", 143]] as const) {
    process.on(sig, () => {
      void resume(false);
      say(`BILOA_LP_STOP ${sig}`);
      process.exit(code);
    });
  }
  if (cmd === "setup") await setup(p, opt("--rpc-file"), rebalanceFlag);
  else if (cmd === "fund") await fundAgain(p);
  else if (cmd === "status") await status(p);
  else if (cmd === "unlist") await unlist(p);
  else if (cmd === "withdraw") await withdraw(p, rest.find((x, j) => !x.startsWith("--") && rest[j - 1] !== "--name" && rest[j - 1] !== "--dir"));
  else {
    console.log(USAGE);
    process.exitCode = 2;
  }
  await resume(true);
}

main().catch((e) => {
  if (process.argv[2] === "start" && process.argv[3] && !process.argv[3].startsWith("-") && !(e instanceof Stop)) lpFailed(e);
  say(`BILOA_LP_STOP ${e instanceof Stop ? e.message : clean(e)}`);
  void resume(true).finally(() => process.exit(1));
});
