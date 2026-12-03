// Keeps a running LP's stock on both sides. Quotes are skewed by the engine; this moves funds when
// that is not enough: USDC from HyperCore to Elysium (minutes) when Elysium cannot take the LP's
// largest swap, HYPE to Elysium when its gas runs low, and, only if the operator allowed it, USDC
// back from Elysium through its bridge (about a day) when HyperCore stays short. Every move is
// between the LP's own accounts and sets its amount aside before it is sent, so swaps keep theirs.
// Each send is recorded first and a restart looks at the record instead of sending again.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { type Clock, USDC_TOKEN, inOrder, info, iocOrder, signOrder, signSpotSend, signUsdClassTransfer, spotSend, spotUsdc, submit, usdClassTransfer } from "@biloa/sdk";
import {
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatEther,
  formatUnits,
  keccak256,
  parseAbi,
  parseEventLogs,
  parseTransaction,
  parseUnits,
  zeroAddress,
} from "viem";
import type { LpEngine } from "./engine.js";
import { GAS_FLOOR, LP_GAS } from "./fund.js";
import {
  CORE_TO_EVM_GAS,
  EVM_GAS,
  INBOX_ABI,
  MAX_HYPE_USDC,
  NODE_INTERFACE,
  ROUTER_ABI,
  SPOT_KEEP,
  hyperEvm,
  hypeMarket,
  hypeOrder,
  sleep,
  spotFree,
  ticket,
  u8,
  usdcGateways,
  weiTo8,
} from "./hyper.js";
import { CORE_DEPOSIT_WALLET, ELYSIUM_ROUTER, EVM_ROUTER, EVM_USDC, HYPE_SYSTEM, INBOX, NETWORK, OUTBOX, ROLLUP, USDC, USDC_SYSTEM } from "./mainnet.js";

/** Chosen by the operator: the share of the LP's USDC kept on Elysium, and whether USDC may come back through the day-long bridge. */
export interface RebalanceSettings {
  share: number;
  withdraw: boolean;
}

/** Next to the LP's state file. */
export const rebalanceFile = (stateFile: string) => `${dirname(stateFile)}/rebalance.json`;

/**
 * A HyperCore to HyperEVM send being waited for: when, the HyperEVM balance before it, what it
 * sent (6 decimals for USDC, wei for HYPE), and the spot balance it left from (8 decimals).
 */
interface Sent {
  at: number;
  before: string;
  amount: string;
  spot: string;
}
/** A signed HyperEVM transaction and the replacements signed for its nonce, newest last. */
interface EvmTx {
  raws: Hex[];
  /** When the newest was signed. */
  at: number;
  mined?: boolean;
  /** When its nonce was first seen taken while no version had a receipt. */
  usedAt?: number;
}
interface TopUp {
  /** USDC to Elysium, 6 decimals. */
  amount: string;
  at: number;
  status: "moving" | "bridging" | "unseen";
  /** Its USDC has left HyperCore perp: from then on it counts as on its way, not as HyperCore's. */
  left?: boolean;
  sent?: Sent;
  tx?: EvmTx;
  /** Elysium block the deposit is looked for from, and where the look has reached. */
  from0?: string;
  from?: string;
  sentAt?: number;
  /** When an unseen deposit was last looked for again from its first block. */
  rescanned?: number;
}
interface HypeTrip {
  value: string;
  at: number;
  tx: EvmTx;
}
interface Exit {
  /** USDC to HyperCore, 6 decimals. */
  amount: string;
  at: number;
  status: "sending" | "waiting" | "executed";
  /** The Elysium withdrawal (the newest signing; earlier ones at the same nonce in `prior`), and when it was signed. */
  raw?: Hex;
  prior?: Hex[];
  signedAt?: number;
  /** When its nonce was first seen taken while no signing had a receipt. */
  usedAt?: number;
  tx?: Hex;
  /** When the rollup was last asked whether it confirmed the withdrawal. */
  checked?: number;
  exec?: EvmTx;
  deposit?: EvmTx;
}
interface Done {
  kind: "topup" | "hype" | "exit";
  amount: string;
  at: number;
  note?: string;
}
interface State {
  topUp?: TopUp;
  hype?: HypeTrip;
  exit?: Exit;
  /** HYPE sent from HyperCore to the LP's HyperEVM account for gas, being waited for. */
  gas?: Sent;
  /** A HyperEVM approval (to a gateway or CoreDepositWallet) being waited for. */
  approve?: EvmTx;
  /** Since when HyperCore cannot take the LP's largest swap, at the share then kept. */
  coreShortSince?: number;
  share?: number;
  done: Done[];
  /** The last look: stock (6 decimals, HYPE in wei) and the spreads quotes take. */
  seen?: { at: number; core: string; usdc: string; hype: string; toCore: string; toElysium: string };
}

const TICK_MS = 60_000;
/** Moves of one kind are this far apart, and at most MOVES_PER_DAY a day. */
const COOLDOWN_MS = 30 * 60_000;
const MOVES_PER_DAY = 4;
/** HyperCore stays short this long, with quotes skewed, before USDC is brought back from Elysium. */
const CORE_SHORT_MS = 60 * 60_000;
/** A deposit to Elysium lands within minutes; one not seen in an hour is reported and looked for again. */
const LAND_MS = 60 * 60_000;
const RESCAN_MS = 6 * 60 * 60_000;
/** A deposit's ticket can be redeemed for a week; after that it is not looked for. */
const TICKET_MS = 7 * 24 * 60 * 60_000;
const EXIT_CHECK_MS = 10 * 60_000;
/** A send to HyperEVM not seen after this is looked at on HyperCore: still on spot means it never went. */
const SEND_CHECK_MS = 10 * 60_000;
/** A HyperEVM transaction not mined after this is replaced at its nonce with a higher fee; given up as lost later. */
const REPRICE_MS = 10 * 60_000;
const LOST_MS = 30 * 60_000;
/** Blocks behind Elysium's head the deposit is looked for up to, for RPC nodes a little behind. */
const HEAD_LAG = 20n;
/** USDC kept on HyperCore for HYPE bought for gas (HyperCore's smallest order is 10 USDC). */
const GAS_USDC = parseUnits("11", 6);
/** HyperCore actions one move may send: spot transfer, order, two sends, and margin. */
const OWN_NONCES = 6;
/** HyperEVM gas of an outbox execution, a margin over one (as in the operator's withdrawal tool). */
const EXEC_GAS = 400_000n;
const DAY_MS = 24 * 60 * 60_000;

const ARB_SYS: Address = "0x0000000000000000000000000000000000000064";
const ELY_ROUTER_ABI = parseAbi([
  "function getGateway(address token) view returns (address)",
  "function calculateL2TokenAddress(address l1Token) view returns (address)",
  "function outboundTransfer(address l1Token, address to, uint256 amount, bytes data) payable returns (bytes)",
]);
const L2_GATEWAY_ABI = parseAbi(["function counterpartGateway() view returns (address)"]);
const ARB_SYS_ABI = parseAbi([
  "event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)",
]);
const GATEWAY_ABI = parseAbi(["function finalizeInboundTransfer(address token, address from, address to, uint256 amount, bytes data)"]);
const ROLLUP_ABI = parseAbi([
  "function latestConfirmed() view returns (bytes32)",
  "function outbox() view returns (address)",
  "function getAssertion(bytes32 assertionHash) view returns ((uint64 firstChildBlock, uint64 secondChildBlock, uint64 createdAtBlock, bool isFirstChild, uint8 status, bytes32 configHash))",
  "event AssertionCreated(bytes32 indexed assertionHash, bytes32 indexed parentAssertionHash, ((bytes32 prevPrevAssertionHash, bytes32 sequencerBatchAcc, (bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks, uint64 nextInboxPosition) configData) beforeStateData, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) beforeState, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) afterState) assertion, bytes32 afterInboxBatchAcc, uint256 inboxMaxCount, bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks)",
]);
const OUTBOX_ABI = parseAbi([
  "function roots(bytes32) view returns (bytes32)",
  "function isSpent(uint256 index) view returns (bool)",
  "function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)",
]);
const NODE_ABI = parseAbi(["function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)"]);
const DEPOSIT_WALLET_ABI = parseAbi(["function deposit(uint256 amount, uint32 destinationDex)"]);
/** CoreDepositWallet's destination for the perp balance, which the LP's escrows are funded from. */
const PERP_DEX = 0;

const usd = (v: bigint) => formatUnits(v, 6);
const whole = (v: bigint) => (v / 10n ** 6n) * 10n ** 6n;
const pos = (v: bigint) => (v > 0n ? v : 0n);
/** HyperCore turned the action down (an answer, not a lost request): nothing was carried out. */
const refused = (e: unknown) => /HyperCore refused/.test(String(e));

/**
 * What a rebalancer should start now, or null. Pure, so the rules can be tested. In 6 decimals:
 * the stock each side holds (swaps nobody paid into do not count), what is free to move, and what
 * is on its way. Elysium is topped up when it cannot take the largest swap, back to its share of
 * the total; HyperCore gets USDC back (when allowed) once it has been short for CORE_SHORT_MS. A
 * move is at least the LP's smallest swap and a tenth of its stock, so fees are not spent on small
 * ones, and never more than is free.
 */
export function nextMove(
  o: { core: bigint; usdc: bigint; freeCore: bigint; freeUsdc: bigint; toCore: bigint; toElysium: bigint; share: number; minUsdc: bigint; maxUsdc: bigint; withdraw: boolean },
  coreShortFor: number,
): { kind: "topup" | "exit"; amount: bigint } | null {
  const total = o.core + o.usdc + o.toCore + o.toElysium;
  const wantEly = (total * BigInt(Math.round(o.share * 100))) / 10_000n;
  const least = o.minUsdc > total / 10n ? o.minUsdc : total / 10n;
  if (o.usdc + o.toElysium < o.maxUsdc && o.toElysium === 0n) {
    const room = o.freeCore - o.minUsdc - GAS_USDC;
    let amount = whole(wantEly - o.usdc);
    if (amount > room) amount = whole(room);
    if (amount >= least) return { kind: "topup", amount };
  }
  if (o.withdraw && o.core + o.toCore < o.maxUsdc && o.toCore === 0n && coreShortFor >= CORE_SHORT_MS) {
    const room = o.freeUsdc - o.minUsdc;
    let amount = whole(total - wantEly - o.core);
    if (amount > room) amount = whole(room);
    if (amount >= least) return { kind: "exit", amount };
  }
  return null;
}

export interface RebalancerOptions {
  engine: LpEngine;
  account: LocalAccount;
  elysium: PublicClient;
  settings: RebalanceSettings;
  /** Only the moves already recorded are carried on: the operator turned rebalancing off with some under way. */
  finishOnly?: boolean;
  minUsdc: string;
  maxUsdc: string;
  stateFile: string;
  log: (line: string) => void;
}

export class Rebalancer {
  private state: State;
  private file: string;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private stopping = false;
  private gateways?: { gateway: Address; childGateway: Address };
  private elyGateway?: { gateway: Address; counterpart: Address };
  /** The withdrawal's USDC, set aside on Elysium until its transaction is mined. */
  private exitHold?: () => void;
  /** A withdrawal was recorded when this step began: its USDC may be on HyperEVM, so no top-up reads the balance there. */
  private exitSeen = false;
  /** When a top-up held back by a withdrawal was last logged. */
  private heldLogged = 0;

  constructor(private o: RebalancerOptions) {
    this.file = rebalanceFile(o.stateFile);
    this.state = readState(o.stateFile) ?? { done: [] };
    o.engine.setTransit(this.transit());
  }

  start() {
    const tick = () => {
      if (this.running || this.stopping || this.o.engine.stopped()) return;
      this.running = this.step()
        .catch((e) => this.say(e))
        .finally(() => (this.running = undefined));
    };
    this.timer = setInterval(tick, TICK_MS);
    setTimeout(tick, 5_000);
  }

  /** Stops starting steps; resolves when the running one has reached a point it can be picked up from. */
  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.running;
  }

  private say(e: unknown) {
    this.o.log(`rebalance: ${String((e as { shortMessage?: string }).shortMessage ?? e).slice(0, 300)}`);
  }

  /** USDC on its way between the sides (6 decimals): one move of each kind at a time. */
  private transit(): { toCore: bigint; toElysium: bigint } {
    const t = this.state.topUp;
    return { toCore: this.state.exit ? BigInt(this.state.exit.amount) : 0n, toElysium: t && (t.status !== "moving" || t.left || t.sent) ? BigInt(t.amount) : 0n };
  }

  /** Written whole, synced and renamed into place, the directory synced too, as the LP's state is. */
  private save() {
    const tmp = `${this.file}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    writeSync(fd, JSON.stringify(this.state, null, 1));
    fsyncSync(fd);
    closeSync(fd);
    renameSync(tmp, this.file);
    const dir = openSync(dirname(this.file), "r");
    fsyncSync(dir);
    closeSync(dir);
    // Quotes are skewed on the same totals the moves are chosen from.
    this.o.engine.setTransit(this.transit());
  }

  private finish(kind: Done["kind"], amount: string, note?: string) {
    this.state.done = [{ kind, amount, at: Date.now(), ...(note ? { note } : {}) }, ...this.state.done].slice(0, 20);
    if (kind === "topup") delete this.state.topUp;
    if (kind === "exit") {
      delete this.state.exit;
      this.exitHold?.();
      this.exitHold = undefined;
    }
    if (kind === "hype") delete this.state.hype;
    this.save();
    if (note) this.o.log(`rebalance: the ${kind} of ${kind === "hype" ? `${formatEther(BigInt(amount))} HYPE` : `${usd(BigInt(amount))} USDC`} ended: ${note}`);
  }

  private recent(kind: Done["kind"]): Done[] {
    return this.state.done.filter((d) => d.kind === kind && d.at > Date.now() - DAY_MS);
  }

  private cooling(kind: Done["kind"]): boolean {
    const last = this.recent(kind);
    return last.length >= MOVES_PER_DAY || (!!last[0] && Date.now() - last[0].at < COOLDOWN_MS);
  }

  /** A HyperEVM transaction of the LP's is recorded and not yet mined: no other is signed meanwhile. */
  private evmPending(): boolean {
    const { topUp, hype, exit, approve } = this.state;
    return [topUp?.tx, hype?.tx, exit?.exec, exit?.deposit, approve].some((t) => t && !t.mined);
  }

  /** Something is being sent now (not waiting out a day or looked for late): no new move starts beside it. */
  private busy(): boolean {
    const { topUp, exit, gas } = this.state;
    return this.evmPending() || !!gas || (!!topUp && topUp.status !== "unseen") || (!!exit && (exit.status !== "waiting" || !!exit.exec));
  }

  private async step() {
    const e = this.o.engine;
    const f = await e.free();
    const spreads = await e.spreads();
    const stockCore = pos(f.stock.core) / 100n;
    const stockUsdc = pos(f.stock.usdc);
    this.state.seen = { at: Date.now(), core: usd(stockCore), usdc: usd(stockUsdc), hype: formatEther(pos(f.hype)), toCore: String(spreads.toCore), toElysium: String(spreads.toElysium) };
    // A new share starts the hour HyperCore must stay short afresh.
    if (this.state.share !== this.o.settings.share) {
      this.state.share = this.o.settings.share;
      delete this.state.coreShortSince;
    }
    if (stockCore < parseUnits(this.o.maxUsdc, 6)) this.state.coreShortSince ??= Date.now();
    else delete this.state.coreShortSince;
    this.save();

    // Every recorded move is carried on each tick, each on its own: one that fails or waits holds none of the others.
    this.exitSeen = !!this.state.exit;
    const parts: [string, () => Promise<unknown>][] = [
      ["approval", () => this.approval()],
      ["gas", () => this.gasLanded()],
      ["hype", () => this.hypeLanded()],
      // The withdrawal first: once its USDC is on HyperEVM (by anyone's outbox execution), the top-up reads it as the withdrawal's.
      ["withdrawal", () => (this.state.exit ? this.exit() : Promise.resolve())],
      ["top-up", () => (this.state.topUp ? this.topUp() : Promise.resolve())],
    ];
    for (const [name, run] of parts) {
      if (this.stopping) return;
      await run().catch((err) => this.say(`${name}: ${String((err as { shortMessage?: string }).shortMessage ?? err)}`));
    }
    if (this.stopping) return;
    // USDC a finished move left on HyperCore spot goes back to perp, in finish-only mode too.
    if (this.o.finishOnly) {
      if (!this.busy()) await this.sweepSpot().catch((err) => this.say(`spot: ${String(err)}`));
      return;
    }

    // Elysium gas first among new moves: without it the LP quotes nothing.
    const want = LP_GAS * f.feeCap > GAS_FLOOR ? LP_GAS * f.feeCap : GAS_FLOOR;
    if (!this.state.hype && f.hype < want / 2n && !this.cooling("hype") && !this.busy()) {
      await this.sendHype(want - pos(f.hype)).catch((err) => this.say(`hype: ${String(err)}`));
    }
    if (this.busy()) return;
    if (await this.sweepSpot()) return;

    const move = nextMove(
      {
        core: stockCore,
        usdc: stockUsdc,
        freeCore: pos(f.core) / 100n,
        freeUsdc: pos(f.usdc),
        ...this.transit(),
        share: this.o.settings.share,
        minUsdc: parseUnits(this.o.minUsdc, 6),
        maxUsdc: parseUnits(this.o.maxUsdc, 6),
        withdraw: this.o.settings.withdraw,
      },
      this.state.coreShortSince ? Date.now() - this.state.coreShortSince : 0,
    );
    // No top-up starts beside a withdrawal: it would read the withdrawal's USDC on HyperEVM as its own.
    if (move?.kind === "topup" && this.state.exit && Date.now() - this.heldLogged > LAND_MS) {
      this.heldLogged = Date.now();
      this.o.log(`rebalance: Elysium is short, but no USDC moves there until the ${usd(BigInt(this.state.exit.amount))} USDC coming back from Elysium has reached HyperCore`);
    }
    if (!move || !!this.state.exit || (move.kind === "topup" && !!this.state.topUp) || this.cooling(move.kind)) return;
    if (move.kind === "topup") {
      this.state.topUp = { amount: move.amount.toString(), at: Date.now(), status: "moving" };
      this.save();
      this.o.log(`rebalance: Elysium holds ${usd(stockUsdc)} USDC; moving ${usd(move.amount)} USDC there from HyperCore`);
      return this.topUp();
    }
    // Checked before anything leaves Elysium: the USDC must have a way back onto HyperCore.
    await this.depositWalletLinked();
    this.state.exit = { amount: move.amount.toString(), at: Date.now(), status: "sending" };
    this.save();
    this.o.log(`rebalance: HyperCore holds ${usd(stockCore)} USDC; bringing ${usd(move.amount)} USDC back from Elysium (about a day)`);
    return this.exit();
  }

  // --- HyperEVM transactions, recorded before they are sent ---

  /** Signs a HyperEVM transaction of the LP and records it (through `keep`) before sending it. */
  private async evmSend(call: { to: Address; data: Hex; value?: bigint }, keep: (tx: EvmTx) => void): Promise<EvmTx> {
    const { evm, wallet } = hyperEvm(this.o.account);
    const raw = await wallet.signTransaction(await wallet.prepareTransactionRequest({ ...call, value: call.value ?? 0n }));
    const tx: EvmTx = { raws: [raw], at: Date.now() };
    keep(tx);
    this.save();
    await evm.sendRawTransaction({ serializedTransaction: raw }).catch((e) => this.o.log(`rebalance: HyperEVM send: ${String(e).slice(0, 160)}`));
    return tx;
  }

  /**
   * Where a recorded HyperEVM transaction stands. A version that was mined decides it; while none
   * is and its nonce is free, the newest is sent again, and replaced at the same nonce with a
   * quarter more fee after REPRICE_MS. "lost": its nonce went to another transaction (none of its
   * versions), so nothing it sends was sent.
   */
  private async settle(tx: EvmTx): Promise<"mined" | "reverted" | "pending" | "lost"> {
    if (tx.mined) return "mined";
    const { evm, wallet } = hyperEvm(this.o.account);
    for (const raw of tx.raws) {
      const rc = await evm.getTransactionReceipt({ hash: keccak256(raw) }).catch((e) => {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      });
      if (!rc) continue;
      if (rc.status !== "success") return "reverted";
      tx.mined = true;
      this.save();
      return "mined";
    }
    const last = parseTransaction(tx.raws.at(-1)!);
    if ((await evm.getTransactionCount({ address: this.o.account.address, blockTag: "latest" })) > (last.nonce ?? 0)) {
      // A node behind may still lack the receipt: given up only well after the nonce was first seen taken.
      if (!tx.usedAt) {
        tx.usedAt = Date.now();
        this.save();
      }
      return Date.now() - tx.usedAt > LOST_MS ? "lost" : "pending";
    }
    if (tx.usedAt) {
      delete tx.usedAt;
      this.save();
    }
    if (Date.now() - tx.at > REPRICE_MS) {
      const { maxFeePerGas, maxPriorityFeePerGas } = await evm.estimateFeesPerGas();
      const up = (now: bigint, before: bigint | undefined) => {
        const floor = ((before ?? 0n) * 5n) / 4n + 1n;
        return now > floor ? now : floor;
      };
      const maxFee = up(maxFeePerGas, last.maxFeePerGas);
      const tip = up(maxPriorityFeePerGas, last.maxPriorityFeePerGas);
      // A replacement the account cannot pay for is refused by the node: HYPE comes first (from
      // HyperCore, which takes no HyperEVM nonce), and the newest version is sent meanwhile.
      const cost = last.gas! * maxFee + (last.value ?? 0n);
      // At most three times the fee the chain asks now: past that only the newest is sent again.
      const capped = maxFee > 3n * maxFeePerGas;
      const funded =
        !capped && ((await evm.getBalance({ address: this.o.account.address })) >= cost || (await this.evmGas(cost).catch((e) => (this.say(`gas for a replacement: ${String(e)}`), false))));
      if (funded) {
        const raw = await wallet.signTransaction({
          chainId: last.chainId!,
          type: "eip1559",
          to: last.to!,
          data: last.data,
          value: last.value ?? 0n,
          gas: last.gas!,
          nonce: last.nonce!,
          maxFeePerGas: maxFee,
          maxPriorityFeePerGas: tip < maxFee ? tip : maxFee,
        });
        tx.raws.push(raw);
        tx.at = Date.now();
        this.save();
        this.o.log(`rebalance: HyperEVM tx ${keccak256(tx.raws[0]!)} not mined; replaced at its nonce with a higher fee`);
      }
    }
    await evm.sendRawTransaction({ serializedTransaction: tx.raws.at(-1)! }).catch(() => undefined);
    return "pending";
  }

  /** The recorded approval, carried on until it is mined (or given up). */
  private async approval() {
    const a = this.state.approve;
    if (!a) return;
    const r = await this.settle(a);
    if (r !== "pending") {
      delete this.state.approve;
      this.save();
    }
  }

  /**
   * True once `spender` may take `amount` of the LP's HyperEVM USDC. An approval it needs is
   * recorded and sent, and waited for on later steps (false meanwhile).
   */
  private async approved(spender: Address, amount: bigint): Promise<boolean> {
    if (this.state.approve) return false;
    const { evm } = hyperEvm(this.o.account);
    const allowance = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "allowance", args: [this.o.account.address, spender] });
    if (allowance >= amount) return true;
    await this.evmSend({ to: EVM_USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] }) }, (t) => (this.state.approve = t));
    return false;
  }

  /** Signs an Elysium transaction of the LP; called inside the engine's queue, so no swap takes its nonce. */
  private async elySign(to: Address, data: Hex, at?: number): Promise<Hex> {
    const ely = this.o.elysium;
    const P = this.o.account;
    const { maxFeePerGas, maxPriorityFeePerGas } = await ely.estimateFeesPerGas();
    const gas = ((await ely.estimateGas({ account: P.address, to, data })) * 12n) / 10n;
    const nonce = await ely.getTransactionCount({ address: P.address, blockTag: "pending" });
    if (at !== undefined && nonce !== at) throw new Error(`Elysium's next nonce is ${nonce}, not ${at}; not signed again`);
    return P.signTransaction({ chainId: await ely.getChainId(), type: "eip1559", to, data, gas, nonce, maxFeePerGas, maxPriorityFeePerGas });
  }

  // --- HyperEVM gas and HyperCore moves ---

  /**
   * Whether a HyperCore to HyperEVM send has arrived ("arrived"), is on its way ("waiting"), or
   * never went ("never"): arrived when the HyperEVM balance shows it; never when, after
   * SEND_CHECK_MS, the spot balance it left from has not dropped (only the LP's own moves use spot,
   * and none starts while a send is waited for).
   */
  private async sendStatus(s: Sent, evmNow: bigint, spotNow: () => Promise<bigint>): Promise<"arrived" | "waiting" | "never"> {
    if (evmNow >= BigInt(s.before) + BigInt(s.amount)) return "arrived";
    if (Date.now() - s.at < SEND_CHECK_MS) return "waiting";
    return (await spotNow()) >= BigInt(s.spot) ? "never" : "waiting";
  }

  /** The recorded HYPE send for HyperEVM gas: cleared once it arrived, or once it is clear it never went. */
  private async gasLanded() {
    const g = this.state.gas;
    if (!g) return;
    const P = this.o.account;
    const r = await this.sendStatus(g, await hyperEvm(P).evm.getBalance({ address: P.address }), () => spotFree(P.address, "HYPE"));
    if (r === "waiting") return;
    if (r === "never") this.o.log("rebalance: the HYPE send to HyperEVM never went out; it is sent again when needed");
    delete this.state.gas;
    this.save();
  }

  /**
   * Makes sure the LP's HyperEVM account holds `want` wei of HYPE, sent from its HyperCore spot
   * HYPE (bought with free HyperCore USDC when there is too little). False while it has to wait.
   */
  private async evmGas(want: bigint): Promise<boolean> {
    const P = this.o.account;
    const { evm } = hyperEvm(P);
    // Spot moves of a purchase would make a top-up's send waited for look as if it never went.
    if (this.state.gas || this.state.topUp?.sent) return false;
    const have = await evm.getBalance({ address: P.address });
    if (have >= want) return true;
    const fee = (await evm.estimateFeesPerGas()).maxFeePerGas;
    const need = weiTo8(want - have + 3n * CORE_TO_EVM_GAS * fee);
    const market = await hypeMarket();
    const spot = await spotFree(P.address, "HYPE");
    const buy = spot < need + SPOT_KEEP ? hypeOrder(market, need + SPOT_KEEP - spot) : null;
    if (buy && buy.cost > MAX_HYPE_USDC) throw new Error(`HYPE for gas would cost ${buy.cost.toFixed(2)} USDC, above the ${MAX_HYPE_USDC} USDC limit`);
    // The USDC a purchase takes is set aside first, so a swap's escrow funding keeps its own.
    const release = buy ? await this.o.engine.setAsideOwn({ core: u8(buy.cost.toFixed(8)) }) : () => undefined;
    if (!release) {
      this.o.log("rebalance: HYPE for HyperEVM gas would take USDC swaps have set aside; waiting");
      return false;
    }
    try {
      const done = await this.o.engine.ownMove(OWN_NONCES, async (clock) => {
        if (buy) {
          await this.toSpot(clock, u8(buy.cost.toFixed(8)));
          const order = iocOrder(10_000 + market.pair.index, true, buy.limit, buy.size);
          await inOrder(P.address, async () => {
            const n = clock.now();
            await submit(NETWORK, order, n, await signOrder(P, NETWORK, order, n));
          });
          await this.until("the HYPE purchase", async () => (await spotFree(P.address, "HYPE")) > spot, 60_000);
          this.o.log(`rebalance: bought ${buy.size} HYPE on HyperCore spot for gas`);
        }
        // Arrived once the balance grows at all: the transfer's own cost may come out of what was sent.
        this.state.gas = { at: Date.now(), before: have.toString(), amount: "1", spot: (await spotFree(P.address, "HYPE")).toString() };
        this.save();
        try {
          await inOrder(P.address, async () => {
            const send = spotSend(NETWORK, HYPE_SYSTEM, `HYPE:${market.token.tokenId}`, formatUnits(need, 8), clock.now());
            await submit(NETWORK, send, send.time, await signSpotSend(P, send));
          });
        } catch (e) {
          if (refused(e)) {
            delete this.state.gas;
            this.save();
          }
          throw e;
        }
        return true;
      });
      if (!done) return false;
    } finally {
      release();
    }
    await this.until("HYPE on HyperEVM", async () => (await evm.getBalance({ address: P.address })) > have, 300_000);
    delete this.state.gas;
    this.save();
    return (await evm.getBalance({ address: P.address })) >= want;
  }

  /** Moves perp USDC to spot until spot holds `need` (8 decimals). */
  private async toSpot(clock: Clock, need: bigint) {
    const P = this.o.account;
    const have = u8(await spotUsdc(NETWORK, P.address));
    if (have >= need) return;
    // In the account's order of HyperCore actions, its nonce taken inside, as the swaps' sends are.
    await inOrder(P.address, async () => {
      const a = usdClassTransfer(NETWORK, formatUnits(need - have, 8), false, clock.now());
      await submit(NETWORK, a, a.nonce, await signUsdClassTransfer(P, a));
    });
    await this.until("spot USDC", async () => u8(await spotUsdc(NETWORK, P.address)) >= need, 60_000);
  }

  /** USDC left on spot (by a purchase that took less, or a stopped move) goes back to perp. True when it moved some. */
  private async sweepSpot(): Promise<boolean> {
    const P = this.o.account;
    const left = (u8(await spotUsdc(NETWORK, P.address)) / 100n) * 100n;
    if (left === 0n) return false;
    const done = await this.o.engine.ownMove(OWN_NONCES, async (clock) => {
      await inOrder(P.address, async () => {
        const a = usdClassTransfer(NETWORK, formatUnits(left, 8), true, clock.now());
        await submit(NETWORK, a, a.nonce, await signUsdClassTransfer(P, a));
      });
      return true;
    });
    if (done) this.o.log(`rebalance: ${formatUnits(left, 8)} USDC left on HyperCore spot moved back to perp`);
    return done === true;
  }

  private async until(what: string, check: () => Promise<boolean>, timeoutMs: number) {
    for (const end = Date.now() + timeoutMs; !(await check()); await sleep(5_000)) {
      if (Date.now() > end || this.stopping) throw new Error(`stopped waiting for ${what}; the next step looks again`);
    }
  }

  // --- HYPE for Elysium gas ---

  private async hypeLanded() {
    const h = this.state.hype;
    if (!h) return;
    const r = await this.settle(h.tx);
    if (r === "reverted" || r === "lost") this.finish("hype", h.value, `its HyperEVM deposit ${r === "lost" ? "was never mined" : "reverted"}; nothing left HyperEVM`);
    // A HYPE deposit is not a ticket: once mined on HyperEVM it is credited on Elysium by the rollup.
    else if (r === "mined" && Date.now() - h.at > LAND_MS) this.finish("hype", h.value);
  }

  private async sendHype(value: bigint) {
    const P = this.o.account;
    const { evm } = hyperEvm(P);
    const fee = (await evm.estimateFeesPerGas()).maxFeePerGas;
    if (!(await this.evmGas(value + EVM_GAS.deposit * fee))) return;
    await evm.simulateContract({ account: P, address: INBOX, abi: INBOX_ABI, functionName: "depositEth", value });
    const at = Date.now();
    const tx = await this.evmSend({ to: INBOX, data: encodeFunctionData({ abi: INBOX_ABI, functionName: "depositEth" }), value }, (t) => (this.state.hype = { value: value.toString(), at, tx: t }));
    this.o.log(`rebalance: bridging ${formatEther(value)} HYPE to Elysium for gas (HyperEVM tx ${keccak256(tx.raws[0]!)})`);
  }

  // --- USDC from HyperCore to Elysium ---

  private async topUp() {
    const t = this.state.topUp!;
    const P = this.o.account;
    const { evm } = hyperEvm(P);
    let amount = BigInt(t.amount);
    this.gateways ??= await usdcGateways(evm);
    const gateway = this.gateways.gateway;
    // No withdrawal is under way while this reads HyperEVM (see exitSeen), so the USDC there is the top-up's.
    const evmUsdc = async () => evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P.address] });

    if (t.status === "moving") {
      // A withdrawal under way (or ended in this step) may still show its USDC on HyperEVM: read on a later step.
      if (this.exitSeen) return;
      const held = await evmUsdc();
      if (held >= amount && !t.left) {
        t.left = true;
        this.save();
      }
      if (this.o.finishOnly && !t.sent && held < amount) {
        // Rebalancing was turned off: nothing more leaves HyperCore; what reached HyperEVM goes on to Elysium.
        if (held === 0n) {
          this.finish("topup", t.amount, "rebalancing was turned off before it was sent; nothing left HyperCore");
          return;
        }
        amount = held;
        t.amount = held.toString();
        this.save();
      }
      if (held < amount) {
        // A send of an earlier step is waited for, never sent twice.
        if (t.sent) {
          const r = await this.sendStatus(t.sent, held, async () => u8(await spotUsdc(NETWORK, P.address)));
          if (r === "waiting") return;
          if (r === "never") this.o.log("rebalance: the USDC send to HyperEVM never went out; sending it again");
          delete t.sent;
          this.save();
          // Turned off meanwhile: the next step finishes it from what reached HyperEVM.
          if (r === "arrived" || this.o.finishOnly) return;
        }
        const need = amount - held;
        // Set aside on HyperCore before it leaves, so no swap's escrow funding loses it: only what
        // still has to come from perp (an earlier send that never went left the rest on spot).
        const onSpot = u8(await spotUsdc(NETWORK, P.address));
        const fromPerp = need * 100n > onSpot ? need * 100n - onSpot : 0n;
        const release = fromPerp > 0n ? await this.o.engine.setAsideOwn({ core: fromPerp }) : () => undefined;
        if (!release) {
          this.finish("topup", t.amount, "HyperCore no longer holds it free; nothing moved");
          return;
        }
        let sent: boolean | null;
        try {
          sent = await this.o.engine.ownMove(OWN_NONCES, async (clock) => {
            await this.toSpot(clock, need * 100n);
            t.sent = { at: Date.now(), before: held.toString(), amount: need.toString(), spot: u8(await spotUsdc(NETWORK, P.address)).toString() };
            t.left = true;
            this.save();
            try {
              await inOrder(P.address, async () => {
                const send = spotSend(NETWORK, USDC_SYSTEM, USDC_TOKEN[NETWORK], usd(need), clock.now());
                await submit(NETWORK, send, send.time, await signSpotSend(P, send));
              });
            } catch (e) {
              if (refused(e)) {
                delete t.sent;
                this.save();
              }
              throw e;
            }
            return true;
          });
        } finally {
          release();
        }
        if (!sent) return;
        await this.until("USDC on HyperEVM", async () => (await evmUsdc()) >= amount, 300_000);
        delete t.sent;
        this.save();
      }
      if (this.evmPending() || this.state.gas) return;
      const fee = (await evm.estimateFeesPerGas()).maxFeePerGas;
      const tk = await ticket(evm, this.o.elysium, P.address, this.gateways, amount);
      if (!(await this.evmGas((EVM_GAS.approve + EVM_GAS.outbound) * fee + tk.value))) return;
      if (!(await this.approved(gateway, amount))) return;
      const data = encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [tk.value - tk.maxGas * tk.gasPriceBid, "0x"]);
      const args = [EVM_USDC, P.address, amount, tk.maxGas, tk.gasPriceBid, data] as const;
      await evm.simulateContract({ account: P, address: EVM_ROUTER, abi: ROUTER_ABI, functionName: "outboundTransfer", args, value: tk.value });
      const from = ((await this.o.elysium.getBlockNumber()) - HEAD_LAG).toString();
      await this.evmSend({ to: EVM_ROUTER, data: encodeFunctionData({ abi: ROUTER_ABI, functionName: "outboundTransfer", args }), value: tk.value }, (tx) => {
        Object.assign(t, { status: "bridging", tx, from0: from, from, sentAt: Date.now() });
        delete t.sent;
      });
      this.o.log(`rebalance: bridging ${usd(amount)} USDC to Elysium (HyperEVM tx ${keccak256(t.tx!.raws[0]!)})`);
      return;
    }

    if (t.status === "bridging") {
      const r = await this.settle(t.tx!);
      if (r === "pending") return;
      if (r !== "mined") {
        // Nothing left HyperEVM: the USDC there is used by the next top-up.
        this.finish("topup", t.amount, `its HyperEVM deposit ${r === "lost" ? "was never mined" : "reverted"}; the USDC waits on HyperEVM for the next one`);
        return;
      }
      const seen = await this.minted(t, amount).catch((e) => (this.say(`top-up: looking for the deposit on Elysium: ${String((e as { shortMessage?: string }).shortMessage ?? e)}`), false));
      if (seen) {
        this.o.log(`rebalance: ${usd(amount)} USDC arrived on Elysium`);
        this.finish("topup", t.amount);
        return;
      }
      if (Date.now() - t.sentAt! > LAND_MS) {
        Object.assign(t, { status: "unseen", rescanned: Date.now() });
        this.save();
        this.o.log(`rebalance: the ${usd(amount)} USDC deposit (HyperEVM tx ${keccak256(t.tx!.raws[0]!)}) has not arrived on Elysium in an hour; its ticket may need redeeming by hand on Elysium. It is still looked for; no more top-ups until it arrives`);
      }
      return;
    }

    // Unseen: looked for on, and again from its first block now and then, in case a node missed it.
    if (Date.now() - t.sentAt! > TICKET_MS) {
      this.finish("topup", t.amount, `not seen on Elysium in a week (HyperEVM tx ${keccak256(t.tx!.raws[0]!)}); its ticket can no longer be redeemed`);
      return;
    }
    if (Date.now() - (t.rescanned ?? 0) > RESCAN_MS) {
      t.from = t.from0;
      t.rescanned = Date.now();
      this.save();
    }
    if (await this.minted(t, amount)) {
      this.o.log(`rebalance: ${usd(amount)} USDC arrived on Elysium, late`);
      this.finish("topup", t.amount, "arrived after more than an hour");
    }
  }

  /** True once Elysium minted `amount` USDC to the LP since the recorded block; moves the record on. */
  private async minted(t: TopUp, amount: bigint): Promise<boolean> {
    const ely = this.o.elysium;
    const head = (await ely.getBlockNumber()) - HEAD_LAG;
    let from = BigInt(t.from!);
    // Ranges as the swaps read them (1,000 blocks, halved when the RPC refuses one as too large).
    let size = 1000n;
    try {
      while (from <= head) {
        if (this.stopping) return false;
        const to = from + size - 1n < head ? from + size - 1n : head;
        let logs;
        try {
          logs = await ely.getContractEvents({ address: USDC, abi: erc20Abi, eventName: "Transfer", args: { from: zeroAddress, to: this.o.account.address }, fromBlock: from, toBlock: to });
        } catch (e) {
          if (size === 1n || /429|rate|limit exceeded/i.test(String(e))) throw e;
          size /= 2n;
          continue;
        }
        if (logs.some((l) => l.args.value === amount)) return true;
        from = to + 1n;
        t.from = from.toString();
      }
      return false;
    } finally {
      this.save();
    }
  }

  // --- USDC from Elysium to HyperCore, through the bridge ---

  /** HyperCore links its USDC to Circle's CoreDepositWallet, which is how USDC on HyperEVM comes back to perp. */
  private async depositWalletLinked() {
    const meta = (await info(NETWORK, { type: "spotMeta" })) as { tokens: { name: string; evmContract?: { address: string } | null }[] };
    const linked = meta.tokens.find((t) => t.name === "USDC")?.evmContract?.address ?? "";
    if (linked.toLowerCase() !== CORE_DEPOSIT_WALLET.toLowerCase()) throw new Error(`HyperCore USDC is linked to ${linked || "nothing"}, not CoreDepositWallet ${CORE_DEPOSIT_WALLET}`);
    if (!(await hyperEvm(this.o.account).evm.getCode({ address: CORE_DEPOSIT_WALLET }))) throw new Error(`no contract at CoreDepositWallet ${CORE_DEPOSIT_WALLET}`);
  }

  private async exit() {
    const x = this.state.exit!;
    const P = this.o.account;
    const ely = this.o.elysium;
    const amount = BigInt(x.amount);
    if (!this.elyGateway) {
      // The bridge as the operator's withdrawal tool checks it: Elysium's USDC is HyperEVM's, and the rollup's outbox is the one used here.
      const mapped = await ely.readContract({ address: ELYSIUM_ROUTER, abi: ELY_ROUTER_ABI, functionName: "calculateL2TokenAddress", args: [EVM_USDC] });
      if (mapped.toLowerCase() !== USDC.toLowerCase()) throw new Error(`the Elysium router maps HyperEVM USDC to ${mapped}, not ${USDC}`);
      const outbox = await hyperEvm(P).evm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "outbox" });
      if (outbox.toLowerCase() !== OUTBOX.toLowerCase()) throw new Error(`the rollup's outbox is ${outbox}, not ${OUTBOX}`);
      const gateway = await ely.readContract({ address: ELYSIUM_ROUTER, abi: ELY_ROUTER_ABI, functionName: "getGateway", args: [EVM_USDC] });
      this.elyGateway = { gateway, counterpart: await ely.readContract({ address: gateway, abi: L2_GATEWAY_ABI, functionName: "counterpartGateway" }) };
    }

    if (x.status === "sending") {
      if (!x.raw && !this.o.settings.withdraw) {
        this.finish("exit", x.amount, "withdrawals were turned off before it was sent; nothing left Elysium");
        return;
      }
      // The USDC stays set aside on Elysium until its withdrawal is mined, a restart included.
      if (!this.exitHold) {
        const release = await this.o.engine.setAsideOwn({ usdc: amount });
        if (!release && !x.raw) {
          this.finish("exit", x.amount, "Elysium no longer holds it free; nothing moved");
          return;
        }
        this.exitHold = release ?? undefined;
      }
      let mined: Hex | undefined;
      if (x.raw) {
        // Signed before (a restart, or a send the node refused): a receipt of any signing, or the
        // newest sent again, or signed again at the same nonce; never a second withdrawal.
        const raws = [...(x.prior ?? []), x.raw];
        for (const raw of raws) {
          const rc = await ely.getTransactionReceipt({ hash: keccak256(raw) }).catch((e) => {
            if (e instanceof TransactionReceiptNotFoundError) return null;
            throw e;
          });
          if (rc) mined = rc.transactionHash;
        }
        if (!mined) {
          // Still waiting in the node's pool: looked at again on the next step.
          for (const raw of raws) if (await ely.getTransaction({ hash: keccak256(raw) }).catch(() => null)) return;
          const nonce = parseTransaction(x.raw).nonce ?? 0;
          if ((await ely.getTransactionCount({ address: P.address, blockTag: "latest" })) > nonce) {
            // Its nonce went to another tx: a node behind may still lack the receipt.
            if (!x.usedAt) {
              x.usedAt = Date.now();
              this.save();
            }
            if (Date.now() - x.usedAt < LOST_MS) return;
            this.finish("exit", x.amount, `its Elysium tx ${keccak256(x.raw)} was never mined; nothing left Elysium`);
            return;
          }
          if (x.usedAt) {
            delete x.usedAt;
            this.save();
          }
          const data = encodeFunctionData({ abi: ELY_ROUTER_ABI, functionName: "outboundTransfer", args: [EVM_USDC, P.address, amount, "0x"] });
          mined =
            (await this.o.engine.transact(async () => {
              if (Date.now() - (x.signedAt ?? x.at) < REPRICE_MS) return ely.sendRawTransaction({ serializedTransaction: x.raw! });
              // Not taken in a while (fees moved since it was signed): signed again at its nonce, recorded first.
              const raw = await this.elySign(ELYSIUM_ROUTER, data, nonce);
              Object.assign(x, { prior: raws, raw, signedAt: Date.now() });
              this.save();
              this.o.log(`rebalance: the Elysium withdrawal was not taken; signed again at its nonce`);
              return ely.sendRawTransaction({ serializedTransaction: raw });
            })) ?? undefined;
        }
      } else {
        // The gateway takes the USDC from the LP, as in the operator's withdrawals: approved first.
        const g = this.elyGateway.gateway;
        const allowance = await ely.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [P.address, g] });
        if (allowance < amount) {
          const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [g, amount] });
          await this.o.engine.transact(async () => ely.sendRawTransaction({ serializedTransaction: await this.elySign(USDC, data) }));
        }
        await ely.simulateContract({ account: P, address: ELYSIUM_ROUTER, abi: ELY_ROUTER_ABI, functionName: "outboundTransfer", args: [EVM_USDC, P.address, amount, "0x"] });
        // Recorded inside the LP's queue of Elysium transactions, before it is sent.
        mined = (await this.o.engine.transact(async () => {
          const data = encodeFunctionData({ abi: ELY_ROUTER_ABI, functionName: "outboundTransfer", args: [EVM_USDC, P.address, amount, "0x"] });
          const raw = await this.elySign(ELYSIUM_ROUTER, data);
          Object.assign(x, { raw, signedAt: Date.now() });
          this.save();
          return ely.sendRawTransaction({ serializedTransaction: raw });
        })) ?? undefined;
      }
      if (!mined) return;
      // The wait also ends on an earlier signing mined at the nonce: its receipt is found on the next step.
      const rc = await ely.getTransactionReceipt({ hash: mined }).catch((e) => {
        if (e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      });
      if (!rc) return;
      if (rc.status !== "success") {
        this.finish("exit", x.amount, `Elysium tx ${rc.transactionHash} reverted; nothing left Elysium`);
        return;
      }
      this.messageOf(rc, amount);
      Object.assign(x, { status: "waiting", tx: rc.transactionHash, checked: 0 });
      this.save();
      // Mined: the USDC has left the LP's balance, so it needs setting aside no longer.
      this.exitHold?.();
      this.exitHold = undefined;
      this.o.log(`rebalance: ${usd(amount)} USDC left Elysium (tx ${rc.transactionHash}); it can be taken on HyperEVM once the rollup confirms it, about a day`);
      return;
    }

    const { evm } = hyperEvm(P);
    if (x.status === "waiting") {
      if (x.exec) {
        const r = await this.settle(x.exec);
        if (r === "pending") return;
        if (r !== "mined") {
          delete x.exec;
          this.save();
        }
      }
      const m = this.messageOf(await ely.getTransactionReceipt({ hash: x.tx! }), amount);
      if (!(await evm.readContract({ address: OUTBOX, abi: OUTBOX_ABI, functionName: "isSpent", args: [m.position] }))) {
        if (x.exec || Date.now() - (x.checked ?? 0) < EXIT_CHECK_MS) return;
        x.checked = Date.now();
        this.save();
        const tip = await this.confirmedTip();
        if (m.position >= tip.sendCount) return;
        if (this.evmPending() || this.state.gas) return;
        const fee = (await evm.estimateFeesPerGas()).maxFeePerGas;
        if (!(await this.evmGas((EXEC_GAS + EVM_GAS.approve + EVM_GAS.deposit) * fee * 2n))) return;
        const [, root, proof] = await ely.readContract({ address: NODE_INTERFACE, abi: NODE_ABI, functionName: "constructOutboxProof", args: [tip.sendCount, m.position] });
        if (root.toLowerCase() !== tip.sendRoot.toLowerCase()) throw new Error(`the proof for ${x.tx} leads to ${root}, not the confirmed send root`);
        const args = [proof, m.position, m.caller, m.destination, m.arbBlockNum, m.ethBlockNum, m.timestamp, m.callvalue, m.data] as const;
        await evm.simulateContract({ account: P, address: OUTBOX, abi: OUTBOX_ABI, functionName: "executeTransaction", args });
        const tx = await this.evmSend({ to: OUTBOX, data: encodeFunctionData({ abi: OUTBOX_ABI, functionName: "executeTransaction", args }) }, (t) => (x.exec = t));
        this.o.log(`rebalance: taking ${usd(amount)} USDC from the outbox on HyperEVM (tx ${keccak256(tx.raws[0]!)})`);
        return;
      }
      x.status = "executed";
      this.save();
      this.o.log(`rebalance: ${usd(amount)} USDC is on HyperEVM`);
    }

    if (x.status === "executed") {
      if (x.deposit) {
        const r = await this.settle(x.deposit);
        if (r === "pending") return;
        if (r === "mined") {
          this.o.log(`rebalance: ${usd(amount)} USDC deposited to HyperCore perp`);
          this.finish("exit", x.amount);
          return;
        }
        delete x.deposit;
        this.save();
      }
      if (this.evmPending() || this.state.gas) return;
      await this.depositWalletLinked();
      const held = await evm.readContract({ address: EVM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P.address] });
      if (held === 0n) {
        this.finish("exit", x.amount, "its USDC is no longer on HyperEVM (moved by hand?); nothing deposited");
        return;
      }
      // This withdrawal's USDC only; any other there is the next top-up's.
      const put = held < amount ? held : amount;
      const fee = (await evm.estimateFeesPerGas()).maxFeePerGas;
      if (!(await this.evmGas((EVM_GAS.approve + EVM_GAS.deposit) * fee * 2n))) return;
      if (!(await this.approved(CORE_DEPOSIT_WALLET, put))) return;
      await evm.simulateContract({ account: P, address: CORE_DEPOSIT_WALLET, abi: DEPOSIT_WALLET_ABI, functionName: "deposit", args: [put, PERP_DEX] });
      await this.evmSend({ to: CORE_DEPOSIT_WALLET, data: encodeFunctionData({ abi: DEPOSIT_WALLET_ABI, functionName: "deposit", args: [put, PERP_DEX] }) }, (t) => (x.deposit = t));
    }
  }

  /** The one message an Elysium withdrawal sent, checked to pay `amount` USDC to the LP on HyperEVM and nothing else. */
  private messageOf(rc: TransactionReceipt, amount: bigint) {
    const sends = parseEventLogs({ abi: ARB_SYS_ABI, eventName: "L2ToL1Tx", logs: rc.logs.filter((l) => l.address.toLowerCase() === ARB_SYS) });
    if (sends.length !== 1) throw new Error(`Elysium tx ${rc.transactionHash} holds ${sends.length} withdrawals, expected 1`);
    const m = sends[0]!.args;
    const [token, , payee, paid] = decodeFunctionData({ abi: GATEWAY_ABI, data: m.data }).args;
    const g = this.elyGateway!;
    if (m.caller.toLowerCase() !== g.gateway.toLowerCase() || m.destination.toLowerCase() !== g.counterpart.toLowerCase())
      throw new Error(`Elysium tx ${rc.transactionHash} sends from ${m.caller} to ${m.destination}, not from the USDC gateway to its counterpart`);
    if (m.callvalue !== 0n || token.toLowerCase() !== EVM_USDC.toLowerCase() || payee.toLowerCase() !== this.o.account.address.toLowerCase() || paid !== amount)
      throw new Error(`Elysium tx ${rc.transactionHash} pays ${usd(paid)} of ${token} to ${payee}, not ${usd(amount)} USDC to the LP`);
    return m;
  }

  /**
   * The newest Elysium block the rollup has confirmed on HyperEVM, read from the confirmed assertion,
   * checked against the Elysium block and the outbox's stored root.
   */
  private async confirmedTip() {
    const { evm } = hyperEvm(this.o.account);
    const ely = this.o.elysium;
    const id = await evm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "latestConfirmed" });
    const at = (await evm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName: "getAssertion", args: [id] })).createdAtBlock;
    const logs = await evm.getContractEvents({ address: ROLLUP, abi: ROLLUP_ABI, eventName: "AssertionCreated", args: { assertionHash: id }, fromBlock: at, toBlock: at });
    if (logs.length !== 1) throw new Error(`found ${logs.length} AssertionCreated logs for the confirmed assertion ${id} in HyperEVM block ${at}`);
    const [blockHash, sendRoot] = logs[0]!.args.assertion!.afterState.globalState.bytes32Vals;
    const block = (await ely.request({ method: "eth_getBlockByHash", params: [blockHash, false] } as never)) as { sendCount?: Hex; sendRoot?: Hex } | null;
    if (!block?.sendCount || block.sendRoot?.toLowerCase() !== sendRoot.toLowerCase()) throw new Error(`Elysium block ${blockHash} does not carry the confirmed send root`);
    const stored = await evm.readContract({ address: OUTBOX, abi: OUTBOX_ABI, functionName: "roots", args: [sendRoot] });
    if (stored.toLowerCase() !== blockHash.toLowerCase()) throw new Error(`the outbox does not hold the confirmed send root ${sendRoot}`);
    return { sendCount: BigInt(block.sendCount), sendRoot };
  }
}

function readState(stateFile: string): State | null {
  const file = rebalanceFile(stateFile);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as State) : null;
}

/**
 * The LP's own moves under way. `sending`: funds are on their way, so nothing else should move the
 * LP's funds meanwhile (a withdrawal counts for its whole day: its USDC can reach HyperEVM at any
 * time); a deposit not seen after its hour does not.
 */
export function rebalanceMoves(stateFile: string): { what: string; sending: boolean }[] {
  const s = readState(stateFile);
  if (!s) return [];
  const out: { what: string; sending: boolean }[] = [];
  if (s.topUp) out.push({ what: `USDC to Elysium (${s.topUp.status})`, sending: s.topUp.status !== "unseen" });
  if (s.exit) out.push({ what: `USDC back from Elysium (${s.exit.exec ? "taking it from the outbox" : s.exit.status}, about a day)`, sending: true });
  if (s.hype) out.push({ what: "HYPE to Elysium for gas", sending: !s.hype.tx.mined });
  if (s.gas) out.push({ what: "HYPE to HyperEVM for gas", sending: true });
  if (s.approve) out.push({ what: "a USDC approval on HyperEVM", sending: true });
  return out;
}

/** The rebalancer's record as people read it: moves under way, the last ones, and the last look. */
export function rebalanceStatus(stateFile: string): string[] {
  const s = readState(stateFile);
  if (!s) return [];
  const when = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const out: string[] = [];
  if (s.seen) out.push(`STOCK ${s.seen.core} USDC on HyperCore, ${s.seen.usdc} USDC on Elysium, ${s.seen.hype} HYPE free for Elysium gas; spreads toCore ${s.seen.toCore} bps, toElysium ${s.seen.toElysium} bps (${when(s.seen.at)})`);
  if (s.topUp) out.push(`MOVING ${usd(BigInt(s.topUp.amount))} USDC from HyperCore to Elysium, ${s.topUp.status} since ${when(s.topUp.at)}${s.topUp.status === "unseen" ? " (not arrived after an hour; its ticket may need redeeming on Elysium)" : ""}`);
  if (s.exit) out.push(`MOVING ${usd(BigInt(s.exit.amount))} USDC from Elysium to HyperCore through the bridge, ${s.exit.status} since ${when(s.exit.at)} (about a day; no USDC moves to Elysium until it ends)${Date.now() - s.exit.at > 2 * DAY_MS ? "; over two days: the LP's log shows what it waits for" : ""}`);
  if (s.hype) out.push(`MOVING ${formatEther(BigInt(s.hype.value))} HYPE to Elysium for gas since ${when(s.hype.at)}`);
  for (const d of s.done.slice(0, 5)) out.push(`MOVED ${d.kind === "hype" ? `${formatEther(BigInt(d.amount))} HYPE to Elysium` : `${usd(BigInt(d.amount))} USDC ${d.kind === "topup" ? "to Elysium" : "to HyperCore"}`} at ${when(d.at)}${d.note ? ` (${d.note})` : ""}`);
  return out;
}
