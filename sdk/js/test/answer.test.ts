// Signed LP answers: a relay in between can drop an answer but not change one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { MAINNET, checkAnswer, signAnswer } from "../src/index.js";

const lp = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const S = { chainId: MAINNET.chainId, lock: MAINNET.lock };
const request = JSON.stringify({ dir: "toCore", usdc: "10" });
const answer = { id: "ab", amount: "9980000", lp: { core: lp.address, elysium: lp.address }, expiresAt: 1_800_000_000_123 };

test("a signed answer comes back without its signature", async () => {
  const signed = JSON.parse(JSON.stringify(await signAnswer(lp, S, "/quote", request, answer)));
  assert.deepEqual(await checkAnswer(S, "/quote", request, signed, () => lp.address), answer);
  const named = (a: Record<string, unknown>) => (a.lp as { elysium: `0x${string}` }).elysium;
  assert.deepEqual(await checkAnswer(S, "/quote", request, signed, named), answer);
});

test("a changed answer, request, path, chain, lock or signer is refused", async () => {
  const signed = JSON.parse(JSON.stringify(await signAnswer(lp, S, "/quote", request, answer)));
  await assert.rejects(checkAnswer(S, "/quote", request, { ...signed, amount: "9990000" }, () => lp.address), /does not verify/);
  await assert.rejects(checkAnswer(S, "/quote", request.replace("10", "11"), signed, () => lp.address), /does not verify/);
  await assert.rejects(checkAnswer(S, "/hold", request, signed, () => lp.address), /does not verify/);
  await assert.rejects(checkAnswer(S, "/quote", request, signed, () => other.address), /does not verify/);
  await assert.rejects(checkAnswer({ ...S, chainId: 99801 }, "/quote", request, signed, () => lp.address), /does not verify/);
  await assert.rejects(checkAnswer({ ...S, lock: MAINNET.registry }, "/quote", request, signed, () => lp.address), /does not verify/);
  const forged = JSON.parse(JSON.stringify(await signAnswer(other, S, "/quote", request, answer)));
  await assert.rejects(checkAnswer(S, "/quote", request, forged, () => lp.address), /does not verify/);
});

test("unsigned or malformed answers are refused", async () => {
  await assert.rejects(checkAnswer(S, "/quote", request, answer, () => lp.address), /not signed/);
  await assert.rejects(checkAnswer(S, "/quote", request, [answer], () => lp.address), /not an object/);
  const signed = JSON.parse(JSON.stringify(await signAnswer(lp, S, "/quote", request, answer)));
  await assert.rejects(checkAnswer(S, "/quote", request, signed, () => undefined), /names no LP/);
  await assert.rejects(signAnswer(lp, S, "/quote", request, { ...answer, lpSig: "0x" }), /already carries/);
});

test("the request is signed as raw bytes, the same as its text", async () => {
  const signed = JSON.parse(JSON.stringify(await signAnswer(lp, S, "/quote", Buffer.from(request), answer)));
  assert.deepEqual(await checkAnswer(S, "/quote", request, signed, () => lp.address), answer);
});
