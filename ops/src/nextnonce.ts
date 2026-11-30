// Stage 3l evidence: a claim refused in a new escrow's first seconds holds its nonce back for
// minutes. Each claim is now pre-signed for its next nonces too; this shows on mainnet that the
// next nonce (one more than the refused one) goes through. A test escrow of P and T: a claim on
// nonce n right after the conversion, then n + 1 after CLAIM_RETRY_MS. Nothing moves before "yes".
import { createInterface } from "node:readline/promises";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import {
  CLAIM_NONCES,
  CLAIM_RETRY_MS,
  Clock,
  claimNonces,
  isWait,
  multiSigSigners,
  openEscrow,
  sendUsdc,
  signInner,
  submitTransfer,
  withdrawable,
} from "@biloa/sdk";
import { type Address, type Hex, parseUnits } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DIR, NET, fail, keyOf, say } from "./common.js";

const TEST_KEY = `${DIR}/test-escrow-3l.key`;
const STEP = "0.1";
const u8 = (v: string) => parseUnits(v, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = privateKeyToAccount(keyOf("lp"));
const T = privateKeyToAccount(keyOf("taker"));
const users = [P.address, T.address];

/** A transfer of STEP from the escrow to P, led by P, on `nonce`; null when accepted. */
async function send(escrow: Address, nonce: number): Promise<string | null> {
  const action = sendUsdc(NET, P.address, STEP, nonce);
  const signatures = [await signInner(P, action, escrow, P.address), await signInner(T, action, escrow, P.address)];
  try {
    await submitTransfer({ network: NET, leader: P, escrow, users, action, signatures });
    return null;
  } catch (e) {
    if (!String(e).startsWith("Error: HyperCore refused")) throw e;
    return String(e).replace(/^Error: /, "").slice(0, 300);
  }
}
function key(path: string): Hex {
  const k = readFileSync(path, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) fail(`${path} is not a key`);
  return k as Hex;
}

if (u8(await withdrawable(NET, P.address)) < u8("2.5")) fail("P holds less than 2.5 USDC for the test escrow");
say(`PLAN test escrow (users P and T): P sends 2 USDC (HyperCore keeps 1 for the new account), ${STEP} USDC back to P on nonce n at once and, if refused, on n + 1, n + 2, n + 3 every ${CLAIM_RETRY_MS / 1000} s; then the rest back to P; it costs P 1 USDC`);
if (!process.stdin.isTTY) fail("run this from a terminal: the stage asks before it moves funds");
const rl = createInterface({ input: process.stdin });
say("CONFIRM type yes and press Enter to go ahead; anything else stops here");
const asked = Date.now();
const answer = await new Promise<string>((done) => {
  // Lines typed before the plan was shown arrive at once; only an answer typed after it counts.
  rl.on("line", (line) => {
    if (Date.now() - asked > 500) done(line.trim());
  });
  rl.once("close", () => fail("no answer; stopped before anything was sent"));
});
rl.removeAllListeners("close");
rl.removeAllListeners("line");
rl.close();
if (answer !== "yes") fail("stopped before anything was sent");

// A test escrow used up by an earlier run (converted and empty) is kept aside; this run opens a new one.
if (existsSync(TEST_KEY)) {
  const old = privateKeyToAccount(key(TEST_KEY)).address;
  if ((await multiSigSigners(NET, old)) && u8(await withdrawable(NET, old)) === 0n) renameSync(TEST_KEY, `${TEST_KEY}.${Date.now()}.used`);
}
if (!existsSync(TEST_KEY)) {
  // Written whole, then linked into place: the key file is never empty or replaced.
  const tmp = `${TEST_KEY}.tmp`;
  if (existsSync(tmp)) unlinkSync(tmp);
  const fd = openSync(tmp, "wx", 0o600);
  writeSync(fd, `${generatePrivateKey()}\n`);
  fsyncSync(fd);
  closeSync(fd);
  linkSync(tmp, TEST_KEY);
  unlinkSync(tmp);
}
const clock = await Clock.of(NET);
const escrowKey = key(TEST_KEY);
const escrow = privateKeyToAccount(escrowKey).address;
const fresh = !(await multiSigSigners(NET, escrow));
// Picked before the conversion and kept from the clock, as a claim's nonces are.
const nonces = claimNonces(clock.now(CLAIM_NONCES));
await openEscrow({ network: NET, funder: P, escrowKey, users: [P.address, T.address], amount: "1", clock, log: say });
const converted = Date.now();
const age = () => `${Math.round((Date.now() - converted) / 1000)} s after the conversion`;
let verdict = "NEXT_NONCE_UNPROVEN";
if (fresh) {
  const r0 = await send(escrow, nonces[0]!);
  say(`TRY nonce n, ${age()}: ${r0 ?? "accepted"}`);
  if (r0 !== null && !isWait(new Error(r0))) fail("nonce n was refused for another reason");
  if (r0 !== null) {
    // As the claim loops do: the next nonce every CLAIM_RETRY_MS while HyperCore asks to wait.
    for (let k = 1; k < nonces.length && verdict !== "NEXT_NONCE_PROVEN"; k++) {
      await sleep(CLAIM_RETRY_MS);
      const r = await send(escrow, nonces[k]!);
      say(`TRY nonce n + ${k}, ${age()}: ${r ?? "accepted"}`);
      if (r === null) verdict = "NEXT_NONCE_PROVEN";
      else if (!isWait(new Error(r))) fail(`nonce n + ${k} was refused for another reason`);
    }
    if (verdict !== "NEXT_NONCE_PROVEN") fail("every next nonce was refused after a refused first claim");
  }
  const r2 = await send(escrow, nonces[0]!);
  say(`TRY nonce n again, ${age()}: ${r2 ?? "accepted"}`);
}
await sleep(3_000);
const rest = await withdrawable(NET, escrow);
if (u8(rest) > 0n) {
  const action = sendUsdc(NET, P.address, rest, clock.now());
  const signatures = [await signInner(P, action, escrow, P.address), await signInner(T, action, escrow, P.address)];
  await submitTransfer({ network: NET, leader: P, escrow, users, action, signatures });
  for (let i = 0; i < 45 && u8(await withdrawable(NET, escrow)) > 0n; i++) await sleep(2_000);
  if (u8(await withdrawable(NET, escrow)) > 0n) fail(`the test escrow still holds USDC; its key stays in ${TEST_KEY}`);
  say(`DRAIN test ${rest} USDC back to P`);
}
say(`${verdict} ${verdict === "NEXT_NONCE_PROVEN" ? "a refused claim's next nonce went through" : "nonce n was not refused, so the next-nonce path was not exercised"}`);
say("BILOA_NEXT_NONCE_DONE");
