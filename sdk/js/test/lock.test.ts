// BiloaLock and BiloaRegistry through the SDK, on an anvil fork of Elysium mainnet.
// Needs BILOA_ANVIL (anvil binary) and ELYSIUM_RPC_URL; the contracts must be built (forge build).
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import {
  type Address,
  type Hex,
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  erc20Abi,
  http,
  keccak256,
  parseEther,
  toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  HYPE,
  LOCK_ABI,
  LockState,
  REGISTRY_ABI,
  addressOf,
  approveAndLock,
  claimSafely,
  listLps,
  lockId,
  netOfFee,
  newSecret,
  pointOf,
  readLock,
  readRecord,
  revealedSecret,
  signTerms,
  termsDigest,
  termsSigner,
} from "../src/index.js";

const FORK_BLOCK = 11_506_000n;
const USDC = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";
const PORT = 18545 + (process.pid % 1000);
const RPC = `http://127.0.0.1:${PORT}`;
const chain = defineChain({
  id: 99901,
  name: "Elysium fork",
  nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const pub = createPublicClient({ chain, transport: http(RPC) });
const testClient = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
// Fixed keys keep the fork's account reads the same from run to run.
const key = (label: string) => keccak256(toHex(`biloa-test/${label}`));
const payerAccount = privateKeyToAccount(key("payer"));
const payeeAccount = privateKeyToAccount(key("payee"));
const fee = privateKeyToAccount(key("fee")).address;
const payer = createWalletClient({ chain, account: payerAccount, transport: http(RPC) });
const payee = createWalletClient({ chain, account: payeeAccount, transport: http(RPC) });

let anvil: ChildProcess;
let relay: Server;
let lock: Address;
let registry: Address;

function artifact(name: string): Hex {
  const path = new URL(`../../../../out/${name}.sol/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, "utf8")).bytecode.object as Hex;
}

async function deploy(bytecode: Hex, abi: readonly unknown[], args: unknown[]): Promise<Address> {
  const hash = await payer.deployContract({ abi: abi as never, bytecode, args: args as never });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  return receipt.contractAddress!;
}

before(async () => {
  const bin = process.env.BILOA_ANVIL;
  const fork = process.env.ELYSIUM_RPC_URL;
  if (!bin || !fork) throw new Error("BILOA_ANVIL and ELYSIUM_RPC_URL are required");
  // anvil only takes the fork URL as an argument; a local relay keeps the RPC key out of the process list.
  relay = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", async () => {
      try {
        const up = await fetch(fork, { method: "POST", headers: { "content-type": "application/json" }, body: Buffer.concat(chunks) });
        res.writeHead(up.status, { "content-type": "application/json" }).end(Buffer.from(await up.arrayBuffer()));
      } catch {
        res.writeHead(502).end();
      }
    });
  });
  await new Promise<void>((r) => relay.listen(0, "127.0.0.1", r));
  const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  anvil = spawn(bin, ["--fork-url", relayUrl, "--fork-block-number", FORK_BLOCK.toString(), "--port", String(PORT), "--silent"], {
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await pub.getChainId()) === 99901) break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  for (const a of [payerAccount.address, payeeAccount.address]) await testClient.setBalance({ address: a, value: parseEther("100") });
  lock = await deploy(artifact("BiloaLock"), [{ type: "constructor", inputs: [
    { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" },
  ] }], [USDC, fee, 1_000_000_000n, parseEther("30")]);
  registry = await deploy(artifact("BiloaRegistry"), [{ type: "constructor", inputs: [{ type: "address" }] }], [lock]);
});

after(() => {
  anvil?.kill();
  relay?.close();
});

function terms(amount: bigint) {
  return { marginSeconds: 60n, expect: { token: HYPE, minNet: netOfFee(amount) } } as const;
}

async function lockHype(amount: bigint, secret: Hex, seconds: bigint): Promise<{ id: Hex; block: bigint }> {
  const point = addressOf(pointOf(secret));
  const head = await pub.getBlock();
  const deadline = head.timestamp + seconds;
  const hash = await payer.writeContract({
    address: lock,
    abi: LOCK_ABI,
    functionName: "lock",
    args: [payeeAccount.address, HYPE, amount, point, deadline, "0x"],
    value: amount,
  });
  const receipt = await pub.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success");
  return { id: lockId(payerAccount.address, payeeAccount.address, HYPE, amount, point, deadline), block: receipt.blockNumber };
}

test("claimSafely refuses while the RPC head lags the local clock", async () => {
  // A fresh fork starts at the fork block's time, hours behind the local clock.
  const secret = newSecret();
  const { id } = await lockHype(parseEther("1"), secret, 300n);
  const nonceBefore = await pub.getTransactionCount({ address: payeeAccount.address });
  await assert.rejects(claimSafely(pub, payee, lock, id, secret, terms(parseEther("1"))), /stale/);
  // It sent only a transaction of nothing for a fresh block, which stayed old; no claim.
  assert.equal(await pub.getTransactionCount({ address: payeeAccount.address }), nonceBefore + 1);
  assert.equal((await readLock(pub, lock, id)).state, LockState.Locked);
  // From here on the fork follows the local clock, like a live chain.
  await testClient.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000)) });
  await testClient.mine({ blocks: 1 });
});

test("lockId matches the contract and the payee claims safely", async () => {
  const secret = newSecret();
  const amount = parseEther("2");
  const { id, block } = await lockHype(amount, secret, 300n);
  const info = await readLock(pub, lock, id);
  assert.equal(info.state, LockState.Locked);
  assert.equal(info.amount, amount);
  assert.equal(await revealedSecret(pub, lock, id, block), null);

  const before = await pub.getBalance({ address: payeeAccount.address });
  const hash = await claimSafely(pub, payee, lock, id, secret, terms(amount));
  const receipt = await pub.waitForTransactionReceipt({ hash });
  const gasCost = receipt.gasUsed * receipt.effectiveGasPrice;
  assert.equal(await pub.getBalance({ address: payeeAccount.address }), before + netOfFee(amount) - gasCost);
  assert.equal((await readLock(pub, lock, id)).state, LockState.Claimed);
  assert.equal(await revealedSecret(pub, lock, id, block), secret);
});

test("claimSafely refuses near the deadline and never sends the secret", async () => {
  const secret = newSecret();
  const { id } = await lockHype(parseEther("1"), secret, 30n);
  const nonceBefore = await pub.getTransactionCount({ address: payeeAccount.address });
  await assert.rejects(claimSafely(pub, payee, lock, id, secret, terms(parseEther("1"))), /too close/);
  assert.equal(await pub.getTransactionCount({ address: payeeAccount.address }), nonceBefore);
});

test("claimSafely refuses a wrong secret and a settled lock", async () => {
  const secret = newSecret();
  const { id } = await lockHype(parseEther("1"), secret, 300n);
  const t = terms(parseEther("1"));
  await assert.rejects(claimSafely(pub, payee, lock, id, newSecret(), t), /does not match/);
  await pub.waitForTransactionReceipt({ hash: await claimSafely(pub, payee, lock, id, secret, t) });
  await assert.rejects(claimSafely(pub, payee, lock, id, secret, t), /not open/);
});

test("claimSafely refuses a lock with other terms than agreed", async () => {
  const secret = newSecret();
  const amount = parseEther("1");
  const { id } = await lockHype(amount, secret, 300n);
  await assert.rejects(claimSafely(pub, payee, lock, id, secret, { ...terms(amount), expect: { token: USDC, minNet: 0n } }), /another token/);
  await assert.rejects(claimSafely(pub, payee, lock, id, secret, terms(amount + 1n)), /less than agreed/);
  // A lock paying someone else is never claimed with this secret.
  await assert.rejects(claimSafely(pub, payer, lock, id, secret, terms(amount)), /does not pay this account/);
  assert.equal(await revealedSecret(pub, lock, id, 0n), null);
});

test("listLps reads every registered LP", async () => {
  const lps = [payer, payee];
  for (const [i, w] of lps.entries()) {
    const hash = await w.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: "register", args: [`https://lp${i}.example.com/quote`] });
    assert.equal((await pub.waitForTransactionReceipt({ hash })).status, "success");
  }
  const spam = createWalletClient({ chain, account: privateKeyToAccount(key("spam")), transport: http(RPC) });
  await testClient.setBalance({ address: spam.account.address, value: parseEther("1") });
  const hash = await spam.writeContract({ address: registry, abi: REGISTRY_ABI, functionName: "register", args: ["https://127.0.0.1/quote"] });
  assert.equal((await pub.waitForTransactionReceipt({ hash })).status, "success");
  const want = [
    [payerAccount.address.toLowerCase(), "https://lp0.example.com/quote"],
    [payeeAccount.address.toLowerCase(), "https://lp1.example.com/quote"],
  ];
  const listed = await listLps(pub, registry, { pageSize: 1n });
  assert.deepEqual(listed.map((x) => [x.lp.toLowerCase(), x.endpoint.href]), want); // the private endpoint is dropped
  assert.equal((await listLps(pub, registry, { pageSize: 2n, max: 1n })).length, 1);
  await assert.rejects(listLps(pub, registry, { pageSize: 0n }), /pageSize/);
  // The registry names its lock; a taker using another lock refuses the list.
  assert.equal((await pub.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "lock" })).toLowerCase(), lock.toLowerCase());
  assert.equal((await listLps(pub, registry, { lock })).length, 2);
  await assert.rejects(listLps(pub, registry, { lock: USDC }), /another lock/);
});

async function signedLockHype(amount: bigint, secret: Hex, seconds: bigint, sign = true) {
  const point = addressOf(pointOf(secret));
  const deadline = (await pub.getBlock()).timestamp + seconds;
  const t = { payer: payerAccount.address, token: HYPE, amount, point, deadline } as const;
  const sig = sign ? await signTerms(payeeAccount, chain.id, lock, t) : "0x";
  const hash = await payer.writeContract({ address: lock, abi: LOCK_ABI, functionName: "lock", args: [payeeAccount.address, HYPE, amount, point, deadline, sig], value: amount });
  assert.equal((await pub.waitForTransactionReceipt({ hash })).status, "success");
  return { id: lockId(payerAccount.address, payeeAccount.address, HYPE, amount, point, deadline), deadline, t, sig };
}

test("signed terms match the contract and a claimed signed lock counts", async () => {
  const before = await readRecord(pub, lock, payeeAccount.address);
  const secret = newSecret();
  const amount = parseEther("1");
  const { id, t, sig } = await signedLockHype(amount, secret, 300n);
  const onChain = await pub.readContract({ address: lock, abi: LOCK_ABI, functionName: "hashTerms", args: [t.payer, t.token, t.amount, t.point, t.deadline] });
  assert.equal(termsDigest(chain.id, lock, t), onChain);
  assert.equal(await termsSigner(chain.id, lock, t, sig), payeeAccount.address);
  assert.equal((await readLock(pub, lock, id)).signed, true);
  await pub.waitForTransactionReceipt({ hash: await claimSafely(pub, payee, lock, id, secret, terms(amount)) });
  const after = await readRecord(pub, lock, payeeAccount.address);
  assert.deepEqual(after, { ...before, claimed: before.claimed + 1n });
});

test("termsSigner applies the contract's signature rules", async () => {
  const t = { payer: payerAccount.address, token: HYPE, amount: 1n, point: payerAccount.address, deadline: 1000n } as const;
  const sig = await signTerms(payeeAccount, chain.id, lock, t);
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const s = BigInt(`0x${sig.slice(66, 130)}`);
  const v = parseInt(sig.slice(130), 16);
  const high = `${sig.slice(0, 66)}${(N - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}` as Hex;
  assert.equal(await termsSigner(chain.id, lock, t, high), null);
  assert.equal(await termsSigner(chain.id, lock, t, sig.slice(0, 130) as Hex), null);
  assert.equal(await termsSigner(chain.id, lock, t, `${sig.slice(0, 130)}1d` as Hex), null);
  // Other terms, chain or contract recover someone else.
  assert.notEqual(await termsSigner(chain.id, lock, { ...t, amount: 2n }, sig), payeeAccount.address);
  assert.notEqual(await termsSigner(1, lock, t, sig), payeeAccount.address);
  assert.notEqual(await termsSigner(chain.id, registry, t, sig), payeeAccount.address);
  // The contract refuses the high-s twin of a valid signature, as termsSigner does.
  const head = await pub.getBlock();
  const live = { ...t, point: addressOf(pointOf(newSecret())), deadline: head.timestamp + 300n };
  const good = await signTerms(payeeAccount, chain.id, lock, live);
  const gs = BigInt(`0x${good.slice(66, 130)}`);
  const gv = parseInt(good.slice(130), 16);
  const twin = `${good.slice(0, 66)}${(N - gs).toString(16).padStart(64, "0")}${(gv === 27 ? 28 : 27).toString(16)}` as Hex;
  await assert.rejects(
    pub.simulateContract({ account: payerAccount, address: lock, abi: LOCK_ABI, functionName: "lock", args: [payeeAccount.address, HYPE, 1n, live.point, live.deadline, twin], value: 1n }),
    /BadSignature/,
  );
});

test("only signed locks left to expire count against the payee", async () => {
  const before = await readRecord(pub, lock, payeeAccount.address);
  const signed = await signedLockHype(parseEther("1"), newSecret(), 130n);
  const unsigned = await signedLockHype(parseEther("1"), newSecret(), 140n, false);
  assert.equal((await readLock(pub, lock, unsigned.id)).signed, false);
  await testClient.increaseTime({ seconds: 150 });
  await testClient.mine({ blocks: 1 });
  for (const id of [signed.id, unsigned.id]) {
    const hash = await payer.writeContract({ address: lock, abi: LOCK_ABI, functionName: "refund", args: [id] });
    assert.equal((await pub.waitForTransactionReceipt({ hash })).status, "success");
  }
  const after = await readRecord(pub, lock, payeeAccount.address);
  assert.deepEqual(after, { claimed: before.claimed, expired: before.expired + 1n, lastExpiry: signed.deadline });
});

/** Sets `to`'s USDC balance on the fork, finding the token's balance slot by trying each one. */
async function giveUsdc(to: Address, amount: bigint) {
  // OpenZeppelin ERC20's namespaced storage (ERC-7201), then the plain slots.
  const slots = [0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n, ...Array.from({ length: 256 }, (_, i) => BigInt(i))];
  for (const slot of slots) {
    const at = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [to, slot]));
    const old = (await pub.getStorageAt({ address: USDC, slot: at })) ?? toHex(0n, { size: 32 });
    await testClient.setStorageAt({ address: USDC, index: at, value: toHex(amount, { size: 32 }) });
    if ((await pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [to] })) === amount) return;
    await testClient.setStorageAt({ address: USDC, index: at, value: old });
  }
  throw new Error("USDC balance slot not found");
}

test("two USDC locks of one wallet at once: each approval is followed by its own lock", async () => {
  await giveUsdc(payerAccount.address, 10_000_000n);
  const head = await pub.getBlock();
  const order = (amount: bigint) => ({ payee: payeeAccount.address, token: USDC as Address, amount, point: addressOf(pointOf(newSecret())), deadline: head.timestamp + 600n, payeeSig: "0x" as Hex });
  const mined = async (hash: Hex) => (await pub.waitForTransactionReceipt({ hash })).status;

  // Without the queue job: the second approval replaces the first, so the larger lock is short.
  const [a, b] = [order(3_000_000n), order(1_000_000n)];
  assert.equal(await mined(await payer.writeContract({ address: USDC, abi: erc20Abi, functionName: "approve", args: [lock, a.amount] })), "success");
  assert.equal(await mined(await payer.writeContract({ address: USDC, abi: erc20Abi, functionName: "approve", args: [lock, b.amount] })), "success");
  assert.equal(await pub.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [payerAccount.address, lock] }), b.amount);
  const short = await pub
    .simulateContract({ account: payerAccount, address: lock, abi: LOCK_ABI, functionName: "lock", args: [a.payee, a.token, a.amount, a.point, a.deadline, a.payeeSig] })
    .then(() => "accepted", (e: Error) => e.message);
  // BiloaLock turns any refusal of the token's transferFrom into TransferFailed.
  assert.match(short, /TransferFailed/);

  // As one job each in the wallet's queue, both land in full.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = (fn: () => Promise<Hex>) => {
    const run = queue.then(fn, fn).then(mined);
    queue = run.catch(() => undefined);
    return run;
  };
  const [c, d] = [order(3_000_000n), order(1_000_000n)];
  const seen: (bigint | null)[] = [];
  const done = await Promise.all([c, d].map((o) => serial(() => approveAndLock(pub, payer, lock, o, (at) => void seen.push(at)))));
  assert.deepEqual(done, ["success", "success"]);
  assert.ok(seen.every((t) => t !== null && t >= head.timestamp));
  for (const o of [c, d]) {
    const l = await readLock(pub, lock, lockId(payerAccount.address, o.payee, o.token, o.amount, o.point, o.deadline));
    assert.equal(l.state, LockState.Locked);
    assert.equal(l.amount, o.amount);
  }
});
