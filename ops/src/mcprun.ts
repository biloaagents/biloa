// The MCP server on mainnet, driven the way an agent's client drives it: the test taker (T) is the
// agent. It quotes and swaps 10 USDC each way with the LPs in BiloaRegistry through the server's
// tools (asking "yes" first), follows the swaps with swap_status and checks that T's balances moved
// by exactly the two swaps. Then lp_status and lp_start on the LP directory given (L3, unlisted and
// empty): lp_start refuses an LP that is not prepared, and runs a prepared one in the background,
// unlisted, until this run stops it again.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createInterface as ask } from "node:readline/promises";
import { join } from "node:path";
import {
  ACTIVATION_DUST,
  LockState,
  NEW_ACCOUNT_FEE,
  type ToCoreRecord,
  type ToElysiumRecord,
  heldUsdc,
  isStandard,
  netOfFee,
  readJournal,
  readLock,
  withdrawable,
} from "@biloa/sdk";
import { holderOf } from "@biloa/lp/dist/src/lock.js";
import { key } from "@biloa/lp/dist/src/config.js";
import { type Address, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DIR, ELYSIUM_USDC, NET, elysium, fail, keyOf, say } from "./common.js";

type Dir = "toElysium" | "toCore";
const SWAP = "10";
const MAIN = join(import.meta.dirname, "../../mcp/dist/src/main.js");
const AGENT_DIR = `${DIR}/mcp-agent`;
const JOURNAL = `${AGENT_DIR}/journal.json`;
const STATE = `${DIR}/mcprun-state.json`;
const [LP_HOME = "", P = ""] = [process.argv[2], process.argv[3]?.toLowerCase()];
if (!LP_HOME.startsWith("/") || !/^0x[0-9a-f]{40}$/.test(P)) throw new Error("usage: mcprun.js /absolute/lp-directory <expected best LP address>");
const FINAL = ["done", "refunded", "abandoned", "lost", "unconfirmed"];
const u8 = (v: string) => parseUnits(v, 8);
const CORE_OUT = u8(SWAP) + u8(NEW_ACCOUNT_FEE) + u8(NEW_ACCOUNT_FEE) + u8(ACTIVATION_DUST);
const CORE_IN = u8(SWAP);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clean = (s: string) => s.replace(/\b[a-z]+:\/\/\S+/gi, "[url]");

/** The server as an MCP client starts it: its own process, newline JSON-RPC on stdin and stdout. */
class Server {
  private child: ChildProcessWithoutNullStreams;
  private waiting = new Map<number, (m: { result?: any; error?: { code: number; message: string } }) => void>();
  private n = 0;
  constructor() {
    this.child = spawn(process.execPath, [MAIN], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/root", BILOA_KEY_FILE: `${DIR}/taker.key`, BILOA_RPC_FILE: "/etc/biloa/rpc_url", BILOA_AGENT_DIR: AGENT_DIR },
    });
    createInterface({ input: this.child.stdout }).on("line", (l) => {
      let m: { id?: number; result?: any; error?: { code: number; message: string } };
      try {
        m = JSON.parse(l);
      } catch {
        fail(`the server wrote a line that is not JSON-RPC on stdout: ${clean(l).slice(0, 200)}`);
      }
      if (typeof m.id === "number") this.waiting.get(m.id)?.(m);
    });
    createInterface({ input: this.child.stderr }).on("line", (l) => say(`  server: ${clean(l).slice(0, 300)}`));
    this.child.on("exit", (code) => this.waiting.size && fail(`the server exited (${code}) with ${this.waiting.size} call(s) unanswered`));
  }
  call(method: string, params?: unknown, ms = 180_000): Promise<any> {
    const id = ++this.n;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error(`${method} got no answer in ${ms / 1000} s`)), ms);
      this.waiting.set(id, (m) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        if (m.error) no(new Error(`${method}: ${m.error.code} ${m.error.message}`));
        else ok(m.result);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  notify(method: string) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }
  /** A tool's text, or its error text when `error` is true; anything else fails the run. */
  async tool(name: string, args: Record<string, unknown>, error = false): Promise<string> {
    const r = (await this.call("tools/call", { name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
    const text = r.content?.[0]?.text ?? "";
    if (!!r.isError !== error) fail(`${name} ${error ? "should have failed" : "failed"}: ${clean(text).slice(0, 400)}`);
    return text;
  }
  stop() {
    this.child.stdin.end();
  }
}

interface State {
  core0?: string;
  usdc0?: string;
}
const loadState = (): State => (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as State) : {});
function saveState(s: State) {
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 1), { mode: 0o600 });
  renameSync(`${STATE}.tmp`, STATE);
}
const records = () =>
  existsSync(JOURNAL) ? readJournal(JOURNAL).filter((r): r is ToCoreRecord | ToElysiumRecord => r.dir === "toCore" || r.dir === "toElysium") : [];
function recordOf(dir: Dir) {
  const recs = records().filter((r) => r.dir === dir);
  if (recs.length > 1) fail(`the journal holds ${recs.length} ${dir} swaps; only one was ever to be started`);
  return recs[0];
}

let step = "start";

async function main() {
  const T = elysium(keyOf("taker"));
  const t = T.wallet!.account.address;
  const ely = T.publicClient;
  const usdcOf = (a: Address) => ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const s = new Server();

  // --- the handshake an MCP client makes, and the five tools ---
  step = "initialize";
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "biloa-mcprun", version: "1" } });
  if (init.protocolVersion !== "2025-06-18" || !init.capabilities?.tools) fail(`initialize answered ${JSON.stringify(init).slice(0, 200)}`);
  s.notify("notifications/initialized");
  const names = ((await s.call("tools/list")).tools as { name: string }[]).map((x) => x.name).join(",");
  if (names !== "quote,swap,swap_status,lp_start,lp_status") fail(`tools/list gave ${names}`);
  say(`MCP_OK ${init.serverInfo.name} ${init.serverInfo.version}, protocol ${init.protocolVersion}, tools ${names}`);

  // --- quotes through the server: P first in both directions ---
  step = "quote";
  const quoted: Record<Dir, { offers: Record<string, string>[]; wallet: string }> = {} as never;
  for (const dir of ["toElysium", "toCore"] as Dir[]) {
    const q = JSON.parse(await s.tool("quote", { direction: dir, usdc: SWAP }));
    if (q.wallet.toLowerCase() !== t.toLowerCase()) fail(`quote shows the wallet ${q.wallet}, not T ${t}`);
    const best = q.offers[0];
    if (!best || best.lp.toLowerCase() !== P) fail(`the best ${dir} offer is not from ${P}: ${JSON.stringify(q).slice(0, 400)}`);
    say(`QUOTE_OK ${dir} ${JSON.stringify(best)} (${q.offers.length} offer(s), ${q.refused.length} refused)`);
    quoted[dir] = q;
  }

  // --- where the run stands; nothing moves before "yes" ---
  step = "plan";
  const state = loadState();
  const recs = { toElysium: recordOf("toElysium"), toCore: recordOf("toCore") };
  const ended = Object.values(recs).filter((r) => r && FINAL.includes(r.stage) && r.stage !== "done");
  if (ended.length) fail(`${ended.map((r) => `${r!.dir} ${r!.id} ended ${r!.stage}`).join("; ")}; it is not started again`);
  if (state.core0 && !recs.toElysium && !recs.toCore) {
    // Stopped before any swap record: only an unchanged HyperCore balance proves T paid nothing.
    if ((await heldUsdc(NET, t)) !== BigInt(state.core0)) fail("a run stopped before its swaps were recorded and T's HyperCore USDC moved since; it is not started again");
    say("RETRY the swaps were started before and T paid nothing for them");
    delete state.core0;
    delete state.usdc0;
    saveState(state);
  }
  const todo = (["toElysium", "toCore"] as Dir[]).filter((d) => !recs[d]);
  if (state.core0 && todo.length === 2) fail("state without swaps");
  if (!state.core0 && todo.length < 2) fail("the journal holds swaps of an earlier run without its starting balances");
  const core = await heldUsdc(NET, t);
  const perp = parseUnits(await withdrawable(NET, t), 8);
  const usdc = await usdcOf(t);
  const hype = await ely.getBalance({ address: t });
  say(`START T ${t}: HyperCore ${formatUnits(core, 8)} USDC (${formatUnits(perp, 8)} on perp); Elysium ${formatUnits(usdc, 6)} USDC, ${formatEther(hype)} HYPE`);
  // The swaps send from perp in standard mode; this run never switches T's mode.
  if (todo.length && !(await isStandard(NET, t))) fail("T is not in standard mode");
  if (todo.length) {
    if (todo.length === 2) {
      // toElysium runs first; its USDC on Elysium then pays the toCore lock.
      const toCoreAsks = BigInt(parseUnits(quoted.toCore.offers[0]!.payElysiumUsdc!, 6));
      const toElysiumGives = BigInt(parseUnits(quoted.toElysium.offers[0]!.receiveElysiumUsdc!, 6));
      if (perp < CORE_OUT) fail(`T holds ${formatUnits(perp, 8)} USDC on perp; the two swaps need ${formatUnits(CORE_OUT, 8)}`);
      if (usdc + toElysiumGives < toCoreAsks + parseUnits("0.05", 6)) fail("T holds too little USDC on Elysium for the toCore lock");
    }
    if (hype < parseUnits("0.002", 18)) fail("T holds less than 0.002 HYPE on Elysium for the gas of two swaps");
    for (const d of todo) {
      say(
        d === "toElysium"
          ? `PLAN swap ${SWAP} USDC from T's HyperCore to Elysium through the MCP server: T pays 11 USDC into the escrow (1 is HyperCore's account fee) and receives ${quoted.toElysium.offers[0]!.receiveElysiumUsdc} USDC on Elysium`
          : `PLAN then swap ${SWAP} USDC from Elysium to T's HyperCore through the MCP server: T pays 1.01 USDC to activate the escrow and ${quoted.toCore.offers[0]!.payElysiumUsdc} USDC on Elysium, and receives ${SWAP} USDC on HyperCore`,
      );
    }
    if (!process.stdin.isTTY) fail("run this from a terminal: it asks before it moves funds");
    const rl = ask({ input: process.stdin });
    say("CONFIRM type yes and press Enter to swap; anything else stops here");
    const answer = (await rl.question("")).trim();
    rl.close();
    if (answer !== "yes") fail("nothing swapped");
    if (!state.core0) {
      state.core0 = String(core);
      state.usdc0 = String(usdc);
      saveState(state);
    }
  }

  // --- the swaps, one after the other, each followed until it ends ---
  for (const dir of ["toElysium", "toCore"] as Dir[]) {
    step = `swap ${dir}`;
    let job: { id?: string; state: string; stage?: string; error?: string };
    if (todo.includes(dir)) {
      job = JSON.parse(await s.tool("swap", { direction: dir, usdc: SWAP }));
      say(`SWAP_CALLED ${dir} job ${job.id} ${job.state}${job.stage ? ` at ${job.stage}` : ""} when the call answered`);
    } else {
      say(`RESUME ${dir} ${recs[dir]!.id} is in the journal at ${recs[dir]!.stage}; the server's worker finishes it`);
      job = { state: "journal" };
    }
    // Followed until the swap's record is done and no worker holds the wallet, printing the worker's log.
    const seen = new Set<string>();
    for (const end = Date.now() + 45 * 60_000; ; await sleep(10_000)) {
      const st = JSON.parse(await s.tool("swap_status", job.id ? { id: job.id } : {}));
      for (const l of st.log as string[]) if (!seen.has(l)) seen.add(l) && say(`  worker: ${clean(l).slice(0, 300)}`);
      const j = job.id ? st.jobs[0] : undefined;
      const open = (st.openInJournal as { direction: string }[]).filter((r) => r.direction === dir);
      // "interrupted" is a paid swap whose worker stopped: this swap_status call started another.
      if (j?.state === "failed" || j?.state === "unconfirmed") fail(`${dir} ${j.state}: ${clean(j.error ?? "")}`);
      if ((!j || j.state === "done") && !open.length && !st.worker) break;
      if (Date.now() > end) fail(`${dir} has not ended after 45 minutes; run again to follow it (its worker keeps finishing it)`);
    }
    const rec = recordOf(dir);
    if (rec?.stage !== "done") fail(`${dir} is at ${rec?.stage} in the journal, not done`);
    say(`SWAP_OK ${dir} ${rec.id} done`);
  }

  // --- T's balances moved by exactly the two swaps ---
  step = "checks";
  const st = loadState();
  const te = recordOf("toElysium") as ToElysiumRecord;
  const tc = recordOf("toCore") as ToCoreRecord;
  if (!te.lockId || !tc.lockId) fail("a swap has no lock in the journal");
  const d = JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { lock: Address };
  const le = await readLock(ely, d.lock, te.lockId);
  const lc = await readLock(ely, d.lock, tc.lockId);
  for (const [dir, l, payer, payee] of [["toElysium", le, P, t], ["toCore", lc, t, P]] as const) {
    if (l.state !== LockState.Claimed || l.payer.toLowerCase() !== payer.toLowerCase() || l.payee.toLowerCase() !== payee.toLowerCase()) fail(`the ${dir} lock is not a claimed lock from ${payer} to ${payee}`);
  }
  const wCore = CORE_IN - CORE_OUT;
  const wUsdc = netOfFee(le.amount) - lc.amount;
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
  if (dCore !== wCore || dUsdc !== wUsdc) fail("T's balances did not move by the two swaps' amounts");
  const status = JSON.parse(await s.tool("swap_status", {}));
  if (status.openInJournal.length) fail(`swap_status still shows open swaps: ${JSON.stringify(status.openInJournal)}`);
  say(`STATUS_OK swap_status shows no open swap; balances ${JSON.stringify(status.balances)}`);

  // --- the LP tools on the LP directory: refused while not prepared, then run in the background ---
  step = "lp";
  const lpAddr = privateKeyToAccount(key(`${LP_HOME}/lp.key`)).address;
  if (holderOf(LP_HOME)) fail(`the LP in ${LP_HOME} already runs; this run starts it itself`);
  const before = JSON.parse(await s.tool("lp_status", { dir: LP_HOME }));
  if (before.address !== lpAddr || before.running !== false || before.listed !== false) fail(`lp_status: ${JSON.stringify(before).slice(0, 400)}`);
  say(`LP_STATUS_OK ${lpAddr} not running, not listed; balances ${JSON.stringify(before.balances)}`);
  const marker = `${LP_HOME}/prepared`;
  if (existsSync(marker)) fail(`${marker} exists; the LP was to be left unprepared`);
  const refused = await s.tool("lp_start", { dir: LP_HOME }, true);
  if (!/not prepared/.test(refused)) fail(`lp_start refused for another reason: ${clean(refused)}`);
  say("LP_START_REFUSED_OK an LP that is not prepared is sent to its first run in a terminal");
  // The LP's first run (stage J) left this marker; emptying it removed it. Put back for this check
  // only: unlisted and with no terminal, the LP runs but takers never find it.
  // However this run ends (a failed check, Ctrl-C), the LP it starts is stopped and the marker goes.
  process.on("exit", () => {
    const left = holderOf(LP_HOME);
    if (left) {
      try {
        process.kill(left, "SIGINT");
      } catch {
        // gone already
      }
    }
    rmSync(marker, { force: true });
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => fail(`stopped by ${sig}; the LP it started is told to stop`));
  writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
  const logFile = `${LP_HOME}/lp.log`;
  const from = existsSync(logFile) ? readFileSync(logFile).length : 0;
  let pid = 0;
  let broke = "";
  try {
    const started = await s.tool("lp_start", { dir: LP_HOME });
    if (!/runs in the background|is still starting/.test(started)) throw new Error(`lp_start: ${clean(started).slice(0, 600)}`);
    say(`LP_START_ANSWER ${clean(started.split("\n")[0]!)}`);
    // lp_start answers within 40 s; a slower start is followed here, as lp_status would.
    const ran = () => readFileSync(logFile).subarray(from).toString("utf8");
    for (const end = Date.now() + 180_000; !/^RUNNING /m.test(ran()); await sleep(2_000)) {
      if (/^BILOA_LP_STOP/m.test(ran()) || Date.now() > end) throw new Error(`the LP did not start: ${clean(ran()).slice(-600)}`);
    }
    if (!/^LIVE .*not listed/m.test(ran())) throw new Error(`the LP started but not unlisted: ${clean(ran()).slice(-600)}`);
    pid = holderOf(LP_HOME);
    if (!pid) throw new Error("the LP said RUNNING but no process holds its directory");
    const running = JSON.parse(await s.tool("lp_status", { dir: LP_HOME }));
    if (running.running?.pid !== pid || running.listed !== false) throw new Error(`lp_status while running: ${JSON.stringify(running).slice(0, 400)}`);
    say(`LP_START_OK pid ${pid} runs in the background, unlisted; log tail: ${JSON.stringify(running.log.slice(-2))}`);
    // Its own process: the server closing leaves it running.
    s.stop();
    await sleep(2_000);
    if (holderOf(LP_HOME) !== pid) throw new Error("the LP stopped with the server");
    say("DETACHED_OK the LP kept running after the server exited");
  } catch (e) {
    broke = (e as Error).message;
  } finally {
    pid ||= holderOf(LP_HOME);
    if (pid) {
      process.kill(pid, "SIGINT");
      for (let i = 0; i < 75 && holderOf(LP_HOME); i++) await sleep(1_000);
    }
    rmSync(marker, { force: true });
  }
  if (broke) fail(`${broke} (the LP was stopped again${holderOf(LP_HOME) ? " but still runs" : ""})`);
  if (holderOf(LP_HOME)) fail(`the LP (pid ${pid}) did not stop`);
  say("LP_STOPPED_OK stopped again, its prepared marker removed");
  say("BILOA_MCP_OK");
  process.exitCode = 0;
  process.exit(0);
}

process.exitCode = 1; // set to 0 only after BILOA_MCP_OK
main().catch((e) => fail(`mcprun (${step}): ${clean(String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e)).replace(/\s+/g, " ").slice(0, 400)}`));
