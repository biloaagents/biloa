// The process that moves the agent's funds: one swap, then every open swap in the journal finished
// on chain. It holds the agent directory, so no other process writes the journal meanwhile, and it
// runs in its own session, so the client closing the MCP server does not stop it.
import { spawn } from "node:child_process";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAINNET,
  type SwapOrder,
  claimGasCost,
  type TakerBase,
  finishToCore,
  finishToElysium,
  findOffers,
  isStandard,
  netOfFee,
  readJournal,
  takeBest,
  toStandardPerp,
} from "@biloa/sdk";
import { holdDir } from "@biloa/lp/dist/src/lock.js";
import { erc20Abi, formatUnits, parseUnits } from "viem";
import { agentPaths, taker } from "./agent.js";
import { errorText } from "./rpc.js";
import { type Job, jobFromJournal, me, open, openRecords, preCheck, readJob } from "./swaps.js";

/** Without a limit, a quote further than this from 1:1 is not taken: both sides are USDC. */
const PAR_BPS = 100n;
/**
 * An open swap is tried every 15 s for its first hour, when claims and locks have deadlines of
 * minutes; after that it waits only for refund windows, tried less often, up to every 5 minutes,
 * for a day.
 */
const FAST_MS = 15_000;
const FAST_FOR_MS = 60 * 60_000;
const SLOW_MS = 5 * 60_000;
const FINISH_MS = 24 * 60 * 60_000;

const say = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line.replace(/\b[a-z]+:\/\/\S+/gi, "[url]")}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const p = agentPaths();
let arg: Job | null = null;
try {
  arg = JSON.parse(process.argv[2] ?? "null") as Job | null;
} catch {
  // checked below
}
if (!arg || !/^[0-9a-f]{12}$/.test(arg.id) || (arg.kind !== "swap" && arg.kind !== "finish")) {
  say("usage: worker.js <job as JSON>");
  process.exit(2);
}
let job: Job = { ...arg, pid: process.pid };
let holding = false;

function save(j: Job) {
  if (j.id === job.id) job = j;
  mkdirSync(join(p.dir, "jobs"), { recursive: true, mode: 0o700 });
  const file = join(p.dir, "jobs", `${j.id}.json`);
  const fd = openSync(`${file}.${process.pid}`, "w", 0o600);
  writeSync(fd, JSON.stringify(j, null, 1));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(`${file}.${process.pid}`, file);
}

/** The order with the agent's bound: its limit, else the best quote if it is within PAR_BPS of 1:1. */
async function bounded(t: TakerBase, dir: "toElysium" | "toCore", usdc: string, limit?: string) {
  const { offers, refused } = await findOffers(t, open(dir, usdc), { registry: MAINNET.registry });
  const best = offers[0];
  if (!best) throw new Error(`no LP offered this swap (${refused.map((r) => `${r.lp}: ${errorText(r.why)}`).join("; ") || "none listed"})`);
  const par = parseUnits(usdc, 6);
  const amount = BigInt(best.quote.amount);
  if (dir === "toCore") {
    let max = limit ? parseUnits(limit, 6) : amount;
    if (!limit && amount * 10_000n > par * (10_000n + PAR_BPS)) throw new Error(`the best LP asks ${formatUnits(amount, 6)} USDC on Elysium for ${usdc}; pass limit to accept more than 1% over`);
    // Never more than the wallet holds, whichever LP takes it.
    const held = await t.publicClient.readContract({ address: MAINNET.usdc, abi: erc20Abi, functionName: "balanceOf", args: [me(t)] });
    if (held < amount) throw new Error(`the wallet holds ${formatUnits(held, 6)} USDC on Elysium; the best quote asks ${formatUnits(amount, 6)}`);
    if (max > held) max = held;
    const order: SwapOrder = { dir, token: MAINNET.usdc, usdc, maxAmount: max };
    return { order, offers: offers.filter((o) => BigInt(o.quote.amount) <= max), refused };
  }
  // A wallet short of the claim's gas takes only LPs that send it when they lock.
  const hasGas = (await t.publicClient.getBalance({ address: me(t) })) >= (await claimGasCost(t.publicClient));
  const usable = hasGas ? offers : offers.filter((o) => o.quote.gasDrop === true);
  if (!usable.length) throw new Error("the wallet holds no HYPE for the claim on Elysium and no LP offering this swap sends it");
  const net = netOfFee(BigInt(usable[0]!.quote.amount));
  if (!limit && net * 10_000n < par * (10_000n - PAR_BPS)) throw new Error(`the best LP pays ${formatUnits(net, 6)} USDC on Elysium for ${usdc}; pass limit to accept less than 1% under`);
  const min = limit ? parseUnits(limit, 6) : net;
  const order: SwapOrder = { dir, token: MAINNET.usdc, usdc, minNet: min };
  return { order, offers: usable.filter((o) => netOfFee(BigInt(o.quote.amount)) >= min), refused };
}

/** One open swap, tried until its journal record is final; each swap keeps its own pace. */
async function finishOne(t: TakerBase, id: string, from: number, end: number) {
  for (let n = 0; Date.now() < end; n++) {
    const r = openRecords(p.journal).find((x) => x.id === id);
    if (!r) return;
    // Fast only while a claim or lock may have a deadline of minutes; a refund wait goes slow.
    const urgent = ["locking", "claiming", "opening", "funded", "presigned"].includes(r.stage);
    const wait = urgent && Date.now() - from < FAST_FOR_MS ? FAST_MS : SLOW_MS;
    try {
      say(`FINISH ${r.dir} ${id}: ${r.dir === "toCore" ? await finishToCore(t, r) : await finishToElysium(t, r)}`);
    } catch (e) {
      say(`FINISH ${r.dir} ${id} failed, tried again in ${wait / 1000} s: ${errorText(e)}`);
    }
    // Still open after a try: never tried again at once.
    if (openRecords(p.journal).some((x) => x.id === id)) await sleep(wait);
  }
}

/** Every open swap in the journal, finished on chain or left after a day; returns those left. */
async function finishAll(t: TakerBase) {
  const from = Date.now();
  await Promise.all(openRecords(p.journal).map((r) => finishOne(t, r.id, from, from + FINISH_MS)));
  return openRecords(p.journal).map((r) => r.id);
}

/** The taker, tried again while the chain or HyperCore does not answer and open swaps need it. */
async function takerAgain(): Promise<TakerBase> {
  for (const end = Date.now() + FINISH_MS; ; await sleep(FAST_MS)) {
    try {
      return await taker(say);
    } catch (e) {
      if (Date.now() > end || !openRecords(p.journal).length) throw e;
      say(`the chain does not answer, tried again in ${FAST_MS / 1000} s: ${errorText(e)}`);
    }
  }
}

/**
 * Swap jobs whose worker stopped (killed, crashed) are shown from the journal again: run with the
 * directory held, so their record is the one added in their direction since they started.
 */
function settleStopped() {
  let files: string[] = [];
  try {
    files = readdirSync(join(p.dir, "jobs")).filter((f) => /^[0-9a-f]{12}\.json$/.test(f));
  } catch {
    return;
  }
  for (const f of files) {
    const j = readJob(f.slice(0, -5));
    if (!j || j.state !== "running" || j.id === job.id) continue;
    save(j.kind === "swap" ? jobFromJournal(j, p.journal) : { ...j, state: "failed", error: "its worker stopped; a later worker took over the open swaps" });
  }
}

async function main() {
  // A finisher started as a crashed worker exits waits a moment for it to let go of the directory.
  for (let i = 0; !holding; i++) {
    try {
      holdDir(p.dir);
      holding = true;
    } catch (e) {
      if (job.kind === "finish" && i < 10) {
        await sleep(1_000);
        continue;
      }
      if (job.kind === "swap") save({ ...job, state: "failed", error: `another process uses the wallet: ${errorText(e)}` });
      say(`NOT_STARTED ${job.kind} ${job.id}: ${errorText(e)}`);
      process.exit(3);
    }
  }
  settleStopped();
  if (job.kind === "swap") job.known = readJournal(p.journal).map((r) => r.id);
  // Saved before anything is paid, with the records that were there: a record added later is this swap's.
  save(job);
  say(`START ${job.kind} ${job.id} pid ${process.pid}${job.kind === "swap" ? ` ${job.direction} ${job.usdc} USDC` : ""}`);
  if (job.kind === "swap") {
    try {
      const t = await taker(say);
      // One swap at a time: swaps an earlier process left open are finished first, below.
      if (openRecords(p.journal).length) throw new Error("the journal holds open swaps; they are finished now, call swap again after");
      const dir = job.direction!;
      if (!(await isStandard(t.network, me(t)))) {
        if (!job.standardMode) throw new Error("the wallet is in unified mode");
        await toStandardPerp(t.network, t.coreKey, t.clock);
        say(`${me(t)} is now in standard mode`);
      }
      await preCheck(t, dir, job.usdc!, false);
      const { order, offers, refused } = await bounded(t, dir, job.usdc!, job.limit);
      if (!offers.length) throw new Error("no LP offered this swap within the limit");
      const r = await takeBest(t, order, offers, refused);
      save(jobFromJournal({ ...job, result: { lp: r.lp, quote: r.amount } }, p.journal));
    } catch (e) {
      // Thrown after paying, the swap is still open in the journal and is finished below.
      save(jobFromJournal({ ...job, error: errorText(e) }, p.journal));
    }
  }
  const t = await takerAgain();
  const left = await finishAll(t);
  settleStopped();
  save(job.kind === "swap" ? jobFromJournal(job, p.journal) : { ...job, state: left.length ? "failed" : "done", error: left.length ? `still open after a day: ${left.join(", ")}` : undefined });
  say(`END ${job.kind} ${job.id}${left.length ? `, still open: ${left.join(", ")}` : ""}`);
  process.exit(0);
}

/** A finisher for swaps still open, started before this process exits (it waits for the directory). */
function handOver() {
  try {
    if (!holding || !openRecords(p.journal).length) return;
    // A crash that comes back each time is not handed on forever: swap_status starts the next one.
    const gen = (job.kind === "finish" ? (job.gen ?? 0) : 0) + 1;
    if (gen > 3) return say("HANDOVER stopped after 3 crashed finishers; swap_status starts the next one");
    const next: Job = { id: randomBytes(6).toString("hex"), kind: "finish", started: new Date().toISOString(), state: "running", gen };
    spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify(next)], { detached: true, stdio: ["ignore", "inherit", "inherit"] }).unref();
    say(`HANDOVER finish ${next.id} takes the open swaps`);
  } catch (e) {
    say(`HANDOVER failed: ${errorText(e)}; swap_status starts a finisher`);
  }
}

const crashed = (e: unknown) => {
  say(`CRASH ${errorText(e)}`);
  // A job already settled keeps its state; a paid swap shows its record's state.
  if (job.state === "running") {
    save(job.kind === "swap" ? jobFromJournal({ ...job, error: `the worker stopped: ${errorText(e)}` }, p.journal) : { ...job, state: "failed", error: `the worker stopped: ${errorText(e)}` });
  }
  handOver();
  process.exit(1);
};
process.on("uncaughtException", crashed);
main().catch(crashed);
