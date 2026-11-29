// Funds L and U on Elysium from their own testnet USDC on HyperCore. The stage 1 escrow is swept
// back to L; L buys HYPE on the HyperCore spot book, sends it to HyperEVM testnet, bridges it to
// Elysium through the rollup's inbox and passes U its share. USDC takes the same road: L moves spot
// USDC to HyperEVM (Circle's USDC there) and bridges it to Elysium through the rollup's token
// gateway, for itself and for U. Each step checks the balances first, so a run after a failure
// continues where the last one stopped.
import {
  Clock,
  info,
  iocOrder,
  isStandard,
  multiSigSigners,
  sendUsdc,
  setStandardMode,
  signInner,
  signOrder,
  signSetAbstraction,
  signSpotSend,
  signUsdClassTransfer,
  signUsdSend,
  spotSend,
  spotUsdc,
  submit,
  submitTransfer,
  usdClassTransfer,
  usdSend,
  withdrawable,
} from "@biloa/sdk";
import {
  type Address,
  type Hex,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  parseAbi,
  parseEther,
  parseUnits,
  size,
} from "viem";
import { type PrivateKeyAccount, privateKeyToAccount } from "viem/accounts";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { DIR, ESCROW_FUNDS, GAS, TOKEN_FUNDS, USDC, assertGas, clients, fail, keyOf, say } from "./common.js";

const NET = "Testnet" as const;
const HYPEREVM_RPC = "https://rpc.hyperliquid-testnet.xyz/evm";
/** HyperCore's system address for moving HYPE to HyperEVM (Hyperliquid docs). */
const HYPE_SYSTEM: Address = "0x2222222222222222222222222222222222222222";
/** Elysium testnet rollup contracts on HyperEVM testnet, as the Elysium bridge app lists them. */
const INBOX: Address = "0x11178Df40CBf87a4343f4B3F8B09B366ceFA8Ec0";
const ROLLUP: Address = "0xEbf08e34941fd93a0Fc1cD89dbBF7447267039Df";
/** Delivered to Elysium in total: both shares plus room for gas. */
const DELIVER = parseEther("0.13");
const DEPOSIT = `${DIR}/fund-deposit.json`;
const ARB = parseAbi([
  "function depositEth() payable returns (uint256)",
  "function bridge() view returns (address)",
  "function chainId() view returns (uint256)",
  "function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)",
]);
/** Circle's USDC on HyperEVM testnet, and HyperCore's system address that moves USDC there (Circle and Hyperliquid docs). */
const EVM_USDC: Address = "0x2B3370eE501B4a559b57D449569354196457D8Ab";
const USDC_SYSTEM: Address = "0x2000000000000000000000000000000000000000";
/** Elysium testnet's token gateway router on HyperEVM testnet, read from Elysium's USDC deposits. */
const ROUTER: Address = "0x1aae2cad8b0249905492087ef230fccea3707c45";
/** Arbitrum's NodeInterface, the child chain's gas estimator for retryable tickets. */
const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";
const GATEWAY_ABI = parseAbi([
  "function inbox() view returns (address)",
  "function getGateway(address token) view returns (address)",
  "function calculateL2TokenAddress(address l1Token) view returns (address)",
  "function counterpartGateway() view returns (address)",
  "function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)",
  "function outboundTransfer(address token, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)",
  "function estimateRetryableTicket(address sender, uint256 deposit, address to, uint256 l2CallValue, address excessFeeRefundAddress, address callValueRefundAddress, bytes data)",
]);
const USDC_DEPOSIT = `${DIR}/fund-usdc-deposit.json`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const units = (v: string) => parseUnits(v, 8);

async function until(what: string, check: () => Promise<boolean>, timeoutMs: number, everyMs = 3_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) fail(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** A spot token's free balance (total minus hold) as a decimal string. */
async function spotBalance(user: Address, coin: string): Promise<string> {
  const s = (await info(NET, { type: "spotClearinghouseState", user: user.toLowerCase() })) as {
    balances: { coin: string; total: string; hold: string }[];
  };
  const b = s.balances.find((x) => x.coin === coin);
  return b ? formatUnits(units(b.total) - units(b.hold), 8) : "0";
}

/** Puts the LP's account in standard mode, where its usdSend pays from perp (the LP agent requires it). */
async function ensureStandard(account: PrivateKeyAccount, name: string, clock: Clock) {
  if (await isStandard(NET, account.address)) return;
  const mode = setStandardMode(NET, account.address, clock.now());
  await submit(NET, mode, mode.nonce, await signSetAbstraction(account, mode));
  await until(`${name} standard mode`, () => isStandard(NET, account.address), 60_000);
  say(`STANDARD_OK ${name} keeps perp and spot apart`);
}

/** Moves spot USDC to perp until `account` holds `need` on perp. */
async function ensurePerp(account: PrivateKeyAccount, name: string, need: string, clock: Clock) {
  const perp = units(await withdrawable(NET, account.address));
  if (perp >= units(need)) return;
  const move = units(need) - perp;
  if (units(await spotUsdc(NET, account.address)) < move) fail(`${name} lacks ${formatUnits(move, 8)} USDC on HyperCore testnet`);
  const a = usdClassTransfer(NET, formatUnits(move, 8), true, clock.now());
  await submit(NET, a, a.nonce, await signUsdClassTransfer(account, a));
  await until(`${name} perp balance`, async () => units(await withdrawable(NET, account.address)) >= units(need), 60_000);
  say(`PERP_OK ${name} moved ${a.amount} USDC from spot to perp`);
}

/** Five significant figures and at most `decimals` decimals, without trailing zeros. */
function price(x: number, decimals: number): string {
  return Number(Number(x.toPrecision(5)).toFixed(decimals)).toString();
}

function hyperEvm(account: PrivateKeyAccount) {
  const chain = defineChain({ id: 998, name: "HyperEVM testnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [HYPEREVM_RPC] } } });
  return {
    evm: createPublicClient({ chain, transport: http(HYPEREVM_RPC) }),
    evmWallet: createWalletClient({ account, chain, transport: http(HYPEREVM_RPC) }),
  };
}

/**
 * Brings each account's Elysium USDC up to its need: L's spot USDC goes to HyperEVM, then through
 * the rollup's token gateway to L and to U on Elysium (a retryable ticket each, paid in HYPE).
 */
async function fundUsdc(L: PrivateKeyAccount, U: PrivateKeyAccount, elysium: PublicClient, clock: Clock) {
  const held = (a: Address) => elysium.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
  const pending = existsSync(USDC_DEPOSIT) ? (JSON.parse(readFileSync(USDC_DEPOSIT, "utf8")) as { txs: Hex[]; names: string[]; at: number }) : null;
  const targets = [["L", L.address, TOKEN_FUNDS.L], ["U", U.address, TOKEN_FUNDS.U]] as const;
  const short = async () => {
    const out: { name: string; to: Address; amount: bigint }[] = [];
    // Topped up to half again the need, so a rerun does not bridge for every swap.
    for (const [name, to, need] of targets) {
      const have = await held(to);
      if (have < need) out.push({ name, to, amount: (need * 3n) / 2n - have });
    }
    return out;
  };
  /** Waits until the deposits sent to `names` have arrived. */
  const waitArrival = async (names: string[]) => {
    let last = 0;
    await until(
      "USDC on Elysium",
      async () => {
        const left = (await short()).filter((x) => names.includes(x.name));
        if (left.length && Date.now() - last > 60_000) {
          say(`  waiting for the USDC deposits: ${left.map((x) => x.name).join(", ")} still short`);
          last = Date.now();
        }
        return left.length === 0;
      },
      30 * 60_000,
      10_000,
    );
    if (existsSync(USDC_DEPOSIT)) unlinkSync(USDC_DEPOSIT);
  };
  if (pending && Date.now() - pending.at < 2 * 60 * 60_000) {
    say(`USDC_DEPOSIT_PENDING HyperEVM txs ${pending.txs.join(", ")}`);
    await waitArrival(pending.names);
  }
  const todo = await short();
  if (!todo.length) {
    if (existsSync(USDC_DEPOSIT)) unlinkSync(USDC_DEPOSIT);
    say(`ELYSIUM_USDC_OK L ${formatUnits(await held(L.address), 6)} U ${formatUnits(await held(U.address), 6)}`);
    return;
  }

  const { evm, evmWallet } = hyperEvm(L);
  if ((await evm.getChainId()) !== 998) fail("HyperEVM testnet RPC serves another chain");
  // The router must be Elysium testnet's and map Circle's USDC to the USDC the lock was deployed with.
  const read = <T>(functionName: string, args: unknown[] = [], address: Address = ROUTER) =>
    evm.readContract({ address, abi: GATEWAY_ABI, functionName, args } as never) as Promise<T>;
  if ((await read<Address>("inbox")).toLowerCase() !== INBOX.toLowerCase()) fail("token router is not Elysium testnet's");
  if ((await read<Address>("calculateL2TokenAddress", [EVM_USDC])).toLowerCase() !== USDC.toLowerCase()) fail("Circle's USDC does not map to Elysium's USDC");
  const gateway = await read<Address>("getGateway", [EVM_USDC]);
  const childGateway = await read<Address>("counterpartGateway", [], gateway);

  // --- Circle's USDC on HyperEVM, from L's spot USDC on HyperCore (6 decimals there, 8 here) ---
  const total = todo.reduce((n, x) => n + x.amount, 0n);
  const evmUsdc = () => evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [L.address] });
  const onEvm = await evmUsdc();
  if (onEvm < total) {
    const move = formatUnits(total - onEvm, 6);
    if (units(await spotUsdc(NET, L.address)) < units(move)) fail(`L lacks ${move} USDC on HyperCore spot to bridge`);
    const meta = (await info(NET, { type: "spotMeta" })) as { tokens: { name: string; tokenId: string; evmContract?: { address: string } | null }[] };
    const usdcToken = meta.tokens.find((t) => t.name === "USDC");
    if (!usdcToken) fail("spotMeta has no USDC");
    const send = spotSend(NET, USDC_SYSTEM, `USDC:${usdcToken.tokenId}`, move, clock.now());
    await submit(NET, send, send.time, await signSpotSend(L, send));
    await until("USDC on HyperEVM", async () => (await evmUsdc()) >= total, 300_000, 5_000);
    say(`EVM_USDC_OK ${move} USDC moved to HyperEVM testnet`);
  }

  // --- the gateway takes the USDC; the retryable ticket's gas on Elysium is paid in HYPE ---
  const allowance = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "allowance", args: [L.address, gateway] });
  if (allowance < total) {
    const tx = await evmWallet.writeContract({ address: EVM_USDC, abi: erc20Abi, functionName: "approve", args: [gateway, total] });
    if ((await evm.waitForTransactionReceipt({ hash: tx })).status !== "success") fail("USDC approve reverted on HyperEVM");
  }
  const parentFee = (await evm.getBlock()).baseFeePerGas ?? (await evm.getGasPrice());
  const childPrice = await elysium.getGasPrice();
  const txs: Hex[] = [];
  const names: string[] = [];
  for (const { name, to, amount } of todo) {
    const calldata = await read<Hex>("getOutboundCalldata", [EVM_USDC, L.address, to, amount, "0x"], gateway);
    const submission = (await evm.readContract({ address: INBOX, abi: ARB, functionName: "calculateRetryableSubmissionFee", args: [BigInt(size(calldata)), parentFee] })) * 4n;
    const estimate = await elysium.estimateGas({
      to: NODE_INTERFACE,
      data: encodeFunctionData({ abi: GATEWAY_ABI, functionName: "estimateRetryableTicket", args: [gateway, parseEther("0.01"), childGateway, 0n, L.address, L.address, calldata] }),
    });
    const maxGas = estimate * 2n;
    const gasPriceBid = childPrice * 3n;
    const value = submission + maxGas * gasPriceBid;
    const data = encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [submission, "0x"]);
    const { request } = await evm.simulateContract({ account: L, address: ROUTER, abi: GATEWAY_ABI, functionName: "outboundTransfer", args: [EVM_USDC, to, amount, maxGas, gasPriceBid, data], value });
    const tx = await evmWallet.writeContract(request);
    txs.push(tx);
    names.push(name);
    // Saved first, so a run after a slow deposit waits for it instead of bridging again.
    writeFileSync(USDC_DEPOSIT, JSON.stringify({ txs, names, at: Date.now() }) + "\n", { mode: 0o600 });
    if ((await evm.waitForTransactionReceipt({ hash: tx })).status !== "success") fail(`USDC deposit for ${name} reverted`);
    say(`BRIDGING ${formatUnits(amount, 6)} USDC to ${name} on Elysium testnet (HyperEVM tx ${tx}, ${formatEther(value)} HYPE for the ticket)`);
  }
  await waitArrival(names);
  say(`ELYSIUM_USDC_OK L ${formatUnits(await held(L.address), 6)} U ${formatUnits(await held(U.address), 6)}`);
}

async function main() {
  await fundHype();
  const clock = await Clock.of(NET);
  await fundUsdc(privateKeyToAccount(keyOf("l")), privateKeyToAccount(keyOf("u")), clients(keyOf("l")).publicClient, clock);
}

async function fundHype() {
  const clock = await Clock.of(NET);
  const L = privateKeyToAccount(keyOf("l"));
  const U = privateKeyToAccount(keyOf("u"));
  const M = privateKeyToAccount(keyOf("m"));
  const elysium = clients(keyOf("l"));
  const balance = (a: Address) => elysium.publicClient.getBalance({ address: a });

  // --- the stage 1 escrow goes back to L ---
  const mLeft = units(await withdrawable(NET, M.address));
  if (mLeft > 0n) {
    const signers = await multiSigSigners(NET, M.address);
    const want = [L.address, U.address].map((x) => x.toLowerCase()).sort();
    if (!signers || signers.threshold !== 2 || signers.users.join() !== want.join()) fail("stage 1 escrow M is not the 2-of-2 of L and U");
    const sweep = sendUsdc(NET, L.address, formatUnits(mLeft, 8), clock.now());
    const sigs = [await signInner(L, sweep, M.address, L.address), await signInner(U, sweep, M.address, L.address)];
    await submitTransfer({ network: NET, leader: L, escrow: M.address, users: [L.address, U.address], action: sweep, signatures: sigs });
    await until("the stage 1 sweep", async () => units(await withdrawable(NET, M.address)) === 0n, 120_000);
    say(`SWEEP_OK ${sweep.amount} USDC from stage 1 escrow ${M.address} to L`);
  }

  await ensureStandard(L, "L", clock);

  // --- USDC on perp for the escrows of the run; L tops U up when U's own spot is not enough ---
  const uShort = units(ESCROW_FUNDS.U) - units(await withdrawable(NET, U.address)) - units(await spotUsdc(NET, U.address));
  if (uShort > 0n) {
    await ensurePerp(L, "L", formatUnits(units(ESCROW_FUNDS.L) + uShort, 8), clock);
    const send = usdSend(NET, U.address, formatUnits(uShort, 8), clock.now());
    await submit(NET, send, send.time, await signUsdSend(L, send));
    const held = async () => units(await withdrawable(NET, U.address)) + units(await spotUsdc(NET, U.address));
    await until("U's top-up", async () => (await held()) >= units(ESCROW_FUNDS.U), 60_000);
    say(`TOPUP_OK L sent ${send.amount} USDC to U`);
  }
  await ensurePerp(L, "L", ESCROW_FUNDS.L, clock);
  await ensurePerp(U, "U", ESCROW_FUNDS.U, clock);

  const [haveL, haveU] = [await balance(L.address), await balance(U.address)];
  if (haveL >= GAS.L && haveU >= GAS.U) {
    if (existsSync(DEPOSIT)) unlinkSync(DEPOSIT); // an earlier deposit has landed
    return assertGas(elysium.publicClient, [["L", L.address], ["U", U.address]]);
  }

  // --- HyperEVM testnet: the bridge must be the Elysium testnet rollup's ---
  const { evm, evmWallet } = hyperEvm(L);
  if ((await evm.getChainId()) !== 998) fail("HyperEVM testnet RPC serves another chain");
  if ((await evm.readContract({ address: ROLLUP, abi: ARB, functionName: "chainId" })) !== 99801n) fail("rollup is not Elysium testnet's");
  const bridge = await evm.readContract({ address: INBOX, abi: ARB, functionName: "bridge" });
  if (bridge.toLowerCase() !== "0x36dabc3cee2e1084b7d04c8015ef68cac78f4f37") fail(`inbox bridge is ${bridge}`);

  const deliver = DELIVER > haveL + haveU ? DELIVER - haveL - haveU : 0n;
  const gasReserve = parseEther("0.002");
  let onEvm = await evm.getBalance({ address: L.address });
  // A deposit sent by an earlier run that has not reached Elysium yet.
  let pending = existsSync(DEPOSIT) ? (JSON.parse(readFileSync(DEPOSIT, "utf8")) as { tx: string; value: string; before: string; at: number }) : null;
  if (pending && Date.now() - pending.at > 2 * 60 * 60_000) {
    // Older than any deposit takes: it landed and its HYPE has been spent since.
    unlinkSync(DEPOSIT);
    pending = null;
  }
  if (pending) {
    // Only a mined, successful deposit is waited for; anything else is dropped and redone.
    const receipt = await evm.waitForTransactionReceipt({ hash: pending.tx as `0x${string}`, timeout: 120_000 }).catch(() => null);
    if (receipt?.status === "success") say(`DEPOSIT_PENDING ${formatEther(BigInt(pending.value))} HYPE from HyperEVM tx ${pending.tx}`);
    else {
      say(`DEPOSIT_DROPPED HyperEVM tx ${pending.tx} did not succeed; depositing again`);
      unlinkSync(DEPOSIT);
      pending = null;
    }
  }

  if (deliver > 0n && !pending && onEvm < deliver + gasReserve) {
    // --- buy HYPE on the HyperCore spot book, then move it to HyperEVM ---
    const meta = (await info(NET, { type: "spotMeta" })) as {
      tokens: { name: string; index: number; tokenId: string; szDecimals: number }[];
      universe: { name: string; index: number; tokens: number[] }[];
    };
    const hype = meta.tokens.filter((t) => t.name === "HYPE");
    const usdc = meta.tokens.find((t) => t.name === "USDC");
    if (hype.length !== 1 || !usdc) fail("spotMeta has no single HYPE token");
    const token = hype[0]!;
    const pair = meta.universe.find((u) => u.tokens[0] === token.index && u.tokens[1] === usdc.index);
    if (!pair) fail("no HYPE/USDC spot pair");
    const coin = `HYPE:${token.tokenId}`;
    const missing = Number(formatEther(deliver + gasReserve - onEvm)) - Number(await spotBalance(L.address, "HYPE"));
    if (missing > 0) {
      const book = (await info(NET, { type: "l2Book", coin: pair.name })) as { levels: { px: string; sz: string }[][] };
      const ask = Number(book.levels[1]?.[0]?.px);
      if (!(ask > 0)) fail(`no asks on ${pair.name}`);
      // At least the exchange's 10 USDC minimum, rounded up to the token's size step.
      const step = 10 ** token.szDecimals;
      const size = Math.ceil(Math.max(missing, 10.5 / ask) * 1.01 * step) / step;
      const limit = price(ask * 1.05, 8 - token.szDecimals);
      let sz = size.toFixed(token.szDecimals);
      if (sz.includes(".")) sz = sz.replace(/0+$/, "").replace(/\.$/, "");
      const cost = size * Number(limit);
      if (Number(await spotUsdc(NET, L.address)) < cost) fail(`L lacks ${cost.toFixed(2)} USDC on spot to buy ${sz} HYPE`);
      const before = units(await spotBalance(L.address, "HYPE"));
      const order = iocOrder(10_000 + pair.index, true, limit, sz);
      const nonce = clock.now();
      say(`BUYING ${sz} HYPE on ${pair.name} (best ask ${ask}, limit ${limit})`);
      await submit(NET, order, nonce, await signOrder(L, NET, order, nonce));
      await until("the HYPE purchase", async () => units(await spotBalance(L.address, "HYPE")) > before, 60_000);
    }
    const spot = await spotBalance(L.address, "HYPE");
    if (units(spot) > 0n) {
      const send = spotSend(NET, HYPE_SYSTEM, coin, spot, clock.now());
      await submit(NET, send, send.time, await signSpotSend(L, send));
      // HYPE arrives on HyperEVM as the native token (10 more decimals); any rise means it landed.
      const was = onEvm;
      await until("HYPE on HyperEVM", async () => (await evm.getBalance({ address: L.address })) > was, 300_000, 5_000);
      say(`EVM_OK ${spot} HYPE moved to HyperEVM testnet`);
    }
    onEvm = await evm.getBalance({ address: L.address });
  }

  if (deliver > 0n && !pending) {
    // --- bridge to Elysium: depositEth credits the same address on the child chain ---
    const cost = (await evm.estimateContractGas({ account: L, address: INBOX, abi: ARB, functionName: "depositEth", value: 1n })) * (await evm.getGasPrice()) * 3n;
    const keep = cost > gasReserve ? cost : gasReserve;
    const value = onEvm - keep;
    if (value < deliver) fail(`L holds ${formatEther(onEvm)} HYPE on HyperEVM testnet, needs ${formatEther(deliver + keep)}`);
    const before = await balance(L.address);
    const { request } = await evm.simulateContract({ account: L, address: INBOX, abi: ARB, functionName: "depositEth", value });
    const tx = await evmWallet.writeContract(request);
    // Saved first, so a run after a slow deposit waits for it instead of buying again.
    pending = { tx, value: value.toString(), before: before.toString(), at: Date.now() };
    writeFileSync(DEPOSIT, JSON.stringify(pending) + "\n", { mode: 0o600 });
    if ((await evm.waitForTransactionReceipt({ hash: tx })).status !== "success") {
      unlinkSync(DEPOSIT);
      fail("depositEth reverted");
    }
    say(`BRIDGING ${formatEther(value)} HYPE to Elysium testnet (HyperEVM tx ${tx})`);
  }
  if (pending) {
    const { value, before } = { value: BigInt(pending.value), before: BigInt(pending.before) };
    let last = 0;
    await until(
      "the deposit on Elysium",
      async () => {
        const now = await balance(L.address);
        if (Date.now() - last > 60_000) {
          say(`  waiting for the deposit: L has ${formatEther(now)} HYPE on Elysium`);
          last = Date.now();
        }
        return now >= before + value;
      },
      30 * 60_000,
      10_000,
    );
    unlinkSync(DEPOSIT);
    say("BRIDGE_OK the deposit arrived on Elysium");
  }

  // --- U's share, sent on Elysium ---
  const u = await balance(U.address);
  if (u < GAS.U) {
    const amount = GAS.U + parseEther("0.01") - u;
    const tx = await elysium.wallet.sendTransaction({ to: U.address, value: amount });
    if ((await elysium.publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") fail("transfer to U failed");
    say(`SHARE_OK sent ${formatEther(amount)} HYPE to U on Elysium`);
  }
  await assertGas(elysium.publicClient, [["L", L.address], ["U", U.address]]);
}

main().catch((e) => fail(`fund: ${String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split("\n")[0]}`));
