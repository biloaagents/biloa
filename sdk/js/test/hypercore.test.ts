// HyperCore payloads against vectors from the official Python SDK (test/vectors/hyperliquid.json).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  type Network,
  type Signature,
  assertFreshNonce,
  isRefusal,
  isWait,
  convertToMultiSig,
  innerDigest,
  multiSig,
  multiSigActionHash,
  orderSignatures,
  sendUsdc,
  setStandardMode,
  signConvert,
  signInner,
  signOuter,
  signNoop,
  signSetAbstraction,
  signOrder,
  signSpotSend,
  signUsdClassTransfer,
  signUsdSend,
  iocOrder,
  spotSend,
  usdClassTransfer,
  usdSend,
  nonceBound,
} from "../src/index.js";

interface Case {
  mainnet: boolean;
  amount: string;
  nonce: number;
  innerAction: unknown;
  innerDigest: Hex;
  innerSignatures: Signature[];
  multiSigAction: unknown;
  multiSigActionHash: Hex;
  outerSignature: Signature;
  convertAction: unknown;
  convertSignature: Signature;
  modeAction: unknown;
  modeSignature: Signature;
  fundAction: unknown;
  fundSignature: Signature;
  noopNonce: number;
  noopSignature: Signature;
  moveAction: unknown;
  moveSignature: Signature;
  orderAction: unknown;
  orderNonce: number;
  orderSignature: Signature;
  spotAction: unknown;
  spotSignature: Signature;
}

const v = JSON.parse(readFileSync(new URL("../../test/vectors/hyperliquid.json", import.meta.url), "utf8")) as {
  keys: Record<"lp" | "taker" | "escrow", Hex>;
  addresses: Record<"lp" | "taker" | "escrow", Address>;
  cases: Case[];
};
const lp = privateKeyToAccount(v.keys.lp);
const taker = privateKeyToAccount(v.keys.taker);
const escrow = privateKeyToAccount(v.keys.escrow);

for (const c of v.cases) {
  const network: Network = c.mainnet ? "Mainnet" : "Testnet";
  const action = sendUsdc(network, taker.address, c.amount, c.nonce);

  test(`${network}: claim transfer matches the Python SDK`, async () => {
    assert.deepEqual(action, c.innerAction);
    assert.equal(JSON.stringify(action), JSON.stringify(c.innerAction)); // key order too
    assert.equal(innerDigest(action, escrow.address, taker.address), c.innerDigest);
    const sigs = [
      await signInner(lp, action, escrow.address, taker.address),
      await signInner(taker, action, escrow.address, taker.address),
    ];
    assert.deepEqual(sigs, c.innerSignatures);
  });

  test(`${network}: multisig action, hash and leader signature match the Python SDK`, async () => {
    const action2 = multiSig(escrow.address, taker.address, action, c.innerSignatures);
    assert.equal(JSON.stringify(action2), JSON.stringify(c.multiSigAction));
    assert.equal(multiSigActionHash(action2, c.nonce), c.multiSigActionHash);
    assert.deepEqual(await signOuter(taker, network, action2, c.nonce), c.outerSignature);
  });

  test(`${network}: escrow conversion matches the Python SDK`, async () => {
    const convert = convertToMultiSig(network, [taker.address, lp.address], 2, c.nonce);
    assert.equal(JSON.stringify(convert), JSON.stringify(c.convertAction));
    assert.deepEqual(await signConvert(escrow, convert), c.convertSignature);
  });

  test(`${network}: standard mode for the escrow matches the Python SDK`, async () => {
    const mode = setStandardMode(network, escrow.address, c.nonce);
    assert.equal(JSON.stringify(mode), JSON.stringify(c.modeAction));
    assert.deepEqual(await signSetAbstraction(escrow, mode), c.modeSignature);
  });

  test(`${network}: escrow funding, the noop probe and the spot-to-perp move match the Python SDK`, async () => {
    const fund = usdSend(network, escrow.address, c.amount, c.nonce);
    assert.deepEqual(fund, c.fundAction);
    assert.deepEqual(await signUsdSend(lp, fund), c.fundSignature);
    assert.deepEqual(await signNoop(lp, network, c.noopNonce), c.noopSignature);
    const move = usdClassTransfer(network, c.amount, true, c.nonce + 9);
    assert.deepEqual(move, c.moveAction);
    assert.deepEqual(await signUsdClassTransfer(escrow, move), c.moveSignature);
  });

  test(`${network}: the spot buy and the HYPE send to HyperEVM match the Python SDK`, async () => {
    const order = iocOrder(11035, true, "185.33", "0.12");
    assert.deepEqual(order, c.orderAction);
    assert.deepEqual(await signOrder(lp, network, order, c.orderNonce), c.orderSignature);
    const send = spotSend(network, "0x2222222222222222222222222222222222222222", "HYPE:0x7317beb7cceed72ef0b346074cc8e7ab", "0.12", c.nonce + 13);
    assert.deepEqual(send, c.spotAction);
    assert.deepEqual(await signSpotSend(lp, send), c.spotSignature);
    assert.throws(() => iocOrder(11035, true, "185.330", "0.12"), /bad order number/);
  });

  test(`${network}: signatures are checked and put in the escrow's signer order`, async () => {
    const [lpSig, takerSig] = c.innerSignatures as [Signature, Signature];
    const users = [lp.address, taker.address];
    const sortedUsers = users.map((u) => u.toLowerCase()).sort();
    const ordered = await orderSignatures(action, escrow.address, taker.address, [takerSig, lpSig], users);
    assert.deepEqual(ordered, sortedUsers[0] === lp.address.toLowerCase() ? [lpSig, takerSig] : [takerSig, lpSig]);
    await assert.rejects(orderSignatures(action, escrow.address, taker.address, [lpSig, lpSig], users), /two signatures/);
    await assert.rejects(orderSignatures(action, escrow.address, taker.address, [lpSig], [taker.address]), /not an authorized user/);
    // Signed for another outer signer: recovers to an unrelated address.
    await assert.rejects(orderSignatures(action, escrow.address, lp.address, [lpSig], users), /not an authorized user/);
  });

  test(`${network}: the leader cannot sign with another nonce, network or outer signer`, async () => {
    const a = multiSig(escrow.address, taker.address, action, c.innerSignatures);
    await assert.rejects(signOuter(taker, network, a, c.nonce + 1), /nonce/);
    await assert.rejects(signOuter(taker, network === "Mainnet" ? "Testnet" : "Mainnet", a, c.nonce), /network/);
    await assert.rejects(signOuter(lp, network, a, c.nonce), /outer signer/);
  });
}

test("inputs are validated", () => {
  assert.throws(() => sendUsdc("Testnet", taker.address, "1e3", 1), /amount/);
  assert.throws(() => sendUsdc("Testnet", taker.address, "0", 1), /amount/);
  assert.throws(() => sendUsdc("Testnet", taker.address, "01.5", 1), /amount/);
  assert.throws(() => sendUsdc("Testnet", taker.address, "1.123456789", 1), /amount/);
  assert.equal(sendUsdc("Testnet", taker.address, "1.12345678", 1).amount, "1.12345678");
  assert.throws(() => sendUsdc("Devnet" as never, taker.address, "1.5", 1), /network/);
  assert.throws(() => sendUsdc("Testnet", "0x1234" as never, "1.5", 1), /address/);
  assert.throws(() => sendUsdc("Testnet", taker.address, "1.5", 2 ** 53), /nonce/);
  assert.throws(() => sendUsdc("Testnet", taker.address, "1.5", 1.5), /nonce/);
  assert.throws(() => convertToMultiSig("Testnet", [lp.address, lp.address], 2, 1), /duplicate/);
  assert.throws(() => convertToMultiSig("Testnet", [lp.address, taker.address], 3, 1), /threshold/);
  const other = { ...sendUsdc("Testnet", taker.address, "1.5", 1), token: "HYPE:0x00" };
  assert.throws(() => innerDigest(other, escrow.address, taker.address), /perp USDC/);
  // Key order of the caller's object does not change what is signed.
  const shuffled = Object.fromEntries(Object.entries(sendUsdc("Testnet", taker.address, "1.5", 1)).reverse()) as never;
  assert.equal(innerDigest(shuffled, escrow.address, taker.address), innerDigest(sendUsdc("Testnet", taker.address, "1.5", 1), escrow.address, taker.address));
  assert.equal(JSON.stringify(multiSig(escrow.address, taker.address, shuffled, []).payload.action), JSON.stringify(sendUsdc("Testnet", taker.address, "1.5", 1)));
});

test("vectors use the expected accounts", () => {
  assert.equal(lp.address.toLowerCase(), v.addresses.lp);
  assert.equal(taker.address.toLowerCase(), v.addresses.taker);
  assert.equal(escrow.address.toLowerCase(), v.addresses.escrow);
});

test("only fresh transfer nonces are accepted", () => {
  const now = 1_795_860_553_120;
  assertFreshNonce(now, now);
  assertFreshNonce(now - 9 * 60_000, now);
  assertFreshNonce(now + 30_000, now);
  assert.throws(() => assertFreshNonce(now - 11 * 60_000, now), /not fresh/);
  assert.throws(() => assertFreshNonce(now + 2 * 60_000, now), /not fresh/);
  assert.throws(() => assertFreshNonce(now - 47 * 3_600_000, now), /not fresh/);
});

test("a new multisig and a held-back nonce are waited out, other refusals are final", () => {
  const refused = (r: string) => new Error(`HyperCore refused: {"status":"err","response":"${r}"}`);
  for (const r of ["Multisig conversion too recent", "Invalid nonce: duplicate nonce 1796060912437"]) {
    assert.equal(isRefusal(refused(r)), true);
    assert.equal(isWait(refused(r)), true);
  }
  assert.equal(isWait(refused("Insufficient balance")), false);
  assert.equal(isWait(new Error("fetch failed")), false);
  assert.equal(isRefusal(new Error("fetch failed")), false);
});

test("the exchange's nonce bound is read only from a matching refusal", () => {
  const text = "Invalid nonce: nonce too high 1795860553120 > 1795860500000";
  assert.equal(nonceBound(text, 1795860553120), 1795860500000);
  assert.equal(nonceBound(text, 1795860553121), null);
  assert.equal(nonceBound("Insufficient balance", 1795860553120), null);
});
