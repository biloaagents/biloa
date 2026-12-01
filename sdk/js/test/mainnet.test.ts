import assert from "node:assert/strict";
import { test } from "node:test";
import { getAddress } from "viem";
import { MAINNET, elysiumMainnet } from "../src/index.js";

test("the mainnet contracts are checksummed addresses, and the chain is Elysium mainnet", () => {
  for (const a of [MAINNET.lock, MAINNET.registry, MAINNET.usdc]) assert.equal(getAddress(a), a);
  const chain = elysiumMainnet("https://rpc.example");
  assert.equal(chain.id, 99901);
  assert.deepEqual(chain.rpcUrls.default.http, ["https://rpc.example"]);
  assert.equal(chain.nativeCurrency.symbol, "HYPE");
});
