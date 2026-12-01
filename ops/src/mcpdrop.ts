// The LP's claim gas and the public RPC on mainnet, through the MCP server as an agent runs it:
// the test taker (T) holds no HYPE on Elysium and the server has no RPC of its own. T sends its HYPE
// to P first (so it cannot pay a claim), then swaps 10 USDC from HyperCore to Elysium. P must send
// T the claim's gas when it locks, and T must send its own claim: the Claimed event's transaction
// comes from T. T's USDC must move by exactly the swap. Asks "yes" before anything moves.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface as ask } from "node:readline/promises";
import {
  LOCK_ABI,
  LockState,
  NEW_ACCOUNT_FEE,
  type ToElysiumRecord,
  claimGasCost,
  heldUsdc,
  isStandard,
  netOfFee,
  readJournal,
  readLock,
  withdrawable,
} from "@biloa/sdk";
import { type Address, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
import { DIR, ELYSIUM_USDC, NET, elysium, fail, keyOf, say } from "./common.js";
import { Server, clean } from "./mcpclient.js";

const SWAP = "10";
const AGENT_DIR = `${DIR}/mcp-agent-m`;
const JOURNAL = `${AGENT_DIR}/journal.json`;
const STATE = `${DIR}/mcpdrop-state.json`;
const P = (process.argv[2] ?? "").toLowerCase();
if (!/^0x[0-9a-f]{40}$/.test(P)) throw new Error("usage: mcpdrop.js <expected best LP address>");
const CORE_OUT = parseUnits(SWAP, 8) + parseUnits(NEW_ACCOUNT_FEE, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface State {
  hypeMoved?: boolean;
  core0?: string;
  usdc0?: string;
  hype0?: string;
}
const loadState = (): State => (existsSync(STATE) ? (JSON.parse(readFileSync(STATE, "utf8")) as State) : {});
function saveState(s: State) {
  writeFileSync(`${STATE}.tmp`, JSON.stringify(s, null, 1), { mode: 0o600 });
  renameSync(`${STATE}.tmp`, STATE);
}
function record(): ToElysiumRecord | undefined {
  const recs = existsSync(JOURNAL) ? readJournal(JOURNAL).filter((r): r is ToElysiumRecord => r.dir === "toElysium") : [];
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
  const init = await s.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "biloa-mcpdrop", version: "1" } });
  s.notify("notifications/initialized");
  say(`MCP_OK ${init.serverInfo.name} ${init.serverInfo.version}, no RPC of its own (public RPC)`);

  step = "quote";
  const q = JSON.parse(await s.tool("quote", { direction: "toElysium", usdc: SWAP }));
  const best = q.offers[0];
  if (q.wallet.toLowerCase() !== t.toLowerCase()) fail(`quote shows the wallet ${q.wallet}, not T ${t}`);
  if (!best || best.lp.toLowerCase() !== P || best.sendsClaimGas !== true) fail(`the best offer is not P's with claim gas: ${JSON.stringify(q).slice(0, 400)}`);
  say(`QUOTE_OK ${JSON.stringify(best)} through the public RPC`);

  step = "plan";
  const state = loadState();
  let rec = record();
  const need = await claimGasCost(ely);
  const hype = await ely.getBalance({ address: t });
  const perp = parseUnits(await withdrawable(NET, t), 8);
  say(`START T ${t}: HyperCore ${formatUnits(perp, 8)} USDC on perp; Elysium ${formatUnits(await usdcOf(t), 6)} USDC, ${formatEther(hype)} HYPE; a claim needs ${formatEther(need)} HYPE now`);
  if (!rec) {
    if (!(await isStandard(NET, t))) fail("T is not in standard mode");
    if (perp < CORE_OUT) fail(`T holds ${formatUnits(perp, 8)} USDC on perp; the swap needs ${formatUnits(CORE_OUT, 8)}`);
    const move = hype >= need;
    if (move) say(`PLAN T sends its ${formatEther(hype)} HYPE on Elysium to P (keeping only the send's fee), so it cannot pay a claim`);
    say(`PLAN then swap ${SWAP} USDC from T's HyperCore to Elysium through the MCP server: T pays 11 USDC into the escrow (1 is HyperCore's account fee) and receives ${best.receiveElysiumUsdc} USDC on Elysium; P sends T the claim's gas`);
    if (!process.stdin.isTTY) fail("run this from a terminal: it asks before it moves funds");
    const rl = ask({ input: process.stdin });
    say("CONFIRM type yes and press Enter; anything else stops here");
    const answer = (await rl.question("")).trim();
    rl.close();
    if (answer !== "yes") fail("nothing moved");
    if (move) {
      step = "move HYPE";
      const fees = await ely.estimateFeesPerGas();
      const gas = await ely.estimateGas({ account: t, to: P as Address, value: 1n });
      const value = hype - gas * fees.maxFeePerGas;
      const hash = await T.wallet!.sendTransaction({ to: P as Address, value, gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas });
      if ((await ely.waitForTransactionReceipt({ hash })).status !== "success") fail("T's HYPE send reverted");
      say(`HYPE_MOVED ${formatEther(value)} HYPE from T to P`);
    }
    state.hypeMoved = true;
    const left = await ely.getBalance({ address: t });
    if (left >= (await claimGasCost(ely))) fail(`T still holds ${formatEther(left)} HYPE, enough for a claim`);
    say(`NO_GAS T holds ${formatEther(left)} HYPE, less than a claim needs`);
    state.core0 = String(await heldUsdc(NET, t));
    state.usdc0 = String(await usdcOf(t));
    state.hype0 = String(left);
    saveState(state);

    step = "swap";
    const job = JSON.parse(await s.tool("swap", { direction: "toElysium", usdc: SWAP }));
    say(`SWAP_CALLED job ${job.id} ${job.state}${job.stage ? ` at ${job.stage}` : ""} when the call answered`);
  } else {
    if (!state.core0) fail("the journal holds a swap of a run without its starting balances");
    say(`RESUME ${rec.id} is in the journal at ${rec.stage}; the server's worker finishes it`);
  }

  // Followed until the swap's record is final and no worker holds the wallet, printing the worker's log.
  step = "follow";
  const seen = new Set<string>();
  for (const end = Date.now() + 45 * 60_000; ; await sleep(10_000)) {
    const st = JSON.parse(await s.tool("swap_status", {}));
    for (const l of st.log as string[]) if (!seen.has(l)) seen.add(l) && say(`  worker: ${clean(l).slice(0, 300)}`);
    const j = (st.jobs as { kind: string; state: string; error?: string }[]).filter((x) => x.kind === "swap").at(-1);
    if (j?.state === "failed" || j?.state === "unconfirmed") fail(`the swap ${j.state}: ${clean(j.error ?? "")}`);
    if (!st.openInJournal.length && !st.worker && record()) break;
    if (Date.now() > end) fail("the swap has not ended after 45 minutes; run again to follow it (its worker keeps finishing it)");
  }
  rec = record()!;
  if (rec.stage !== "done" || !rec.lockId) fail(`the swap ended ${rec.stage}`);

  // --- the claim came from T itself, paid with the gas P sent ---
  step = "checks";
  const l = await readLock(ely, lock, rec.lockId);
  if (l.state !== LockState.Claimed || l.payer.toLowerCase() !== P || l.payee.toLowerCase() !== t.toLowerCase()) fail("the lock is not P's, claimed for T");
  const [claimed] = await ely.getContractEvents({ address: lock, abi: LOCK_ABI, eventName: "Claimed", args: { id: rec.lockId }, fromBlock: BigInt(rec.fromBlock) });
  if (!claimed) fail("no Claimed event for the lock");
  const tx = await ely.getTransaction({ hash: claimed.transactionHash });
  const receipt = await ely.getTransactionReceipt({ hash: claimed.transactionHash });
  if (tx.from.toLowerCase() !== t.toLowerCase()) fail(`the claim was sent by ${tx.from}, not T`);
  const fee = receipt.gasUsed * receipt.effectiveGasPrice;
  say(`CLAIM_BY_T ${claimed.transactionHash}: gas used ${receipt.gasUsed} (limit ${tx.gas}), fee ${formatEther(fee)} HYPE`);
  // The chain takes a transaction only from a sender holding its gas limit at its fee cap: T held
  // less than that before the swap, so the HYPE that let it send its claim came from P.
  const hype0 = BigInt(state.hype0!);
  const upfront = tx.gas * (tx.maxFeePerGas ?? tx.gasPrice ?? 0n);
  if (hype0 >= upfront) fail(`T held ${formatEther(hype0)} HYPE before the swap, enough to send its claim (${formatEther(upfront)}); nothing proves P sent gas`);
  const hype1 = await ely.getBalance({ address: t });
  say(`GAS_FROM_P T held ${formatEther(hype0)} HYPE before the swap, paid ${formatEther(fee)} for its claim and holds ${formatEther(hype1)} now: it received at least ${formatEther(hype1 + fee - hype0)} HYPE`);
  const dCore = (await heldUsdc(NET, t)) - BigInt(state.core0!);
  const dUsdc = (await usdcOf(t)) - BigInt(state.usdc0!);
  const wUsdc = netOfFee(l.amount);
  say(`MOVED T: HyperCore ${formatUnits(dCore, 8)} (expected -${formatUnits(CORE_OUT, 8)}), Elysium +${formatUnits(dUsdc, 6)} (expected +${formatUnits(wUsdc, 6)}) USDC`);
  if (dCore !== -CORE_OUT || dUsdc !== wUsdc) fail("T's balances did not move by the swap's amounts");
  s.stop();
  say("BILOA_DROP_OK");
  process.exit(0);
}

main().catch((e) => fail(`mcpdrop (${step}): ${clean(String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e)).replace(/\s+/g, " ").slice(0, 400)}`));
