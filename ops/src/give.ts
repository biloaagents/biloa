// Sends USDC from the LP (P) to another account on HyperCore: give.js <address> <usdc>. It prints
// the plan and moves nothing until the operator types "yes". The stage stops P's service first, so
// this send never races the LP for a nonce.
import { createInterface } from "node:readline/promises";
import { Clock, heldUsdc, isStandard, signUsdSend, submit, usdSend, withdrawable } from "@biloa/sdk";
import { type Address, formatUnits, isAddress, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { NET, fail, keyOf, say } from "./common.js";

async function main() {
  const [to, usdc] = process.argv.slice(2);
  if (!to || !isAddress(to, { strict: false }) || !usdc || !/^\d+(\.\d{1,6})?$/.test(usdc)) fail("usage: give.js <address> <usdc>");
  const P = privateKeyToAccount(keyOf("lp"));
  if (to.toLowerCase() === P.address.toLowerCase()) fail("that is P itself");
  const amount = parseUnits(usdc, 8);
  if (!(await isStandard(NET, P.address))) fail("P is not in standard mode");
  const perp = parseUnits(await withdrawable(NET, P.address), 8);
  const fresh = (await heldUsdc(NET, to as Address)) === 0n;
  // A send to a new account pays HyperCore's 1 USDC account fee.
  if (perp < amount + parseUnits("1", 8)) fail(`P holds ${formatUnits(perp, 8)} USDC on perp, too little to send ${usdc}`);
  say(`PLAN P ${P.address} sends ${usdc} USDC to ${to} on HyperCore${fresh ? " (it holds no USDC now: if it was never opened, 1 USDC goes to HyperCore's account fee)" : ""}; P keeps about ${formatUnits(perp - amount, 8)}`);
  if (!process.stdin.isTTY) fail("run this from a terminal: it asks before it moves funds");
  const rl = createInterface({ input: process.stdin });
  say("CONFIRM type yes and press Enter to send; anything else stops here");
  const asked = Date.now();
  const answer = await new Promise<string>((done) => {
    // Lines typed before the plan was shown arrive at once; only an answer typed after it counts.
    rl.on("line", (line) => {
      if (Date.now() - asked > 500) done(line.trim());
    });
    rl.once("close", () => fail("no answer; nothing sent"));
  });
  rl.removeAllListeners("close");
  rl.removeAllListeners("line");
  rl.close();
  if (answer !== "yes") fail("nothing sent");
  const before = await heldUsdc(NET, to as Address);
  const clock = await Clock.of(NET);
  const m = usdSend(NET, to as Address, usdc, clock.now());
  await submit(NET, m, m.time, await signUsdSend(P, m));
  for (const end = Date.now() + 60_000; (await heldUsdc(NET, to as Address)) <= before; await new Promise((r) => setTimeout(r, 3_000))) {
    if (Date.now() > end) fail("the USDC has not arrived after a minute; check both accounts before sending again");
  }
  say(`GIVE_OK ${to} holds ${formatUnits(await heldUsdc(NET, to as Address), 8)} USDC on HyperCore`);
  process.exitCode = 0;
}

process.exitCode = 1;
main().catch((e) => fail(`give: ${String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split("\n")[0]}`));
