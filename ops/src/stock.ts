// P keeping its own stock (lp/src/rebalance.ts), seen from outside. "quotes check|show": asks P
// through its listed endpoint for 100 USDC each way, as a taker does, and compares the spread each
// answer implies with the one P's stock calls for (no swap open); "check" fails on a difference or
// when the stock calls for no skew. "follow <state file>": prints P's record as it
// changes until its top-up has landed. "status <state file>": prints the record once. "plan
// <share>": what P would move first at that share, from its balances now. Moves nothing: a
// quote holds no funds.
import { existsSync, readFileSync } from "node:fs";
import { Clock, REGISTRY_ABI, type TakerBase, elysiumMainnet, elysiumTransport, lpTransport, quoteFrom, withdrawable } from "@biloa/sdk";
import { secret } from "@biloa/lp/dist/src/config.js";
import { skewedSpreads } from "@biloa/lp/dist/src/engine.js";
import { nextMove, rebalanceFile, rebalanceStatus } from "@biloa/lp/dist/src/rebalance.js";
import { type Address, createPublicClient, erc20Abi, formatUnits, parseUnits } from "viem";
import { DIR, ELYSIUM_CHAIN_ID, ELYSIUM_USDC, NET, addressOf, elysium, fail, keyOf, say } from "./common.js";

const SIZE = "100";
const FOLLOW_MS = 50 * 60_000;
const P_STATE = "/var/lib/private/biloa-lp/lp-state.json";

type Moves = { topUp?: { amount: string; status: string; left?: boolean; sent?: unknown }; exit?: { amount: string; status: string }; done: { kind: string; at: number; note?: string }[] };
const record = (stateFile: string): Moves | null => (existsSync(rebalanceFile(stateFile)) ? (JSON.parse(readFileSync(rebalanceFile(stateFile), "utf8")) as Moves) : null);

async function quotes(mode: string) {
  if (mode !== "check" && mode !== "show") fail("usage: stock.js quotes check|show");
  const cfg = JSON.parse(readFileSync(`${DIR}/lp.json`, "utf8")) as { spreadBps: number; rebalance?: { share: number } | null };
  if (!cfg.rebalance) fail(`${DIR}/lp.json has no rebalance settings`);
  const d = JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { registry: Address; lock: Address };
  const P = addressOf("lp");
  const url = secret("/etc/biloa/rpc_url");
  const ely = createPublicClient({ chain: elysiumMainnet(url), transport: elysiumTransport(url) });
  const endpoint = await ely.readContract({ address: d.registry, abi: REGISTRY_ABI, functionName: "endpointOf", args: [P] });
  if (!endpoint) fail(`P ${P} is not listed`);
  const t = elysium(keyOf("taker"));
  const taker: TakerBase = {
    network: NET,
    coreKey: keyOf("taker"),
    elysium: t.wallet!,
    publicClient: t.publicClient,
    lock: d.lock,
    clock: await Clock.of(NET),
    log: () => undefined,
    journal: `${DIR}/taker-journal.json`,
  };
  const send = lpTransport(endpoint, { chainId: ELYSIUM_CHAIN_ID, lock: d.lock, lp: P });
  // P's stock as its engine counts it with no swap open: its balances on each side, and its moves on their way.
  const stock = async () => {
    const r = record(P_STATE);
    const core = parseUnits(await withdrawable(NET, P), 6);
    const usdc = await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P] });
    const toCore = r?.exit ? BigInt(r.exit.amount) : 0n;
    // A top-up counts as on its way once its USDC left HyperCore perp; a withdrawal being sent is set aside on Elysium.
    const toElysium = r?.topUp && (r.topUp.status !== "moving" || r.topUp.left || r.topUp.sent) ? BigInt(r.topUp.amount) : 0n;
    const held = r?.exit?.status === "sending" ? BigInt(r.exit.amount) : 0n;
    const free = usdc > held ? usdc - held : 0n;
    return { core, usdc, key: JSON.stringify([r?.topUp, r?.exit, String(core), String(usdc)]), want: skewedSpreads(BigInt(cfg.spreadBps), core + toCore, free + toElysium, cfg.rebalance!.share) };
  };
  const before = await stock();
  say(`FUNDS P HyperCore perp ${formatUnits(before.core, 6)} USDC, Elysium ${formatUnits(before.usdc, 6)} USDC; at a ${cfg.rebalance.share}% Elysium share the stock calls for toCore ${before.want.toCore} bps, toElysium ${before.want.toElysium} bps`);
  // The spread an answer implies, by the LP's own pricing: toCore prices the amount less the
  // escrow's 0.01 activation and adds BiloaLock's 3 bps; toElysium takes the spread off the amount.
  const base = parseUnits(SIZE, 6) - parseUnits("0.01", 6);
  const got: { toCore?: number; toElysium?: number } = {};
  for (const dir of ["toCore", "toElysium"] as const) {
    const q = await quoteFrom(taker, send, dir, ELYSIUM_USDC, SIZE);
    const amount = Number(BigInt(q.amount));
    got[dir] = dir === "toCore" ? Math.round((amount * 9997) / Number(base) - 10_000) : Math.round(10_000 - (amount * 10_000) / Number(parseUnits(SIZE, 6)));
    say(`QUOTE ${dir} ${SIZE} USDC: ${formatUnits(BigInt(q.amount), 6)} USDC on Elysium, ${got[dir]} bps`);
  }
  const after = await stock();
  const close = (a: number, b: bigint) => Math.abs(a - Number(b)) <= 1;
  const same = close(got.toCore!, before.want.toCore) && close(got.toElysium!, before.want.toElysium);
  const skewed = before.want.toCore !== before.want.toElysium;
  if (mode === "show") return say(same ? `SKEW_MATCHES the quotes take what the stock calls for${skewed ? "" : " (no skew now)"}` : "SKEW_DIFFERS the stock moved while quoting (a move under way); not checked");
  if (before.key !== after.key) fail("P's stock changed while quoting; run the check again");
  if (!same) fail(`the quotes take toCore ${got.toCore} and toElysium ${got.toElysium} bps; the stock calls for ${before.want.toCore} and ${before.want.toElysium}`);
  if (!skewed) fail("the stock calls for no skew, so this shows nothing");
  say(`SKEW_OK ${before.want.toCore > before.want.toElysium ? "HyperCore" : "Elysium"} is short: draining it costs more, refilling it less, as the stock calls for`);
}

async function follow(stateFile: string) {
  const started = Date.now();
  let shown = "";
  for (;;) {
    const lines = rebalanceStatus(stateFile);
    const text = lines.filter((l) => !l.startsWith("STOCK")).join("\n");
    if (text !== shown) {
      for (const l of lines) say(`  ${l}`);
      shown = text;
    }
    const s = record(stateFile);
    if (s?.topUp?.status === "unseen") fail("the top-up has not arrived on Elysium in an hour; see journalctl -u biloa-lp");
    const last = s?.done.find((d) => d.kind === "topup");
    if (s && !s.topUp && last && last.at > started - FOLLOW_MS) {
      if (last.note) fail(`the top-up ended: ${last.note}`);
      say("TOPUP_LANDED");
      return;
    }
    if (Date.now() - started > FOLLOW_MS) fail("no top-up has landed in 50 minutes; see journalctl -u biloa-lp");
    await new Promise((r) => setTimeout(r, 15_000));
  }
}

/** The first move P would make at `share`, with no swap open; fails when it would make none. */
async function plan(share: number) {
  if (!(share >= 10 && share <= 90)) fail("usage: stock.js plan <share from 10 to 90>");
  const cfg = JSON.parse(readFileSync(`${DIR}/lp.json`, "utf8")) as { minUsdc: string; maxUsdc: string };
  const P = addressOf("lp");
  const url = secret("/etc/biloa/rpc_url");
  const ely = createPublicClient({ chain: elysiumMainnet(url), transport: elysiumTransport(url) });
  const core = parseUnits(await withdrawable(NET, P), 6);
  const usdc = await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P] });
  const move = nextMove(
    { core, usdc, freeCore: core, freeUsdc: usdc, toCore: 0n, toElysium: 0n, share, minUsdc: parseUnits(cfg.minUsdc, 6), maxUsdc: parseUnits(cfg.maxUsdc, 6), withdraw: true },
    0,
  );
  say(`FUNDS P HyperCore perp ${formatUnits(core, 6)} USDC, Elysium ${formatUnits(usdc, 6)} USDC`);
  if (!move || move.kind !== "topup") fail(`at a ${share}% share P would not top Elysium up now`);
  say(`PLAN_MOVE at ${share}% P moves ${formatUnits(move.amount, 6)} USDC from HyperCore to Elysium`);
}

const [mode, arg] = process.argv.slice(2);
const run = mode === "plan" ? plan(Number(arg)) : mode === "quotes" ? quotes(arg ?? "") : mode === "follow" ? follow(arg ?? P_STATE) : mode === "status" ? Promise.resolve(rebalanceStatus(arg ?? P_STATE).forEach((l) => say(l))) : fail("usage: stock.js plan <share> | quotes check|show | follow [state file] | status [state file]");
run.catch((e) =>
  fail(`stock: ${String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split("\n")[0]}`),
);
