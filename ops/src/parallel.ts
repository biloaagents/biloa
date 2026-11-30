// Several swaps at once: the test taker (T) runs a swap in each direction at the same time with the
// LP (P), found through BiloaRegistry. The toCore escrow is funded while the toElysium claim's
// nonces are kept, the case the LP's nonce count guards. P first sends T what it lacks for the
// two swaps. Nothing moves until the operator types "yes". The run passes when both swaps were
// open at the LP together, the LP funded the toCore escrow while the toElysium claim's nonces were
// kept and the claim not yet sent, both swaps are done, and T's balances moved by exactly their amounts.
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
  netOfFee,
  readJournal,
  readLock,
  resumeSwaps,
  signUsdSend,
  spotUsdc,
  submit,
  takeBest,
  usdSend,
  withdrawable,
} from "@biloa/sdk";
import { type Address, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DIR, ELYSIUM_USDC, NET, elysium, fail, keyOf, say } from "./common.js";

type Dir = "toElysium" | "toCore";
const DIRS: Dir[] = ["toElysium", "toCore"];
const SWAP = "10";
const JOURNAL = `${DIR}/parallel-journal.json`;
const STATE = `${DIR}/parallel-state.json`;
const FINAL = ["done", "refunded", "abandoned", "lost", "unconfirmed"];
const u8 = (v: string) => parseUnits(v, 8);
/** What each swap takes from T on HyperCore (the escrow with its account fee, or the activation) and gives it there. */
const CORE_OUT = u8(SWAP) + u8(NEW_ACCOUNT_FEE) + u8(NEW_ACCOUNT_FEE) + u8(ACTIVATION_DUST);
const CORE_IN = u8(SWAP);
const MIN_NET = parseUnits("9.95", 6);
const MAX_AMOUNT = parseUnits("10.05", 6);
const CORE_TOP_UP_MAX = u8("3");
const USDC_TOP_UP_MAX = parseUnits("1", 6);
const MIN_T_GAS = parseUnits("0.001", 18);
const RETRY_MS = 5_000;
const RETRIES = 24;
const ENDPOINT_ABI = [{ type: "function", name: "endpointOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "string" }] }] as const;

/**
 * T's balances before the swaps (8 and 6 decimals), set before T can pay anything; whether the two
 * ran together; and whether the LP took the toCore /refund (it funds the escrow then) only after it
 * answered the toElysium /escrow (it keeps the claim's nonces before answering).
 */
interface State {
  core0?: string;
  usdc0?: string;
  together?: boolean;
  fundedAfterClaim?: boolean;
}
const loadState = (): State => (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as State) : {});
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
  const Pe = elysium(keyOf("lp")).wallet!;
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
  let busy = 0;
  // Set when a /refund that may have been taken went out before the toElysium claim's nonces were kept.
  let early = false;
  // Set just before T sends its toElysium lock claim, which reveals the secret.
  let claimSent = false;
  const wallet = new Proxy(T.wallet!, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (prop !== "writeContract") return v;
      return (args: { address: Address; functionName: string }) => {
        if (args.functionName === "claim" && same(args.address, d.lock)) claimSent = true;
        return (v as (a: unknown) => unknown).call(target, args);
      };
    },
  });
  const lp = lpTransport(endpoint);
  const cfg: TakerConfig = {
    network: NET,
    coreKey: keyOf("taker"),
    elysium: wallet,
    publicClient: ely,
    lock: d.lock,
    clock,
    send: async (path, body) => {
      if (path !== "/refund") return lp(path, body);
      // T saves the toElysium record only after the LP answered /escrow.
      const after = records().some((r) => r.dir === "toElysium");
      let res: unknown;
      try {
        res = await lp(path, body);
      } catch (e) {
        // Only a refusal proves the LP funded nothing; a lost answer may have been taken.
        if (!after && !String((e as Error).message ?? e).startsWith("LP refused")) early = true;
        throw e;
      }
      if (!after) early = true;
      else if (!early && !state.fundedAfterClaim) {
        // The LP's claim needs the secret T reveals only by sending its lock claim: none sent yet,
        // after the funding, shows the LP's claim was still to be sent.
        if (!claimSent) {
          state.fundedAfterClaim = true;
          saveState(state);
          say("FUNDED_AFTER_CLAIM the LP funded the toCore escrow while the toElysium claim's nonces were kept and the claim not yet sent");
        } else say("FUNDED_LATE T had already sent its toElysium lock claim when the LP funded the toCore escrow");
      }
      return res;
    },
    log: (m: string) => {
      if (m.includes("LP is busy")) busy++;
      say(`  ${m.replace(/https?:\/\/\S+/g, "[url]").slice(0, 300)}`);
    },
    journal: JOURNAL,
  };
  const state = loadState();
  const records = () => readJournal(JOURNAL).filter((r): r is ToCoreRecord | ToElysiumRecord => r.dir === "toCore" || r.dir === "toElysium");
  const recordOf = (dir: Dir) => {
    const recs = records().filter((r) => r.dir === dir);
    if (recs.length > 1) fail(`the journal holds ${recs.length} ${dir} swaps; only one was ever to be started`);
    return recs[0];
  };

  // --- where the run stands ---
  step = "plan";
  const recs = DIRS.map(recordOf);
  const ended = recs.filter((r) => r && FINAL.includes(r.stage) && r.stage !== "done");
  if (ended.length) fail(`${ended.map((r) => `${r!.dir} ${r!.id} ended ${r!.stage}`).join("; ")}; it is not started again`);
  const done = recs.every((r) => r?.stage === "done");
  const resume = !done && recs.some((r) => r);
  if (state.core0 && !recs.some((r) => r)) {
    // Stopped before any swap record: only an unchanged HyperCore balance proves T paid nothing.
    if ((await coreOf(t)) !== BigInt(state.core0)) fail("a run stopped before its swaps were recorded and T's HyperCore USDC moved since; it is not started again");
    say("RETRY the swaps were started before and T paid nothing for them");
    delete state.core0;
    delete state.usdc0;
    saveState(state);
  }
  if (resume && recs.some((r) => !r)) fail("a run stopped after only one swap was recorded; finish it with the taker's resume, it is not started again");

  const tCore = await coreOf(t);
  const tUsdc = await usdcOf(t);
  const tHype = await ely.getBalance({ address: t });
  const fresh = !done && !resume;
  const coreTopUp = fresh && CORE_OUT > tCore ? ((CORE_OUT - tCore + 99n) / 100n) * 100n : 0n;
  const usdcTopUp = fresh && MAX_AMOUNT > tUsdc ? MAX_AMOUNT - tUsdc : 0n;
  if (coreTopUp > CORE_TOP_UP_MAX) fail(`T would need ${formatUnits(coreTopUp, 8)} USDC on HyperCore, above the ${formatUnits(CORE_TOP_UP_MAX, 8)} planned`);
  if (usdcTopUp > USDC_TOP_UP_MAX) fail(`T would need ${formatUnits(usdcTopUp, 6)} USDC on Elysium, above the ${formatUnits(USDC_TOP_UP_MAX, 6)} planned`);
  if (!done && tHype < MIN_T_GAS) fail(`T holds ${formatEther(tHype)} HYPE on Elysium for gas`);
  // The balance checks below need T's USDC on perp only, as the earlier test swaps left it.
  if (fresh && (!(await isStandard(NET, t)) || u8(await spotUsdc(NET, t)) >= 100n)) fail("T is not in standard mode with its USDC on perp; run the earlier test swaps' stage first");
  say(`START T ${t}: HyperCore ${formatUnits(tCore, 8)} USDC; Elysium ${formatUnits(tUsdc, 6)} USDC, ${formatEther(tHype)} HYPE`);
  say(`START LP ${p} listed in BiloaRegistry ${d.registry}: HyperCore ${formatUnits(await coreOf(p), 8)}, Elysium ${formatUnits(await usdcOf(p), 6)} USDC`);
  if (done) say("PLAN both swaps are done; only the checks run, nothing is sent");
  if (resume) say("PLAN finish the two open swaps");
  if (coreTopUp > 0n) say(`PLAN P sends T ${formatUnits(coreTopUp, 8)} USDC on HyperCore (escrow fees)`);
  if (usdcTopUp > 0n) say(`PLAN P sends T ${formatUnits(usdcTopUp, 6)} USDC on Elysium (the toCore lock)`);
  if (fresh) {
    say(`PLAN at the same time: swap ${SWAP} USDC from T's HyperCore to Elysium (T pays 11 USDC into the escrow, 1 is HyperCore's account fee, and receives about 9.977 USDC on Elysium)`);
    say(`PLAN and swap ${SWAP} USDC from Elysium to T's HyperCore (T pays 1.01 USDC to activate the escrow and about 10.013 USDC on Elysium, and receives 10 USDC on HyperCore)`);
  }
  if (!done) {
    if (!process.stdin.isTTY) fail("run this from a terminal: the stage asks before it moves funds");
    const rl = createInterface({ input: process.stdin });
    say("CONFIRM type yes and press Enter to run the plan above; anything else stops here");
    const asked = Date.now();
    const answer = await new Promise<string>((ok) => {
      // Lines typed before the plan was shown arrive at once; only an answer typed after it counts.
      rl.on("line", (line) => {
        if (Date.now() - asked > 500) ok(line.trim());
      });
      rl.once("close", () => fail("no answer; stopped before moving any funds"));
    });
    rl.removeAllListeners("close");
    rl.removeAllListeners("line");
    rl.close();
    if (answer !== "yes") fail("stopped before moving any funds");
  }

  if (resume) {
    step = "resume";
    for (const r of await resumeSwaps(cfg)) {
      say(`RESUMED ${r.id}: ${r.result}`);
      if (r.result !== "swapped") fail(`the open swap ${r.id} ended ${r.result}`);
    }
  }

  if (fresh) {
    // --- what T lacks, from P (T's accounts exist, so nothing is lost to a fee) ---
    if (coreTopUp > 0n) {
      step = "HyperCore top-up";
      const want = tCore + coreTopUp;
      const send = usdSend(NET, t, formatUnits(coreTopUp, 8), clock.now());
      let sendError = "";
      // An unclear answer may still have landed: the balance decides.
      await submit(NET, send, send.time, await signUsdSend(P, send)).catch((e) => (sendError = String((e as Error).message ?? e)));
      for (const end = Date.now() + 60_000; (await coreOf(t)) < want; await sleep(3_000)) {
        if (Date.now() > end) fail(`T's HyperCore top-up did not arrive${sendError ? ` (${sendError.slice(0, 200)})` : ""}`);
      }
      say(`TOPUP_OK T holds ${formatUnits(await coreOf(t), 8)} USDC on HyperCore`);
    }
    if (usdcTopUp > 0n) {
      step = "Elysium top-up";
      const hash = await Pe.writeContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "transfer", args: [t, usdcTopUp] });
      const rc = await ely.waitForTransactionReceipt({ hash });
      if (rc.status !== "success") fail(`P's USDC transfer to T reverted (tx ${hash})`);
      say(`TOPUP_OK T holds ${formatUnits(await usdcOf(t), 6)} USDC on Elysium (tx ${hash})`);
    }

    // --- both swaps at once, through the registry like any agent, with this LP only ---
    step = "swaps";
    const core0 = await coreOf(t);
    const usdc0 = await usdcOf(t);
    if (core0 < CORE_OUT || usdc0 < MAX_AMOUNT) fail("T lacks the funds for the two swaps after the top-ups");
    // Marked before T can pay anything, with T's balances, so a stopped run can prove what was paid.
    Object.assign(state, { core0: core0.toString(), usdc0: usdc0.toString() });
    saveState(state);
    // Both open at the LP together: both recorded by T while neither has ended.
    const watch = setInterval(() => {
      const open = records().filter((r) => !FINAL.includes(r.stage));
      if (open.length === 2 && !state.together) {
        state.together = true;
        saveState(state);
        say("TOGETHER both swaps are open at the LP at once");
      }
    }, 500);
    const one = async (dir: Dir) => {
      const order: SwapOrder =
        dir === "toElysium" ? { dir, token: ELYSIUM_USDC, usdc: SWAP, minNet: MIN_NET } : { dir, token: ELYSIUM_USDC, usdc: SWAP, maxAmount: MAX_AMOUNT };
      const t0 = Date.now();
      for (let i = 0; ; i++) {
        try {
          const { offers, refused } = await findOffers(cfg, order, { registry: d.registry });
          const out = await takeBest(cfg, order, offers.filter((o) => same(o.lp, p)), refused);
          if (!same(out.lp, p)) throw new Error(`${dir} went to LP ${out.lp}`);
          if (out.result !== "swapped") throw new Error(`${dir} ended ${out.result}`);
          say(`SWAP_OK ${dir} ${SWAP} USDC in ${Math.round((Date.now() - t0) / 1000)} s (Elysium amount ${formatUnits(BigInt(out.amount), 6)} USDC)`);
          return;
        } catch (e) {
          const msg = String((e as Error).message ?? e);
          // takeBest says this only when every offer was turned down before T paid anything.
          if (!msg.startsWith("no LP offered") || recordOf(dir) || i + 1 >= RETRIES) throw new Error(`${dir}: ${msg.slice(0, 300)}`);
          say(`WAIT ${dir}: ${msg.slice(0, 200)}`);
          await sleep(RETRY_MS);
        }
      }
    };
    const results = await Promise.allSettled(DIRS.map(one));
    clearInterval(watch);
    const failed = results.flatMap((r) => (r.status === "rejected" ? [String((r.reason as Error).message ?? r.reason)] : []));
    if (failed.length) fail(failed.join("; "));
  }

  // --- both done, T's balances moved by exactly their amounts, the protocol fee taken ---
  step = "checks";
  if (!state.core0 || !state.usdc0) fail("no starting balances for T");
  const te = recordOf("toElysium") as ToElysiumRecord;
  const tc = recordOf("toCore") as ToCoreRecord;
  if (te?.stage !== "done" || !te.lockId || tc?.stage !== "done" || !tc.lockId) fail("the two swaps are not both done");
  const le = await readLock(ely, d.lock, te.lockId);
  const lc = await readLock(ely, d.lock, tc.lockId);
  const wCore = CORE_IN - CORE_OUT;
  const wUsdc = netOfFee(le.amount) - lc.amount;
  let dCore = 0n;
  let dUsdc = 0n;
  // A node a block behind can still show the balance before the last transfer: read again before judging.
  for (let i = 0; i < 4; i++) {
    if (i) await sleep(3_000);
    dCore = (await coreOf(t)) - BigInt(state.core0);
    dUsdc = (await usdcOf(t)) - BigInt(state.usdc0);
    if (dCore === wCore && dUsdc === wUsdc) break;
  }
  const show = (v: bigint, dec: number) => `${v >= 0n ? "+" : ""}${formatUnits(v, dec)}`;
  say(`MOVED T: HyperCore ${show(dCore, 8)} (expected ${show(wCore, 8)}), Elysium ${show(dUsdc, 6)} (expected ${show(wUsdc, 6)}) USDC`);
  if (dCore !== wCore || dUsdc !== wUsdc) fail("T's balances did not move by the two swaps' amounts");
  for (const [dir, rec, l, payer, payee] of [["toElysium", te, le, p, t], ["toCore", tc, lc, t, p]] as const) {
    if (l.state !== LockState.Claimed || !same(l.payer, payer) || !same(l.payee, payee) || !same(l.token, ELYSIUM_USDC)) {
      fail(`${dir} lock ${rec.lockId} is not a claimed USDC lock from ${payer} to ${payee}`);
    }
    const claimed = await eventsInRange(
      (fromBlock, toBlock) => ely.getContractEvents({ address: d.lock, abi: LOCK_ABI, eventName: "Claimed", args: { id: rec.lockId }, fromBlock, toBlock }),
      BigInt(rec.fromBlock),
      await ely.getBlockNumber({ cacheTime: 0 }),
    );
    const fee = l.amount - netOfFee(l.amount);
    if (claimed.length !== 1 || claimed[0]!.args.fee !== fee) fail(`${dir} lock ${rec.lockId}: the Claimed event does not show the ${fee} fee`);
    say(`LOCK_OK ${dir} ${formatUnits(l.amount, 6)} USDC claimed by ${payee}, protocol fee ${formatUnits(fee, 6)} USDC`);
  }

  // --- the LP took the toElysium escrow on HyperCore (it waits after the escrow settles) ---
  step = "escrow";
  for (const end = Date.now() + 5 * 60_000; u8(await withdrawable(NET, te.escrow)) >= u8(te.usdc); await sleep(5_000)) {
    if (Date.now() > end) fail(`the LP has not taken the toElysium escrow ${te.escrow} after 5 minutes`);
  }
  say(`ESCROW_OK the LP took the toElysium escrow ${te.escrow}`);
  if (!state.together) fail(`the two swaps were never open at the LP at once (the LP said busy ${busy} times)`);
  if (!state.fundedAfterClaim) fail("the LP did not fund the toCore escrow while the toElysium claim was pending; the case was not run");
  say("BILOA_PARALLEL_OK");
  process.exitCode = 0;
}

process.exitCode = 1; // set to 0 only after BILOA_PARALLEL_OK
main().catch((e) => {
  const err = e as { shortMessage?: string; message?: string; details?: string };
  const text = [err.shortMessage ?? err.message ?? String(e), err.details].filter(Boolean).join(" | ");
  fail(`parallel (${step}): ${text.replace(/https?:\/\/\S+/g, "[url]").replace(/\s+/g, " ").slice(0, 400)}`);
});
