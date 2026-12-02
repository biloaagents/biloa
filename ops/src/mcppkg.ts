// The MCP server of a packed release on mainnet, before it is published: the copy installed from
// the release's tarballs runs as an agent's client starts it (BILOA_MCP_MAIN), with no RPC of its
// own. It must report the release's version and the five tools, quote, and swap 10 USDC from the
// test taker's (T's) Elysium to its HyperCore with the LPs in BiloaRegistry (P expected first; the
// swap may still go to another listed LP). T's balances must move by exactly that swap. Asks "yes"
// before anything moves; a rerun follows a swap already started.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface as ask } from "node:readline/promises";
import { ACTIVATION_DUST, LockState, NEW_ACCOUNT_FEE, type ToCoreRecord, heldUsdc, isStandard, readJournal, readLock, withdrawable } from "@biloa/sdk";
import { type Address, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
import { DIR, ELYSIUM_USDC, NET, elysium, fail, keyOf, say } from "./common.js";
import { Server, clean } from "./mcpclient.js";

const SWAP = "10";
const AGENT_DIR = `${DIR}/mcp-agent-n`;
const JOURNAL = `${AGENT_DIR}/journal.json`;
const STATE = `${DIR}/mcppkg-state.json`;
const [VERSION = "", P = ""] = [process.argv[2], process.argv[3]?.toLowerCase()];
if (!/^\d+\.\d+\.\d+$/.test(VERSION) || !/^0x[0-9a-f]{40}$/.test(P) || !process.env.BILOA_MCP_MAIN) {
  throw new Error("usage: BILOA_MCP_MAIN=<installed main.js> mcppkg.js <version> <expected best LP address>");
}
const u8 = (v: string) => parseUnits(v, 8);
// T pays the escrow's activation (1.01) and receives the swap amount, the 0.01 left there included.
// Gas T sends in a swap to HyperCore (approval and lock), with room: what it must hold before "yes".
const GAS_ROOM = 2n * (90_000n + 300_000n + 2n * 35_000n);
const CORE_OUT = u8(NEW_ACCOUNT_FEE) + u8(ACTIVATION_DUST);
const CORE_IN = u8(SWAP);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface State {
  core0?: string;
  usdc0?: string;
}
const loadState = (): State => (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as State) : {});
function saveState(s: State) {
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 1), { mode: 0o600 });
  renameSync(`${STATE}.tmp`, STATE);
}
function record(): ToCoreRecord | undefined {
  const recs = existsSync(JOURNAL) ? readJournal(JOURNAL).filter((r): r is ToCoreRecord => r.dir === "toCore") : [];
  if (recs.length > 1) fail(`the journal holds ${recs.length} swaps; only one was ever to be started`);
  return recs[0];
}

let step = "start";

async function main() {
  const T = elysium(keyOf("taker"));
  const t = T.wallet!.account.address;
  const ely = T.publicClient;
  const usdcOf = (a: Address) => ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const lock = (JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { lock: Address }).lock;
  // No BILOA_RPC_URL or BILOA_RPC_FILE: the server reads and sends through the public RPC.
  const s = new Server({ BILOA_KEY_FILE: `${DIR}/taker.key`, BILOA_AGENT_DIR: AGENT_DIR });

  step = "initialize";
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "biloa-mcppkg", version: "1" } });
  if (init.serverInfo?.version !== VERSION || !init.capabilities?.tools) fail(`initialize answered ${JSON.stringify(init).slice(0, 200)}`);
  s.notify("notifications/initialized");
  const names = ((await s.call("tools/list")).tools as { name: string }[]).map((x) => x.name).join(",");
  if (names !== "quote,swap,swap_status,lp_start,lp_status") fail(`tools/list gave ${names}`);
  say(`MCP_OK ${init.serverInfo.name} ${init.serverInfo.version} from ${process.env.BILOA_MCP_MAIN}, tools ${names}`);

  step = "quote";
  const q = JSON.parse(await s.tool("quote", { direction: "toCore", usdc: SWAP }));
  if (q.wallet.toLowerCase() !== t.toLowerCase()) fail(`quote shows the wallet ${q.wallet}, not T ${t}`);
  const best = q.offers[0];
  if (!best) fail(`no LP offered the swap: ${JSON.stringify(q).slice(0, 400)}`);
  if (best.lp.toLowerCase() !== P) say(`NOTE the best offer is from ${best.lp}, not P ${P}`);
  say(`QUOTE_OK toCore ${JSON.stringify(best)} (${q.offers.length} offer(s), ${q.refused.length} refused)`);

  step = "plan";
  const state = loadState();
  const rec = record();
  if (rec && ["refunded", "abandoned", "lost", "unconfirmed"].includes(rec.stage)) fail(`the swap ${rec.id} ended ${rec.stage}; it is not started again`);
  if (state.core0 && !rec) {
    // Stopped before the swap was recorded: only an unchanged HyperCore balance proves T paid nothing.
    if ((await heldUsdc(NET, t)) !== BigInt(state.core0)) fail("a run stopped before its swap was recorded and T's HyperCore USDC moved since; it is not started again");
    say("RETRY the swap was started before and T paid nothing for it");
    delete state.core0;
    delete state.usdc0;
    saveState(state);
  }
  if (rec && !state.core0) fail("the journal holds a swap of an earlier run without its starting balances");
  const core = await heldUsdc(NET, t);
  const perp = u8(await withdrawable(NET, t));
  const usdc = await usdcOf(t);
  const hype = await ely.getBalance({ address: t });
  say(`START T ${t}: HyperCore ${formatUnits(core, 8)} USDC (${formatUnits(perp, 8)} on perp); Elysium ${formatUnits(usdc, 6)} USDC, ${formatEther(hype)} HYPE`);
  if (!rec) {
    if (!(await isStandard(NET, t))) fail("T is not in standard mode");
    if (perp < CORE_OUT) fail(`T holds ${formatUnits(perp, 8)} USDC on perp; the swap needs ${formatUnits(CORE_OUT, 8)}`);
    if (usdc < parseUnits(best.payElysiumUsdc, 6) + parseUnits("0.05", 6)) fail("T holds too little USDC on Elysium for the lock");
    const { maxFeePerGas } = await ely.estimateFeesPerGas();
    const gasNeed = GAS_ROOM * maxFeePerGas > parseUnits("0.001", 18) ? GAS_ROOM * maxFeePerGas : parseUnits("0.001", 18);
    if (hype < gasNeed) fail(`T holds ${formatEther(hype)} HYPE on Elysium; the approval and the lock need ${formatEther(gasNeed)} at today's fees, with room`);
    say(`PLAN swap ${SWAP} USDC from Elysium to T's HyperCore through the released MCP server: T pays 1.01 USDC to activate the escrow and about ${best.payElysiumUsdc} USDC on Elysium, and receives ${SWAP} USDC on HyperCore`);
    if (!process.stdin.isTTY) fail("run this from a terminal: it asks before it moves funds");
    const rl = ask({ input: process.stdin });
    say("CONFIRM type yes and press Enter to swap; anything else stops here");
    const asked = Date.now();
    const answer = await new Promise<string>((done) => {
      // Lines typed before the plan was shown arrive at once; only an answer typed after it counts.
      rl.on("line", (line) => {
        if (Date.now() - asked > 500) done(line.trim());
      });
    });
    rl.close();
    if (answer !== "yes") fail("nothing swapped");
    state.core0 = String(core);
    state.usdc0 = String(usdc);
    saveState(state);
  }

  step = "swap";
  let job: { id?: string; state: string; stage?: string } = { state: "journal" };
  if (!rec) {
    job = JSON.parse(await s.tool("swap", { direction: "toCore", usdc: SWAP }));
    say(`SWAP_CALLED job ${job.id} ${job.state}${job.stage ? ` at ${job.stage}` : ""} when the call answered`);
  } else {
    say(`RESUME ${rec.id} is in the journal at ${rec.stage}; the server's worker finishes it`);
  }
  const seen = new Set<string>();
  for (const end = Date.now() + 45 * 60_000; ; await sleep(10_000)) {
    const st = JSON.parse(await s.tool("swap_status", job.id ? { id: job.id } : {}));
    for (const l of st.log as string[]) if (!seen.has(l)) seen.add(l) && say(`  worker: ${clean(l).slice(0, 300)}`);
    const j = job.id ? st.jobs[0] : undefined;
    if (j?.state === "failed" || j?.state === "unconfirmed") fail(`toCore ${j.state}: ${clean(j.error ?? "")}`);
    if ((!j || j.state === "done") && !st.openInJournal.length && !st.worker) break;
    if (Date.now() > end) fail("the swap has not ended after 45 minutes; run again to follow it (its worker keeps finishing it)");
  }
  const done = record();
  if (done?.stage !== "done" || !done.lockId) fail(`the swap is at ${done?.stage} in the journal, not done`);
  say(`SWAP_OK toCore ${done.id} done`);

  step = "checks";
  const l = await readLock(ely, lock, done.lockId);
  if (l.state !== LockState.Claimed || l.payer.toLowerCase() !== t.toLowerCase()) fail("the lock is not a claimed lock from T");
  say(`LOCK_OK claimed by the LP ${l.payee}${l.payee.toLowerCase() === P ? " (P)" : ""}, ${formatUnits(l.amount, 6)} USDC`);
  const st = loadState();
  const wCore = CORE_IN - CORE_OUT;
  const wUsdc = -l.amount;
  let dCore = 0n;
  let dUsdc = 0n;
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(3_000);
    dCore = (await heldUsdc(NET, t)) - BigInt(st.core0!);
    dUsdc = (await usdcOf(t)) - BigInt(st.usdc0!);
    if (dCore === wCore && dUsdc === wUsdc) break;
  }
  const show = (v: bigint, dec: number) => `${v >= 0n ? "+" : ""}${formatUnits(v, dec)}`;
  say(`MOVED T: HyperCore ${show(dCore, 8)} (expected ${show(wCore, 8)}), Elysium ${show(dUsdc, 6)} (expected ${show(wUsdc, 6)}) USDC`);
  if (dCore !== wCore || dUsdc !== wUsdc) fail("T's balances did not move by the swap's amounts");
  s.stop();
  say("BILOA_MCPPKG_OK");
  process.exitCode = 0;
  process.exit(0);
}

process.exitCode = 1; // set to 0 only after BILOA_MCPPKG_OK
main().catch((e) => fail(`mcppkg (${step}): ${clean(String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e)).replace(/\s+/g, " ").slice(0, 400)}`));
