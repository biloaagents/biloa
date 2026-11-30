// Stage 3c: prepares the mainnet balances from the LP's USDC on HyperCore (sent by the operator in 3b).
// P buys a little HYPE for gas, moves what Elysium needs through HyperEVM and shares it with D and
// T; bridges USDC to Elysium for itself and T; gives T a little USDC on HyperCore; puts the rest of
// its USDC on perp. It prints the plan at live prices and moves nothing until the operator types
// "yes". Every step starts from the balances, so a rerun continues where a stopped one ended.
import { createInterface } from "node:readline/promises";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Clock,
  USDC_TOKEN,
  info,
  iocOrder,
  isStandard,
  setStandardMode,
  signOrder,
  signSetAbstraction,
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
import { GAS } from "@biloa/lp/dist/src/engine.js";
import {
  type Abi,
  type Address,
  type Hex,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  keccak256,
  parseAbi,
  parseTransaction,
  parseEther,
  parseUnits,
  size,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  DIR,
  ELYSIUM_USDC,
  EVM_ROUTER,
  EVM_USDC,
  FEE_RECIPIENT,
  INBOX,
  NET,
  addressOf,
  elysium,
  fail,
  hyperEvm,
  keyOf,
  say,
} from "./common.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Targets (decided 30 Nov 2026): about half the capital on Elysium, a little for T's test swaps. */
const T_ELYSIUM_USDC = parseUnits("10", 6);
const T_CORE_USDC = parseUnits("10", 8);
/** Set aside before the capital is halved: T's USDC on both sides, two activation fees and the HYPE budget. */
const RESERVE_USDC = parseUnits("52", 6);
/** Below this the LP's Elysium side could not take a 10 USDC swap with room to spare. */
const MIN_P_ELYSIUM_USDC = parseUnits("20", 6);

/** Elysium gas each account should afford at the current max fee, and never less than the floor. */
const LP_SWAPS = 20n;
const P_GAS = LP_SWAPS * (GAS.approve + GAS.lock + GAS.refund + 2n * GAS.poke) + 300_000n;
const T_GAS = 2_000_000n;
const FLOOR = { deployer: parseEther("0.005"), lp: parseEther("0.02"), taker: parseEther("0.005") };
/** HyperEVM gas units of P's own transactions there (fixed budgets, above what such calls use). */
const EVM_GAS = { deposit: 150_000n, approve: 80_000n, outbound: 400_000n };
/**
 * A HyperCore to HyperEVM transfer costs 200k gas at the next HyperEVM block's base fee (Hyperliquid
 * docs, which do not say where it is taken): HYPE stays on spot and on HyperEVM for up to three.
 */
const CORE_TO_EVM_GAS = 200_000n;
const SPOT_KEEP = parseUnits("0.01", 8);
/** HyperCore refuses spot orders below 10 USDC; the stage refuses to spend more than this on HYPE. */
const MIN_ORDER_USDC = 10.5;
const MAX_HYPE_USDC = 30;

const HYPE_SYSTEM: Address = "0x2222222222222222222222222222222222222222";
const USDC_SYSTEM: Address = "0x2000000000000000000000000000000000000000";
const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";
const INBOX_ABI = parseAbi([
  "function depositEth() payable returns (uint256)",
  "function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)",
]);
const ROUTER_ABI = parseAbi([
  "function getGateway(address token) view returns (address)",
  "function counterpartGateway() view returns (address)",
  "function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)",
  "function outboundTransfer(address token, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)",
  "function estimateRetryableTicket(address sender, uint256 deposit, address to, uint256 l2CallValue, address excessFeeRefundAddress, address callValueRefundAddress, bytes data)",
]);
const HYPE_DEPOSIT = `${DIR}/fund-hype-deposit.json`;
const USDC_DEPOSIT = `${DIR}/fund-usdc-deposit.json`;
/** Present while the 1 USDC probe is unconfirmed or arrived short; USDC stops moving until someone looks. */
const PROBE_FAILED = `${DIR}/fund-usdc-probe-failed`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const u8 = (v: string) => parseUnits(v, 8);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const pos = (v: bigint) => max(v, 0n);
/** HYPE in wei (HyperEVM, Elysium) to HyperCore's 8 decimals, rounded up. */
const weiTo8 = (wei: bigint) => (wei + 10n ** 10n - 1n) / 10n ** 10n;
let step = "start";

async function until(what: string, check: () => Promise<boolean>, timeoutMs: number, everyMs = 5_000) {
  const end = Date.now() + timeoutMs;
  let last = Date.now();
  while (!(await check())) {
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    if (Date.now() - last > 60_000) {
      say(`  still waiting for ${what}`);
      last = Date.now();
    }
    await sleep(everyMs);
  }
}

/** A spot token's free balance (total minus hold) in HyperCore's 8 decimals. */
async function spot8(user: Address, coin: string): Promise<bigint> {
  const s = (await info(NET, { type: "spotClearinghouseState", user: user.toLowerCase() })) as { balances: { coin: string; total: string; hold: string }[] };
  const b = s.balances.find((x) => x.coin === coin);
  return b ? u8(b.total) - u8(b.hold) : 0n;
}

const coreHeld = async (a: Address) => u8(await withdrawable(NET, a)) + u8(await spotUsdc(NET, a));

/** Five significant figures and at most `decimals` decimals, without trailing zeros. */
const price = (x: number, decimals: number) => Number(Number(x.toPrecision(5)).toFixed(decimals)).toString();

const artifact = (name: string) => {
  const path = `${REPO}/out/${name}.sol/${name}.json`;
  if (!existsSync(path)) fail(`${path} is missing; build the contracts first`);
  const a = JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: a.abi, bytecode: a.bytecode.object };
};

async function main() {
  step = "accounts";
  const P = privateKeyToAccount(keyOf("lp"));
  const D = addressOf("deployer");
  const T = privateKeyToAccount(keyOf("taker"));
  const ely = elysium(keyOf("lp"));
  const evm = hyperEvm(keyOf("lp"));
  const elyWallet = ely.wallet!;
  const evmWallet = evm.wallet!;
  const clock = await Clock.of(NET);
  const elyHype = (a: Address) => ely.publicClient.getBalance({ address: a });
  const elyUsdc = (a: Address) => ely.publicClient.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const evmHype = () => evm.publicClient.getBalance({ address: P.address });
  const evmUsdc = () => evm.publicClient.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P.address] });

  /**
   * True once a recorded HyperEVM tx succeeded, false when it reverted. The signed tx is sent again
   * first, so one that never left (or was lost from the mempool) can still be mined. Anything else
   * stops the run with the record kept: this stage never signs a second tx for a nonce.
   */
  const landed = async (raw: Hex) => {
    const hash = keccak256(raw);
    const receipt = () =>
      evm.publicClient.getTransactionReceipt({ hash }).catch((e) => {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      });
    const mined = await receipt();
    if (mined) return mined.status === "success";
    const refusal = await evm.publicClient.sendRawTransaction({ serializedTransaction: raw }).then(
      () => "",
      (e) => String((e as { details?: string }).details ?? e).slice(0, 160),
    );
    try {
      return (await evm.publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 })).status === "success";
    } catch (e) {
      if (!(e instanceof WaitForTransactionReceiptTimeoutError)) throw e;
      const used = await evm.publicClient.getTransactionCount({ address: P.address, blockTag: "latest" });
      if (used > (parseTransaction(raw).nonce ?? 0)) {
        // The nonce is spent, most likely by this very tx: wait a little longer for its receipt.
        const late = await evm.publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
        if (late) return late.status === "success";
        fail(`HyperEVM nonce of tx ${hash} is spent but its receipt is not found; check this tx by hand`);
      }
      fail(`HyperEVM tx ${hash} is not mined and its nonce is still free${refusal ? ` (resend refused: ${refusal})` : ""}; run the stage again later`);
    }
  };
  /** Signs a HyperEVM tx and records it before sending, so a crash after sending still leaves the record. */
  const sendRecorded = async (to: Address, data: Hex, value: bigint, record: (raw: Hex) => void) => {
    const req = await evmWallet.prepareTransactionRequest({ to, data, value });
    const raw = await evmWallet.signTransaction(req);
    record(raw);
    await evm.publicClient.sendRawTransaction({ serializedTransaction: raw });
    return raw;
  };

  // --- deposits sent by an earlier run land first, so nothing is sent twice ---
  step = "earlier deposits";
  if (existsSync(HYPE_DEPOSIT)) {
    const d = JSON.parse(readFileSync(HYPE_DEPOSIT, "utf8")) as { raw: Hex; value: string; before: string };
    if (await landed(d.raw)) {
      say(`HYPE_DEPOSIT_PENDING ${formatEther(BigInt(d.value))} HYPE (HyperEVM tx ${keccak256(d.raw)})`);
      await until("the HYPE deposit on Elysium", async () => (await elyHype(P.address)) >= BigInt(d.before) + BigInt(d.value), 30 * 60_000, 10_000);
    } else say(`HYPE_DEPOSIT_DROPPED HyperEVM tx ${keccak256(d.raw)} did not succeed`);
    unlinkSync(HYPE_DEPOSIT);
  }
  if (existsSync(USDC_DEPOSIT)) {
    const d = JSON.parse(readFileSync(USDC_DEPOSIT, "utf8")) as { sent: { to: Address; raw: Hex; want: string }[] };
    for (const s of d.sent) {
      if (!(await landed(s.raw))) {
        say(`USDC_DEPOSIT_DROPPED HyperEVM tx ${keccak256(s.raw)} did not succeed`);
        continue;
      }
      say(`USDC_DEPOSIT_PENDING to ${s.to} (HyperEVM tx ${keccak256(s.raw)})`);
      await until(`the USDC deposit to ${s.to}`, async () => (await elyUsdc(s.to)) >= BigInt(s.want), 30 * 60_000, 10_000);
    }
    unlinkSync(USDC_DEPOSIT);
  }

  // --- the plan, at live prices ---
  step = "plan";
  if (existsSync(PROBE_FAILED)) fail(`${PROBE_FAILED} exists: the 1 USDC probe to HyperEVM is unconfirmed or arrived short; check P on HyperEVM before moving USDC again`);
  const meta = (await info(NET, { type: "spotMeta" })) as {
    tokens: { name: string; index: number; tokenId: string; szDecimals: number; weiDecimals: number }[];
    universe: { name: string; index: number; tokens: number[] }[];
  };
  const hype = meta.tokens.filter((t) => t.name === "HYPE");
  const usdc = meta.tokens.find((t) => t.name === "USDC");
  if (hype.length !== 1 || !usdc || hype[0]!.weiDecimals !== 8) fail("spotMeta has no single 8-decimal HYPE token");
  if (`USDC:${usdc.tokenId}` !== USDC_TOKEN[NET]) fail(`spotMeta USDC is ${usdc.tokenId}`);
  const token = hype[0]!;
  const pair = meta.universe.find((x) => x.tokens[0] === token.index && x.tokens[1] === usdc.index);
  if (!pair) fail("no HYPE/USDC spot pair");
  const book = (await info(NET, { type: "l2Book", coin: pair.name })) as { levels: { px: string; sz: string }[][] };
  const ask = Number(book.levels[1]?.[0]?.px);
  if (!(ask > 0)) fail(`no asks on ${pair.name}`);

  const elyFee = (await ely.publicClient.estimateFeesPerGas()).maxFeePerGas;
  const evmFee = (await evm.publicClient.estimateFeesPerGas()).maxFeePerGas;
  const lock = artifact("BiloaLock");
  const registry = artifact("BiloaRegistry");
  const deployGas =
    (await ely.publicClient.estimateGas({
      account: D,
      data: encodeDeployData({ abi: lock.abi, bytecode: lock.bytecode, args: [ELYSIUM_USDC, FEE_RECIPIENT, 1000n * 10n ** 6n, 15n * 10n ** 18n] }),
    })) +
    // The registry checks its lock has code; USDC stands in for the lock not deployed yet (same gas).
    (await ely.publicClient.estimateGas({ account: D, data: encodeDeployData({ abi: registry.abi, bytecode: registry.bytecode, args: [ELYSIUM_USDC] }) }));
  const D_GAS = (deployGas * 3n) / 2n;
  const wantHype = { lp: max(P_GAS * elyFee, FLOOR.lp), deployer: max(D_GAS * elyFee, FLOOR.deployer), taker: max(T_GAS * elyFee, FLOOR.taker) };
  const [hP, hD, hT] = [await elyHype(P.address), await elyHype(D), await elyHype(T.address)];
  const share = { deployer: pos(wantHype.deployer - hD), taker: pos(wantHype.taker - hT) };
  // P bridges for all three and passes on D's and T's shares; it counts as set at 90% of its own want.
  const elyNeed = wantHype.lp + share.deployer + share.taker;
  const deliver = hP >= elyNeed - wantHype.lp / 10n ? 0n : elyNeed - hP;

  // P's capital wherever it sits now, so a rerun after USDC moved finds the same (or a lower) target.
  const capital = (await coreHeld(P.address)) / 100n + (await elyUsdc(P.address)) + (await evmUsdc());
  const P_ELYSIUM_USDC = (pos(capital - RESERVE_USDC) / 2n / 10n ** 6n) * 10n ** 6n;
  // A rerun after T and the HYPE were paid sees less capital; what P already holds on Elysium still counts.
  if (P_ELYSIUM_USDC < MIN_P_ELYSIUM_USDC && (await elyUsdc(P.address)) < MIN_P_ELYSIUM_USDC) fail(`P holds ${formatUnits(capital, 6)} USDC in all, too little to put ${formatUnits(MIN_P_ELYSIUM_USDC, 6)} on Elysium; send more USDC to ${P.address} on HyperCore`);
  const usdcTo = [
    { name: "lp", to: P.address, want: P_ELYSIUM_USDC },
    { name: "taker", to: T.address, want: T_ELYSIUM_USDC },
  ];
  const bridge: { name: string; to: Address; amount: bigint; want: bigint }[] = [];
  for (const x of usdcTo) {
    const have = await elyUsdc(x.to);
    if (have < x.want) bridge.push({ ...x, amount: x.want - have });
  }
  const usdcTotal = bridge.reduce((n, x) => n + x.amount, 0n);

  // The router's gateway for USDC; each deposit to Elysium is a retryable ticket paid in HYPE.
  const gateway = (await evm.publicClient.readContract({ address: EVM_ROUTER, abi: ROUTER_ABI, functionName: "getGateway", args: [EVM_USDC] })) as Address;
  const childGateway = (await evm.publicClient.readContract({ address: gateway, abi: ROUTER_ABI, functionName: "counterpartGateway" })) as Address;
  const ticket = async (to: Address, amount: bigint) => {
    const calldata = (await evm.publicClient.readContract({ address: gateway, abi: ROUTER_ABI, functionName: "getOutboundCalldata", args: [EVM_USDC, P.address, to, amount, "0x"] })) as Hex;
    const parentFee = (await evm.publicClient.getBlock()).baseFeePerGas ?? (await evm.publicClient.getGasPrice());
    const submission = (await evm.publicClient.readContract({ address: INBOX, abi: INBOX_ABI, functionName: "calculateRetryableSubmissionFee", args: [BigInt(size(calldata)), parentFee] })) * 4n;
    const estimate = await ely.publicClient.estimateGas({
      to: NODE_INTERFACE,
      data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "estimateRetryableTicket", args: [gateway, parseEther("0.01"), childGateway, 0n, P.address, P.address, calldata] }),
    });
    const maxGas = estimate * 2n;
    const gasPriceBid = (await ely.publicClient.getGasPrice()) * 3n;
    if (gasPriceBid === 0n) fail("Elysium reports a zero gas price; a ticket bid of 0 cannot redeem by itself");
    return { maxGas, gasPriceBid, value: submission + maxGas * gasPriceBid };
  };
  let tickets = 0n;
  for (const x of bridge) tickets += (await ticket(x.to, x.amount)).value * 2n;
  const evmNeed =
    (deliver > 0n ? EVM_GAS.deposit * evmFee : 0n) +
    (bridge.length ? (EVM_GAS.approve + BigInt(bridge.length) * EVM_GAS.outbound) * evmFee + tickets : 0n);
  const [onEvmHype, onEvmUsdc] = [await evmHype(), await evmUsdc()];
  const usdcToEvm = pos(usdcTotal - onEvmUsdc);
  const moving = deliver + evmNeed > onEvmHype || usdcToEvm > 0n;
  const coreFees = moving ? 3n * CORE_TO_EVM_GAS * evmFee : 0n;
  const hypeToEvm = weiTo8(pos(deliver + evmNeed + coreFees - onEvmHype));

  const spotHype = await spot8(P.address, "HYPE");
  const missing = moving ? pos(hypeToEvm + SPOT_KEEP - spotHype) : 0n;
  let buy: { size: string; limit: string; cost: number } | null = null;
  if (missing > 0n) {
    const stepSz = 10 ** token.szDecimals;
    const want = Math.max(Number(formatUnits(missing, 8)) * 1.01, MIN_ORDER_USDC / ask);
    const sz = Math.ceil(want * stepSz) / stepSz;
    const limit = price(ask * 1.02, 8 - token.szDecimals);
    let sizeStr = sz.toFixed(token.szDecimals);
    if (sizeStr.includes(".")) sizeStr = sizeStr.replace(/0+$/, "").replace(/\.$/, "");
    buy = { size: sizeStr, limit, cost: sz * Number(limit) };
    if (buy.cost > MAX_HYPE_USDC) fail(`HYPE for gas would cost ${buy.cost.toFixed(2)} USDC, above the ${MAX_HYPE_USDC} USDC limit; Elysium gas is dearer than planned`);
  }

  const standard = await isStandard(NET, P.address);
  const tHeld = await coreHeld(T.address);
  // The first send to a new account loses 1 USDC to the activation fee (testnet: taken from the amount).
  const tSend = tHeld < T_CORE_USDC ? T_CORE_USDC - tHeld + (tHeld === 0n ? u8("1") : 0n) : 0n;
  const spotUsdc8 = u8(await spotUsdc(NET, P.address));
  const perp8 = u8(await withdrawable(NET, P.address));
  // Spot pays the HYPE, the USDC to HyperEVM and (moved to perp) T's send plus a possible separate fee.
  const spotSpend = (buy ? u8(buy.cost.toFixed(8)) : 0n) + usdcToEvm * 100n;
  const spend = spotSpend + (tSend ? tSend + u8("1") : 0n);
  if (spend > spotUsdc8 + perp8) fail(`P holds ${formatUnits(spotUsdc8 + perp8, 8)} USDC on HyperCore, the plan needs ${formatUnits(spend, 8)}`);

  say(`PRICES HYPE ask ${ask} USDC on ${pair.name}; Elysium max fee ${formatUnits(elyFee, 9)} gwei; HyperEVM max fee ${formatUnits(evmFee, 9)} gwei`);
  say(`PLAN gas on Elysium: P ${formatEther(wantHype.lp)} (${LP_SWAPS} LP swaps), D ${formatEther(wantHype.deployer)} (deploy ${deployGas} gas x1.5), T ${formatEther(wantHype.taker)} HYPE; now P ${formatEther(hP)}, D ${formatEther(hD)}, T ${formatEther(hT)}`);
  if (buy) say(`PLAN buy ${buy.size} HYPE on ${pair.name}, limit ${buy.limit}, at most ${buy.cost.toFixed(2)} USDC (the 10 USDC minimum order; what Elysium does not need stays on HyperCore spot)`);
  if (hypeToEvm > 0n) say(`PLAN move ${formatUnits(hypeToEvm, 8)} HYPE to HyperEVM; bridge ${formatEther(deliver)} HYPE to Elysium (P keeps its part, sends D ${formatEther(share.deployer)} and T ${formatEther(share.taker)})`);
  say(`PLAN P's capital ${formatUnits(capital, 6)} USDC (HyperCore perp ${formatUnits(perp8, 8)}, spot ${formatUnits(spotUsdc8, 8)}; Elysium ${formatUnits(await elyUsdc(P.address), 6)}; HyperEVM ${formatUnits(onEvmUsdc, 6)}): ${formatUnits(P_ELYSIUM_USDC, 6)} on Elysium (half of what is left after ${formatUnits(RESERVE_USDC, 6)} set aside), the rest on HyperCore perp`);
  for (const x of bridge) say(`PLAN bridge ${formatUnits(x.amount, 6)} USDC to ${x.name} on Elysium (target ${formatUnits(x.want, 6)})`);
  const probe = usdcToEvm > 10n ** 6n && onEvmUsdc === 0n;
  if (usdcToEvm > 0n) say(`PLAN move ${formatUnits(usdcToEvm, 6)} USDC from HyperCore spot to HyperEVM${probe ? ", 1 USDC first as a probe" : ""}`);
  if (tSend > 0n) say(`PLAN send ${formatUnits(tSend, 8)} USDC to T ${T.address} on HyperCore`);
  if (!standard) say("PLAN put P in HyperCore standard mode (perp and spot apart), which the LP agent requires");
  say("PLAN move the rest of P's spot USDC to perp, for the LP's HyperCore side");
  say(`DEPLOYER ${D} TAKER ${T.address} LP ${P.address}`);

  // --- the operator confirms with live numbers in front of them ---
  step = "confirm";
  if (!process.stdin.isTTY) fail("run this from a terminal: the stage asks before it moves funds");
  const rl = createInterface({ input: process.stdin });
  say("CONFIRM type yes and press Enter to move these funds; anything else stops here");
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

  // --- HyperCore: the LP keeps perp and spot apart (its agent requires standard mode) ---
  if (!standard) {
    step = "standard mode";
    const mode = setStandardMode(NET, P.address, clock.now());
    await submit(NET, mode, mode.nonce, await signSetAbstraction(P, mode));
    await until("standard mode", () => isStandard(NET, P.address), 60_000);
    say("STANDARD_OK the LP keeps perp and spot apart");
  }

  // --- T's USDC on HyperCore, from P's perp ---
  if (tSend > 0n) {
    step = "T on HyperCore";
    const need = tSend + u8("1");
    const perp = u8(await withdrawable(NET, P.address));
    if (perp < need) {
      const a = usdClassTransfer(NET, formatUnits(need - perp, 8), true, clock.now());
      await submit(NET, a, a.nonce, await signUsdClassTransfer(P, a));
      await until("P's perp USDC", async () => u8(await withdrawable(NET, P.address)) >= need, 60_000);
    }
    const send = usdSend(NET, T.address, formatUnits(tSend, 8), clock.now());
    await submit(NET, send, send.time, await signUsdSend(P, send));
    await until("T's USDC on HyperCore", async () => (await coreHeld(T.address)) >= T_CORE_USDC, 60_000);
    say(`T_CORE_OK T holds ${formatUnits(await coreHeld(T.address), 8)} USDC on HyperCore`);
  }

  /** Moves perp USDC back to spot when spot holds less than `need` (8 decimals). */
  const ensureSpot = async (need: bigint) => {
    const have = u8(await spotUsdc(NET, P.address));
    if (have >= need) return;
    const a = usdClassTransfer(NET, formatUnits(need - have, 8), false, clock.now());
    await submit(NET, a, a.nonce, await signUsdClassTransfer(P, a));
    await until("P's spot USDC", async () => u8(await spotUsdc(NET, P.address)) >= need, 60_000);
  };

  // --- HYPE: bought on spot, moved to HyperEVM, bridged to Elysium ---
  if (buy) {
    step = "HYPE purchase";
    await ensureSpot(spotSpend);
    const before = await spot8(P.address, "HYPE");
    const order = iocOrder(10_000 + pair.index, true, buy.limit, buy.size);
    const nonce = clock.now();
    await submit(NET, order, nonce, await signOrder(P, NET, order, nonce));
    await until("the HYPE purchase", async () => (await spot8(P.address, "HYPE")) > before, 60_000);
    say(`BUY_OK P holds ${formatUnits(await spot8(P.address, "HYPE"), 8)} HYPE on HyperCore spot`);
  }
  if (hypeToEvm > 0n) {
    step = "HYPE to HyperEVM";
    const have = await spot8(P.address, "HYPE");
    if (have < hypeToEvm + SPOT_KEEP) fail(`P holds ${formatUnits(have, 8)} HYPE on spot, needs ${formatUnits(hypeToEvm + SPOT_KEEP, 8)}`);
    const was = await evmHype();
    const send = spotSend(NET, HYPE_SYSTEM, `HYPE:${token.tokenId}`, formatUnits(hypeToEvm, 8), clock.now());
    await submit(NET, send, send.time, await signSpotSend(P, send));
    await until("HYPE on HyperEVM", async () => (await evmHype()) > was, 300_000);
    const now = await evmHype();
    if (now < deliver + evmNeed) fail(`P holds ${formatEther(now)} HYPE on HyperEVM, the plan needs ${formatEther(deliver + evmNeed)}`);
    say(`EVM_HYPE_OK P holds ${formatEther(now)} HYPE on HyperEVM`);
  }
  if (deliver > 0n) {
    step = "HYPE to Elysium";
    const before = await elyHype(P.address);
    await evm.publicClient.simulateContract({ account: P, address: INBOX, abi: INBOX_ABI, functionName: "depositEth", value: deliver });
    // Recorded before it is sent, so a later run waits for this deposit instead of sending again.
    const raw = await sendRecorded(INBOX, encodeFunctionData({ abi: INBOX_ABI, functionName: "depositEth" }), deliver, (r) =>
      writeFileSync(HYPE_DEPOSIT, JSON.stringify({ raw: r, value: deliver.toString(), before: before.toString() }) + "\n", { mode: 0o600 }),
    );
    const tx = keccak256(raw);
    if (!(await landed(raw))) fail(`depositEth did not succeed (HyperEVM tx ${tx})`);
    say(`BRIDGING ${formatEther(deliver)} HYPE to Elysium (HyperEVM tx ${tx})`);
    await until("the HYPE deposit on Elysium", async () => (await elyHype(P.address)) >= before + deliver, 30 * 60_000, 10_000);
    unlinkSync(HYPE_DEPOSIT);
    say("ELYSIUM_HYPE_OK the deposit arrived");
  }
  for (const [name, to, want] of [["deployer", D, wantHype.deployer], ["taker", T.address, wantHype.taker]] as const) {
    const have = await elyHype(to);
    if (have >= want) continue;
    step = `HYPE to ${name}`;
    const tx = await elyWallet.sendTransaction({ to, value: want - have });
    if ((await ely.publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") fail(`HYPE to ${name} failed (Elysium tx ${tx})`);
    say(`SHARE_OK sent ${formatEther(want - have)} HYPE to ${name} on Elysium`);
  }

  // --- USDC: HyperCore spot to HyperEVM (Circle's USDC), then the token gateway to Elysium ---
  if (usdcToEvm > 0n) {
    step = "USDC to HyperEVM";
    await ensureSpot(usdcToEvm * 100n);
    const usdcToken = USDC_TOKEN[NET];
    const move = async (amount6: bigint, exact: boolean) => {
      const was = await evmUsdc();
      const send = spotSend(NET, USDC_SYSTEM, usdcToken, formatUnits(amount6, 6), clock.now());
      await submit(NET, send, send.time, await signSpotSend(P, send));
      await until("USDC on HyperEVM", async () => (await evmUsdc()) > was, 300_000);
      const got = (await evmUsdc()) - was;
      if (exact ? got !== amount6 : got < amount6) {
        if (exact) writeFileSync(PROBE_FAILED, `probe sent ${amount6}, arrived ${got}\n`, { mode: 0o600 });
        fail(`sent ${formatUnits(amount6, 6)} USDC to HyperEVM, ${formatUnits(got, 6)} arrived`);
      }
    };
    let left = usdcToEvm;
    if (probe) {
      // Left in place unless the probe arrives in full, so a lost or late probe stops later runs.
      writeFileSync(PROBE_FAILED, "probe sent, not yet seen in full\n", { mode: 0o600 });
      await move(10n ** 6n, true);
      unlinkSync(PROBE_FAILED);
      say("PROBE_OK 1 USDC arrived on HyperEVM in full");
      left -= 10n ** 6n;
    }
    await move(left, false);
    say(`EVM_USDC_OK P holds ${formatUnits(await evmUsdc(), 6)} USDC on HyperEVM`);
  }
  if (bridge.length) {
    step = "USDC to Elysium";
    const allowance = await evm.publicClient.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "allowance", args: [P.address, gateway] });
    if (allowance < usdcTotal) {
      const tx = await evmWallet.writeContract({ address: EVM_USDC, abi: erc20Abi, functionName: "approve", args: [gateway, usdcTotal] });
      if ((await evm.publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") fail(`USDC approve reverted (HyperEVM tx ${tx})`);
    }
    const sent: { to: Address; raw: Hex; want: string }[] = [];
    for (const x of bridge) {
      const t = await ticket(x.to, x.amount);
      const data = encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [t.value - t.maxGas * t.gasPriceBid, "0x"]);
      const args = [EVM_USDC, x.to, x.amount, t.maxGas, t.gasPriceBid, data] as const;
      await evm.publicClient.simulateContract({ account: P, address: EVM_ROUTER, abi: ROUTER_ABI, functionName: "outboundTransfer", args, value: t.value });
      // Recorded before it is sent, so a later run waits for this deposit instead of bridging again.
      const raw = await sendRecorded(EVM_ROUTER, encodeFunctionData({ abi: ROUTER_ABI, functionName: "outboundTransfer", args }), t.value, (r) => {
        sent.push({ to: x.to, raw: r, want: x.want.toString() });
        writeFileSync(USDC_DEPOSIT, JSON.stringify({ sent }) + "\n", { mode: 0o600 });
      });
      const tx = keccak256(raw);
      if (!(await landed(raw))) fail(`USDC deposit to ${x.name} did not succeed (HyperEVM tx ${tx})`);
      say(`BRIDGING ${formatUnits(x.amount, 6)} USDC to ${x.name} on Elysium (HyperEVM tx ${tx}, ${formatEther(t.value)} HYPE for the ticket)`);
    }
    // A ticket that does not redeem by itself can still be redeemed by hand on Elysium within 7 days.
    for (const x of bridge) await until(`USDC on Elysium for ${x.name} (tickets in ${USDC_DEPOSIT})`, async () => (await elyUsdc(x.to)) >= x.want, 30 * 60_000, 10_000);
    unlinkSync(USDC_DEPOSIT);
    say("ELYSIUM_USDC_OK the deposits arrived");
  }

  // --- the rest of P's spot USDC goes to perp, the LP's HyperCore side ---
  step = "spot to perp";
  const rest = await spotUsdc(NET, P.address);
  if (u8(rest) > 0n) {
    const a = usdClassTransfer(NET, rest, true, clock.now());
    await submit(NET, a, a.nonce, await signUsdClassTransfer(P, a));
    await until("spot USDC on perp", async () => u8(await spotUsdc(NET, P.address)) === 0n, 60_000);
  }

  step = "summary";
  for (const [name, a] of [["P", P.address], ["D", D], ["T", T.address]] as const) {
    say(
      `ACCOUNT ${name} ${a}: HyperCore perp ${await withdrawable(NET, a)}, spot ${await spotUsdc(NET, a)} USDC, ${formatUnits(await spot8(a, "HYPE"), 8)} HYPE; ` +
        `Elysium ${formatEther(await elyHype(a))} HYPE, ${formatUnits(await elyUsdc(a), 6)} USDC`,
    );
  }
  say(`HYPEREVM P ${formatEther(await evmHype())} HYPE, ${formatUnits(await evmUsdc(), 6)} USDC left`);
  for (const [name, a, want] of [["P", P.address, wantHype.lp], ["D", D, wantHype.deployer], ["T", T.address, wantHype.taker]] as const) {
    // P may stop at 90% of its want and then pays the gas of passing on the shares.
    if ((await elyHype(a)) < want - want / 5n) fail(`${name} holds too little HYPE on Elysium`);
  }
  if ((await elyUsdc(P.address)) < P_ELYSIUM_USDC || (await elyUsdc(T.address)) < T_ELYSIUM_USDC) fail("USDC on Elysium is short");
  if ((await coreHeld(T.address)) < T_CORE_USDC) fail("T's USDC on HyperCore is short");
  say("BILOA_FUND_OK");
  process.exitCode = 0;
}

process.exitCode = 1; // set to 0 only after BILOA_FUND_OK
main().catch((e) => {
  const err = e as { shortMessage?: string; message?: string; details?: string };
  const text = [err.shortMessage ?? err.message ?? String(e), err.details].filter(Boolean).join(" | ");
  fail(`fund (${step}): ${text.replace(/\s+/g, " ").slice(0, 400)}`);
});
