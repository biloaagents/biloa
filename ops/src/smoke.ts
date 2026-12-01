// Stage 3f: two test swaps on mainnet by the test taker (T), who finds the LP (P) through
// BiloaRegistry as any agent would: 10 USDC from HyperCore to Elysium, then 10 USDC back. P first
// sends T what it lacks on HyperCore for the escrow fees. Nothing moves until the operator types
// "yes", also the finishing of swaps a stopped run left open. A direction is started again only
// when it is proven that T paid nothing for it. The stage passes when both swaps are done, each
// moved T's balances by exactly its amounts, and every Elysium transaction of P during the runs
// stayed within the gas it sets aside.
import { createInterface } from "node:readline/promises";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  ACTIVATION_DUST,
  Clock,
  LOCK_ABI,
  LockState,
  NEW_ACCOUNT_FEE,
  type SwapOrder,
  type TakerConfig,
  type ToCoreRecord,
  type ToElysiumRecord,
  eventsInRange,
  findOffers,
  heldUsdc,
  isStandard,
  lpTransport,
  multiSigSigners,
  netOfFee,
  readJournal,
  readLock,
  resumeSwaps,
  withdrawable,
  setStandardMode,
  signSetAbstraction,
  signUsdClassTransfer,
  signUsdSend,
  spotUsdc,
  submit,
  takeBest,
  usdClassTransfer,
  usdSend,
} from "@biloa/sdk";
import { GAS } from "@biloa/lp/dist/src/engine.js";
import { type Address, type Hex, type Transaction, decodeFunctionData, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DIR, ELYSIUM_CHAIN_ID, ELYSIUM_USDC, NET, addressOf, elysium, fail, keyOf, say } from "./common.js";

type Dir = "toElysium" | "toCore";
const DIRS: Dir[] = ["toElysium", "toCore"];
const SWAP = "10";
const JOURNAL = `${DIR}/taker-journal.json`;
const STATE = `${DIR}/smoke-state.json`;
const u8 = (v: string) => parseUnits(v, 8);
/** What each swap takes from T on HyperCore (the escrow with its account fee, or the activation) and gives it there. */
const CORE_OUT: Record<Dir, bigint> = { toElysium: u8(SWAP) + u8(NEW_ACCOUNT_FEE), toCore: u8(NEW_ACCOUNT_FEE) + u8(ACTIVATION_DUST) };
const CORE_IN: Record<Dir, bigint> = { toElysium: 0n, toCore: u8(SWAP) };
const MIN_NET = parseUnits("9.95", 6);
const MAX_AMOUNT = parseUnits("10.05", 6);
const TOP_UP_MAX = u8("3");
const MIN_T_GAS = parseUnits("0.001", 18);
/** A busy LP (one swap at a time) is asked again this often, this many times; nothing is paid meanwhile. */
const RETRY_MS = 5_000;
const RETRIES = 60;
const MAX_SCAN = 50_000n;
const ENDPOINT_ABI = [{ type: "function", name: "endpointOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "string" }] }] as const;

/**
 * One confirmed run: its blocks and the nonces of P and T at its start and end. The start is read
 * block first, the end nonces first, so every transaction with a nonce in range is in its blocks.
 */
interface Run {
  from: string;
  p: number;
  t: number;
  end?: string;
  pEnd?: number;
  tEnd?: number;
}
/** A started direction: T's balances when it started (8 and 6 decimals), and how its balance check went. */
interface Started {
  core0: string;
  usdc0: string;
  balance?: string;
}
interface State {
  runs: Run[];
  started: Partial<Record<Dir, Started>>;
  /** Journal records of swaps that ended without T paying anything; they are passed over. */
  retired: string[];
}
const loadState = (): State => ({ runs: [], started: {}, retired: [], ...(existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as Partial<State>) : {}) });
function saveState(s: State) {
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 1), { mode: 0o600 });
  renameSync(`${STATE}.tmp`, STATE);
}

let step = "start";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  step = "setup";
  const d = JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { lock: Address; registry: Address };
  const P = privateKeyToAccount(keyOf("lp"));
  const Tc = privateKeyToAccount(keyOf("taker"));
  const T = elysium(keyOf("taker"));
  const t = T.wallet!.account.address;
  const p = P.address;
  const ely = T.publicClient;
  const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const clock = await Clock.of(NET);
  const usdcOf = (a: Address) => ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const coreOf = (a: Address) => heldUsdc(NET, a);
  const endpoint = await ely.readContract({ address: d.registry, abi: ENDPOINT_ABI, functionName: "endpointOf", args: [p] });
  if (!endpoint) fail("the LP is not listed in the registry");
  let nextNonce = 0;
  const log = (m: string) => {
    if (m.includes("retrying with nonce")) nextNonce++;
    say(`  ${m.replace(/https?:\/\/\S+/g, "[url]").slice(0, 300)}`);
  };
  const cfg: TakerConfig = {
    network: NET,
    coreKey: keyOf("taker"),
    elysium: T.wallet!,
    publicClient: ely,
    lock: d.lock,
    clock,
    send: lpTransport(endpoint, { chainId: ELYSIUM_CHAIN_ID, lock: d.lock, lp: p }),
    log,
    journal: JOURNAL,
    // T sends its toCore claim the moment it can, inside the new escrow's first seconds, so the
    // run also shows a refused claim going through on its next pre-signed nonce.
    settleMs: 0,
  };
  const state = loadState();
  const swapRecord = (dir: Dir) => {
    const recs = readJournal(JOURNAL).filter((r): r is ToCoreRecord | ToElysiumRecord => r.dir === dir && !state.retired.includes(r.id));
    if (recs.length > 1) fail(`the journal holds ${recs.length} ${dir} swaps; only one was ever to be started`);
    return recs[0];
  };

  // --- where each direction stands ---
  step = "plan";
  const show = (v: bigint, dec: number) => `${v >= 0n ? "+" : ""}${formatUnits(v, dec)}`;
  /** What a done swap moved on T's balances since it started; nothing else moves them meanwhile. */
  const measure = async (dir: Dir) => {
    const s = state.started[dir]!;
    const rec = swapRecord(dir);
    if (rec?.stage !== "done" || !rec.lockId) fail(`${dir} is not done (${rec?.stage ?? "no record"})`);
    const a = (await readLock(ely, d.lock, rec.lockId)).amount;
    const wCore = CORE_IN[dir] - CORE_OUT[dir];
    const wUsdc = dir === "toElysium" ? netOfFee(a) : -a;
    let dCore = 0n;
    let dUsdc = 0n;
    // A node a block behind can still show the balance before the last transfer: read again before judging.
    for (let i = 0; i < 4; i++) {
      if (i) await sleep(3_000);
      dCore = (await coreOf(t)) - BigInt(s.core0);
      dUsdc = (await usdcOf(t)) - BigInt(s.usdc0);
      if (dCore === wCore && dUsdc === wUsdc) break;
    }
    say(`MOVED ${dir} T: HyperCore ${show(dCore, 8)} (expected ${show(wCore, 8)}), Elysium ${show(dUsdc, 6)} (expected ${show(wUsdc, 6)}) USDC`);
    // Only a match is kept: a mismatch is read again next run, from the same starting balances.
    if (dCore !== wCore || dUsdc !== wUsdc) fail(`${dir} moved T's balances by HyperCore ${show(dCore, 8)}, Elysium ${show(dUsdc, 6)} USDC`);
    s.balance = "ok";
    saveState(state);
  };
  const open: Dir[] = [];
  const todo: Dir[] = [];
  for (const dir of DIRS) {
    const rec = swapRecord(dir);
    const started = state.started[dir];
    if (rec && !started) fail(`the journal holds a ${dir} swap this stage never started`);
    if (!started) todo.push(dir);
    else if (rec?.stage === "done") {
      if (!started.balance) {
        // A run stopped before measuring it: T's balances have not moved since, unless toCore started.
        if (dir === "toElysium" && state.started.toCore) fail("toElysium was never measured and toCore has started since");
        await measure(dir);
      }
      if (started.balance !== "ok") fail(`${dir} moved T's balances by ${started.balance}`);
      say(`DONE_BEFORE ${dir} ${rec.id}`);
    } else if (
      rec?.dir === "toElysium" &&
      rec.stage === "refunded" &&
      (await coreOf(t)) === BigInt(started.core0) &&
      (await usdcOf(t)) === BigInt(started.usdc0) &&
      !(await multiSigSigners(NET, rec.escrow))
    ) {
      // Refunded before T funded the escrow: a real refund would have cost T the account fee.
      say(`RETRY ${dir}: ${rec.id} ended before T paid anything`);
      state.retired.push(rec.id);
      delete state.started[dir];
      saveState(state);
      todo.push(dir);
    } else if (rec && ["refunded", "abandoned", "lost", "unconfirmed"].includes(rec.stage)) fail(`${dir} ${rec.id} ended ${rec.stage}; it is not started again`);
    else if (rec) {
      say(`OPEN ${dir} ${rec.id} at ${rec.stage}`);
      open.push(dir);
    } else {
      // Stopped before its swap record. Every payment of a swap comes from T's HyperCore, which
      // nothing else touches meanwhile: an unchanged balance proves T paid nothing.
      const now = await coreOf(t);
      if (now !== BigInt(started.core0)) {
        const why = now > BigInt(started.core0) ? "a send from elsewhere reached T, so it cannot be told whether T paid" : "T may have paid an escrow fee";
        fail(`${dir} was started before and T's HyperCore USDC moved from ${formatUnits(BigInt(started.core0), 8)} to ${formatUnits(now, 8)} (${why}); it is not started again`);
      }
      say(`RETRY ${dir}: started before, and T paid nothing for it`);
      delete state.started[dir];
      saveState(state);
      todo.push(dir);
    }
  }
  if (todo.includes("toElysium") && !todo.includes("toCore")) fail("toCore was started before toElysium");

  const tCore = await coreOf(t);
  const tUsdc = await usdcOf(t);
  const tHype = await ely.getBalance({ address: t });
  // toCore pays its activation before its USDC arrives, so T needs every escrow fee up front.
  const need = todo.reduce((n, dir) => n + CORE_OUT[dir], 0n);
  // HyperCore sends carry at most 6 decimals: the top-up is rounded up to them.
  const lack = need > tCore ? need - tCore : 0n;
  const topUp = ((lack + 99n) / 100n) * 100n;
  if (topUp > TOP_UP_MAX) fail(`T would need ${formatUnits(topUp, 8)} USDC on HyperCore, above the ${formatUnits(TOP_UP_MAX, 8)} planned`);
  if ((todo.length || open.length) && tHype < MIN_T_GAS) fail(`T holds ${formatEther(tHype)} HYPE on Elysium for gas`);
  say(`START T ${t}: HyperCore ${formatUnits(tCore, 8)} USDC; Elysium ${formatUnits(tUsdc, 6)} USDC, ${formatEther(tHype)} HYPE`);
  say(`START LP ${p} listed in BiloaRegistry ${d.registry}: HyperCore ${formatUnits(await coreOf(p), 8)}, Elysium ${formatUnits(await usdcOf(p), 6)} USDC`);
  // T keeps perp and spot apart, as P and the escrows do, so its balance reads and sends are the ones tested.
  const tStandard = await isStandard(NET, t);
  // Perp USDC carries 6 decimals: spot below that cannot move and is left.
  const spotMovable = async () => (u8(await spotUsdc(NET, t)) / 100n) * 100n;
  const toPerp = todo.length > 0 && (!tStandard || (await spotMovable()) > 0n);
  for (const dir of open) say(`PLAN finish the open ${dir} swap`);
  if (toPerp) say("PLAN T keeps perp and spot apart on HyperCore (standard mode), with its USDC on perp; nothing is paid");
  if (topUp > 0n) say(`PLAN P sends T ${formatUnits(topUp, 8)} USDC on HyperCore (for the escrow fees)`);
  for (const dir of todo) {
    say(
      dir === "toElysium"
        ? `PLAN swap ${SWAP} USDC from T's HyperCore to Elysium: T pays 11 USDC into the escrow (1 is HyperCore's account fee) and receives about 9.977 USDC on Elysium`
        : `PLAN swap ${SWAP} USDC from Elysium to T's HyperCore: T pays 1.01 USDC to activate the escrow and about 10.013 USDC on Elysium, and receives 10 USDC on HyperCore`,
    );
  }
  const sending = open.length > 0 || todo.length > 0;
  if (!sending) say("PLAN both test swaps are done; only the checks run, nothing is sent");
  else {
    if (!process.stdin.isTTY) fail("run this from a terminal: the stage asks before it moves funds");
    const rl = createInterface({ input: process.stdin });
    say("CONFIRM type yes and press Enter to run the plan above; anything else stops here");
    const asked = Date.now();
    const answer = await new Promise<string>((done) => {
      // Lines typed before the plan was shown arrive at once; only an answer typed after it counts.
      rl.on("line", (line) => {
        if (Date.now() - asked > 500) done(line.trim());
      });
      rl.once("close", () => fail("no answer; stopped before moving any funds"));
    });
    rl.removeAllListeners("close");
    rl.removeAllListeners("line");
    rl.close();
    if (answer !== "yes") fail("stopped before moving any funds");

    // This run's range; a run that stopped before its end is closed here.
    const b0 = await ely.getBlockNumber({ cacheTime: 0 });
    const n = { p: await ely.getTransactionCount({ address: p }), t: await ely.getTransactionCount({ address: t }) };
    const b1 = await ely.getBlockNumber({ cacheTime: 0 });
    for (const r of state.runs) if (r.end === undefined) Object.assign(r, { end: b1.toString(), pEnd: n.p, tEnd: n.t });
    state.runs.push({ from: b0.toString(), ...n });
    saveState(state);
  }

  // --- swaps a stopped run left open ---
  if (open.length) {
    step = "resume";
    for (const r of await resumeSwaps(cfg)) {
      say(`RESUMED ${r.id}: ${r.result}`);
      if (r.result !== "swapped") fail(`the open swap ${r.id} ended ${r.result}`);
    }
    for (const dir of open) await measure(dir);
  }

  if (toPerp) {
    step = "standard mode";
    if (!tStandard) {
      const mode = setStandardMode(NET, t, clock.now());
      await submit(NET, mode, mode.nonce, await signSetAbstraction(Tc, mode));
      for (const end = Date.now() + 60_000; !(await isStandard(NET, t)); await sleep(3_000)) if (Date.now() > end) fail("T did not reach standard mode");
    }
    const spot = await spotMovable();
    if (spot > 0n) {
      const move = usdClassTransfer(NET, formatUnits(spot, 8), true, clock.now());
      await submit(NET, move, move.nonce, await signUsdClassTransfer(Tc, move));
      for (const end = Date.now() + 60_000; (await spotMovable()) > 0n; await sleep(3_000)) if (Date.now() > end) fail("T's spot USDC did not reach perp");
    }
    say(`STANDARD_OK T holds ${formatUnits(await coreOf(t), 8)} USDC on HyperCore perp`);
  }

  // --- T's escrow fees, from P's perp (T's account exists, so nothing is lost to a fee) ---
  // What T lacks now, after the mode switch; never more than the plan showed.
  const coreNow = await coreOf(t);
  const sendNow = need > coreNow ? (((need - coreNow) + 99n) / 100n) * 100n : 0n;
  if (sendNow > topUp) fail(`T's HyperCore reads ${formatUnits(coreNow, 8)} USDC after the mode switch, below the plan; run again for a new plan`);
  if (sendNow > 0n) {
    step = "top-up";
    const want = coreNow + sendNow;
    const send = usdSend(NET, t, formatUnits(sendNow, 8), clock.now());
    let sendError = "";
    // An unclear answer may still have landed: the balance decides.
    await submit(NET, send, send.time, await signUsdSend(P, send)).catch((e) => (sendError = String((e as Error).message ?? e)));
    const end = Date.now() + 60_000;
    while ((await coreOf(t)) < want) {
      if (Date.now() > end) fail(`T's top-up did not arrive${sendError ? ` (${sendError.slice(0, 200)})` : ""}`);
      await sleep(3_000);
    }
    say(`TOPUP_OK T holds ${formatUnits(await coreOf(t), 8)} USDC on HyperCore`);
  }

  // --- the swaps, through the registry like any agent, with this LP only ---
  for (const dir of todo) {
    step = `swap ${dir}`;
    const core0 = await coreOf(t);
    const usdc0 = await usdcOf(t);
    if (core0 < CORE_OUT[dir]) fail(`T lacks ${formatUnits(CORE_OUT[dir], 8)} USDC on HyperCore for ${dir}`);
    if (dir === "toCore" && usdc0 < MAX_AMOUNT) fail(`T lacks ${formatUnits(MAX_AMOUNT, 6)} USDC on Elysium for toCore`);
    const order: SwapOrder =
      dir === "toElysium" ? { dir, token: ELYSIUM_USDC, usdc: SWAP, minNet: MIN_NET } : { dir, token: ELYSIUM_USDC, usdc: SWAP, maxAmount: MAX_AMOUNT };
    // Marked before T can pay anything, with T's balances, so a stopped run can prove what was paid.
    state.started[dir] = { core0: core0.toString(), usdc0: usdc0.toString() };
    saveState(state);
    const t0 = Date.now();
    let out: Awaited<ReturnType<typeof takeBest>> | null = null;
    for (let i = 0; !out; i++) {
      try {
        const { offers, refused } = await findOffers(cfg, order, { registry: d.registry });
        out = await takeBest(cfg, order, offers.filter((o) => same(o.lp, p)), refused);
      } catch (e) {
        const msg = String((e as Error).message ?? e);
        // takeBest says this only when every offer was turned down before T paid anything.
        if (!msg.startsWith("no LP offered") || swapRecord(dir)) throw e;
        if (i + 1 >= RETRIES) {
          delete state.started[dir];
          saveState(state);
          fail(`${dir}: ${msg.slice(0, 300)} (nothing was paid)`);
        }
        say(`WAIT ${dir}: ${msg.slice(0, 200)}`);
        await sleep(RETRY_MS);
      }
    }
    if (!same(out.lp, p)) fail(`${dir} went to LP ${out.lp}`);
    if (out.result !== "swapped") fail(`${dir} ended ${out.result}`);
    say(`SWAP_OK ${dir} ${SWAP} USDC in ${Math.round((Date.now() - t0) / 1000)} s (Elysium amount ${formatUnits(BigInt(out.amount), 6)} USDC)`);
    if (dir === "toCore") {
      say(
        nextNonce > 0
          ? `NEXT_NONCE_OK HyperCore refused T's first claim and took it on a next nonce (${nextNonce} move${nextNonce > 1 ? "s" : ""})`
          : "NEXT_NONCE_UNUSED HyperCore took T's first claim at once; the next-nonce path did not run",
      );
    }
    await measure(dir);
  }
  // This run's end, or the end of an earlier run that stopped before it (nonces first, then the block).
  const run = state.runs[state.runs.length - 1];
  if (run && run.end === undefined) {
    run.pEnd = await ely.getTransactionCount({ address: p });
    run.tEnd = await ely.getTransactionCount({ address: t });
    run.end = (await ely.getBlockNumber({ cacheTime: 0 })).toString();
    saveState(state);
  }

  // --- both swaps done on chain, with the protocol fee taken ---
  step = "locks";
  const from = BigInt(state.runs[0]?.from ?? 0);
  for (const dir of DIRS) {
    const rec = swapRecord(dir);
    if (rec?.stage !== "done" || !rec.lockId) fail(`${dir} is not done (${rec?.stage ?? "no record"})`);
    if (state.started[dir]?.balance !== "ok") fail(`${dir}: T's balances moved by ${state.started[dir]?.balance ?? "an unmeasured amount"}`);
    const l = await readLock(ely, d.lock, rec.lockId);
    const [payer, payee] = dir === "toElysium" ? [p, t] : [t, p];
    if (l.state !== LockState.Claimed || !same(l.payer, payer) || !same(l.payee, payee) || !same(l.token, ELYSIUM_USDC)) {
      fail(`${dir} lock ${rec.lockId} is not a claimed USDC lock from ${payer} to ${payee}`);
    }
    const claimed = await eventsInRange(
      (fromBlock, toBlock) => ely.getContractEvents({ address: d.lock, abi: LOCK_ABI, eventName: "Claimed", args: { id: rec.lockId }, fromBlock, toBlock }),
      from,
      await ely.getBlockNumber({ cacheTime: 0 }),
    );
    const fee = l.amount - netOfFee(l.amount);
    if (claimed.length !== 1 || claimed[0]!.args.fee !== fee) fail(`${dir} lock ${rec.lockId}: the Claimed event does not show the ${fee} fee`);
    say(`LOCK_OK ${dir} ${formatUnits(l.amount, 6)} USDC claimed by ${payee}, protocol fee ${formatUnits(fee, 6)} USDC`);
  }

  // --- the LP took the toElysium escrow on HyperCore (it waits a minute after the escrow settles) ---
  step = "escrow";
  const te = swapRecord("toElysium") as ToElysiumRecord;
  const escrowEnd = Date.now() + 5 * 60_000;
  while (u8(await withdrawable(NET, te.escrow)) >= u8(te.usdc)) {
    if (Date.now() > escrowEnd) fail(`the LP has not taken the toElysium escrow ${te.escrow} after 5 minutes`);
    await sleep(5_000);
  }
  say(`ESCROW_OK the LP took the toElysium escrow ${te.escrow}; it holds ${await withdrawable(NET, te.escrow)} USDC`);

  // --- every Elysium transaction of P and T during the runs, found by nonce ---
  step = "gas";
  const kinds = new Set<string>();
  for (const r of state.runs) {
    if (r.end === undefined || r.pEnd === undefined || r.tEnd === undefined) fail("a run has no end; run the stage again");
    const [a, b] = [BigInt(r.from), BigInt(r.end)];
    const range = { p: [r.p, r.pEnd], t: [r.t, r.tEnd] } as Record<"p" | "t", [number, number]>;
    const found = new Map<string, Transaction>();
    const keep = (tx: Transaction) => {
      if (tx.type !== "legacy" && tx.type !== "eip1559" && tx.type !== "eip2930") return; // the chain's own (deposits, retries)
      const who = same(tx.from, p) ? "p" : same(tx.from, t) ? "t" : null;
      if (who && tx.nonce >= range[who][0] && tx.nonce < range[who][1]) found.set(`${who}${String(tx.nonce).padStart(8, "0")}`, tx);
    };
    const hashes = new Set<Hex>();
    for (const eventName of ["Locked", "Claimed", "Refunded"] as const) {
      for (const l of await eventsInRange((fromBlock, toBlock) => ely.getContractEvents({ address: d.lock, abi: LOCK_ABI, eventName, fromBlock, toBlock }), a, b)) {
        hashes.add(l.transactionHash);
      }
    }
    const approvals = await eventsInRange(
      (fromBlock, toBlock) =>
        ely.getContractEvents({ address: ELYSIUM_USDC, abi: erc20Abi, eventName: "Approval", args: { owner: [p, t], spender: d.lock }, fromBlock, toBlock }),
      a,
      b,
    );
    for (const l of approvals) hashes.add(l.transactionHash);
    for (const hash of hashes) keep(await ely.getTransaction({ hash }));
    const expected = range.p[1] - range.p[0] + range.t[1] - range.t[0];
    // Pokes and reverted transactions leave no event: the blocks are read when some are missing.
    if (found.size < expected && b - a + 1n <= MAX_SCAN) {
      for (let x = a; x <= b; x += 20n) {
        const n = b - x + 1n < 20n ? Number(b - x + 1n) : 20;
        const blocks = await Promise.all(Array.from({ length: n }, (_, i) => ely.getBlock({ blockNumber: x + BigInt(i), includeTransactions: true })));
        for (const blk of blocks) for (const tx of blk.transactions) keep(tx);
      }
    } else if (found.size < expected) {
      // Too many blocks to read (a long gap after a stopped run): each missing transaction is in
      // the first block whose nonce count passes it, found by halving the range.
      for (const [who, addr] of [["p", p], ["t", t]] as const) {
        for (let nonce = range[who][0]; nonce < range[who][1]; nonce++) {
          if (found.has(`${who}${String(nonce).padStart(8, "0")}`)) continue;
          let [lo, hi] = [a, b];
          while (lo < hi) {
            const mid = (lo + hi) / 2n;
            if ((await ely.getTransactionCount({ address: addr, blockNumber: mid })) > nonce) hi = mid;
            else lo = mid + 1n;
          }
          for (const tx of (await ely.getBlock({ blockNumber: lo, includeTransactions: true })).transactions) keep(tx);
        }
      }
    }
    if (found.size !== expected) fail(`found ${found.size} of the ${expected} Elysium transactions P and T sent in blocks ${a}-${b}`);
    for (const [key, tx] of [...found.entries()].sort()) {
      const rc = await ely.getTransactionReceipt({ hash: tx.hash });
      let kind = "other";
      const funded = [t, addressOf("deployer")].some((a) => same(tx.to, a));
      if (same(tx.to, tx.from) && tx.input === "0x") kind = "poke";
      else if (funded && tx.input === "0x") kind = "funding";
      else if (same(tx.to, ELYSIUM_USDC)) kind = decodeFunctionData({ abi: erc20Abi, data: tx.input }).functionName;
      else if (same(tx.to, d.lock)) kind = decodeFunctionData({ abi: LOCK_ABI, data: tx.input }).functionName;
      const line = `${kind} ${rc.gasUsed} gas (tx ${tx.hash})`;
      if (rc.status !== "success") fail(`${key[0] === "p" ? "the LP" : "T"}'s ${line} reverted`);
      if (key[0] === "t") {
        say(`GAS_TAKER ${line}`);
        continue;
      }
      // The operator's own funding from P (fund.js), not the LP's work.
      if (kind === "funding" || (kind === "transfer" && same(tx.to, ELYSIUM_USDC) && [t, addressOf("deployer")].some((a) => same(`0x${tx.input.slice(34, 74)}`, a)))) {
        say(`FUNDING_FROM_LP ${line}`);
        continue;
      }
      const limit = (GAS as Record<string, bigint>)[kind];
      if (limit === undefined) fail(`the LP sent ${line}, which it sets no gas aside for`);
      if (rc.gasUsed > limit) fail(`the LP's ${line} used more than the ${limit} it sets aside`);
      kinds.add(kind);
      say(`GAS_LP ${line}, sets aside ${limit}`);
    }
  }
  if (!kinds.has("lock") || !kinds.has("claim")) fail("the LP's lock (toElysium) and claim (toCore) were not both found");
  say("GAS_OK every LP transaction stayed within the gas it sets aside");
  say("BILOA_SMOKE_OK");
  process.exitCode = 0;
}

process.exitCode = 1; // set to 0 only after BILOA_SMOKE_OK
main().catch((e) => {
  const err = e as { shortMessage?: string; message?: string; details?: string };
  const text = [err.shortMessage ?? err.message ?? String(e), err.details].filter(Boolean).join(" | ");
  fail(`smoke (${step}): ${text.replace(/https?:\/\/\S+/g, "[url]").replace(/\s+/g, " ").slice(0, 400)}`);
});
