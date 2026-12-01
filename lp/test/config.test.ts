import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { secret } from "../src/config.js";
import { CHAIN_ID, LOCK, NETWORK, REGISTRY, USDC } from "../src/mainnet.js";
import { MAINNET } from "@biloa/sdk";

test("a secret others can read is refused, unless systemd passed it in as a credential", () => {
  const dir = mkdtempSync(join(tmpdir(), "biloa-cred-"));
  const file = join(dir, "key");
  writeFileSync(file, "s3cret\n");
  chmodSync(file, 0o440);
  const before = process.env.CREDENTIALS_DIRECTORY;
  try {
    delete process.env.CREDENTIALS_DIRECTORY;
    assert.throws(() => secret(file), /must be 0600/);
    process.env.CREDENTIALS_DIRECTORY = join(dir, "other");
    assert.throws(() => secret(file), /must be 0600/);
    process.env.CREDENTIALS_DIRECTORY = dir;
    assert.equal(secret(file), "s3cret");
    chmodSync(file, 0o600);
    delete process.env.CREDENTIALS_DIRECTORY;
    assert.equal(secret(file), "s3cret");
  } finally {
    if (before === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = before;
  }
});

test("the LP's mainnet contracts are the ones the SDK publishes", () => {
  assert.deepEqual(
    { network: NETWORK, chainId: CHAIN_ID, lock: LOCK, registry: REGISTRY, usdc: USDC },
    { network: MAINNET.network, chainId: MAINNET.chainId, lock: MAINNET.lock, registry: MAINNET.registry, usdc: MAINNET.usdc },
  );
});
