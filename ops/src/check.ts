// Stage 3a: creates the mainnet keys (deployer, LP, test taker) once, and checks on chain every
// mainnet address the later stages use. Moves no funds and prints no key.
import { info, spotUsdc, withdrawable } from "@biloa/sdk";
import { type Address, erc20Abi, formatEther, parseAbi } from "viem";
import {
  BRIDGE,
  CORE_DEPOSIT_WALLET,
  DIR,
  ELYSIUM_CHAIN_ID,
  ELYSIUM_ROUTER,
  ELYSIUM_USDC,
  EVM_ROUTER,
  EVM_USDC,
  FEE_RECIPIENT,
  HYPEREVM_CHAIN_ID,
  INBOX,
  NET,
  OUTBOX,
  ROLES,
  ROLLUP,
  addressOf,
  elysium,
  ensureKey,
  fail,
  hyperEvm,
  say,
} from "./common.js";

const ROLLUP_ABI = parseAbi([
  "function chainId() view returns (uint256)",
  "function bridge() view returns (address)",
  "function outbox() view returns (address)",
  "function confirmPeriodBlocks() view returns (uint64)",
]);
const INBOX_ABI = parseAbi(["function bridge() view returns (address)"]);
const BRIDGE_ABI = parseAbi(["function rollup() view returns (address)"]);
const ROUTER_ABI = parseAbi([
  "function inbox() view returns (address)",
  "function counterpartGateway() view returns (address)",
  "function getGateway(address token) view returns (address)",
  "function calculateL2TokenAddress(address l1Token) view returns (address)",
]);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** The step running now, named in any failure. */
let step = "keys";
const expect = (what: string, got: string, want: string) => {
  if (!same(got, want)) fail(`${what} is ${got}, expected ${want}`);
};

async function main() {
  for (const role of ROLES) if (ensureKey(role)) say(`KEY_CREATED ${role} in ${DIR} (0600)`);
  const addr = Object.fromEntries(ROLES.map((r) => [r, addressOf(r)])) as Record<(typeof ROLES)[number], Address>;
  if (new Set(Object.values(addr).map((a) => a.toLowerCase())).size !== ROLES.length) fail("two roles share an address");
  say(`KEYS_OK deployer ${addr.deployer} lp ${addr.lp} taker ${addr.taker}`);

  // --- Elysium mainnet ---
  step = "Elysium";
  const ely = elysium().publicClient;
  if ((await ely.getChainId()) !== ELYSIUM_CHAIN_ID) fail("the Elysium RPC is not mainnet 99901");
  const token = async (client: typeof ely, address: Address) => ({
    symbol: await client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
    decimals: await client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
  });
  const elyUsdc = await token(ely, ELYSIUM_USDC);
  if (elyUsdc.symbol !== "USDC" || elyUsdc.decimals !== 6) fail(`Elysium USDC is ${elyUsdc.symbol} with ${elyUsdc.decimals} decimals`);
  say(`ELYSIUM_OK chain ${ELYSIUM_CHAIN_ID}, USDC ${ELYSIUM_USDC} (6 decimals)`);

  // --- HyperEVM and the rollup's contracts there ---
  step = "HyperEVM and the rollup";
  const evm = hyperEvm().publicClient;
  if ((await evm.getChainId()) !== HYPEREVM_CHAIN_ID) fail("the HyperEVM RPC is not mainnet 999");
  const evmUsdc = await token(evm, EVM_USDC);
  if (evmUsdc.symbol !== "USDC" || evmUsdc.decimals !== 6) fail(`HyperEVM USDC is ${evmUsdc.symbol} with ${evmUsdc.decimals} decimals`);
  const rollup = <T>(functionName: "chainId" | "bridge" | "outbox" | "confirmPeriodBlocks") =>
    evm.readContract({ address: ROLLUP, abi: ROLLUP_ABI, functionName }) as Promise<T>;
  if ((await rollup<bigint>("chainId")) !== BigInt(ELYSIUM_CHAIN_ID)) fail("the rollup is not Elysium mainnet's");
  expect("rollup bridge", await rollup<Address>("bridge"), BRIDGE);
  expect("rollup outbox", await rollup<Address>("outbox"), OUTBOX);
  expect("inbox bridge", await evm.readContract({ address: INBOX, abi: INBOX_ABI, functionName: "bridge" }), BRIDGE);
  expect("bridge rollup", await evm.readContract({ address: BRIDGE, abi: BRIDGE_ABI, functionName: "rollup" }), ROLLUP);
  const router = <T>(functionName: "inbox" | "counterpartGateway" | "getGateway" | "calculateL2TokenAddress", args: Address[] = []) =>
    evm.readContract({ address: EVM_ROUTER, abi: ROUTER_ABI, functionName, args } as never) as Promise<T>;
  expect("HyperEVM router inbox", await router<Address>("inbox"), INBOX);
  expect("HyperEVM router counterpart", await router<Address>("counterpartGateway"), ELYSIUM_ROUTER);
  expect("Elysium router counterpart", await ely.readContract({ address: ELYSIUM_ROUTER, abi: ROUTER_ABI, functionName: "counterpartGateway" }), EVM_ROUTER);
  expect("Elysium token for HyperEVM USDC", await router<Address>("calculateL2TokenAddress", [EVM_USDC]), ELYSIUM_USDC);
  const gateway = await router<Address>("getGateway", [EVM_USDC]);
  say(`BRIDGE_OK rollup ${ROLLUP} (chain ${ELYSIUM_CHAIN_ID}), inbox, outbox, routers both ways; HyperEVM USDC ${EVM_USDC} -> Elysium USDC through gateway ${gateway}`);

  // Withdrawals from Elysium wait at least the challenge period, counted in HyperEVM blocks, and
  // also for the next assertion to be posted.
  step = "challenge period";
  const period = await rollup<bigint>("confirmPeriodBlocks");
  const head = await evm.getBlock();
  const back = await evm.getBlock({ blockNumber: head.number - 2000n });
  const perBlock = Number(head.timestamp - back.timestamp) / 2000;
  const optional = async (fn: string) =>
    evm.readContract({ address: ROLLUP, abi: parseAbi([`function ${fn}() view returns (uint256)`]), functionName: fn } as never).then(String, () => "not readable");
  say(
    `CHALLENGE_PERIOD at least ${period} HyperEVM blocks, about ${((Number(period) * perBlock) / 3600).toFixed(1)} h at ${perBlock.toFixed(2)} s per block; ` +
      `minimumAssertionPeriod ${await optional("minimumAssertionPeriod")}, challengeGracePeriodBlocks ${await optional("challengeGracePeriodBlocks")}`,
  );

  // --- HyperCore: its USDC must be linked to Circle's USDC on HyperEVM, and HYPE must trade against USDC ---
  step = "HyperCore";
  const meta = (await info(NET, { type: "spotMeta" })) as {
    tokens: { name: string; index: number; tokenId: string; evmContract?: { address: string } | null }[];
    universe: { name: string; index: number; tokens: number[] }[];
  };
  const usdc = meta.tokens.find((t) => t.name === "USDC");
  const hype = meta.tokens.filter((t) => t.name === "HYPE");
  // Two docs say spotMeta names Circle's CoreDepositWallet here; the USDC token itself is accepted too.
  if (!usdc) fail("spotMeta has no USDC");
  const linked = usdc.evmContract?.address ?? "none";
  if (!same(linked, CORE_DEPOSIT_WALLET) && !same(linked, EVM_USDC)) fail(`HyperCore USDC is linked to ${linked}, neither CoreDepositWallet ${CORE_DEPOSIT_WALLET} nor USDC ${EVM_USDC}`);
  if (!(await evm.getCode({ address: CORE_DEPOSIT_WALLET }))) fail(`no contract at CoreDepositWallet ${CORE_DEPOSIT_WALLET} on HyperEVM`);
  if (hype.length !== 1) fail("spotMeta has no single HYPE token");
  const pair = meta.universe.find((u) => u.tokens[0] === hype[0]!.index && u.tokens[1] === usdc.index);
  if (!pair) fail("no HYPE/USDC spot pair on HyperCore");
  const mids = (await info(NET, { type: "allMids" })) as Record<string, string>;
  say(`HYPERCORE_OK USDC linked to ${same(linked, CORE_DEPOSIT_WALLET) ? "CoreDepositWallet" : "USDC"} ${linked}; HYPE/USDC spot pair ${pair.name} (mid ${mids[pair.name]}), HYPE perp mid ${mids.HYPE}`);

  // --- where each account stands; none should hold anything yet ---
  step = "accounts";
  for (const role of ROLES) {
    const a = addr[role];
    const mode = await info(NET, { type: "userAbstraction", user: a.toLowerCase() });
    const [perp, spot] = [await withdrawable(NET, a), await spotUsdc(NET, a)];
    const [onEly, onEvm] = [await ely.getBalance({ address: a }), await evm.getBalance({ address: a })];
    const usdcEly = await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [a] });
    say(`ACCOUNT ${role} ${a}: HyperCore ${mode}, perp ${perp}, spot ${spot} USDC; Elysium ${formatEther(onEly)} HYPE, ${Number(usdcEly) / 1e6} USDC; HyperEVM ${formatEther(onEvm)} HYPE`);
  }
  say(`FEE_RECIPIENT ${FEE_RECIPIENT} (the operator's own wallet, fixed at deploy)`);
  say(`FUND_NEXT send 501 USDC on HyperCore (Hyperliquid, from the operator's own account) to the LP ${addr.lp}; 1 USDC goes to the new-account fee`);
  say("BILOA_CHECK_OK");
}

main().catch((e) => {
  const err = e as { shortMessage?: string; message?: string; details?: string; status?: number };
  const text = [err.shortMessage ?? err.message ?? String(e), err.details, err.status && `HTTP ${err.status}`].filter(Boolean).join(" | ");
  fail(`check (${step}): ${text.replace(/\s+/g, " ").slice(0, 400)}`);
});
