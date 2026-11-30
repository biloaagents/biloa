// Stage 3h. Mainnet HyperCore refused the first claim of both 3f test swaps with "Multisig
// conversion too recent", a rule testnet never showed. Evidence first: (1) each refused claim is
// sent again with its own nonce, (2) a test escrow of the operator's own measures the rule:
// a nonce picked before the conversion, a fresh one right after, and fresh ones until accepted.
// Then both escrows go to their rightful owners (the LP for A, T for B) with fresh nonces; the
// operator holds both escrow keys, so no adaptor signature is needed. Nothing moves before "yes";
// "GO" is printed right after it, so the stage keeps the LP stopped once anything may have moved.
import { createInterface } from "node:readline/promises";
import { chownSync, closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import {
  Clock,
  LockState,
  type ToCoreRecord,
  multiSigSigners,
  openEscrow,
  readJournal,
  readLock,
  saveRecord,
  sendUsdc,
  signInner,
  submitTransfer,
  withdrawable,
} from "@biloa/sdk";
import { type Address, type Hex, formatUnits, parseUnits } from "viem";
import { type LocalAccount, generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DIR, NET, elysium, fail, keyOf, say } from "./common.js";

const A_ID = "b1d733fd76e5a93c6288bcc12fa85eb6"; // toElysium: the escrow is the LP's
const B_ID = "dc49c695804de4184b83787520adec90"; // toCore: the escrow is T's
const JOURNAL = `${DIR}/taker-journal.json`;
const PROGRESS = `${DIR}/settle-3h.json`;
const TEST_KEY = `${DIR}/test-escrow.key`;
const TEST_FUND = "1";
const TEST_SEND = "0.1";
const RETRY_MS = 15_000;
const WAIT_MS = 30 * 60_000;
const RECENT = "Multisig conversion too recent";
const u8 = (v: string) => parseUnits(v, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const iso = (ms: number) => new Date(ms).toISOString();

interface LpSwap {
  id: string;
  dir: string;
  stage: string;
  usdc: string;
  escrow?: Address;
  claimNonce?: number;
  lockId?: Hex;
  taker: { core: Address };
  note?: string;
}
interface Claim {
  name: string;
  escrow: Address;
  to: LocalAccount; // owner and leader
  usdc: string;
  nonce: number;
}

const lpStatePath = process.argv[2] ?? fail("usage: settle.js <LP state file>");
const P = privateKeyToAccount(keyOf("lp"));
const T = privateKeyToAccount(keyOf("taker"));
const users = [P.address, T.address];
const sameUsers = async (escrow: Address) => {
  const s = await multiSigSigners(NET, escrow);
  return !!s && s.threshold === 2 && s.users.join() === users.map((u) => u.toLowerCase()).sort().join();
};
const held = async (a: Address) => u8(await withdrawable(NET, a));
const progress = (): Record<string, number> => (existsSync(PROGRESS) ? JSON.parse(readFileSync(PROGRESS, "utf8")) : {});
const noteSent = (name: string, nonce: number) => writeSynced(PROGRESS, JSON.stringify({ ...progress(), [name]: nonce }));

/** Writes a whole file next to its place, syncs it, renames it in and syncs the directory. */
function writeSynced(path: string, text: string, mode = 0o600, owner?: { uid: number; gid: number }) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w", mode);
  writeSync(fd, text);
  fsyncSync(fd);
  closeSync(fd);
  if (owner) chownSync(tmp, owner.uid, owner.gid);
  renameSync(tmp, path);
  const dir = openSync(dirname(path), "r");
  fsyncSync(dir);
  closeSync(dir);
}

/** Sends one escrow transfer signed by both users; returns null when accepted, else HyperCore's answer. */
async function send(escrow: Address, leader: LocalAccount, to: Address, amount: string, nonce: number): Promise<string | null> {
  const action = sendUsdc(NET, to, amount, nonce);
  const signatures = [await signInner(P, action, escrow, leader.address), await signInner(T, action, escrow, leader.address)];
  try {
    await submitTransfer({ network: NET, leader, escrow, users, action, signatures });
    return null;
  } catch (e) {
    return String(e).replace(/^Error: /, "").slice(0, 300);
  }
}

/** Fresh nonces until accepted; only the too-recent refusal is waited out. */
async function untilAccepted(clock: Clock, label: string, escrow: Address, leader: LocalAccount, to: Address, amount: string, since: number, sinceWhat: string) {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    const nonce = clock.now();
    const r = await send(escrow, leader, to, amount, nonce);
    say(`TRY ${label} fresh nonce, ${Math.round((clock.now() - since) / 1000)} s after ${sinceWhat}: ${r ?? "accepted"}`);
    if (r === null) return nonce;
    // A lost connection is tried again with a new nonce; any other refusal stops here.
    if (r.startsWith("HyperCore refused") && !r.includes(RECENT)) fail(`${label}: refused for another reason`);
    if (Date.now() > end) fail(`${label}: still too recent after ${WAIT_MS / 60_000} minutes`);
    await sleep(RETRY_MS);
  }
}

async function drained(escrow: Address, below: bigint, label: string) {
  for (let i = 0; i < 45; i++) {
    if ((await held(escrow)) < below) return;
    await sleep(2_000);
  }
  fail(`${label}: accepted, but the escrow still holds the funds after 90 s`);
}

function writeLpState(swaps: LpSwap[]) {
  const st = statSync(lpStatePath);
  writeSynced(lpStatePath, JSON.stringify(swaps, null, 1), st.mode & 0o777, st);
}

// --- what is open, as stage 3f left it ---
const swaps = JSON.parse(readFileSync(lpStatePath, "utf8")) as LpSwap[];
const a = swaps.find((s) => s.id === A_ID);
const b = readJournal(JOURNAL).find((r) => r.id === B_ID) as ToCoreRecord | undefined;
if (!a || a.dir !== "toElysium" || !a.escrow || !a.claimNonce || a.taker.core.toLowerCase() !== T.address.toLowerCase()) fail(`swap ${A_ID} is not the 3f toElysium swap`);
if (!b || b.dir !== "toCore" || b.lpCore.toLowerCase() !== P.address.toLowerCase()) fail(`swap ${B_ID} is not the 3f toCore swap`);
// Whose escrow it is follows from Elysium: each lock was claimed by its payee with the secret.
const deployment = JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { lock: Address };
const ely = elysium().publicClient;
for (const [name, id] of [["A", a.lockId], ["B", b.lockId]] as const) {
  if (!id || (await readLock(ely, deployment.lock, id)).state !== LockState.Claimed) fail(`the lock of swap ${name} is not claimed on Elysium`);
}
say(`LOCKS_OK both locks are claimed on Elysium (BiloaLock ${deployment.lock})`);
const others = swaps.filter((s) => s.id !== A_ID && s.id !== B_ID && !["quoted", "done", "refunded", "failed"].includes(s.stage));
if (others.length) fail(`the LP holds other open swaps: ${others.map((s) => s.id).join(" ")}`);
const claims: Claim[] = [];
if (a.stage !== "done") {
  if (!["stuck", "settling"].includes(a.stage)) fail(`swap A is ${a.stage}`);
  claims.push({ name: "A", escrow: a.escrow, to: P, usdc: a.usdc, nonce: a.claimNonce });
}
if (b.stage !== "done") {
  if (b.stage !== "claiming") fail(`swap B is ${b.stage}`);
  claims.push({ name: "B", escrow: b.escrow, to: T, usdc: b.usdc, nonce: b.claimNonce });
}
for (const c of claims) {
  if (!(await sameUsers(c.escrow))) fail(`escrow ${c.name} ${c.escrow} is not the 2-of-2 of P and T`);
  say(`STATE ${c.name} escrow ${c.escrow} holds ${await withdrawable(NET, c.escrow)} USDC; its claim of ${c.usdc} to ${c.to.address} has nonce ${c.nonce} (${iso(c.nonce)})`);
}
const testDone = existsSync(TEST_KEY) && (await held(privateKeyToAccount(key(TEST_KEY)).address)) === 0n && (await sameUsers(privateKeyToAccount(key(TEST_KEY)).address));
const pHeld = await held(P.address);
say(`STATE P ${P.address} holds ${formatUnits(pHeld, 8)} USDC on HyperCore perp`);
if (!testDone && pHeld < u8("2.5")) fail("P holds less than 2.5 USDC for the test escrow");

for (const c of claims) say(`PLAN ${c.name}: send its refused claim once more with its own nonce, then with a fresh nonce if still refused: ${c.usdc} USDC from ${c.escrow} to ${c.to.address}`);
if (!testDone)
  say(
    `PLAN test escrow (users P and T): P sends ${Number(TEST_FUND) + 1} USDC (HyperCore keeps 1 for the new account), ` +
      `then ${TEST_SEND} USDC back to P twice and the rest back to P; it costs P 1 USDC`,
  );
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
say("GO");

const clock = await Clock.of(NET);

// --- (1) the refused claims, again with their own nonces ---
const sent = progress();
for (const c of claims) {
  const before = await held(c.escrow);
  if (before < u8(c.usdc)) {
    if (sent[c.name] === undefined) fail(`escrow ${c.name} no longer holds its ${c.usdc} USDC and this command sent nothing from it`);
    say(`SKIP ${c.name}: taken by an earlier run (nonce ${sent[c.name]})`);
    continue;
  }
  noteSent(c.name, c.nonce);
  const r = await send(c.escrow, c.to, c.to.address, c.usdc, c.nonce);
  say(`RESEND ${c.name} own nonce ${c.nonce}, ${Math.round((clock.now() - c.nonce) / 1000)} s after it: ${r ?? "accepted"}`);
  if (r !== null) {
    // The escrow still goes to its owner: fresh nonces, both users signing.
    noteSent(c.name, await untilAccepted(clock, c.name, c.escrow, c.to, c.to.address, c.usdc, c.nonce, "its claim nonce"));
  }
  await drained(c.escrow, before - u8(c.usdc) + 1n, c.name);
  say(`TAKEN ${c.name} ${c.usdc} USDC to ${c.to.address}; the escrow holds ${await withdrawable(NET, c.escrow)}`);
}

// --- records: the LP's and T's own state agree with HyperCore ---
if (claims.some((c) => c.name === "A")) {
  a.stage = "done";
  a.note = "taken by the operator with a fresh nonce: HyperCore refused the claim (multisig conversion too recent)";
  writeLpState(swaps);
  say(`RECORD A done in ${lpStatePath}`);
}
if (claims.some((c) => c.name === "B")) {
  saveRecord(JOURNAL, Object.assign(b, { stage: "done" as const, claimSent: true }));
  say(`RECORD B done in ${JOURNAL}`);
}

// --- (2) the rule, measured on a test escrow of the operator's own ---
if (!testDone) {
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
  const escrowKey = key(TEST_KEY);
  const escrow = privateKeyToAccount(escrowKey).address;
  const fresh = !(await multiSigSigners(NET, escrow));
  // Picked before the conversion, as both swap directions pick their claim nonce today. T leads
  // these two, so P's fresh retries never push them below its leader's 100 highest nonces.
  const early = [clock.now(), clock.now()];
  await openEscrow({ network: NET, funder: P, escrowKey, users: [P.address, T.address], amount: TEST_FUND, clock, log: say });
  const converted = clock.now();
  say(`TEST escrow ${escrow} converted by ${iso(converted)}${fresh ? "" : " (in an earlier run)"}`);
  if (fresh) {
    const r1 = await send(escrow, T, P.address, TEST_SEND, early[0]!);
    say(`TRY test nonce from before the conversion (${Math.round((converted - early[0]!) / 1000)} s earlier), ${Math.round((clock.now() - converted) / 1000)} s after it: ${r1 ?? "accepted"}`);
  }
  await untilAccepted(clock, "test", escrow, P, P.address, TEST_SEND, converted, "the conversion");
  if (fresh) {
    const r2 = await send(escrow, T, P.address, TEST_SEND, early[1]!);
    say(`TRY test second nonce from before the conversion, ${Math.round((clock.now() - converted) / 1000)} s after it: ${r2 ?? "accepted"}`);
  }
  await sleep(3_000);
  const rest = await withdrawable(NET, escrow);
  if (u8(rest) > 0n) {
    const r3 = await send(escrow, P, P.address, rest, clock.now());
    say(`DRAIN test ${rest} USDC back to P: ${r3 ?? "accepted"}`);
    if (r3 !== null) fail("the test escrow could not be drained; its key stays in " + TEST_KEY);
    await drained(escrow, 1n, "test drain");
  }
  say(`TEST escrow ${escrow} is empty`);
}

say(`ACCOUNT P ${P.address} holds ${await withdrawable(NET, P.address)} USDC, T ${T.address} holds ${await withdrawable(NET, T.address)} USDC on HyperCore perp`);
say("BILOA_SETTLE_OK");

function key(path: string): Hex {
  const k = readFileSync(path, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) fail(`${path} is not a key`);
  return k as Hex;
}
