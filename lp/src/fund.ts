// Moves an LP's capital from HyperCore to Elysium: a little HYPE bought on spot for gas, the
// chosen share of its USDC through HyperEVM and Elysium's bridge, the rest on HyperCore perp. Only
// this direction is fast; Elysium back to HyperCore waits about a day in the rollup's outbox.
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import {
  type Clock,
  USDC_TOKEN,
  info,
  iocOrder,
  isStandard,
  setStandardMode,
  signOrder,
  signSetAbstraction,
  signSpotSend,
  signUsdClassTransfer,
  spotSend,
  spotUsdc,
  submit,
  usdClassTransfer,
  withdrawable,
} from "@biloa/sdk";
import {
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  keccak256,
  parseAbi,
  parseEther,
  parseTransaction,
  parseUnits,
  size,
} from "viem";
import { GAS } from "./engine.js";
import { EVM_ROUTER, EVM_USDC, HYPEREVM_CHAIN_ID, HYPEREVM_RPC, HYPE_SYSTEM, INBOX, NETWORK, USDC, USDC_SYSTEM } from "./mainnet.js";

/** Elysium gas the LP keeps: about 20 swaps at the current fee, never below the floor. */
const LP_SWAPS = 20n;
const LP_GAS = LP_SWAPS * (GAS.approve + GAS.lock + GAS.refund + 2n * GAS.poke) + 300_000n;
const GAS_FLOOR = parseEther("0.02");
/** HyperEVM gas units of the LP's own transactions there (budgets above what such calls use). */
const EVM_GAS = { deposit: 150_000n, approve: 80_000n, outbound: 400_000n };
/** A HyperCore to HyperEVM transfer costs 200k gas at HyperEVM's base fee; room for three. */
const CORE_TO_EVM_GAS = 200_000n;
const SPOT_KEEP = parseUnits("0.01", 8);
/** HyperCore refuses spot orders below 10 USDC; more than this is never spent on gas. */
const MIN_ORDER_USDC = 10.5;
const MAX_HYPE_USDC = 30;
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

const u8 = (v: string) => parseUnits(v, 8);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const pos = (v: bigint) => max(v, 0n);
/** HYPE in wei to HyperCore's 8 decimals, rounded up. */
const weiTo8 = (wei: bigint) => (wei + 10n ** 10n - 1n) / 10n ** 10n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Five significant figures and at most `decimals` decimals, without trailing zeros. */
const price = (x: number, decimals: number) => Number(Number(x.toPrecision(5)).toFixed(decimals)).toString();

/** Puts the account in standard mode (perp and spot apart), which the LP agent requires, after a yes. */
export async function ensureStandard(account: LocalAccount, clock: Clock, say: (line: string) => void, confirm: () => Promise<boolean>): Promise<boolean> {
  if (await isStandard(NETWORK, account.address)) return true;
  say("PLAN put the HyperCore account in standard mode (perp and spot apart), which the LP agent requires; it moves no funds");
  if (!(await confirm())) return false;
  const mode = setStandardMode(NETWORK, account.address, clock.now());
  await submit(NETWORK, mode, mode.nonce, await signSetAbstraction(account, mode));
  for (const end = Date.now() + 60_000; !(await isStandard(NETWORK, account.address)); await sleep(3_000)) {
    if (Date.now() > end) throw new Error("timed out waiting for standard mode");
  }
  say("STANDARD_OK perp and spot are apart");
  return true;
}

export interface FundContext {
  account: LocalAccount;
  elysium: PublicClient;
  clock: Clock;
  /** The LP's directory: deposits are recorded there before they are sent. */
  dir: string;
  /** Share of the LP's USDC to keep on Elysium, in percent. */
  elysiumShare: number;
  minUsdc: string;
  say: (line: string) => void;
  /** Asks the operator; resolves true only on "yes". */
  confirm: () => Promise<boolean>;
}

/** Moves funds as planned: "moved", "nothing" to move, or "declined" by the operator. */
export async function fund(c: FundContext): Promise<"moved" | "nothing" | "declined"> {
  const P = c.account;
  const say = c.say;
  const hyperEvm = defineChain({
    id: HYPEREVM_CHAIN_ID,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [HYPEREVM_RPC] } },
  });
  const evm = createPublicClient({ chain: hyperEvm, transport: http(HYPEREVM_RPC) });
  const evmWallet = createWalletClient({ account: P, chain: hyperEvm, transport: http(HYPEREVM_RPC) });
  const ely = c.elysium;
  const HYPE_DEPOSIT = `${c.dir}/fund-hype-deposit.json`;
  const USDC_DEPOSIT = `${c.dir}/fund-usdc-deposit.json`;
  const PROBE_FAILED = `${c.dir}/fund-usdc-probe-failed`;
  const elyHype = () => ely.getBalance({ address: P.address });
  const elyUsdc = () => ely.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [P.address] });
  const evmHype = () => evm.getBalance({ address: P.address });
  const evmUsdc = () => evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P.address] });
  const spot8 = async (coin: string) => {
    const s = (await info(NETWORK, { type: "spotClearinghouseState", user: P.address.toLowerCase() })) as { balances: { coin: string; total: string; hold: string }[] };
    const b = s.balances.find((x) => x.coin === coin);
    return b ? u8(b.total) - u8(b.hold) : 0n;
  };
  const until = async (what: string, check: () => Promise<boolean>, timeoutMs: number, everyMs = 5_000) => {
    const end = Date.now() + timeoutMs;
    let last = Date.now();
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      if (Date.now() - last > 60_000) {
        say(`  still waiting for ${what}`);
        last = Date.now();
      }
      await sleep(everyMs);
    }
  };

  /**
   * True once a recorded HyperEVM tx succeeded, false when it reverted. The signed tx is sent again
   * first, so one that never left can still be mined; a second tx is never signed for its nonce.
   */
  const landed = async (raw: Hex) => {
    const hash = keccak256(raw);
    const mined = await evm.getTransactionReceipt({ hash }).catch((e) => {
      if (e instanceof TransactionReceiptNotFoundError) return null;
      throw e;
    });
    if (mined) return mined.status === "success";
    const refusal = await evm.sendRawTransaction({ serializedTransaction: raw }).then(
      () => "",
      (e) => String((e as { details?: string }).details ?? e).slice(0, 160),
    );
    try {
      return (await evm.waitForTransactionReceipt({ hash, timeout: 120_000 })).status === "success";
    } catch (e) {
      if (!(e instanceof WaitForTransactionReceiptTimeoutError)) throw e;
      if ((await evm.getTransactionCount({ address: P.address, blockTag: "latest" })) > (parseTransaction(raw).nonce ?? 0)) {
        const late = await evm.waitForTransactionReceipt({ hash, timeout: 60_000 }).catch(() => null);
        if (late) return late.status === "success";
        throw new Error(`the HyperEVM nonce of tx ${hash} is spent but its receipt is not found; check it on a HyperEVM explorer`);
      }
      throw new Error(`HyperEVM tx ${hash} is not mined and its nonce is still free${refusal ? ` (resend refused: ${refusal})` : ""}; run fund again later`);
    }
  };
  /** Signs a HyperEVM tx and records it before sending it. */
  const sendRecorded = async (to: Address, data: Hex, value: bigint, record: (raw: Hex) => void) => {
    const raw = await evmWallet.signTransaction(await evmWallet.prepareTransactionRequest({ to, data, value }));
    record(raw);
    await evm.sendRawTransaction({ serializedTransaction: raw });
    return raw;
  };

  // --- deposits sent by an earlier run land first, so nothing is sent twice ---
  if (existsSync(HYPE_DEPOSIT)) {
    const d = JSON.parse(readFileSync(HYPE_DEPOSIT, "utf8")) as { raw: Hex; value: string; before: string };
    if (await landed(d.raw)) {
      say(`waiting for an earlier ${formatEther(BigInt(d.value))} HYPE deposit to reach Elysium`);
      await until("the HYPE deposit on Elysium", async () => (await elyHype()) >= BigInt(d.before) + BigInt(d.value), 30 * 60_000, 10_000);
    }
    unlinkSync(HYPE_DEPOSIT);
  }
  if (existsSync(USDC_DEPOSIT)) {
    const d = JSON.parse(readFileSync(USDC_DEPOSIT, "utf8")) as { raw: Hex; want: string };
    if (await landed(d.raw)) {
      say("waiting for an earlier USDC deposit to reach Elysium");
      await until("the USDC deposit on Elysium", async () => (await elyUsdc()) >= BigInt(d.want), 30 * 60_000, 10_000);
    }
    unlinkSync(USDC_DEPOSIT);
  }
  if (existsSync(PROBE_FAILED)) throw new Error(`${PROBE_FAILED} exists: an earlier 1 USDC probe to HyperEVM is unconfirmed or arrived short; check the account on HyperEVM, then remove that file`);

  const nonce = () => c.clock.now();
  // Balances are read in standard mode only: there perp and spot USDC are apart and counted once.
  if (!(await ensureStandard(P, c.clock, say, c.confirm))) return "declined";

  // --- the plan, at live prices ---
  const meta = (await info(NETWORK, { type: "spotMeta" })) as {
    tokens: { name: string; index: number; tokenId: string; szDecimals: number; weiDecimals: number }[];
    universe: { name: string; index: number; tokens: number[] }[];
  };
  const hype = meta.tokens.filter((t) => t.name === "HYPE");
  const usdc = meta.tokens.find((t) => t.name === "USDC");
  if (hype.length !== 1 || !usdc || hype[0]!.weiDecimals !== 8) throw new Error("spotMeta has no single 8-decimal HYPE token");
  if (`USDC:${usdc.tokenId}` !== USDC_TOKEN[NETWORK]) throw new Error(`spotMeta USDC is ${usdc.tokenId}`);
  const token = hype[0]!;
  const pair = meta.universe.find((x) => x.tokens[0] === token.index && x.tokens[1] === usdc.index);
  if (!pair) throw new Error("no HYPE/USDC spot pair");
  const book = (await info(NETWORK, { type: "l2Book", coin: pair.name })) as { levels: { px: string; sz: string }[][] };
  const ask = Number(book.levels[1]?.[0]?.px);
  if (!(ask > 0)) throw new Error(`no asks on ${pair.name}`);

  const elyFee = (await ely.estimateFeesPerGas()).maxFeePerGas;
  const evmFee = (await evm.estimateFeesPerGas()).maxFeePerGas;
  const wantHype = max(LP_GAS * elyFee, GAS_FLOOR);
  const hP = await elyHype();
  const deliver = hP >= wantHype - wantHype / 10n ? 0n : wantHype - hP;

  const perp8 = u8(await withdrawable(NETWORK, P.address));
  const spotUsdc8 = u8(await spotUsdc(NETWORK, P.address));
  const [onEvmHype, onEvmUsdc, onEly] = [await evmHype(), await evmUsdc(), await elyUsdc()];
  const capital = (perp8 + spotUsdc8) / 100n + onEly + onEvmUsdc;

  // The router's gateway for USDC; a deposit to Elysium is a retryable ticket paid in HYPE.
  const gateway = (await evm.readContract({ address: EVM_ROUTER, abi: ROUTER_ABI, functionName: "getGateway", args: [EVM_USDC] })) as Address;
  const childGateway = (await evm.readContract({ address: gateway, abi: ROUTER_ABI, functionName: "counterpartGateway" })) as Address;
  const ticket = async (amount: bigint) => {
    const calldata = (await evm.readContract({ address: gateway, abi: ROUTER_ABI, functionName: "getOutboundCalldata", args: [EVM_USDC, P.address, P.address, amount, "0x"] })) as Hex;
    const parentFee = (await evm.getBlock()).baseFeePerGas ?? (await evm.getGasPrice());
    const submission = (await evm.readContract({ address: INBOX, abi: INBOX_ABI, functionName: "calculateRetryableSubmissionFee", args: [BigInt(size(calldata)), parentFee] })) * 4n;
    const estimate = await ely.estimateGas({
      to: NODE_INTERFACE,
      data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "estimateRetryableTicket", args: [gateway, parseEther("0.01"), childGateway, 0n, P.address, P.address, calldata] }),
    });
    const maxGas = estimate * 2n;
    const gasPriceBid = (await ely.getGasPrice()) * 3n;
    if (gasPriceBid === 0n) throw new Error("Elysium reports a zero gas price; a ticket bid of 0 cannot redeem by itself");
    return { maxGas, gasPriceBid, value: submission + maxGas * gasPriceBid };
  };

  // HYPE first (its cost comes out of the capital), then the USDC share for Elysium.
  const hypeOnly = deliver > 0n ? EVM_GAS.deposit * evmFee : 0n;
  const usdcRoom = (EVM_GAS.approve + EVM_GAS.outbound) * evmFee + (await ticket(10n ** 6n)).value * 2n;
  const spotHype = await spot8("HYPE");
  const plan = (bridge: bigint) => {
    const evmNeed = hypeOnly + (bridge > 0n ? usdcRoom : 0n);
    const usdcToEvm = pos(bridge - onEvmUsdc);
    const moving = deliver + evmNeed > onEvmHype || usdcToEvm > 0n;
    const hypeToEvm = weiTo8(pos(deliver + evmNeed + (moving ? 3n * CORE_TO_EVM_GAS * evmFee : 0n) - onEvmHype));
    const missing = moving ? pos(hypeToEvm + SPOT_KEEP - spotHype) : 0n;
    let buy: { size: string; limit: string; cost: number } | null = null;
    if (missing > 0n) {
      const stepSz = 10 ** token.szDecimals;
      const sz = Math.ceil(Math.max(Number(formatUnits(missing, 8)) * 1.01, MIN_ORDER_USDC / ask) * stepSz) / stepSz;
      const limit = price(ask * 1.02, 8 - token.szDecimals);
      let sizeStr = sz.toFixed(token.szDecimals);
      if (sizeStr.includes(".")) sizeStr = sizeStr.replace(/0+$/, "").replace(/\.$/, "");
      buy = { size: sizeStr, limit, cost: sz * Number(limit) };
    }
    return { evmNeed, usdcToEvm, hypeToEvm, buy };
  };
  // The share is taken of what is left once the HYPE for gas is paid.
  const gasCost = BigInt(Math.ceil((plan(1n).buy?.cost ?? 0) * 1e6));
  const target = (pos(capital - gasCost) * BigInt(Math.round(c.elysiumShare * 100))) / 10_000n / 10n ** 6n * 10n ** 6n;
  const bridge = pos(target - onEly);
  const p = plan(bridge);
  const spend = (p.buy ? u8(p.buy.cost.toFixed(8)) : 0n) + p.usdcToEvm * 100n;

  say(`FUNDS HyperCore perp ${formatUnits(perp8, 8)}, spot ${formatUnits(spotUsdc8, 8)} USDC, ${formatUnits(spotHype, 8)} HYPE; Elysium ${formatUnits(onEly, 6)} USDC, ${formatEther(hP)} HYPE; HyperEVM ${formatUnits(onEvmUsdc, 6)} USDC, ${formatEther(onEvmHype)} HYPE`);
  const steps: string[] = [];
  if (p.buy) steps.push(`buy ${p.buy.size} HYPE on HyperCore spot at most ${p.buy.limit} USDC each, about ${p.buy.cost.toFixed(2)} USDC (10 USDC is HyperCore's minimum order; what is not needed stays on spot)`);
  if (p.hypeToEvm > 0n) steps.push(`move ${formatUnits(p.hypeToEvm, 8)} HYPE to HyperEVM${deliver > 0n ? ` and bridge ${formatEther(deliver)} HYPE to Elysium for gas` : " for bridge fees"}`);
  if (p.usdcToEvm > 0n) steps.push(`move ${formatUnits(p.usdcToEvm, 6)} USDC from HyperCore spot to HyperEVM${onEvmUsdc === 0n && p.usdcToEvm > 10n ** 6n ? ", 1 USDC first as a probe" : ""}`);
  if (bridge > 0n) steps.push(`bridge ${formatUnits(bridge, 6)} USDC to Elysium, for ${formatUnits(target, 6)} USDC there (${c.elysiumShare}% of the capital after gas)`);
  if (spotUsdc8 > 0n || p.buy || p.usdcToEvm > 0n) steps.push("put the spot USDC left over on perp, the LP's HyperCore side");
  if (!steps.length) {
    say("FUND_OK nothing to move: Elysium holds its share and enough HYPE for gas");
    return "nothing";
  }
  // Checked before anything moves: the gas budget, and both sides able to take the smallest swap.
  if (p.buy && p.buy.cost > MAX_HYPE_USDC) throw new Error(`HYPE for gas would cost ${p.buy.cost.toFixed(2)} USDC, above the ${MAX_HYPE_USDC} USDC limit`);
  if (target < parseUnits(c.minUsdc, 6) && onEly < parseUnits(c.minUsdc, 6)) {
    throw new Error(`the LP holds ${formatUnits(capital, 6)} USDC in all, too little to keep its ${c.minUsdc} USDC smallest swap on Elysium; send more USDC to ${P.address} on HyperCore`);
  }
  if (spend > spotUsdc8 + perp8) throw new Error(`the LP holds ${formatUnits(spotUsdc8 + perp8, 8)} USDC on HyperCore, the plan needs ${formatUnits(spend, 8)}`);
  const coreLeft = spotUsdc8 + perp8 - spend;
  if (coreLeft < u8(c.minUsdc)) {
    throw new Error(`a ${c.elysiumShare}% share leaves ${formatUnits(coreLeft, 8)} USDC on HyperCore, below the ${c.minUsdc} USDC smallest swap; choose a smaller share or send more USDC to ${P.address} on HyperCore`);
  }
  for (const s of steps) say(`PLAN ${s}`);
  if (!(await c.confirm())) return "declined";
  /** Moves perp USDC to spot when spot holds less than `need` (8 decimals). */
  const ensureSpot = async (need: bigint) => {
    const have = u8(await spotUsdc(NETWORK, P.address));
    if (have >= need) return;
    const a = usdClassTransfer(NETWORK, formatUnits(need - have, 8), false, nonce());
    await submit(NETWORK, a, a.nonce, await signUsdClassTransfer(P, a));
    await until("spot USDC", async () => u8(await spotUsdc(NETWORK, P.address)) >= need, 60_000);
  };

  if (p.buy) {
    await ensureSpot(spend);
    const before = await spot8("HYPE");
    const order = iocOrder(10_000 + pair.index, true, p.buy.limit, p.buy.size);
    const n = nonce();
    await submit(NETWORK, order, n, await signOrder(P, NETWORK, order, n));
    await until("the HYPE purchase", async () => (await spot8("HYPE")) > before, 60_000);
    say(`BUY_OK ${formatUnits(await spot8("HYPE"), 8)} HYPE on HyperCore spot`);
  }
  if (p.hypeToEvm > 0n) {
    const have = await spot8("HYPE");
    if (have < p.hypeToEvm + SPOT_KEEP) throw new Error(`the account holds ${formatUnits(have, 8)} HYPE on spot, the plan needs ${formatUnits(p.hypeToEvm + SPOT_KEEP, 8)}`);
    const was = await evmHype();
    const send = spotSend(NETWORK, HYPE_SYSTEM, `HYPE:${token.tokenId}`, formatUnits(p.hypeToEvm, 8), nonce());
    await submit(NETWORK, send, send.time, await signSpotSend(P, send));
    await until("HYPE on HyperEVM", async () => (await evmHype()) > was, 300_000);
    if ((await evmHype()) < deliver + p.evmNeed) throw new Error(`the account holds ${formatEther(await evmHype())} HYPE on HyperEVM, the plan needs ${formatEther(deliver + p.evmNeed)}`);
    say(`EVM_HYPE_OK ${formatEther(await evmHype())} HYPE on HyperEVM`);
  }
  if (deliver > 0n) {
    const before = await elyHype();
    await evm.simulateContract({ account: P, address: INBOX, abi: INBOX_ABI, functionName: "depositEth", value: deliver });
    const raw = await sendRecorded(INBOX, encodeFunctionData({ abi: INBOX_ABI, functionName: "depositEth" }), deliver, (r) =>
      writeFileSync(HYPE_DEPOSIT, JSON.stringify({ raw: r, value: deliver.toString(), before: before.toString() }) + "\n", { mode: 0o600 }),
    );
    if (!(await landed(raw))) throw new Error(`depositEth did not succeed (HyperEVM tx ${keccak256(raw)})`);
    say(`BRIDGING ${formatEther(deliver)} HYPE to Elysium (HyperEVM tx ${keccak256(raw)})`);
    await until("the HYPE deposit on Elysium", async () => (await elyHype()) >= before + deliver, 30 * 60_000, 10_000);
    unlinkSync(HYPE_DEPOSIT);
    say("ELYSIUM_HYPE_OK the HYPE for gas arrived");
  }
  if (p.usdcToEvm > 0n) {
    await ensureSpot(p.usdcToEvm * 100n);
    const move = async (amount6: bigint, exact: boolean) => {
      const was = await evmUsdc();
      const send = spotSend(NETWORK, USDC_SYSTEM, USDC_TOKEN[NETWORK], formatUnits(amount6, 6), nonce());
      await submit(NETWORK, send, send.time, await signSpotSend(P, send));
      await until("USDC on HyperEVM", async () => (await evmUsdc()) > was, 300_000);
      const got = (await evmUsdc()) - was;
      if (exact ? got !== amount6 : got < amount6) throw new Error(`sent ${formatUnits(amount6, 6)} USDC to HyperEVM, ${formatUnits(got, 6)} arrived`);
    };
    let left = p.usdcToEvm;
    if (onEvmUsdc === 0n && left > 10n ** 6n) {
      // Kept unless the probe arrives in full, so a lost or late probe stops later runs.
      writeFileSync(PROBE_FAILED, "probe sent, not yet seen in full\n", { mode: 0o600 });
      await move(10n ** 6n, true);
      unlinkSync(PROBE_FAILED);
      say("PROBE_OK 1 USDC arrived on HyperEVM in full");
      left -= 10n ** 6n;
    }
    await move(left, false);
    say(`EVM_USDC_OK ${formatUnits(await evmUsdc(), 6)} USDC on HyperEVM`);
  }
  if (bridge > 0n) {
    const allowance = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "allowance", args: [P.address, gateway] });
    if (allowance < bridge) {
      const tx = await evmWallet.writeContract({ address: EVM_USDC, abi: erc20Abi, functionName: "approve", args: [gateway, bridge] });
      if ((await evm.waitForTransactionReceipt({ hash: tx })).status !== "success") throw new Error(`USDC approve reverted (HyperEVM tx ${tx})`);
    }
    const t = await ticket(bridge);
    const data = encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [t.value - t.maxGas * t.gasPriceBid, "0x"]);
    const args = [EVM_USDC, P.address, bridge, t.maxGas, t.gasPriceBid, data] as const;
    await evm.simulateContract({ account: P, address: EVM_ROUTER, abi: ROUTER_ABI, functionName: "outboundTransfer", args, value: t.value });
    const raw = await sendRecorded(EVM_ROUTER, encodeFunctionData({ abi: ROUTER_ABI, functionName: "outboundTransfer", args }), t.value, (r) =>
      writeFileSync(USDC_DEPOSIT, JSON.stringify({ raw: r, want: target.toString() }) + "\n", { mode: 0o600 }),
    );
    if (!(await landed(raw))) throw new Error(`the USDC deposit did not succeed (HyperEVM tx ${keccak256(raw)})`);
    say(`BRIDGING ${formatUnits(bridge, 6)} USDC to Elysium (HyperEVM tx ${keccak256(raw)})`);
    // A ticket that does not redeem by itself can be redeemed by hand on Elysium within 7 days.
    await until(`USDC on Elysium (ticket in ${USDC_DEPOSIT})`, async () => (await elyUsdc()) >= target, 30 * 60_000, 10_000);
    unlinkSync(USDC_DEPOSIT);
    say(`ELYSIUM_USDC_OK ${formatUnits(await elyUsdc(), 6)} USDC on Elysium`);
  }
  const spotLeft = await spotUsdc(NETWORK, P.address);
  if (u8(spotLeft) > 0n) {
    const a = usdClassTransfer(NETWORK, spotLeft, true, nonce());
    await submit(NETWORK, a, a.nonce, await signUsdClassTransfer(P, a));
    await until("spot USDC on perp", async () => u8(await spotUsdc(NETWORK, P.address)) === 0n, 60_000);
  }
  if ((await elyHype()) < wantHype - wantHype / 5n) throw new Error("the LP holds too little HYPE on Elysium for gas");
  say(`FUND_OK HyperCore perp ${await withdrawable(NETWORK, P.address)} USDC; Elysium ${formatUnits(await elyUsdc(), 6)} USDC, ${formatEther(await elyHype())} HYPE`);
  return "moved";
}
