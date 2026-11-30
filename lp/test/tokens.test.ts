import assert from "node:assert/strict";
import { test } from "node:test";
import { HYPE } from "@biloa/sdk";
import { tokenRefusal } from "../src/engine.js";

const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";

test("a USDC-only LP refuses HYPE and still swaps its USDC", () => {
  const usdc = USDC.toLowerCase() as `0x${string}`;
  assert.equal(tokenRefusal(HYPE, USDC, true), "this LP swaps USDC only");
  assert.equal(tokenRefusal(HYPE, USDC, false), null);
  assert.equal(tokenRefusal(usdc, USDC, true), null);
  assert.equal(tokenRefusal("0x0000000000000000000000000000000000000001", USDC, false), "unsupported token");
});
