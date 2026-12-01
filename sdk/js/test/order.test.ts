import assert from "node:assert/strict";
import { test } from "node:test";
import { Clock, inOrder } from "../src/index.js";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("an account's actions run one at a time, in nonce order, whatever each one waits for", async () => {
  const clock = new Clock(0);
  const sent: { who: string; nonce: number }[] = [];
  // A slow first send must still reach the exchange before the faster ones that follow it.
  const send = (who: string, ms: number) =>
    inOrder(who === "a" ? A : B, async () => {
      const nonce = clock.now();
      await sleep(ms);
      sent.push({ who, nonce });
    });
  await Promise.all([send("a", 60), send("a", 5), send("a", 20), send("b", 1)]);
  const a = sent.filter((s) => s.who === "a").map((s) => s.nonce);
  assert.deepEqual(a, [...a].sort((x, y) => x - y));
  assert.equal(sent[0]!.who, "b", "another account does not wait for this one");
});

test("a failed action does not stop the account's next ones", async () => {
  const done: string[] = [];
  const first = inOrder(A.toUpperCase() as `0x${string}`, async () => {
    throw new Error("refused");
  });
  const second = inOrder(A, async () => done.push("second"));
  await assert.rejects(first, /refused/);
  await second;
  assert.deepEqual(done, ["second"]);
});
