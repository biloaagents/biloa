// Quote, swap and swap status for the agent's own wallet. A swap runs in a worker process of its
// own (worker.ts) that holds the agent directory, so it finishes after the client closes this server,
// and only one process ever writes the journal.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTIVATION_DUST,
  MAINNET,
  NEW_ACCOUNT_FEE,
  type Offer,
  type SwapOrder,
  type TakerBase,
  type TakerRecord,
  findOffers,
  isStandard,
  netOfFee,
  readJournal,
  spotUsdc,
  withdrawable,
} from "@biloa/sdk";
import { holderOf } from "@biloa/lp/dist/src/lock.js";
import { type Address, formatUnits, parseEther, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { agentPaths, balances, taker } from "./agent.js";
import { errorText } from "./rpc.js";

export type Dir = "toElysium" | "toCore";
export const FINAL = ["done", "refunded", "abandoned", "lost", "unconfirmed"];
/** Elysium gas a toCore swap needs at least: an approval and a lock. A toElysium claim's gas the LP sends when short. */
const MIN_GAS = parseEther("0.001");
/** How long a swap call answers within, counted from the call (MCP clients often time out at 60 s). */
const ANSWER_MS = 40_000;
const WORKER = fileURLToPath(new URL("./worker.js", import.meta.url));

export interface Job {
  id: string;
  kind: "swap" | "finish";
  direction?: Dir;
  usdc?: string;
  limit?: string;
  standardMode?: boolean;
  /** For a finisher a crashed worker started: how many crashed in a row before it. */
  gen?: number;
  started: string;
  pid?: number;
  state: "running" | "done" | "failed" | "unconfirmed";
  /** Journal records there before the swap began: the record added after, in its direction, is its own. */
  known?: string[];
  /** The swap's journal record and its stage: the SDK's own account of where the swap stands. */
  record?: string;
  stage?: string;
  result?: unknown;
  error?: string;
}

/** A swap job's state as its journal record has it: done only when the record is done. */
export function jobFromJournal(j: Job, journal: string): Job {
  if (j.kind !== "swap") return j;
  const all = existsSync(journal) ? readJournal(journal) : [];
  const r = j.record ? all.find((x) => x.id === j.record) : j.known ? all.find((x) => !j.known!.includes(x.id) && x.dir === j.direction) : undefined;
  if (!r || r.dir === "signing") return { ...j, state: "failed", error: j.error ?? `stopped before the swap was recorded${j.direction === "toCore" ? " (the 1.01 USDC escrow activation may have been paid)" : ", before anything was paid"}` };
  j = { ...j, record: r.id };
  if (r.stage === "done") return { ...j, stage: r.stage, state: "done", error: undefined };
  // A claim was sent and the escrow is empty: the USDC most likely arrived; the balance tells.
  if (r.stage === "unconfirmed") return { ...j, stage: r.stage, state: "unconfirmed", error: "the claim was sent and the escrow is empty, so the USDC most likely arrived: check the balance before swapping again" };
  if (FINAL.includes(r.stage)) return { ...j, stage: r.stage, state: "failed", error: `the swap ended ${r.stage}${r.stage === "refunded" ? "; the funds came back" : ""}` };
  // Paid and not settled yet: it is finished on chain, never shown as failed meanwhile.
  return { ...j, stage: r.stage, state: "running", error: undefined };
}

export const log = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]")}\n`);

export function direction(v: unknown): Dir {
  if (v !== "toElysium" && v !== "toCore") throw new Error('direction is "toElysium" (pay USDC on HyperCore, receive on Elysium) or "toCore" (pay on Elysium, receive on HyperCore)');
  return v;
}
export function usdcArg(v: unknown, name: string): string {
  if (typeof v !== "string" || !/^\d+(\.\d{1,6})?$/.test(v) || Number(v) <= 0) throw new Error(`${name} is a USDC amount as a string, at most 6 decimals, e.g. "10"`);
  return v;
}
export const me = (t: TakerBase): Address => privateKeyToAccount(t.coreKey).address;

/** An order that every offer passes; the swap's own bound is set from the best one. */
export function open(dir: Dir, usdc: string): SwapOrder {
  return dir === "toCore" ? { dir, token: MAINNET.usdc, usdc, maxAmount: 2n ** 255n } : { dir, token: MAINNET.usdc, usdc, minNet: 0n };
}

function describe(dir: Dir, usdc: string, o: Offer) {
  const amount = BigInt(o.quote.amount);
  return dir === "toCore"
    ? { lp: o.lp, payElysiumUsdc: formatUnits(amount, 6), receiveHyperCoreUsdc: usdc, alsoPaysHyperCoreUsdc: formatUnits(parseUnits(NEW_ACCOUNT_FEE, 6) + parseUnits(ACTIVATION_DUST, 6), 6) }
    : { lp: o.lp, payHyperCoreUsdc: usdc, alsoPaysHyperCoreUsdc: NEW_ACCOUNT_FEE, receiveElysiumUsdc: formatUnits(netOfFee(amount), 6), sendsClaimGas: o.quote.gasDrop === true };
}

/**
 * What the wallet must hold before anything moves. In standard mode HyperCore sends from perp
 * only; a switch to standard mode first moves spot USDC to perp, so then both count.
 */
export async function preCheck(t: TakerBase, dir: Dir, usdc: string, switching: boolean) {
  const who = me(t);
  const [perp, spot, gas] = await Promise.all([withdrawable(t.network, who), spotUsdc(t.network, who), t.publicClient.getBalance({ address: who })]);
  const core = parseUnits(perp, 8) + (switching ? parseUnits(spot, 8) : 0n);
  const need = dir === "toElysium" ? parseUnits(usdc, 8) + parseUnits(NEW_ACCOUNT_FEE, 8) : parseUnits(NEW_ACCOUNT_FEE, 8) + parseUnits(ACTIVATION_DUST, 8);
  if (core < need) {
    const what = dir === "toElysium" ? `${usdc} plus ${NEW_ACCOUNT_FEE} for the escrow account` : "1.01 to open the escrow";
    throw new Error(`the wallet holds ${formatUnits(core, 8)} USDC it can send on HyperCore (perp${switching ? " and spot" : ""}); this swap needs ${what}`);
  }
  if (dir === "toCore" && gas < MIN_GAS) throw new Error("the wallet holds less than 0.001 HYPE on Elysium, which pays the gas of the approval and the lock");
}

export async function quote(a: Record<string, unknown>): Promise<string> {
  const dir = direction(a.direction);
  const usdc = usdcArg(a.usdc, "usdc");
  const t = await taker(log);
  const [{ offers, refused }, held] = await Promise.all([findOffers(t, open(dir, usdc), { registry: MAINNET.registry }), balances(t, me(t))]);
  return JSON.stringify(
    {
      wallet: me(t),
      balances: held,
      direction: dir,
      offers: offers.map((o) => describe(dir, usdc, o)),
      refused: refused.map((r) => ({ lp: r.lp, why: errorText(r.why) })),
      note: offers.length ? "offers are best first; a swap asks again and takes the best one that sets its funds aside" : "no LP offered this swap now",
    },
    null,
    1,
  );
}

const jobsDir = () => join(agentPaths().dir, "jobs");
const workerLog = () => join(agentPaths().dir, "worker.log");
export function readJob(id: string): Job | null {
  try {
    return JSON.parse(readFileSync(join(jobsDir(), `${id}.json`), "utf8")) as Job;
  } catch {
    return null;
  }
}
function jobs(): Job[] {
  if (!existsSync(jobsDir())) return [];
  return readdirSync(jobsDir())
    .filter((f) => /^[0-9a-f]{12}\.json$/.test(f))
    .map((f) => readJob(f.slice(0, -5)))
    .filter((j): j is Job => !!j)
    .sort((x, y) => x.started.localeCompare(y.started))
    .slice(-10);
}
/** A job its worker no longer runs: read from its journal record, and "interrupted" while still open. */
function shown(j: Job | null) {
  if (!j || j.state !== "running" || holderOf(agentPaths().dir) === j.pid) return j;
  if (j.kind === "finish") return { ...j, state: "stopped", note: "its worker stopped; swap_status starts another while swaps are open" };
  const now = jobFromJournal(j, agentPaths().journal);
  return now.state === "running" ? { ...now, state: "interrupted", note: "its worker stopped after paying; swap_status starts one that finishes the swap" } : now;
}

/** The last lines of a log, read from its end only. */
export function tail(file: string, n: number): string[] {
  if (!existsSync(file)) return [];
  const buf = readFileSync(file);
  return buf.subarray(Math.max(0, buf.length - 16_384)).toString("utf8").trimEnd().split("\n").slice(-n);
}

/** Starts a worker in its own session, its output appended to worker.log (0600); resolves with its exit code. */
function startWorker(job: Job): Promise<number> {
  mkdirSync(jobsDir(), { recursive: true, mode: 0o700 });
  const fd = openSync(workerLog(), "a", 0o600);
  const child = spawn(process.execPath, [WORKER, JSON.stringify(job)], { detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const exited = new Promise<number>((ok) => {
    child.on("exit", (code) => ok(code ?? 1));
    child.on("error", () => ok(1));
  });
  child.unref();
  return exited;
}

export const openRecords = (journal: string) =>
  (existsSync(journal) ? readJournal(journal) : []).filter((r): r is Exclude<TakerRecord, { dir: "signing" }> => r.dir !== "signing" && !FINAL.includes(r.stage));

/** Open swaps in the journal with no worker on them get one that finishes them on chain. */
export function finishOpen(): Job | undefined {
  const p = agentPaths();
  if (holderOf(p.dir) || !openRecords(p.journal).length) return undefined;
  const job: Job = { id: randomBytes(6).toString("hex"), kind: "finish", started: new Date().toISOString(), state: "running" };
  void startWorker(job);
  return job;
}

export async function swap(a: Record<string, unknown>): Promise<string> {
  const from = Date.now();
  const dir = direction(a.direction);
  const usdc = usdcArg(a.usdc, "usdc");
  const limit = a.limit === undefined ? undefined : usdcArg(a.limit, "limit");
  const p = agentPaths();
  const busy = holderOf(p.dir);
  if (busy) throw new Error(`a swap, or the finishing of open swaps, runs now (pid ${busy}); follow it with swap_status and call swap once it ends`);
  const t = await taker(log);
  // Unified mode keeps funds where Biloa's sends cannot pay from; the switch changes how the
  // account trades, so it happens only when the agent asks for it.
  const standard = await isStandard(t.network, me(t));
  if (!standard && a.standard_mode !== true) throw new Error(`${me(t)} is in HyperCore's unified mode; Biloa swaps need standard mode (perp and spot apart). Call swap again with standard_mode: true to switch it (it moves no funds to anyone)`);
  await preCheck(t, dir, usdc, !standard);
  if (openRecords(p.journal).length) throw new Error("the journal holds open swaps; swap_status finishes them first, then call swap again");
  const job: Job = { id: randomBytes(6).toString("hex"), kind: "swap", direction: dir, usdc, limit, standardMode: !standard, started: new Date().toISOString(), state: "running" };
  let code: number | null = null;
  void startWorker(job).then((c) => (code = c));
  for (; Date.now() - from < ANSWER_MS; await new Promise((r) => setTimeout(r, 500))) {
    const j = readJob(job.id);
    if (j && j.state !== "running") break;
    if (code !== null && !readJob(job.id)) throw new Error("the swap's worker stopped before it began (another process took the wallet meanwhile); see swap_status");
  }
  const j = shown(readJob(job.id)) ?? job;
  if (j.state === "failed") throw new Error(`the swap failed: ${j.error}`);
  return JSON.stringify({ ...j, note: j.state === "running" ? "the swap runs on in its own process, also after this session; follow it with swap_status" : undefined }, null, 1);
}

export async function swapStatus(a: Record<string, unknown>): Promise<string> {
  const p = agentPaths();
  const t = await taker(log);
  const started = finishOpen();
  const wanted = typeof a.id === "string" ? [shown(readJob(a.id))] : jobs().map(shown);
  const worker = holderOf(p.dir);
  return JSON.stringify(
    {
      wallet: me(t),
      balances: await balances(t, me(t)),
      worker: worker ? { pid: worker } : false,
      jobs: wanted,
      openInJournal: openRecords(p.journal).map((r) => ({ id: r.id, direction: r.dir, usdc: r.usdc, stage: r.stage })),
      finishing: started?.id,
      log: tail(workerLog(), 15),
    },
    null,
    1,
  );
}
