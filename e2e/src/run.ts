// Full swaps on Elysium testnet and Hyperliquid testnet against a running LP agent, chosen the way
// any taker chooses: quotes from the LPs in BiloaRegistry at their public endpoints, ranked by
// price and by each LP's record in BiloaLock.
//   C  toCore, completed        D  toElysium, completed          (HYPE)
//   C-USDC, D-USDC              the same with Elysium's USDC
//   A  toCore where the LP stops after signing the lock's terms: its signed lock expires, counts
//      against its record, the taker refunds the lock and the LP takes its escrow back after τ
//   B  toElysium where the taker stops before the pre-signature: it takes its escrow back after τ
//   G  anyone locks for the LP without its signature and lets it expire: the record is unchanged
// While C runs, U is listed with the LP's endpoint: its entry must be refused, not chosen.
// A runs after C with the LP stopped; B starts after D, and both wait out τ while the rest runs.
// Usage: node dist/run.js <the LP's public endpoint, as it must be listed> <the LP's pid>
import { readFileSync } from "node:fs";
import {
  Clock,
  DAY_MS,
  HYPE,
  LOCK_ABI,
  LockState,
  type LpRecord,
  MIN_CLAIM_WINDOW,
  REGISTRY_ABI,
  type SwapOrder,
  type TakerConfig,
  type ToCoreRecord,
  activateEscrow,
  addressOf,
  escrowReady,
  eventsInRange,
  field,
  finishToCore,
  finishToElysium,
  freshHead,
  info,
  isHex,
  isUint,
  listLps,
  lockId,
  lpTransport,
  newSecret,
  openToElysium,
  pastDeadline,
  pointOf,
  quoteFrom,
  readLock,
  readRecord,
  reserveEscrow,
  resumeSwaps,
  saveRecord,
  selfTx,
  type Send,
  sendAgainOnLoss,
  sendUsdc,
  signInner,
  signTerms,
  swapBest,
  termsDigest,
  termsSigner,
  withdrawable,
} from "@biloa/sdk";
import { type Address, BaseError, ContractFunctionRevertedError, type Hex, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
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

/** The LP agent's process, checked before it is ever stopped. */
function lpProcess(raw: string | undefined): number {
  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 1) fail("usage: run.js <the LP's public endpoint> <the LP's pid>");
  const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  if (!cmd.some((a) => a.endsWith("lp/dist/src/main.js"))) fail(`process ${pid} is not the LP agent`);
  return pid;
}

const sameRecord = (a: LpRecord, b: LpRecord) => a.claimed === b.claimed && a.expired === b.expired && a.lastExpiry === b.lastExpiry;
const showRecord = (r: LpRecord) => `claimed ${r.claimed}, expired ${r.expired}, last expiry ${r.lastExpiry}`;

async function main() {
  const expected = process.argv[2];
  if (!expected) fail("usage: run.js <the LP's public endpoint> <the LP's pid>");
  const lpPid = lpProcess(process.argv[3]);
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
  const timed = (inner: Send): Send => async (path, body) => {
    const t = Date.now();
    try {
      return await inner(path, body);
    } finally {
      if (path === "/refund") say(`  /refund took ${((Date.now() - t) / 1000).toFixed(1)} s`);
    }
  };
  const send = timed(lpTransport(listed.endpoint.toString())); // safeFetchJson: public addresses only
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
  const chainId = await publicClient.getChainId();

  // --- the terms an LP signs are hashed alike by the SDK and by the deployed lock ---
  const probe = { payer: U.address, token: USDC, amount: 1_234_567n, point: L.address, deadline: 1_900_000_000n };
  const onChain = await publicClient.readContract({ address: d.lock, abi: LOCK_ABI, functionName: "hashTerms", args: [probe.payer, probe.token, probe.amount, probe.point, probe.deadline] });
  if (onChain !== termsDigest(chainId, d.lock, probe)) fail("the SDK's terms digest differs from BiloaLock.hashTerms");
  const window = await publicClient.readContract({ address: d.lock, abi: LOCK_ABI, functionName: "MIN_CLAIM_WINDOW" });
  if (window !== MIN_CLAIM_WINDOW) fail(`BiloaLock.MIN_CLAIM_WINDOW is ${window}, the SDK expects ${MIN_CLAIM_WINDOW}`);
  say(`TERMS_OK the SDK and BiloaLock ${d.lock} hash signed terms alike; claim window ${window} s`);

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
  // Read after an earlier run's swaps were finished, so they are not counted in this run.
  const startBlock = await publicClient.getBlockNumber({ cacheTime: 0 });
  const record0 = await readRecord(publicClient, d.lock, L.address);
  say(`RECORD_START LP ${L.address}: ${showRecord(record0)}`);

  // The real taker path: every swap below that is not a failure case picks its LP from the registry.
  const pick = { registry: d.registry, wrap: timed };
  const best = async (name: string, order: SwapOrder) => {
    const out = await swapBest(cfg, order, pick);
    if (out.lp.toLowerCase() !== L.address.toLowerCase()) fail(`${name}: chose ${out.lp}, not the LP`);
    if (out.result !== "swapped") fail(`${name} ended ${out.result}`);
    return out;
  };
  const registry = async (functionName: "register" | "unregister", args: [string] | []) => {
    const tx = await wallet.writeContract({ address: d.registry, abi: REGISTRY_ABI, functionName, args } as never);
    if ((await publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") fail(`registry ${functionName} by U reverted`);
  };

  // --- C: toCore, completed, while U is listed with another spelling of the LP's endpoint ---
  const posing = new URL(listed.endpoint.toString());
  posing.search = "?via=u";
  posing.hash = "u";
  await registry("register", [posing.toString()]);
  try {
    const cStart = clock.now() - 2_000;
    const c = await best("C", { dir: "toCore", token: HYPE, usdc: SWAP, maxAmount: (perUsdc * 105n) / 100n });
    const posed = c.refused.find((r) => r.lp.toLowerCase() === U.address.toLowerCase());
    if (!posed || posed.why !== "quote names another LP") fail(`U's entry was not refused as another LP's (${JSON.stringify(c.refused)})`);
    const quotes = lpSwaps().filter((x) => x.createdAt >= cStart).length;
    if (quotes !== 1) fail(`the LP was asked for ${quotes} quotes for C, not one`);
    say(`PICK_OK chose the LP from ${c.offers} offer; U's entry ${posing} reached the same server, which was asked once and U refused (${posed.why})`);
  } finally {
    await registry("unregister", []);
  }
  if ((await listLps(publicClient, d.registry)).some((x) => x.lp.toLowerCase() === U.address.toLowerCase())) fail("U is still listed");
  say("C_OK toCore: HYPE locked on Elysium, 1 USDC received on HyperCore");

  // --- A: toCore where the LP signs the lock's terms and then stops. The LP is stopped from its
  // answer to /refund until the taker has refunded the expired lock; nothing else runs meanwhile. ---
  const aq = await quoteFrom(cfg, send, "toCore", HYPE, SWAP);
  reserveEscrow(cfg.journal, aq.id, aq.escrow!);
  await activateEscrow({ network: NET, funder: U, escrow: aq.escrow!, clock, log: (l) => say(`  ${l}`) });
  const aClaimNonce = clock.now();
  const aRefund = sendUsdc(NET, aq.lp.core, aq.usdc, aq.refundNonce);
  const aRes = await sendAgainOnLoss(send, "/refund", { id: aq.id, signature: await signInner(U, aRefund, aq.escrow!, aq.lp.core), claimNonce: aClaimNonce }, (l) => say(`  ${l}`));
  process.kill(lpPid, "SIGSTOP");
  say(`A_LP_STOPPED the LP (pid ${lpPid}) is stopped after signing the terms of ${aq.id}`);
  let aDeadline = 0n;
  try {
    const presig = field<Hex>(aRes, "presig", isHex(162));
    const deadline = BigInt(field<string>(aRes, "deadline", isUint));
    const lockSig = field<Hex>(aRes, "lockSig", isHex(65));
    const amount = BigInt(aq.amount);
    const point = addressOf(aq.point!);
    if ((await termsSigner(chainId, d.lock, { payer: U.address, token: HYPE, amount, point, deadline }, lockSig))?.toLowerCase() !== L.address.toLowerCase()) {
      throw new Error("A: the LP's lock signature does not verify");
    }
    await escrowReady(NET, aq.escrow!, [aq.lp.core, U.address], aq.usdc);
    const head = await publicClient.getBlock();
    if (head.timestamp + MIN_CLAIM_WINDOW + 15n > deadline) throw new Error("A: too late to lock");
    const aRec: ToCoreRecord = {
      dir: "toCore",
      id: aq.id,
      stage: "locking",
      escrow: aq.escrow!,
      lpCore: aq.lp.core,
      usdc: aq.usdc,
      refundNonce: aq.refundNonce,
      claimNonce: aClaimNonce,
      presig,
      lockId: lockId(U.address, aq.lp.elysium, HYPE, amount, point, deadline),
      deadline: deadline.toString(),
      fromBlock: head.number.toString(),
    };
    saveRecord(cfg.journal, aRec);
    aDeadline = deadline;
    const tx = await wallet.writeContract({ address: d.lock, abi: LOCK_ABI, functionName: "lock", args: [aq.lp.elysium, HYPE, amount, point, deadline, lockSig], value: amount });
    if ((await publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") throw new Error("A: lock failed");
    if (!(await readLock(publicClient, d.lock, aRec.lockId)).signed) throw new Error("A: the lock is not marked signed");
    say(`A_LOCKED ${aq.id} signed by the LP until ${deadline}; the stopped LP cannot claim it`);
    const out = await finishToCore(cfg, aRec);
    if (out !== "refunded") throw new Error(`A: taker side ended ${out}`);
    say("A_LOCK_REFUNDED the taker took its HYPE back on Elysium");
  } finally {
    try {
      process.kill(lpPid, "SIGCONT");
      say("A_LP_RESUMED");
    } catch (e) {
      say(`A_LP_RESUME_FAILED ${String(e)}`);
    }
  }
  const recordA = await readRecord(publicClient, d.lock, L.address);
  // C (signed, claimed) ran before A.
  if (!sameRecord(recordA, { claimed: record0.claimed + 1n, expired: record0.expired + 1n, lastExpiry: aDeadline })) {
    fail(`A did not count against the LP as expected: ${showRecord(recordA)}`);
  }
  say(`RECORD_EXPIRY_OK the LP's record: ${showRecord(recordA)}`);
  const a = (async () => {
    const wait = aq.refundNonce - DAY_MS - clock.now() + 10 * 60_000;
    await until("the LP's refund of A", async () => lpStage(aq.id) === "refunded" && units(await withdrawable(NET, aq.escrow!)) === 0n, wait, 15_000);
    say(`A_OK the LP took escrow ${aq.escrow} back`);
  })();
  a.catch(() => undefined); // its error is reported below

  // --- D: toElysium, completed ---
  await best("D", { dir: "toElysium", token: HYPE, usdc: SWAP, minNet: (perUsdc * 97n) / 100n });
  say("D_OK toElysium: 1 USDC escrowed on HyperCore, HYPE claimed on Elysium");

  // --- B: toElysium, the taker funds its escrow and never sends the pre-signature ---
  const b = (async () => {
    const q = await quoteFrom(cfg, send, "toElysium", HYPE, SWAP);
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
  await best("C-USDC", { dir: "toCore", token: USDC, usdc: SWAP, maxAmount: (oneUsdc * 105n) / 100n });
  say("C_USDC_OK toCore: USDC locked on Elysium, 1 USDC received on HyperCore");
  await best("D-USDC", { dir: "toElysium", token: USDC, usdc: SWAP, minNet: (oneUsdc * 97n) / 100n });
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

  // --- the record: C and C-USDC were signed by the LP and claimed, A expired; D and D-USDC paid the taker ---
  const record1 = await readRecord(publicClient, d.lock, L.address);
  if (!sameRecord(record1, { claimed: record0.claimed + 2n, expired: record0.expired + 1n, lastExpiry: aDeadline })) {
    fail(`the LP's record after the swaps: ${showRecord(record1)}`);
  }
  say(`RECORD_CLAIMS_OK the LP's record: ${showRecord(record1)}`);

  // --- G: anyone can lock for the LP, but without its signature an expired lock leaves no mark ---
  const gPoint = addressOf(pointOf(newSecret()));
  const gHead = await publicClient.getBlock();
  const gDeadline = gHead.timestamp + 20n;
  const forged = await signTerms(U, chainId, d.lock, { payer: U.address, token: HYPE, amount: 1n, point: gPoint, deadline: gHead.timestamp + 300n });
  const forgedLock = await publicClient
    .simulateContract({ account: U, address: d.lock, abi: LOCK_ABI, functionName: "lock", args: [L.address, HYPE, 1n, gPoint, gHead.timestamp + 300n, forged], value: 1n })
    .then(
      () => "accepted",
      (e: unknown) => {
        const reverted = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
        return reverted instanceof ContractFunctionRevertedError ? (reverted.data?.errorName ?? reverted.shortMessage) : String(e);
      },
    );
  if (forgedLock !== "BadSignature") fail(`a lock for the LP signed by U was not refused with BadSignature: ${forgedLock}`);
  const gTx = await wallet.writeContract({ address: d.lock, abi: LOCK_ABI, functionName: "lock", args: [L.address, HYPE, 1n, gPoint, gDeadline, "0x"], value: 1n });
  if ((await publicClient.waitForTransactionReceipt({ hash: gTx })).status !== "success") fail("G: unsigned lock failed");
  const gId = lockId(U.address, L.address, HYPE, 1n, gPoint, gDeadline);
  // Elysium makes blocks only for transactions: past the deadline by the local clock, a fresh block
  // lets the refund see it expired.
  await until("G's deadline", async () => pastDeadline(gDeadline), 120_000, 2_000);
  await freshHead(publicClient, () => selfTx(publicClient, wallet));
  const gRefund = await wallet.writeContract({ address: d.lock, abi: LOCK_ABI, functionName: "refund", args: [gId] });
  if ((await publicClient.waitForTransactionReceipt({ hash: gRefund })).status !== "success") fail("G: refund failed");
  if ((await readLock(publicClient, d.lock, gId)).state !== LockState.Refunded) fail("G: lock not refunded");
  const record2 = await readRecord(publicClient, d.lock, L.address);
  if (!sameRecord(record2, record1)) fail(`an unsigned lock changed the LP's record: ${showRecord(record2)}`);
  say("GRIEF_OK a lock signed by someone else is refused; an unsigned lock left to expire changes nothing");

  say("WAITING for A and B to reach their refund windows");
  await Promise.all([a, b]);
  say(`BALANCES L ${await withdrawable(NET, L.address)} U ${await withdrawable(NET, U.address)} USDC on HyperCore`);
  say("BILOA_E2E_OK");
}

main().catch((e) => fail(`run: ${String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split("\n")[0]}`));
