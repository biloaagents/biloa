// Stage 3e check: the mainnet LP is listed in BiloaRegistry at its public endpoint, quotes USDC
// both ways through it to the test taker (T) and refuses HYPE. Moves nothing: a quote holds no funds.
import { readFileSync } from "node:fs";
import { Clock, HYPE, REGISTRY_ABI, type TakerBase, lpTransport, quoteFrom, spotUsdc, withdrawable } from "@biloa/sdk";
import { type Address, erc20Abi, formatEther, formatUnits } from "viem";
import { DIR, ELYSIUM_CHAIN_ID, ELYSIUM_USDC, NET, addressOf, elysium, fail, keyOf, say } from "./common.js";

async function main() {
  const endpoint = process.argv[2];
  if (!endpoint) fail("usage: lpcheck.js <endpoint>");
  const d = JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { registry: Address; lock: Address };
  const P = addressOf("lp");
  const ely = elysium().publicClient;
  const listed = await ely.readContract({ address: d.registry, abi: REGISTRY_ABI, functionName: "endpointOf", args: [P] });
  if (listed !== endpoint) fail(`the registry lists ${JSON.stringify(listed)} for the LP, expected ${endpoint}`);
  const count = await ely.readContract({ address: d.registry, abi: REGISTRY_ABI, functionName: "count" });
  say(`LISTED_OK LP ${P} at ${endpoint} in BiloaRegistry ${d.registry} (${count} LPs listed)`);

  // Quotes as the test taker, through Cloudflare, exactly as a taker asks.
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
  for (const dir of ["toCore", "toElysium"] as const) {
    const q = await quoteFrom(taker, send, dir, ELYSIUM_USDC, "10");
    say(`QUOTE_OK ${dir} 10 USDC: ${formatUnits(BigInt(q.amount), 6)} USDC on Elysium`);
  }
  const hype = await quoteFrom(taker, send, "toElysium", HYPE, "10").then(
    () => "quoted",
    (e) => String((e as Error).message),
  );
  if (!hype.includes("this LP swaps USDC only")) fail(`a HYPE quote was not refused as USDC-only: ${hype.slice(0, 160)}`);
  say("USDC_ONLY_OK the LP refuses HYPE");

  const usdc = await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P] });
  say(
    `LP_FUNDS HyperCore perp ${await withdrawable(NET, P)} USDC (spot ${await spotUsdc(NET, P)}); ` +
      `Elysium ${formatUnits(usdc, 6)} USDC, ${formatEther(await ely.getBalance({ address: P }))} HYPE for gas`,
  );
}

main().catch((e) => fail(`lpcheck: ${String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split("\n")[0]}`));
