// Adaptor signatures on real HyperCore digests, checked with viem's own (noble) recovery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Hex, recoverAddress, serializeSignature } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  CLAIM_NONCES,
  Clock,
  addressOf,
  claimNonces,
  complete,
  innerDigest,
  isPresigs,
  multiSig,
  newSecret,
  pointOf,
  presign,
  sendUsdc,
  verifyPresig,
  wire,
} from "../src/index.js";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function setup() {
  const lpKey = generatePrivateKey();
  const lp = privateKeyToAccount(lpKey);
  const taker = privateKeyToAccount(generatePrivateKey());
  const escrow = privateKeyToAccount(generatePrivateKey());
  const action = sendUsdc("Testnet", taker.address, "12.5", 1795860553120);
  const digest = innerDigest(action, escrow.address, taker.address);
  return { lpKey, lp, taker, escrow, action, digest };
}

test("a completed pre-signature recovers to the LP on a HyperCore claim digest", async () => {
  const seen = new Set<number>();
  for (let i = 0; i < 40; i++) {
    const { lpKey, lp, digest } = setup();
    const t = newSecret();
    const T = pointOf(t);
    const pre = presign(lpKey, T, digest);
    assert.equal(verifyPresig(pointOf(lpKey), lp.address, T, digest, pre), true);
    const sig = complete(pre, t, digest, lp.address);
    seen.add(sig.v);
    const recovered = await recoverAddress({ hash: digest, signature: serializeSignature({ r: sig.r, s: sig.s, v: BigInt(sig.v) }) });
    assert.equal(recovered, lp.address);
    assert.ok(BigInt(sig.s) <= N / 2n, "low-s");
  }
  assert.deepEqual([...seen].sort(), [27, 28]);
});

test("the LP's point address matches viem's address for its key", () => {
  const { lpKey, lp } = setup();
  assert.equal(addressOf(pointOf(lpKey)).toLowerCase(), lp.address.toLowerCase());
});

test("verification fails for another signer, point, digest or a tampered pre-signature", () => {
  const { lpKey, lp, digest, action, escrow } = setup();
  const t = newSecret();
  const T = pointOf(t);
  const pre = presign(lpKey, T, digest);
  const otherKey = newSecret();
  const other = pointOf(otherKey);
  assert.equal(verifyPresig(other, lp.address, T, digest, pre), false);
  assert.equal(verifyPresig(pointOf(lpKey), lp.address, other, digest, pre), false);
  // A valid pre-signature from a key that is not the escrow's authorized LP.
  const foreign = presign(otherKey, T, digest);
  assert.equal(verifyPresig(other, addressOf(other), T, digest, foreign), true);
  assert.equal(verifyPresig(other, lp.address, T, digest, foreign), false);
  // Same transfer, but submitted by someone else: the digest binds the outer signer.
  const wrongOuter = innerDigest(action, escrow.address, escrow.address);
  assert.equal(verifyPresig(pointOf(lpKey), lp.address, T, wrongOuter, pre), false);
  const tampered = (pre.slice(0, 100) + (pre[100] === "0" ? "1" : "0") + pre.slice(101)) as Hex;
  assert.equal(verifyPresig(pointOf(lpKey), lp.address, T, digest, tampered), false);
  assert.equal(verifyPresig("0x02" as Hex, lp.address, T, digest, pre), false); // malformed key
  assert.equal(verifyPresig(pointOf(lpKey), lp.address, T, digest, "0x00" as Hex), false); // malformed pre-signature
});

test("completion needs the right secret", () => {
  const { lpKey, lp, digest } = setup();
  const T = pointOf(newSecret());
  const pre = presign(lpKey, T, digest);
  assert.throws(() => complete(pre, newSecret(), digest, lp.address), /does not recover/);
});

test("bad inputs are rejected", () => {
  assert.throws(() => pointOf("0x00"), /32 bytes/);
  assert.throws(() => pointOf(`0x${"00".repeat(32)}`), /scalar/);
  assert.throws(() => pointOf(`0x${N.toString(16)}`), /scalar/);
  assert.throws(() => addressOf(`0x04${"00".repeat(32)}`), /point/);
});

test("a completed signature fits the multisig action in wire form", () => {
  const { lpKey, lp, taker, escrow, action, digest } = setup();
  const t = newSecret();
  const sig = complete(presign(lpKey, pointOf(t), digest), t, digest, lp.address);
  const a = multiSig(escrow.address, taker.address, action, [sig]);
  assert.deepEqual(a.signatures[0], wire(sig));
  assert.match(a.signatures[0]!.r, /^0x[1-9a-f][0-9a-f]*$/);
});

test("a claim is pre-signed for each of its nonces, and the clock keeps them for it", async () => {
  const clock = new Clock(0);
  const first = clock.now(CLAIM_NONCES);
  assert.ok(clock.now() >= first + CLAIM_NONCES, "later nonces come after the claim's");
  const nonces = claimNonces(first);
  assert.deepEqual(nonces, Array.from({ length: CLAIM_NONCES }, (_, i) => first + i));
  const { lpKey, lp, taker, escrow } = setup();
  const t = newSecret();
  const pres = nonces.map((n) => presign(lpKey, pointOf(t), innerDigest(sendUsdc("Mainnet", taker.address, "10", n), escrow.address, taker.address)));
  assert.equal(isPresigs(pres), true);
  assert.equal(isPresigs(pres.slice(1)), false);
  assert.equal(isPresigs([...pres.slice(1), "0x01"]), false);
  for (const [i, n] of nonces.entries()) {
    const digest = innerDigest(sendUsdc("Mainnet", taker.address, "10", n), escrow.address, taker.address);
    assert.equal(verifyPresig(pointOf(lpKey), lp.address, pointOf(t), digest, pres[i]!), true);
    // Each pre-signature fits only its own nonce.
    const other = innerDigest(sendUsdc("Mainnet", taker.address, "10", n + 1), escrow.address, taker.address);
    assert.equal(verifyPresig(pointOf(lpKey), lp.address, pointOf(t), other, pres[i]!), false);
    const sig = complete(pres[i]!, t, digest, lp.address);
    const recovered = await recoverAddress({ hash: digest, signature: serializeSignature({ r: sig.r, s: sig.s, v: BigInt(sig.v) }) });
    assert.equal(recovered, lp.address);
  }
});
