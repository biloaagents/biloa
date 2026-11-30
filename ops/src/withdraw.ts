// Withdraws everything the operator's mainnet accounts hold to one address the operator owns.
// USDC and HYPE on HyperCore go to that address on HyperCore. USDC and HYPE on Elysium are bridged
// to it on HyperEVM, which takes two runs: "start", then "finish" once the rollup has confirmed the
// withdrawals (about a day later). Keys come from BILOA_KEYS_DIR (default DIR). Each run prints its
// plan and moves nothing until the operator types "yes"; a rerun continues from the balances.
import { createInterface } from "node:readline/promises";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import {
  Clock,
  REGISTRY_ABI,
  info,
  isStandard,
  setStandardMode,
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
import {
  type Address,
  type Hex,
  type TransactionReceipt,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  getAddress,
  keccak256,
  parseAbi,
  parseEventLogs,
  parseTransaction,
  parseUnits,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  DIR,
  ELYSIUM_ROUTER,
  ELYSIUM_USDC,
  EVM_USDC,
  NET,
  OUTBOX,
  ROLES,
  ROLLUP,
  type Role,
  addressOf,
  elysium,
  fail,
  hyperEvm,
  keyOf,
  say,
} from "./common.js";

const STATE = `${DIR}/withdraw.json`;
const LOCK = `${DIR}/withdraw.lock`;
/** HyperCore sends go from the LP first: it holds the most, and its first send pays the new-account fee. */
const ORDER: Role[] = ["lp", "taker", "deployer"];
const HYPE_SYSTEM: Address = "0x2222222222222222222222222222222222222222";
const ARB_SYS: Address = "0x0000000000000000000000000000000000000064";
const NODE_INTERFACE: Address = "0x00000000000000000000000000000000000000C8";
/** HYPE left on HyperCore spot to pay the HyperCore to HyperEVM transfer (200k gas at HyperEVM's fee). */
const SPOT_KEEP = parseUnits("0.01", 8);
/** HyperCore charges the sender 1 USDC the first time an account receives anything. */
const NEW_ACCOUNT_FEE = parseUnits("1", 8);
const DUST = parseUnits("0.000001", 8);
/** Elysium HYPE below this stays: finishing its withdrawal would cost about as much. */
const ELY_HYPE_MIN = parseUnits("0.01", 18);
/** Gas set aside per withdrawal finished on HyperEVM: a margin over an outbox execution, not a measurement. */
const EXEC_GAS = 400_000n;

const ROUTER_ABI = parseAbi([
  "function getGateway(address token) view returns (address)",
  "function calculateL2TokenAddress(address l1Token) view returns (address)",
  "function outboundTransfer(address l1Token, address to, uint256 amount, bytes data) payable returns (bytes)",
]);
const L2_GATEWAY_ABI = parseAbi(["function counterpartGateway() view returns (address)"]);
const ROLLUP_ABI = parseAbi([
  "function latestConfirmed() view returns (bytes32)",
  "function outbox() view returns (address)",
  "function getAssertion(bytes32 assertionHash) view returns ((uint64 firstChildBlock, uint64 secondChildBlock, uint64 createdAtBlock, bool isFirstChild, uint8 status, bytes32 configHash))",
  "event AssertionCreated(bytes32 indexed assertionHash, bytes32 indexed parentAssertionHash, ((bytes32 prevPrevAssertionHash, bytes32 sequencerBatchAcc, (bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks, uint64 nextInboxPosition) configData) beforeStateData, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) beforeState, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) afterState) assertion, bytes32 afterInboxBatchAcc, uint256 inboxMaxCount, bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks)",
]);
const OUTBOX_ABI = parseAbi([
  "function bridge() view returns (address)",
  "function roots(bytes32) view returns (bytes32)",
  "function isSpent(uint256 index) view returns (bool)",
  "function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)",
]);
/** EIP-1967 implementation slot of the bridge's proxy. */
const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** PUSH4 nativeToken() (0xe1758bd8): in the dispatch of ERC20Bridge, not of the HYPE-native Bridge. */
const NATIVE_TOKEN_DISPATCH = "63e1758bd8";
const NODE_ABI = parseAbi(["function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)"]);
const ARB_SYS_ABI = parseAbi([
  "function withdrawEth(address destination) payable returns (uint256)",
  "event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)",
]);
const GATEWAY_ABI = parseAbi(["function finalizeInboundTransfer(address token, address from, address to, uint256 amount, bytes data)"]);

/** One withdrawal from Elysium: every signed version of it (one nonce) and how it ended. */
interface Exit {
  role: Role;
  kind: "usdc" | "hype";
  nonce: number;
  /** Base units (6 decimals for USDC, 18 for HYPE); for HYPE, set from the version that landed. */
  amount: string;
  raws: Hex[];
  tx?: Hex;
  status?: "sent" | "reverted" | "dropped";
}
interface State {
  to: Address;
  exits: Exit[];
  /** Roles whose Elysium withdrawals all went out in a "start" run. */
  done: Role[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const u8 = (v: string) => parseUnits(v, 8);
const show = (e: Exit) => `${e.kind === "usdc" ? formatUnits(BigInt(e.amount), 6) + " USDC" : formatEther(BigInt(e.amount)) + " HYPE"}`;
let step = "start";
let state: State;
let addr: Record<Role, Address>;
/** Elysium's USDC gateway and its HyperEVM counterpart, the only sender and receiver of USDC withdrawals. */
let gateway: Address;
let counterpart: Address;

async function until(what: string, check: () => Promise<boolean>, timeoutMs: number) {
  for (const end = Date.now() + timeoutMs; !(await check()); await sleep(3_000)) if (Date.now() > end) fail(`timed out waiting for ${what}`);
}

/** True only for a revert the contract itself gave, never for a network or rate-limit error. */
function reverted(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  if (err.walk((x) => x instanceof HttpRequestError || x instanceof TimeoutError || (x instanceof RpcRequestError && !!x.status))) return false;
  return !!err.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError);
}

/** Free (total minus hold) spot balances in HyperCore's 8 decimals. */
async function spots(user: Address): Promise<Map<string, bigint>> {
  const s = (await info(NET, { type: "spotClearinghouseState", user: user.toLowerCase() })) as { balances: { coin: string; total: string; hold: string }[] };
  return new Map(s.balances.map((b) => [b.coin, u8(b.total) - u8(b.hold)]));
}
const spot8 = async (user: Address, coin: string) => (await spots(user)).get(coin) ?? 0n;

/** Written, synced and renamed into place, so a crash leaves the old or the new file, never a torn one. */
function save() {
  const tmp = `${STATE}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  writeSync(fd, JSON.stringify(state, null, 1) + "\n");
  fsyncSync(fd);
  closeSync(fd);
  renameSync(tmp, STATE);
  const dir = openSync(dirname(STATE), "r");
  fsyncSync(dir);
  closeSync(dir);
}

/** One run at a time: a second run could overwrite the record of the first. */
function lock() {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(LOCK, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      process.on("exit", () => unlinkSync(LOCK));
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(LOCK, "utf8"));
      const alive = (() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })();
      if (alive || !pid) fail(`another withdraw run holds ${LOCK} (pid ${pid || "unknown"})`);
      unlinkSync(LOCK);
    }
  }
  fail(`could not take ${LOCK}`);
}

/** The operator's yes, typed after the plan was shown. */
async function confirm(what: string) {
  if (!process.stdin.isTTY) fail("run this from a terminal: it asks before moving funds");
  const rl = createInterface({ input: process.stdin });
  say(`CONFIRM type yes and press Enter to ${what}; anything else stops here`);
  const asked = Date.now();
  const answer = await new Promise<string>((done) => {
    rl.on("line", (line) => {
      if (Date.now() - asked > 500) done(line.trim());
    });
    rl.once("close", () => fail("no answer; nothing moved"));
  });
  rl.removeAllListeners("close");
  rl.removeAllListeners("line");
  rl.close();
  if (answer !== "yes") fail("stopped; nothing moved");
}

/**
 * The newest Elysium block the rollup has confirmed on HyperEVM, read from the confirmed assertion
 * (one HyperEVM block of logs), checked against the Elysium block and the outbox's stored root.
 */
async function confirmedTip() {
  const evm = hyperEvm().publicClient;
  const ely = elysium().publicClient;
  const id = await evm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "latestConfirmed" });
  const at = (await evm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "getAssertion", args: [id] })).createdAtBlock;
  const logs = await evm.getContractEvents({ address: ROLLUP, abi: ROLLUP_ABI, eventName: "AssertionCreated", args: { assertionHash: id }, fromBlock: at, toBlock: at });
  if (logs.length !== 1) fail(`found ${logs.length} AssertionCreated logs for the confirmed assertion ${id} in HyperEVM block ${at}`);
  const [blockHash, sendRoot] = logs[0]!.args.assertion!.afterState.globalState.bytes32Vals;
  const block = (await ely.request({ method: "eth_getBlockByHash", params: [blockHash, false] } as never)) as { number: Hex; sendCount?: Hex; sendRoot?: Hex } | null;
  if (!block?.sendCount || block.sendRoot?.toLowerCase() !== sendRoot.toLowerCase()) fail(`Elysium block ${blockHash} does not carry the confirmed send root`);
  const stored = await evm.readContract({ address: OUTBOX, abi: OUTBOX_ABI, functionName: "roots", args: [sendRoot] });
  if (stored.toLowerCase() !== blockHash.toLowerCase()) fail(`the outbox does not hold the confirmed send root ${sendRoot}`);
  return { sendCount: BigInt(block.sendCount), sendRoot, block: BigInt(block.number) };
}

/** The one message an Elysium withdrawal sent, checked to pay `e` to `to` on HyperEVM and nothing else. */
function messageOf(rc: TransactionReceipt, e: Exit) {
  // ArbSys also logs SendMerkleUpdate, so only its L2ToL1Tx logs are read.
  const sends = parseEventLogs({ abi: ARB_SYS_ABI, eventName: "L2ToL1Tx", logs: rc.logs.filter((l) => l.address.toLowerCase() === ARB_SYS) });
  if (sends.length !== 1) fail(`Elysium tx ${rc.transactionHash} holds ${sends.length} withdrawals, expected 1`);
  const m = sends[0]!.args;
  const to = state.to.toLowerCase();
  if (e.kind === "usdc") {
    const [token, , payee, paid] = decodeFunctionData({ abi: GATEWAY_ABI, data: m.data }).args;
    if (m.caller.toLowerCase() !== gateway.toLowerCase() || m.destination.toLowerCase() !== counterpart.toLowerCase())
      fail(`Elysium tx ${rc.transactionHash} sends from ${m.caller} to ${m.destination}, not from the USDC gateway to its counterpart`);
    if (m.callvalue !== 0n || token.toLowerCase() !== EVM_USDC.toLowerCase() || payee.toLowerCase() !== to || paid !== BigInt(e.amount))
      fail(`Elysium tx ${rc.transactionHash} pays ${formatUnits(paid, 6)} of ${token} to ${payee}, not ${show(e)} to ${state.to}`);
  } else if (m.caller.toLowerCase() !== addr[e.role].toLowerCase() || m.destination.toLowerCase() !== to || m.callvalue !== BigInt(e.amount) || m.data !== "0x") {
    fail(`Elysium tx ${rc.transactionHash} pays ${formatEther(m.callvalue)} HYPE to ${m.destination}, not ${show(e)} to ${state.to}`);
  }
  return m;
}

/** Signs a version of `e` at its nonce; a replacement pays at least a quarter more than `prev`. Null when the balance cannot cover it. */
async function sign(e: Exit, prev?: Hex): Promise<Hex | null> {
  const { publicClient: c, wallet } = elysium(keyOf(e.role));
  const account = wallet!.account;
  let { maxFeePerGas, maxPriorityFeePerGas } = await c.estimateFeesPerGas();
  if (prev) {
    const p = parseTransaction(prev);
    // viem parses a zero fee field as undefined.
    maxFeePerGas = [maxFeePerGas, ((p.maxFeePerGas ?? 0n) * 5n) / 4n + 1n].reduce((a, b) => (a > b ? a : b));
    maxPriorityFeePerGas = [maxPriorityFeePerGas, ((p.maxPriorityFeePerGas ?? 0n) * 5n) / 4n + 1n].reduce((a, b) => (a > b ? a : b));
  }
  const balance = await c.getBalance({ address: account.address });
  const call =
    e.kind === "usdc"
      ? { to: ELYSIUM_ROUTER, data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "outboundTransfer", args: [EVM_USDC, state.to, BigInt(e.amount), "0x"] }) }
      : { to: ARB_SYS, data: encodeFunctionData({ abi: ARB_SYS_ABI, functionName: "withdrawEth", args: [state.to] }) };
  // From the plain address: with a local account viem adds fees, and the node then caps the estimate at the balance.
  const gas = ((await c.estimateGas({ account: account.address, ...call, value: e.kind === "usdc" ? 0n : 1n })) * 12n) / 10n;
  const value = e.kind === "usdc" ? 0n : balance - gas * maxFeePerGas;
  if (e.kind === "usdc" ? balance < gas * maxFeePerGas : value < ELY_HYPE_MIN) return null;
  return wallet!.signTransaction({ account, chain: wallet!.chain, type: "eip1559", ...call, value, gas, nonce: e.nonce, maxFeePerGas, maxPriorityFeePerGas });
}

/** True when one of the signed versions of `e` is mined; records which and how it ended. */
async function found(e: Exit): Promise<boolean> {
  const c = elysium().publicClient;
  for (const raw of e.raws) {
    const rc = await c.getTransactionReceipt({ hash: keccak256(raw) }).catch((err) => {
      if (err instanceof TransactionReceiptNotFoundError) return null;
      throw err;
    });
    if (!rc) continue;
    e.tx = rc.transactionHash;
    e.status = rc.status === "success" ? "sent" : "reverted";
    if (e.kind === "hype") e.amount = parseTransaction(raw).value!.toString();
    save();
    if (e.status === "sent") {
      const m = messageOf(rc, e);
      say(`ELYSIUM_SENT ${e.role} ${show(e)} to ${state.to} on HyperEVM (Elysium tx ${e.tx}, outbox position ${m.position})`);
    } else {
      say(`REVERTED ${e.role} ${e.kind} withdrawal (Elysium tx ${e.tx}); nothing left Elysium, its balance is withdrawn on the next run`);
    }
    return true;
  }
  return false;
}

/**
 * Gets `e` mined: the signed version is sent again, and replaced at the same nonce with a higher fee
 * when it does not land. A nonce taken by a tx that is none of these ends `e` as dropped.
 */
async function settle(e: Exit) {
  const c = elysium().publicClient;
  for (let round = 0; round < 4; round++) {
    if (await found(e)) return;
    if ((await c.getTransactionCount({ address: addr[e.role], blockTag: "latest" })) > e.nonce) {
      // A node behind the one that counted the nonce may not have the receipt yet.
      for (let i = 0; i < 12; i++) {
        await sleep(5_000);
        if (await found(e)) return;
      }
      e.status = "dropped";
      save();
      say(`DROPPED ${e.role} ${e.kind} withdrawal: nonce ${e.nonce} was used by a tx that is none of its versions; every run checks it again`);
      return;
    }
    if (round > 0) {
      const raw = await sign(e, e.raws.at(-1));
      if (!raw) break;
      e.raws.push(raw);
      save();
    }
    const raw = e.raws.at(-1)!;
    await c.sendRawTransaction({ serializedTransaction: raw }).catch((err) => say(`RESEND_REFUSED ${String((err as { details?: string }).details ?? err).slice(0, 160)}`));
    await c.waitForTransactionReceipt({ hash: keccak256(raw), timeout: 90_000, checkReplacement: false }).catch((err) => {
      if (!(err instanceof WaitForTransactionReceiptTimeoutError)) throw err;
    });
  }
  if (await found(e)) return;
  fail(`the ${e.kind} withdrawal of ${e.role} (nonce ${e.nonce}) is not mined; run again later`);
}

/** Records and sends a new withdrawal. `skip`: nothing was signed; `ended`: it was sent but did not go out. */
async function exit(role: Role, kind: Exit["kind"], amount: bigint): Promise<{ skip?: string; ended?: string }> {
  const c = elysium().publicClient;
  const e: Exit = { role, kind, nonce: await c.getTransactionCount({ address: addr[role], blockTag: "latest" }), amount: amount.toString(), raws: [] };
  const raw = await sign(e);
  if (!raw) return { skip: kind === "usdc" ? "not enough Elysium HYPE for the gas" : "less HYPE than worth withdrawing after the gas" };
  e.raws.push(raw);
  state.exits.push(e);
  save();
  await settle(e);
  return e.status === "sent" ? {} : { ended: `the withdrawal at nonce ${e.nonce} ${e.status}` };
}

async function main() {
  const [mode, toArg] = process.argv.slice(2);
  if ((mode !== "start" && mode !== "finish") || !toArg) fail("usage: withdraw.js start|finish <address>");
  const to = getAddress(toArg);
  addr = Object.fromEntries(ROLES.map((r) => [r, addressOf(r)])) as Record<Role, Address>;
  if (Object.values(addr).some((a) => a === to)) fail("the destination is one of the accounts being emptied");
  lock();
  state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { to, exits: [], done: [] };
  if (!Array.isArray(state.exits) || !Array.isArray(state.done)) fail(`${STATE} is not in this tool's format`);
  if (state.to !== to) fail(`${STATE} withdraws to ${state.to}, not ${to}`);
  for (const e of state.exits.filter((x) => x.status === "dropped")) await found(e);
  say(`ACCOUNTS from ${DIR}: deployer ${addr.deployer}, lp ${addr.lp}, taker ${addr.taker}; destination ${to}`);

  const ely = elysium().publicClient;
  const evm = hyperEvm().publicClient;
  // HyperCore funds sent to a contract could never be moved again: the destination must be a plain wallet.
  if (((await evm.getCode({ address: to })) ?? "0x") !== "0x" || ((await ely.getCode({ address: to })) ?? "0x") !== "0x") fail(`${to} is a contract`);
  const outbox = await evm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "outbox" });
  if (outbox.toLowerCase() !== OUTBOX.toLowerCase()) fail(`the rollup's outbox is ${outbox}, not ${OUTBOX}`);
  const mapped = await ely.readContract({ address: ELYSIUM_ROUTER, abi: ROUTER_ABI, functionName: "calculateL2TokenAddress", args: [EVM_USDC] });
  if (mapped.toLowerCase() !== ELYSIUM_USDC.toLowerCase()) fail(`the Elysium router maps HyperEVM USDC to ${mapped}, not ${ELYSIUM_USDC}`);
  gateway = await ely.readContract({ address: ELYSIUM_ROUTER, abi: ROUTER_ABI, functionName: "getGateway", args: [EVM_USDC] });
  counterpart = await ely.readContract({ address: gateway, abi: L2_GATEWAY_ABI, functionName: "counterpartGateway" });
  const meta = (await info(NET, { type: "spotMeta" })) as { tokens: { name: string; tokenId: string }[] };
  const hypeId = meta.tokens.find((t) => t.name === "HYPE")?.tokenId;
  if (!hypeId) fail("spotMeta has no HYPE");

  // --- where everything stands ---
  step = "balances";
  for (const r of ROLES) {
    const a = addr[r];
    const sp = await spots(a);
    const others = [...sp].filter(([coin, v]) => coin !== "USDC" && coin !== "HYPE" && v > 0n).map(([coin, v]) => `${formatUnits(v, 8)} ${coin}`);
    const elyUsdc = await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
    const evmUsdc = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
    say(`HOLDS ${r}: HyperCore perp withdrawable ${await withdrawable(NET, a)} USDC, spot ${await spotUsdc(NET, a)} USDC (a unified account may show the same USDC in both), ` +
      `${formatUnits(sp.get("HYPE") ?? 0n, 8)} HYPE${others.length ? `, also ${others.join(", ")} (not moved)` : ""}; ` +
      `Elysium ${formatUnits(elyUsdc, 6)} USDC, ${formatEther(await ely.getBalance({ address: a }))} HYPE; ` +
      `HyperEVM ${formatUnits(evmUsdc, 6)} USDC, ${formatEther(await evm.getBalance({ address: a }))} HYPE`);
  }
  const toEvm = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [to] });
  say(`DESTINATION ${to}: HyperCore ${await withdrawable(NET, to)} USDC on perp, HyperEVM ${formatUnits(toEvm, 6)} USDC`);

  // Read-only proof, before anything is burned, that confirmed withdrawals can be found and finished.
  step = "rollup";
  const tip = await confirmedTip();
  say(`ROLLUP_OK confirmed up to Elysium block ${tip.block} (send count ${tip.sendCount}); its send root is in the outbox ${OUTBOX}`);

  if (mode === "start") await start(hypeId);
  else await finish(hypeId, tip);
}

async function start(hypeId: string) {
  const to = state.to;
  const ely = elysium().publicClient;
  const evm = hyperEvm().publicClient;
  const deployment = existsSync(`${DIR}/deployment.json`) ? (JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { registry: Address }) : null;
  const listed = deployment ? await ely.readContract({ address: deployment.registry, abi: REGISTRY_ABI, functionName: "endpointOf", args: [addr.lp] }) : "";

  // --- what the bridge can pay out on HyperEVM ---
  step = "bridge";
  const escrow = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [counterpart] });
  const bridge = await evm.readContract({ address: OUTBOX, abi: OUTBOX_ABI, functionName: "bridge" });
  // Only a bridge whose native coin is HYPE itself pays Elysium HYPE out as HYPE; an ERC20 bridge
  // (a token as native coin) has nativeToken() in its code. Read from the code behind the proxy.
  const slot = await evm.getStorageAt({ address: bridge, slot: IMPL_SLOT });
  const impl = slot && BigInt(slot) !== 0n ? getAddress(`0x${slot.slice(-40)}`) : bridge;
  const code = (await evm.getCode({ address: impl })) ?? "0x";
  if (code === "0x") fail(`the bridge ${bridge} has no code at ${impl}`);
  const tokenBridge = code.toLowerCase().includes(NATIVE_TOKEN_DISPATCH);
  const bridgeHype = await evm.getBalance({ address: bridge });

  // --- the plan ---
  step = "plan";
  if (listed) say(`PLAN the LP leaves the registry ${deployment!.registry} (listed at ${listed})`);
  let usdcTotal = 0n;
  let hypeTotal = 0n;
  let exits = state.exits.filter((e) => !e.status).length;
  for (const e of state.exits.filter((x) => x.status === "sent")) {
    const m = messageOf(await ely.getTransactionReceipt({ hash: e.tx! }), e);
    if (await evm.readContract({ address: OUTBOX, abi: OUTBOX_ABI, functionName: "isSpent", args: [m.position] })) continue;
    exits++;
    if (e.kind === "usdc") usdcTotal += BigInt(e.amount);
    else hypeTotal += BigInt(e.amount);
  }
  for (const r of ORDER) {
    const a = addr[r];
    for (const e of state.exits.filter((x) => x.role === r && !x.status)) say(`PLAN ${r}: the earlier ${e.kind} withdrawal at nonce ${e.nonce} is settled first`);
    const elyUsdc = await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
    if (elyUsdc > 0n) {
      usdcTotal += elyUsdc;
      exits++;
      say(`PLAN ${r} bridges ${formatUnits(elyUsdc, 6)} USDC from Elysium to ${to} on HyperEVM`);
    }
    const elyHype = await ely.getBalance({ address: a });
    if (!tokenBridge && elyHype > ELY_HYPE_MIN * 2n) {
      hypeTotal += elyHype;
      exits++;
      say(`PLAN ${r} bridges its Elysium HYPE (now ${formatEther(elyHype)}) less the gas to ${to} on HyperEVM`);
    }
    if (u8(await withdrawable(NET, a)) + u8(await spotUsdc(NET, a)) > DUST)
      say(`PLAN ${r} sends all its HyperCore USDC to ${to} on HyperCore (the first send to a new account pays 1 USDC of it to HyperCore)`);
    const hype = await spot8(a, "HYPE");
    if (r === "lp" && hype > SPOT_KEEP) say(`PLAN lp moves ${formatUnits(hype - SPOT_KEEP, 8)} HYPE to its own HyperEVM account, to pay the gas of "finish"`);
    else if (r !== "lp" && hype > 0n) say(`PLAN ${r} sends ${formatUnits(hype, 8)} HYPE to ${to} on HyperCore`);
    const evmUsdc = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
    if (evmUsdc > 0n) say(`PLAN ${r} sends ${formatUnits(evmUsdc, 6)} USDC to ${to} on HyperEVM, if it holds HYPE there for the gas`);
    if (r !== "lp") say(`PLAN ${r} sends its HyperEVM HYPE less the gas to ${to} on HyperEVM, if any`);
  }
  if (tokenBridge) say(`PLAN Elysium HYPE stays: the bridge ${bridge} pays out a token as its native coin, not HYPE`);
  if (usdcTotal > escrow) fail(`the HyperEVM gateway ${counterpart} holds ${formatUnits(escrow, 6)} USDC, less than the ${formatUnits(usdcTotal, 6)} to withdraw`);
  if (hypeTotal > bridgeHype) fail(`the bridge ${bridge} holds ${formatEther(bridgeHype)} HYPE, less than the ${formatEther(hypeTotal)} to withdraw`);
  // "finish" is paid by the LP on HyperEVM: what it holds there plus what it moves over must cover it.
  const { maxFeePerGas: evmFee } = await evm.estimateFeesPerGas();
  const lpSpot = await spot8(addr.lp, "HYPE");
  const lpGas = (await evm.getBalance({ address: addr.lp })) + (lpSpot > SPOT_KEEP ? (lpSpot - SPOT_KEEP) * 10n ** 10n : 0n);
  const need = BigInt(exits) * EXEC_GAS * evmFee * 2n;
  if (exits && lpGas < need) fail(`the LP will hold ${formatEther(lpGas)} HYPE on HyperEVM, less than the ${formatEther(need)} set aside to finish ${exits} withdrawal(s); send HYPE to ${addr.lp} on HyperEVM first`);
  say(`PLAN finishing ${exits} withdrawal(s) on HyperEVM needs about ${formatEther(need / 2n)} HYPE of gas; the LP will hold ${formatEther(lpGas)}`);
  await confirm("start the withdrawals");

  // --- the registry: the LP stops being offered to takers ---
  if (listed) {
    step = "registry";
    const { publicClient, wallet } = elysium(keyOf("lp"));
    const hash = await wallet!.writeContract({ address: deployment!.registry, abi: REGISTRY_ABI, functionName: "unregister", args: [] });
    if ((await publicClient.waitForTransactionReceipt({ hash })).status !== "success") fail(`unregister reverted (Elysium tx ${hash})`);
    say(`UNREGISTERED the LP (Elysium tx ${hash})`);
  }

  // --- Elysium first, since its withdrawals wait about a day before they can finish ---
  const skipped: string[] = [];
  for (const r of ORDER) {
    step = `Elysium ${r}`;
    // Out of done until this pass ends well, so a crash in it keeps the LP's gas for finish.
    state.done = state.done.filter((x) => x !== r);
    save();
    for (const e of state.exits.filter((x) => x.role === r && !x.status)) await settle(e);
    const { publicClient: c, wallet } = elysium(keyOf(r));
    let why: string | undefined;
    const amount = await c.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [addr[r]] });
    if (amount > 0n) {
      const allowed = await c.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "allowance", args: [addr[r], gateway] });
      if (allowed < amount) {
        const { request } = await c.simulateContract({ account: wallet!.account, address: ELYSIUM_USDC, abi: erc20Abi, functionName: "approve", args: [gateway, amount] });
        const gas = await c.estimateContractGas({ ...request, account: addr[r] });
        if ((await c.getBalance({ address: addr[r] })) < gas * (await c.estimateFeesPerGas()).maxFeePerGas) why = "not enough Elysium HYPE for the gas of the approval";
        else {
          const hash = await wallet!.writeContract(request);
          if ((await c.waitForTransactionReceipt({ hash })).status !== "success") fail(`approve reverted (Elysium tx ${hash})`);
        }
      }
      // Simulated first: a withdrawal the gateway would refuse is never signed.
      if (!why) {
        const refused = await c
          .simulateContract({ account: wallet!.account, address: ELYSIUM_ROUTER, abi: ROUTER_ABI, functionName: "outboundTransfer", args: [EVM_USDC, state.to, amount, "0x"] })
          .then(() => null)
          .catch((err) => {
            if (!reverted(err)) throw err;
            return `the gateway refuses it: ${(err as BaseError).shortMessage}`;
          });
        const out = refused ? { skip: refused } : await exit(r, "usdc", amount);
        why = out.skip ?? out.ended;
      }
      if (why) skipped.push(`${r} ${formatUnits(amount, 6)} USDC on Elysium: ${why}`);
    }
    if (!why && !tokenBridge && (await c.getBalance({ address: addr[r] })) > ELY_HYPE_MIN * 2n) {
      const out = await exit(r, "hype", 0n);
      if (out.skip) say(`KEPT ${r}'s Elysium HYPE: ${out.skip}`);
      if (out.ended) skipped.push(`${r}'s Elysium HYPE: ${(why = out.ended)}`);
    }
    if (!why) {
      state.done.push(r);
      save();
    }
  }

  // --- HyperCore: USDC and HYPE ---
  const clock = await Clock.of(NET);
  for (const r of ORDER) {
    step = `HyperCore ${r}`;
    const a = addr[r];
    const account = privateKeyToAccount(keyOf(r));
    if (u8(await withdrawable(NET, a)) + u8(await spotUsdc(NET, a)) > DUST) {
      if (!(await isStandard(NET, a))) {
        const m = setStandardMode(NET, a, clock.now());
        await submit(NET, m, m.nonce, await signSetAbstraction(account, m));
        await until(`${r} in standard mode`, () => isStandard(NET, a), 60_000);
      }
      // Spot USDC joins perp in whole micro-USDC, the unit transfers accept.
      const spot = (u8(await spotUsdc(NET, a)) / 100n) * 100n;
      if (spot > 0n) {
        const perp0 = u8(await withdrawable(NET, a));
        const m = usdClassTransfer(NET, formatUnits(spot, 8), true, clock.now());
        await submit(NET, m, m.nonce, await signUsdClassTransfer(account, m));
        await until(`${r}'s USDC on perp`, async () => u8(await withdrawable(NET, a)) >= perp0 + spot, 60_000);
      }
      // Under either fee rule (taken from the amount or on top), the second pass sends what the first held back.
      for (let i = 0; i < 3; i++) {
        const perp = (u8(await withdrawable(NET, a)) / 100n) * 100n;
        if (perp <= DUST) break;
        const fresh = u8(await withdrawable(NET, to)) + u8(await spotUsdc(NET, to)) === 0n;
        const amount = fresh ? perp - NEW_ACCOUNT_FEE : perp;
        if (amount <= 0n) break;
        const m = usdSend(NET, to, formatUnits(amount, 8), clock.now());
        await submit(NET, m, m.time, await signUsdSend(account, m));
        await until(`${r}'s USDC to leave`, async () => u8(await withdrawable(NET, a)) < perp, 60_000);
        say(`CORE_SENT ${r} ${formatUnits(amount, 8)} USDC to ${to} on HyperCore`);
      }
    }
    const hype = await spot8(a, "HYPE");
    if (r === "lp" && hype > SPOT_KEEP) {
      const was = await evm.getBalance({ address: a });
      const m = spotSend(NET, HYPE_SYSTEM, `HYPE:${hypeId}`, formatUnits(hype - SPOT_KEEP, 8), clock.now());
      await submit(NET, m, m.time, await signSpotSend(account, m));
      await until("the LP's HYPE on HyperEVM", async () => (await evm.getBalance({ address: a })) > was, 300_000);
      say(`EVM_HYPE_OK lp holds ${formatEther(await evm.getBalance({ address: a }))} HYPE on HyperEVM`);
    } else if (r !== "lp" && hype > 0n) {
      const m = spotSend(NET, to, `HYPE:${hypeId}`, formatUnits(hype, 8), clock.now());
      await submit(NET, m, m.time, await signSpotSend(account, m));
      say(`CORE_SENT ${r} ${formatUnits(hype, 8)} HYPE to ${to} on HyperCore`);
    }
  }

  // --- HyperEVM: USDC from whoever can pay the gas, then the HYPE of all but the LP ---
  for (const r of ORDER) {
    step = `HyperEVM ${r}`;
    const { publicClient, wallet } = hyperEvm(keyOf(r));
    const amount = await publicClient.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [addr[r]] });
    const gas = amount > 0n ? await publicClient.estimateContractGas({ account: addr[r], address: EVM_USDC, abi: erc20Abi, functionName: "transfer", args: [to, amount] }) : 0n;
    if (amount > 0n && (await publicClient.getBalance({ address: addr[r] })) < gas * (await publicClient.estimateFeesPerGas()).maxFeePerGas) {
      skipped.push(`${r} ${formatUnits(amount, 6)} USDC on HyperEVM: not enough HYPE there for the gas`);
    } else if (amount > 0n) {
      const hash = await wallet!.writeContract({ address: EVM_USDC, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
      if ((await publicClient.waitForTransactionReceipt({ hash })).status !== "success") fail(`USDC transfer of ${r} failed (HyperEVM tx ${hash})`);
      say(`EVM_SENT ${r} ${formatUnits(amount, 6)} USDC to ${to} on HyperEVM (HyperEVM tx ${hash})`);
    }
    if (r !== "lp") await sweepEvmHype(r);
  }
  for (const s of skipped) say(`SKIPPED ${s}`);
  say(`STARTED ${state.exits.filter((e) => e.status === "sent").length} Elysium withdrawal(s); run "finish" with the same address once the rollup confirmed them (about a day)`);
  say("BILOA_WITHDRAW_STARTED");
}

/** Sends a role's HyperEVM HYPE, less the gas of that transfer, to the destination. */
async function sweepEvmHype(r: Role) {
  const { publicClient: evm, wallet } = hyperEvm(keyOf(r));
  const left = await evm.getBalance({ address: addr[r] });
  // The node reserves gas * maxFeePerGas from the balance, so that is all that stays behind.
  const { maxFeePerGas, maxPriorityFeePerGas } = await evm.estimateFeesPerGas();
  const value = left - 21_000n * maxFeePerGas;
  if (value <= 0n) return;
  const hash = await wallet!.sendTransaction({ to: state.to, value, gas: 21_000n, maxFeePerGas, maxPriorityFeePerGas });
  if ((await evm.waitForTransactionReceipt({ hash })).status !== "success") fail(`HYPE transfer of ${r} failed (HyperEVM tx ${hash})`);
  say(`EVM_SENT ${r} ${formatEther(value)} HYPE to ${state.to} on HyperEVM (HyperEVM tx ${hash})`);
}

async function finish(hypeId: string, tip: Awaited<ReturnType<typeof confirmedTip>>) {
  const to = state.to;
  const ely = elysium().publicClient;
  const { publicClient: evm, wallet } = hyperEvm(keyOf("lp"));

  // --- each withdrawal: settled if a crash left it open, checked to pay the destination, then its status ---
  step = "withdrawals";
  for (const e of state.exits.filter((x) => !x.status)) await settle(e);
  const ready = [];
  let waiting = 0;
  for (const e of state.exits) {
    if (e.status !== "sent") {
      say(`IGNORED ${e.role} ${e.kind} withdrawal at nonce ${e.nonce}: ${e.status}, nothing left Elysium`);
      continue;
    }
    const m = messageOf(await ely.getTransactionReceipt({ hash: e.tx! }), e);
    if (await evm.readContract({ address: OUTBOX, abi: OUTBOX_ABI, functionName: "isSpent", args: [m.position] })) {
      say(`DONE ${e.role} ${show(e)} (Elysium tx ${e.tx})`);
    } else if (m.position < tip.sendCount) {
      ready.push({ e, m });
      say(`READY ${e.role} ${show(e)} (Elysium tx ${e.tx})`);
    } else {
      waiting++;
      say(`NOT_YET ${e.role} ${show(e)} (Elysium tx ${e.tx}, Elysium block ${m.arbBlockNum}): the rollup has confirmed Elysium up to block ${tip.block}`);
    }
  }
  // The LP keeps its gas until no Elysium withdrawal can still need it.
  const blocked: string[] = [];
  for (const r of ROLES) {
    if (!state.done.includes(r)) blocked.push(`${r}'s Elysium withdrawals did not all go out; run start again`);
    else if ((await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [addr[r]] })) > 0n)
      blocked.push(`${r} holds USDC on Elysium again; run start again`);
  }
  if (waiting) blocked.push(`${waiting} withdrawal(s) are not confirmed yet`);
  for (const e of state.exits.filter((x) => x.status === "dropped")) blocked.push(`the ${e.role} ${e.kind} withdrawal at nonce ${e.nonce} has no receipt; check its txs in ${STATE} by hand`);
  const evmHype = await evm.getBalance({ address: addr.lp });
  if (ready.length) {
    const { maxFeePerGas } = await evm.estimateFeesPerGas();
    if (evmHype < BigInt(ready.length) * EXEC_GAS * maxFeePerGas) fail(`the LP holds ${formatEther(evmHype)} HYPE on HyperEVM, too little to finish ${ready.length} withdrawal(s); send HYPE to ${addr.lp} on HyperEVM`);
    say(`PLAN the LP finishes ${ready.length} withdrawal(s) on HyperEVM, paying the gas from its ${formatEther(evmHype)} HYPE there`);
  }
  if (!blocked.length) say(`PLAN then the LP sends its HYPE on HyperEVM, less the gas of that transfer, and the HYPE left on its HyperCore spot to ${to}`);
  else say(`PLAN the LP keeps its HYPE for now: ${blocked.join("; ")}`);
  if (!ready.length && blocked.length) {
    say("BILOA_WITHDRAW_WAIT nothing to finish yet; run finish again later");
    return;
  }
  await confirm("finish the withdrawals");

  for (const { e, m } of ready) {
    step = `execute ${e.role} ${e.kind}`;
    const [, root, proof] = await ely.readContract({ address: NODE_INTERFACE, abi: NODE_ABI, functionName: "constructOutboxProof", args: [tip.sendCount, m.position] });
    if (root.toLowerCase() !== tip.sendRoot.toLowerCase()) fail(`the proof for ${e.tx} leads to ${root}, not the confirmed send root`);
    const args = [proof, m.position, m.caller, m.destination, m.arbBlockNum, m.ethBlockNum, m.timestamp, m.callvalue, m.data] as const;
    const { request } = await evm.simulateContract({ account: wallet!.account, address: OUTBOX, abi: OUTBOX_ABI, functionName: "executeTransaction", args });
    const hash = await wallet!.writeContract(request);
    if ((await evm.waitForTransactionReceipt({ hash })).status !== "success") fail(`finishing ${e.role} ${e.kind} failed (HyperEVM tx ${hash})`);
    if (!(await evm.readContract({ address: OUTBOX, abi: OUTBOX_ABI, functionName: "isSpent", args: [m.position] }))) fail(`withdrawal ${e.tx} is not marked spent after HyperEVM tx ${hash}`);
    say(`EXECUTED ${e.role} ${show(e)} to ${to} on HyperEVM (HyperEVM tx ${hash})`);
  }
  if (blocked.length) {
    say(`BILOA_WITHDRAW_WAIT ${blocked.join("; ")}`);
    return;
  }

  // --- what the LP kept for gas goes to the destination too ---
  step = "HYPE sweep";
  await sweepEvmHype("lp");
  const spotLeft = await spot8(addr.lp, "HYPE");
  if (spotLeft > 0n) {
    const clock = await Clock.of(NET);
    const m = spotSend(NET, to, `HYPE:${hypeId}`, formatUnits(spotLeft, 8), clock.now());
    await submit(NET, m, m.time, await signSpotSend(privateKeyToAccount(keyOf("lp")), m));
    say(`CORE_SENT lp ${formatUnits(spotLeft, 8)} HYPE to ${to} on HyperCore`);
  }
  const got = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [to] });
  say(`DESTINATION ${to} holds ${formatUnits(got, 6)} USDC and ${formatEther(await evm.getBalance({ address: to }))} HYPE on HyperEVM`);
  say("BILOA_WITHDRAW_DONE");
}

main().catch((e) => {
  const err = e as { shortMessage?: string; message?: string; details?: string };
  const text = [err.shortMessage ?? err.message ?? String(e), err.details].filter(Boolean).join(" | ");
  fail(`withdraw (${step}): ${text.replace(/\s+/g, " ").slice(0, 400)}`);
});
