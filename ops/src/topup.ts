// P's capital after the operator sent it more USDC on HyperCore. "fund" (P stopped): splits the
// capital between HyperCore and Elysium with the LP's own funding step, after a yes. "quotes" (P
// running): asks P through its listed endpoint for 10, 100 and 200 USDC each way, as a taker does,
// and checks each answer against what P's balances can cover. A quote sets nothing aside.
import { mkdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Clock, REGISTRY_ABI, type TakerBase, elysiumMainnet, elysiumTransport, lpTransport, quoteFrom, spotUsdc, withdrawable } from "@biloa/sdk";
import { fund } from "@biloa/lp/dist/src/fund.js";
import { type Address, createPublicClient, erc20Abi, formatEther, formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { secret } from "@biloa/lp/dist/src/config.js";
import { DIR, ELYSIUM_CHAIN_ID, ELYSIUM_USDC, NET, addressOf, elysium, fail, keyOf, say } from "./common.js";

const P_ADDRESS = "0x616A48c68DB7F359f38dcd02b467794a1C04bC20";
const SHARE = 50;
const FUND_DIR = `${DIR}/topup`;

async function confirm(what: string): Promise<boolean> {
  if (!process.stdin.isTTY) fail("run this from a terminal: it asks before it moves funds");
  say(`CONFIRM type yes and press Enter to ${what}; anything else stops here`);
  const rl = createInterface({ input: process.stdin });
  const asked = Date.now();
  // Lines typed before the plan was shown arrive at once; only an answer typed after it counts.
  const answer = await new Promise<string>((done) => {
    rl.on("line", (l) => Date.now() - asked > 500 && done(l.trim()));
    rl.on("close", () => done(""));
  });
  rl.close();
  return answer === "yes";
}

/** Elysium reads and sends through P's own RPC with the public RPC as its fallback, as the LP does. */
function elysiumClient() {
  const url = secret("/etc/biloa/rpc_url");
  return createPublicClient({ chain: elysiumMainnet(url), transport: elysiumTransport(url) });
}

async function sides(P: Address) {
  const ely = elysiumClient();
  const core = parseUnits(await withdrawable(NET, P), 6);
  const usdc = await ely.readContract({ address: ELYSIUM_USDC, abi: erc20Abi, functionName: "balanceOf", args: [P] });
  say(`FUNDS P HyperCore perp ${formatUnits(core, 6)}, spot ${await spotUsdc(NET, P)} USDC; Elysium ${formatUnits(usdc, 6)} USDC, ${formatEther(await ely.getBalance({ address: P }))} HYPE`);
  return { core, usdc };
}

async function main() {
  const mode = process.argv[2];
  const P = addressOf("lp");
  if (P !== P_ADDRESS) fail(`${DIR}/lp.key is ${P}, not P ${P_ADDRESS}`);
  const cfg = JSON.parse(readFileSync(`${DIR}/lp.json`, "utf8")) as { minUsdc: string };
  if (mode === "fund") {
    mkdirSync(FUND_DIR, { recursive: true, mode: 0o700 });
    const r = await fund({
      account: privateKeyToAccount(keyOf("lp")),
      elysium: elysiumClient(),
      clock: await Clock.of(NET),
      dir: FUND_DIR,
      elysiumShare: SHARE,
      minUsdc: cfg.minUsdc,
      say,
      confirm: () => confirm("move these funds"),
    });
    if (r === "declined") fail("no funds moved");
    say(`TOPUP_FUND_${r.toUpperCase()}`);
    await sides(P);
    return;
  }
  if (mode !== "quotes") fail("usage: topup.js fund|quotes");
  const d = JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { registry: Address; lock: Address };
  const ely = elysium().publicClient;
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
  const have = await sides(P);
  const one = parseUnits("1", 6);
  let wrong = 0;
  for (const dir of ["toCore", "toElysium"] as const) {
    // toCore draws on HyperCore perp, toElysium on Elysium USDC; within 1 USDC of the size either answer is fair.
    const side = dir === "toCore" ? have.core : have.usdc;
    say(`CAPACITY ${dir} up to about ${formatUnits(side, 6)} USDC`);
    for (const usdc of ["10", "100", "200"]) {
      const size = parseUnits(usdc, 6);
      const expect = side >= size + one ? "served" : side < size - one ? "refused" : "either";
      let got: string;
      try {
        const q = await quoteFrom(taker, send, dir, ELYSIUM_USDC, usdc);
        got = "served";
        say(`QUOTE_OK ${dir} ${usdc} USDC: ${formatUnits(BigInt(q.amount), 6)} USDC on Elysium`);
      } catch (e) {
        got = "refused";
        say(`QUOTE_REFUSED ${dir} ${usdc} USDC: ${String((e as Error).message).split("\n")[0]!.slice(0, 160)}`);
      }
      if (expect !== "either" && got !== expect) {
        wrong++;
        say(`  MISMATCH ${dir} ${usdc} USDC was ${got}; P's balance says it should be ${expect}`);
      }
    }
  }
  if (wrong) fail(`${wrong} answer(s) disagree with P's balances`);
  say("QUOTES_MATCH every answer agrees with P's balances");
}

main().catch((e) => fail(`topup: ${String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split("\n")[0]}`));
