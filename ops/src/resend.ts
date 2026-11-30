// Stage 3j. In 3f, T's claim of the new toCore escrow was refused "Multisig conversion too recent"
// 2.5 s after its conversion, and the same claim sent again 3 s later was refused "duplicate
// nonce". In 3h the refused claims went through with their own nonces, but each with one escrow
// signature different from the refused one. Evidence first, on the open swap and on a test escrow:
// the same claim again, then the same nonce with the leader's own signature made anew, then (for
// the open swap only) a fresh nonce signed by both users so T still gets its escrow. Nothing
// moves before "yes"; "GO" is printed right after it.
import { createInterface } from "node:readline/promises";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import {
  Clock,
  DAY_MS,
  LockState,
  type Signature,
  type ToCoreRecord,
  complete,
  innerDigest,
  type MultiSig,
  multiSig,
  multiSigSigners,
  openEscrow,
  orderSignatures,
  readJournal,
  readLock,
  revealedSecret,
  saveRecord,
  sendUsdc,
  signInner,
  signOuter,
  submit,
  withdrawable,
} from "@biloa/sdk";
import { type Address, type Hex, parseUnits, recoverAddress, serializeSignature } from "viem";
import { type LocalAccount, generatePrivateKey, privateKeyToAccount, setSignEntropy } from "viem/accounts";
import { DIR, NET, elysium, fail, keyOf, say } from "./common.js";

const SWAP_ID = "b2991bbfec8c5e9942b6f7d0cf9a7c7d";
const JOURNAL = `${DIR}/taker-journal.json`;
const TEST_KEY = `${DIR}/test-escrow-3j.key`;
const TEST_FUND = "1";
const STEP = "0.01";
const PROBE_MS = 6_000;
/** Fewer than the 100 nonces HyperCore keeps per leader, so the first one stays in its set. */
const MAX_PROBES = 80;
const RECENT = "Multisig conversion too recent";
const u8 = (v: string) => parseUnits(v, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = privateKeyToAccount(keyOf("lp"));
const T = privateKeyToAccount(keyOf("taker"));
const users = [P.address, T.address];
const held = async (a: Address) => u8(await withdrawable(NET, a));

/** A signed request, outer signature included, so sending it again sends the very same bytes. */
interface Envelope {
  escrow: Address;
  leader: LocalAccount;
  to: Address;
  amount: string;
  nonce: number;
  sigs: Signature[];
  action: MultiSig;
  outer: Signature;
}
async function seal(escrow: Address, leader: LocalAccount, to: Address, amount: string, nonce: number, sigs: Signature[]): Promise<Envelope> {
  const a = sendUsdc(NET, to, amount, nonce);
  const ordered = await orderSignatures(a, escrow, leader.address, sigs, users);
  if (ordered.length !== 2) fail("a transfer needs both escrow signatures");
  const action = multiSig(escrow, leader.address, a, ordered);
  return { escrow, leader, to, amount, nonce, sigs, action, outer: await signOuter(leader, NET, action, nonce) };
}
/** Signs a transfer from the escrow with both users' keys. */
async function envelope(escrow: Address, leader: LocalAccount, to: Address, amount: string, nonce: number): Promise<Envelope> {
  const a = sendUsdc(NET, to, amount, nonce);
  return seal(escrow, leader, to, amount, nonce, [await signInner(P, a, escrow, leader.address), await signInner(T, a, escrow, leader.address)]);
}
/** Submits it; null when accepted, else HyperCore's answer. */
async function send(e: Envelope): Promise<string | null> {
  try {
    await submit(NET, e.action, e.nonce, e.outer);
    return null;
  } catch (err) {
    return String(err).replace(/^Error: /, "").slice(0, 300);
  }
}
/** The same transfer and nonce with one user's signature made anew (random k), so the request differs. */
async function resigned(e: Envelope, who: LocalAccount): Promise<Envelope> {
  const a = sendUsdc(NET, e.to, e.amount, e.nonce);
  const digest = innerDigest(a, e.escrow, e.leader.address);
  const fresh = await signInner(who, a, e.escrow, e.leader.address);
  const old = await Promise.all(e.sigs.map(async (s) => ({ s, mine: (await signerOf(digest, s)) === who.address.toLowerCase() })));
  if (old.some((o) => o.mine && o.s.r === fresh.r)) fail("a signature made anew equals the old one");
  return seal(e.escrow, e.leader, e.to, e.amount, e.nonce, old.map((o) => (o.mine ? fresh : o.s)));
}
async function signerOf(digest: Hex, s: Signature): Promise<string> {
  return (await recoverAddress({ hash: digest, signature: serializeSignature({ r: s.r, s: s.s, v: BigInt(s.v) }) })).toLowerCase();
}
async function drained(escrow: Address, below: bigint, label: string) {
  for (let i = 0; i < 45; i++) {
    if ((await held(escrow)) < below) return;
    await sleep(2_000);
  }
  fail(`${label}: accepted, but the escrow still holds the funds after 90 s`);
}
function key(path: string): Hex {
  const k = readFileSync(path, "utf8").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) fail(`${path} is not a key`);
  return k as Hex;
}

// --- the open swap, as 3f left it ---
const rec = readJournal(JOURNAL).find((r) => r.id === SWAP_ID) as ToCoreRecord | undefined;
if (!rec || rec.dir !== "toCore" || rec.lpCore.toLowerCase() !== P.address.toLowerCase()) fail(`swap ${SWAP_ID} is not the 3f toCore swap`);
const others = readJournal(JOURNAL).filter((r) => r.id !== SWAP_ID && !["done", "refunded", "abandoned", "lost", "unconfirmed"].includes(r.stage));
if (others.length) fail(`the journal holds other open swaps: ${others.map((r) => r.id).join(" ")}`);
const d = JSON.parse(readFileSync(`${DIR}/deployment.json`, "utf8")) as { lock: Address };
const ely = elysium().publicClient;
let open = rec.stage === "claiming";
if (!open && rec.stage !== "done") fail(`swap ${SWAP_ID} is ${rec.stage}`);
let same: Envelope | null = null;
if (open) {
  if ((await readLock(ely, d.lock, rec.lockId)).state !== LockState.Claimed) fail("the swap's lock is not claimed on Elysium");
  const s = await multiSigSigners(NET, rec.escrow);
  if (!s || s.threshold !== 2 || s.users.join() !== users.map((u) => u.toLowerCase()).sort().join()) fail("the escrow is not the 2-of-2 of P and T");
  if ((await held(rec.escrow)) < u8(rec.usdc)) {
    // The LP never refunds a swap whose lock it claimed, and its refund cannot open before this:
    // an empty escrow was taken by T, in an earlier run stopped before its record was written.
    if (Date.now() >= rec.refundNonce - DAY_MS) fail("the escrow is empty and the LP's refund window is open; check who took it");
    saveRecord(JOURNAL, Object.assign(rec, { stage: "done" as const, claimSent: true }));
    say(`SKIP swap ${SWAP_ID}: its escrow was taken by T in an earlier run; record done`);
    open = false;
  }
}
if (open) {
  // Exactly what T sent in 3f: the LP's completed pre-signature and T's own (deterministic) one.
  const secret = await revealedSecret(ely, d.lock, rec.lockId, BigInt(rec.fromBlock));
  if (!secret) fail("claimed lock without a secret");
  const claim = sendUsdc(NET, T.address, rec.usdc, rec.claimNonce);
  const lpSig = complete(rec.presig, secret, innerDigest(claim, rec.escrow, T.address), rec.lpCore);
  // Sealed before setSignEntropy below: inner and outer signatures as deterministic as 3f's.
  same = await seal(rec.escrow, T, T.address, rec.usdc, rec.claimNonce, [lpSig, await signInner(T, claim, rec.escrow, T.address)]);
  say(`STATE swap ${SWAP_ID}: escrow ${rec.escrow} holds ${await withdrawable(NET, rec.escrow)} USDC for T; T's claim nonce ${rec.claimNonce} (${new Date(rec.claimNonce).toISOString()})`);
  say(`PLAN send T's refused claim again unchanged; if refused, the same nonce with T's own signature made anew; if refused, a fresh nonce signed by both: ${rec.usdc} USDC to T`);
}
const pHeld = await held(P.address);
say(`STATE P holds ${Number(pHeld) / 1e8} USDC on HyperCore perp`);
if (pHeld < u8("2.5")) fail("P holds less than 2.5 USDC for the test escrow");
say(`PLAN test escrow (users P and T): P sends 2 USDC (HyperCore keeps 1 for the new account); ${STEP} USDC transfers back to P measure the rule; the rest goes back to P; it costs P 1 USDC`);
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
const age = (ms: number) => `${Math.round((clock.now() - ms) / 1000)} s`;

// --- (1) the open swap ---
if (open && same) {
  const before = await held(same.escrow);
  // Every signature from here on is made with random k, so a signature made anew differs.
  setSignEntropy(true);
  let r = await send(same);
  say(`SAME open swap, unchanged claim, ${age(same.nonce)} after its nonce: ${r ?? "accepted"}`);
  if (r !== null) {
    r = await send(await resigned(same, T));
    say(`RESIGNED open swap, same nonce, T's own signature made anew, ${age(same.nonce)} after its nonce: ${r ?? "accepted"}`);
  }
  if (r !== null) {
    r = await send(await envelope(same.escrow, T, T.address, same.amount, clock.now()));
    say(`FRESH open swap, new nonce signed by both: ${r ?? "accepted"}`);
    if (r !== null) fail("the open swap's escrow could not be taken; it stays T's, nothing else moved");
  }
  await drained(same.escrow, before - u8(same.amount) + 1n, "open swap");
  saveRecord(JOURNAL, Object.assign(rec!, { stage: "done" as const, claimSent: true }));
  say(`TAKEN ${same.amount} USDC to T; journal record ${SWAP_ID} done`);
} else {
  setSignEntropy(true);
  say(`SKIP swap ${SWAP_ID} is done`);
}

// --- (2) the rule, on a test escrow ---
if (!existsSync(TEST_KEY)) {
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
await openEscrow({ network: NET, funder: P, escrowKey, users: [P.address, T.address], amount: TEST_FUND, clock, log: say });
const converted = clock.now();
say(`TEST escrow ${escrow} converted by ${new Date(converted).toISOString()}${fresh ? "" : " (in an earlier run)"}`);
const c0 = await envelope(escrow, P, P.address, STEP, clock.now());
const r0 = fresh ? await send(c0) : "skipped";
if (fresh) say(`TRY first, ${age(converted)} after the conversion: ${r0 ?? "accepted"}`);
if (fresh && r0 !== null) {
  await sleep(3_000);
  const r1 = await send(c0);
  say(`TRY first again unchanged, ${age(converted)} after: ${r1 ?? "accepted"}`);
  // Fresh nonces measure when the escrow takes actions again.
  for (let k = 1; ; k++) {
    const r = await send(await envelope(escrow, P, P.address, STEP, clock.now()));
    say(`TRY fresh nonce, ${age(converted)} after: ${r ?? "accepted"}`);
    if (r === null) break;
    if (r.startsWith("HyperCore refused") && !r.includes(RECENT)) fail("a fresh nonce was refused for another reason");
    if (k >= MAX_PROBES) fail(`still too recent after ${MAX_PROBES} tries`);
    await sleep(PROBE_MS);
  }
  if (r1 !== null) {
    const r2 = await send(c0);
    say(`TRY first again unchanged after the wait, ${age(converted)} after: ${r2 ?? "accepted"}`);
    if (r2 !== null) {
      const r3 = await send(await resigned(c0, P));
      say(`TRY first, same nonce, leader's own signature made anew: ${r3 ?? "accepted"}`);
      if (r3 !== null) {
        const r4 = await send(await resigned(c0, T));
        say(`TRY first, same nonce, the other user's signature made anew: ${r4 ?? "accepted"}`);
      }
    }
  }
}
await sleep(3_000);
const rest = await withdrawable(NET, escrow);
if (u8(rest) > 0n) {
  const r = await send(await envelope(escrow, P, P.address, rest, clock.now()));
  say(`DRAIN test ${rest} USDC back to P: ${r ?? "accepted"}`);
  if (r !== null) fail(`the test escrow could not be drained; its key stays in ${TEST_KEY}`);
  await drained(escrow, 1n, "test drain");
}
say(`TEST escrow ${escrow} is empty`);
say(`ACCOUNT P holds ${await withdrawable(NET, P.address)} USDC, T holds ${await withdrawable(NET, T.address)} USDC on HyperCore perp`);
say("BILOA_RESEND_OK");
