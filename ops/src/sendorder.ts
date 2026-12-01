// Proves HyperCore's order rule for USDC sends on mainnet: once an account carried out a usdSend,
// a usdSend of it with an older nonce is refused, even a nonce never used. The test taker (T) sends
// P 0.01 USDC with a nonce 3 s ahead, then 0.01 with the current one, then a noop with an older
// nonce, which shows whether the rule covers every action or only sends. Moves at most 0.02 USDC
// from T to P, after the operator types "yes".
import { createInterface } from "node:readline/promises";
import { Clock, isStandard, signNoop, signUsdSend, submit, usdSend, withdrawable } from "@biloa/sdk";
import { formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { NET, addressOf, fail, keyOf, say } from "./common.js";

const AMOUNT = "0.01";
const answer = (e: unknown) => String((e as Error).message ?? e).slice(0, 300);

async function main() {
  const T = privateKeyToAccount(keyOf("taker"));
  const p = addressOf("lp");
  if (!(await isStandard(NET, T.address))) fail("T is not in standard mode");
  const perp = parseUnits(await withdrawable(NET, T.address), 8);
  if (perp < 2n * parseUnits(AMOUNT, 8)) fail(`T holds ${formatUnits(perp, 8)} USDC on perp, too little`);
  say(`PLAN T ${T.address} sends P ${p} ${AMOUNT} USDC with a nonce 3 s ahead, then ${AMOUNT} with an older, unused nonce (expected refused), then a noop with an older nonce`);
  if (!process.stdin.isTTY) fail("run this from a terminal: it asks before it moves funds");
  const rl = createInterface({ input: process.stdin });
  say("CONFIRM type yes and press Enter to send; anything else stops here");
  const asked = Date.now();
  const reply = await new Promise<string>((done) => {
    rl.on("line", (line) => {
      if (Date.now() - asked > 500) done(line.trim());
    });
    rl.once("close", () => fail("no answer; nothing sent"));
  });
  rl.removeAllListeners("close");
  rl.removeAllListeners("line");
  rl.close();
  if (reply !== "yes") fail("nothing sent");

  const clock = await Clock.of(NET);
  const older = clock.now(3);
  const newer = older + 3_000;
  const first = usdSend(NET, p, AMOUNT, newer);
  await submit(NET, first, first.time, await signUsdSend(T, first));
  say(`SEND_NEWER_OK nonce ${newer} accepted`);
  const second = usdSend(NET, p, AMOUNT, older);
  const refused = await submit(NET, second, second.time, await signUsdSend(T, second)).then(
    () => "",
    (e) => answer(e),
  );
  say(refused ? `SEND_OLDER_REFUSED nonce ${older}: ${refused}` : `SEND_OLDER_ACCEPTED nonce ${older}`);
  const noop = await submit(NET, { type: "noop" }, older + 1, await signNoop(T, NET, older + 1)).then(
    () => "",
    (e) => answer(e),
  );
  say(noop ? `NOOP_OLDER_REFUSED nonce ${older + 1}: ${noop}` : `NOOP_OLDER_ACCEPTED nonce ${older + 1}`);
  if (!refused.includes("Nonce already used")) fail("the order rule did not show: an older send was not refused as \"Nonce already used\"");
  // An older noop refused too would mean a floor for every action (kept claim and refund nonces
  // included), which ordering the sends alone would not fix.
  if (noop) fail("an older noop was refused too: the rule is not limited to sends");
  say("ORDER_RULE_OK an account's USDC sends must reach HyperCore in nonce order; other actions may keep older nonces");
  process.exitCode = 0;
}

process.exitCode = 1;
main().catch((e) => fail(`sendorder: ${answer(e).split("\n")[0]}`));
