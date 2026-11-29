// Full swaps on Elysium testnet and Hyperliquid testnet against a running LP agent, found the way
// any taker finds it: in BiloaRegistry, at its public endpoint.
//   C  toCore, completed        D  toElysium, completed          (HYPE)
//   C-USDC, D-USDC              the same with Elysium's USDC
//   A  toCore where the taker locks too late: the LP never claims, the taker refunds its lock
//      and the LP takes its escrow back after τ
//   B  toElysium where the taker stops before the pre-signature: it takes its escrow back after τ
// A starts after C and B after D, and both wait out τ while the rest runs.
// Usage: node dist/run.js <the LP's public endpoint, as it must be listed>
import { readFileSync } from "node:fs";
import {
  Clock,
  DAY_MS,
  HYPE,
  LOCK_ABI,
  LockState,
  activateEscrow,
  type Quote,
  type TakerConfig,
  type ToCoreRecord,
  addressOf,
  compressKey,
  escrowReady,
  eventsInRange,
  field,
  finishToCore,
  finishToElysium,
  info,
  isHex,
  listLps,
  lockDeadline,
  lockId,
  lpTransport,
  type Send,
  sendAgainOnLoss,
  openToElysium,
  readLock,
  reserveEscrow,
  resumeSwaps,
  saveRecord,
  sendUsdc,
  signInner,
  swapToCore,
  swapToElysium,
  withdrawable,
} from "@biloa/sdk";
import { type Address, type Hex, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DIR, ESCROW_FUNDS, TOKEN_FUNDS, USDC, assertGas, clients, fail, keyOf, readDeployment, say } from "./common.js";

const NET = "Testnet" as const;
const SWAP = "1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const units = (v: string) => parseUnits(v, 8);

async function until(what: string, check: () => Promise<boolean>, timeoutMs: number, everyMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

interface LpSwap {
  id: string;
  dir: string;
  stage: string;
  createdAt: number;
  escrow?: Address;
  note?: string;
}
const lpSwaps = () => JSON.parse(readFileSync(`${DIR}/lp-state.json`, "utf8")) as LpSwap[];
const lpStage = (id: string) => lpSwaps().find((s) => s.id === id)?.stage;

async function main() {
  const expected = process.argv[2];
  if (!expected) fail("usage: run.js <the LP's public endpoint>");
  const d = readDeployment();
  const lKey = keyOf("l");
  const uKey = keyOf("u");
  const L = privateKeyToAccount(lKey);
  const U = privateKeyToAccount(uKey);
  const { publicClient, wallet } = clients(uKey);
  const clock = await Clock.of(NET);

  // --- the LP, as a taker finds it: listed in the registry, reached over public https ---
  const listed = (await listLps(publicClient, d.registry)).find((x) => x.lp.toLowerCase() === L.address.toLowerCase());
  if (!listed) fail(`LP ${L.address} is not listed in registry ${d.registry}`);
  if (listed.endpoint.toString() !== new URL(expected).toString()) fail(`registry lists ${listed.endpoint} for the LP, not ${expected}`);
  say(`DISCOVERED_OK LP ${L.address} at ${listed.endpoint} in registry ${d.registry}`);
  const direct = lpTransport(listed.endpoint.toString()); // safeFetchJson: public addresses only
  const send: Send = async (path, body) => {
    const t = Date.now();
    try {
      return await direct(path, body);
    } finally {
      if (path === "/refund") say(`  /refund took ${((Date.now() - t) / 1000).toFixed(1)} s`);
    }
  };
  const startBlock = await publicClient.getBlockNumber({ cacheTime: 0 });
  const startMs = clock.now() - 1_000;

  // --- preflight: gas on Elysium and USDC on HyperCore (fund.js prepared both) ---
  const hype = async (a: Address) => publicClient.getBalance({ address: a });
  await assertGas(publicClient, [["L", L.address], ["U", U.address]]);
  // Each side funds two escrows; a send to a new HyperCore account costs 1 USDC on top.
  for (const [name, a] of [["L", L.address], ["U", U.address]] as const) {
    const perp = await withdrawable(NET, a);
    if (units(perp) < units(ESCROW_FUNDS[name])) fail(`${name} ${a} has ${perp} USDC on perp, needs ${ESCROW_FUNDS[name]}`);
  }
  say(`CORE_USDC_OK L ${await withdrawable(NET, L.address)} U ${await withdrawable(NET, U.address)}`);
  const usdcOf = (a: Address) => publicClient.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  for (const [name, a] of [["L", L.address], ["U", U.address]] as const) {
    if ((await usdcOf(a)) < TOKEN_FUNDS[name]) fail(`${name} ${a} has ${formatUnits(await usdcOf(a), 6)} USDC on Elysium, needs ${formatUnits(TOKEN_FUNDS[name], 6)}`);
  }
  if (USDC.toLowerCase() !== d.usdc.toLowerCase()) fail("the lock was deployed with another USDC");

  const mids = (await info(NET, { type: "allMids" })) as Record<string, string>;
  const perUsdc = (10n ** 26n) / units(mids.HYPE!); // HYPE wei for 1 USDC at the mid price
  const taker = { core: U.address, key: compressKey(U.publicKey), elysium: U.address };
  const cfg: TakerConfig = {
    network: NET,
    coreKey: uKey,
    elysium: wallet,
    publicClient,
    lock: d.lock,
    clock,
    send,
    journal: `${DIR}/taker-journal.json`,
    log: (l) => say(`  ${l}`),
  };

  const resumed = await resumeSwaps(cfg);
  if (resumed.length) say(`RESUMED ${JSON.stringify(resumed)} from an earlier run`);

  // --- C: toCore, completed ---
  const c = await swapToCore(cfg, { token: HYPE, usdc: SWAP, maxAmount: (perUsdc * 105n) / 100n });
  if (c !== "swapped") fail(`C ended ${c}`);
  say("C_OK toCore: HYPE locked on Elysium, 1 USDC received on HyperCore");

  // --- A: toCore with a lock too close to its deadline for the LP to claim. Its lock is sent
  // before D starts, so the two never send Elysium transactions from U at the same time. ---
  const aq = (await send("/quote", { dir: "toCore", token: HYPE, usdc: SWAP, taker })) as Quote;
  const aRec = await (async (q: Quote) => {
    reserveEscrow(cfg.journal, q.id, q.escrow!);
    await activateEscrow({ network: NET, funder: U, escrow: q.escrow!, clock, log: (l) => say(`  ${l}`) });
    const claimNonce = clock.now();
    const refund = sendUsdc(NET, q.lp.core, q.usdc, q.refundNonce);
    const res = await sendAgainOnLoss(send, "/refund", { id: q.id, signature: await signInner(U, refund, q.escrow!, q.lp.core), claimNonce }, (l) => say(`  ${l}`));
    const presig = field<Hex>(res, "presig", isHex(162));
    await escrowReady(NET, q.escrow!, [q.lp.core, U.address], q.usdc);
    const head = await publicClient.getBlock();
    const { deadline } = lockDeadline(head.timestamp, clock, 20); // well under the LP's 30 s claim margin
    const amount = BigInt(q.amount);
    const point = addressOf(q.point!);
    const rec: ToCoreRecord = {
      dir: "toCore",
      id: q.id,
      stage: "locking",
      escrow: q.escrow!,
      lpCore: q.lp.core,
      usdc: q.usdc,
      refundNonce: q.refundNonce,
      claimNonce,
      presig,
      lockId: lockId(U.address, q.lp.elysium, HYPE, amount, point, deadline),
      deadline: deadline.toString(),
      fromBlock: head.number.toString(),
    };
    saveRecord(cfg.journal, rec);
    const tx = await wallet.writeContract({ address: d.lock, abi: LOCK_ABI, functionName: "lock", args: [q.lp.elysium, HYPE, amount, point, deadline], value: amount });
    if ((await publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") throw new Error("A: lock failed");
    say(`A_LOCKED ${q.id} until ${deadline}; the LP must not claim it`);
    return rec;
  })(aq);
  const a = (async (q: Quote, rec: ToCoreRecord) => {
    const out = await finishToCore(cfg, rec);
    if (out !== "refunded") throw new Error(`A: taker side ended ${out}`);
    say("A_LOCK_REFUNDED the taker took its HYPE back on Elysium");
    const wait = q.refundNonce - DAY_MS - clock.now() + 10 * 60_000;
    await until("the LP's refund of A", async () => lpStage(q.id) === "refunded" && units(await withdrawable(NET, q.escrow!)) === 0n, wait, 15_000);
    say(`A_OK the LP took escrow ${q.escrow} back`);
  })(aq, aRec);
  a.catch(() => undefined); // its error is reported below

  // --- D: toElysium, completed ---
  const dOut = await swapToElysium(cfg, { token: HYPE, usdc: SWAP, minNet: (perUsdc * 97n) / 100n });
  if (dOut !== "swapped") fail(`D ended ${dOut}`);
  say("D_OK toElysium: 1 USDC escrowed on HyperCore, HYPE claimed on Elysium");

  // --- B: toElysium, the taker funds its escrow and never sends the pre-signature ---
  const b = (async () => {
    const q = (await send("/quote", { dir: "toElysium", token: HYPE, usdc: SWAP, taker })) as Quote;
    const rec = await openToElysium(cfg, q, HYPE, 0n);
    if (rec.stage !== "funded") throw new Error(`B: escrow ended ${rec.stage}`);
    say(`B_ESCROWED ${rec.escrow} by the taker; no pre-signature is sent`);
    const out = await finishToElysium(cfg, rec);
    if (out !== "refunded" || units(await withdrawable(NET, rec.escrow)) !== 0n) throw new Error(`B ended ${out}`);
    await until("the LP to drop B", async () => lpStage(q.id) === "failed", 120_000, 5_000);
    say(`B_OK the taker took escrow ${rec.escrow} back`);
  })();
  b.catch(() => undefined);

  // --- C-USDC and D-USDC: the same swaps with Elysium's USDC (6 decimals, priced 1:1 less the spread) ---
  const oneUsdc = 10n ** 6n;
  const cu = await swapToCore(cfg, { token: USDC, usdc: SWAP, maxAmount: (oneUsdc * 105n) / 100n });
  if (cu !== "swapped") fail(`C-USDC ended ${cu}`);
  say("C_USDC_OK toCore: USDC locked on Elysium, 1 USDC received on HyperCore");
  const du = await swapToElysium(cfg, { token: USDC, usdc: SWAP, minNet: (oneUsdc * 97n) / 100n });
  if (du !== "swapped") fail(`D-USDC ended ${du}`);
  say("D_USDC_OK toElysium: 1 USDC escrowed on HyperCore, USDC claimed on Elysium");

  await until(
    "the LP to settle C, D, C-USDC and D-USDC",
    async () => {
      const done = lpSwaps().filter((s) => s.createdAt >= startMs && s.stage === "done");
      return done.filter((s) => s.dir === "toCore").length >= 2 && done.filter((s) => s.dir === "toElysium").length >= 2;
    },
    5 * 60_000,
    5_000,
  );
  say("SETTLED_OK the LP's claims of D and D-USDC were accepted and the C escrows went to the taker");

  // --- fees: every claim paid 3 bps, and sendFees moves them to the fee recipient ---
  const head = await publicClient.getBlockNumber({ cacheTime: 0 });
  const claims = await eventsInRange(
    (fromBlock, toBlock) => publicClient.getContractEvents({ address: d.lock, abi: LOCK_ABI, eventName: "Claimed", fromBlock, toBlock }),
    startBlock,
    head,
  );
  if (claims.length !== 4) fail(`expected 4 claims in this run, found ${claims.length}`);
  for (const l of claims) {
    const lock = await readLock(publicClient, d.lock, l.args.id!);
    if (lock.state !== LockState.Claimed || l.args.fee !== (lock.amount * 3n) / 10_000n) fail(`claim ${l.args.id} fee ${l.args.fee}`);
  }
  for (const [token, name, balanceOf, shown] of [
    [HYPE, "HYPE", hype, formatEther],
    [USDC, "USDC", usdcOf, (v: bigint) => formatUnits(v, 6)],
  ] as const) {
    const owed = await publicClient.readContract({ address: d.lock, abi: LOCK_ABI, functionName: "fees", args: [token] });
    const before = await balanceOf(d.feeRecipient);
    const feeTx = await wallet.writeContract({ address: d.lock, abi: LOCK_ABI, functionName: "sendFees", args: [token] });
    if ((await publicClient.waitForTransactionReceipt({ hash: feeTx })).status !== "success") fail(`sendFees(${name}) failed`);
    if ((await balanceOf(d.feeRecipient)) - before !== owed) fail(`fee recipient did not receive the ${name} fees`);
    say(`FEES_OK ${shown(owed)} ${name} sent to ${d.feeRecipient} (tx ${feeTx})`);
  }

  say("WAITING for A and B to reach their refund windows");
  await Promise.all([a, b]);
  say(`BALANCES L ${await withdrawable(NET, L.address)} U ${await withdrawable(NET, U.address)} USDC on HyperCore`);
  say("BILOA_E2E_OK");
}

main().catch((e) => fail(`run: ${String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split("\n")[0]}`));
