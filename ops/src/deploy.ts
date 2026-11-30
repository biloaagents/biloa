// Stage 3d: deploys BiloaLock and BiloaRegistry on Elysium mainnet as the deployer's (D) first
// two transactions, so both addresses are known before anything is sent and a rerun continues
// instead of deploying twice. It checks the deployed code against the build, then records the
// deployment in DIR and in the repository. Nothing is sent until the operator types "yes".
import { createInterface } from "node:readline/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LOCK_ABI, REGISTRY_ABI, info } from "@biloa/sdk";
import { type Abi, type Address, type Hex, encodeAbiParameters, formatEther, getContractAddress, parseAbi, parseUnits } from "viem";
import { DIR, ELYSIUM_CHAIN_ID, ELYSIUM_USDC, FEE_RECIPIENT, NET, addressOf, elysium, fail, keyOf, say } from "./common.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RECORD = `${DIR}/deployment.json`;
const PUBLIC_RECORD = `${REPO}/deployments/elysium-mainnet.json`;
/** Version 2: lock terms signed by the payee and records per payee (29 Nov 2026). */
const LOCK_VERSION = 2;
/** Per-swap caps, decided 27 Nov 2026: 1,000 USDC, and HYPE worth 1,000 USDC at deploy, in whole HYPE. */
const MAX_USDC = 1000n * 10n ** 6n;
const FEE_RECIPIENT_ABI = parseAbi(["function feeRecipient() view returns (address)"]);
let step = "start";

interface Artifact {
  abi: Abi;
  bytecode: { object: Hex };
  deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> };
}

const artifact = (name: string) => {
  const path = `${REPO}/out/${name}.sol/${name}.json`;
  if (!existsSync(path)) fail(`${path} is missing; build the contracts first`);
  return JSON.parse(readFileSync(path, "utf8")) as Artifact;
};

/** True when the code on chain is the build's runtime code, with only its immutables filled in. */
function sameCode(onChain: Hex, a: Artifact): boolean {
  const want = Buffer.from(a.deployedBytecode.object.slice(2), "hex");
  const got = Buffer.from(onChain.slice(2), "hex");
  if (want.length !== got.length) return false;
  for (const refs of Object.values(a.deployedBytecode.immutableReferences ?? {})) {
    for (const { start, length } of refs) got.fill(0, start, start + length);
  }
  return want.equals(got);
}

async function main() {
  step = "accounts";
  const { publicClient: ely, wallet } = elysium(keyOf("deployer"));
  const D = addressOf("deployer");
  if ((await ely.getChainId()) !== ELYSIUM_CHAIN_ID) fail("the Elysium RPC is not mainnet 99901");
  const lockArt = artifact("BiloaLock");
  const regArt = artifact("BiloaRegistry");
  const lock = getContractAddress({ from: D, nonce: 0n });
  const registry = getContractAddress({ from: D, nonce: 1n });
  const code = async (a: Address) => (await ely.getCode({ address: a })) ?? "0x";
  const read = <T>(functionName: "usdc" | "maxUsdc" | "maxHype" | "FEE_BPS" | "MIN_CLAIM_WINDOW") =>
    ely.readContract({ address: lock, abi: LOCK_ABI, functionName }) as Promise<T>;
  /** The lock on chain is this build, set up with this stage's constants and a whole-HYPE cap. */
  const checkLock = async () => {
    if (!sameCode(await code(lock), lockArt)) fail(`code at ${lock} is not this build of BiloaLock`);
    const fee = await ely.readContract({ address: lock, abi: FEE_RECIPIENT_ABI, functionName: "feeRecipient" });
    if ((await read<Address>("usdc")).toLowerCase() !== ELYSIUM_USDC.toLowerCase()) fail("lock USDC differs");
    if (fee.toLowerCase() !== FEE_RECIPIENT.toLowerCase()) fail(`lock fee recipient is ${fee}`);
    const hype = await read<bigint>("maxHype");
    if ((await read<bigint>("maxUsdc")) !== MAX_USDC || hype === 0n || hype % 10n ** 18n !== 0n) fail("lock caps differ");
    if ((await read<bigint>("FEE_BPS")) !== 3n || (await read<bigint>("MIN_CLAIM_WINDOW")) !== 120n) fail("lock constants differ");
    return fee;
  };

  // --- caps: a lock already on chain keeps its own; otherwise the HYPE cap comes from the mid now ---
  step = "caps";
  let maxHype: bigint;
  let hypeMid: string;
  const lockLive = (await code(lock)) !== "0x";
  if (lockLive) {
    await checkLock();
    maxHype = await read<bigint>("maxHype");
    hypeMid = existsSync(RECORD) ? (JSON.parse(readFileSync(RECORD, "utf8")) as { hypeMid: string }).hypeMid : "unknown";
  } else {
    const mids = (await info(NET, { type: "allMids" })) as Record<string, string>;
    hypeMid = mids.HYPE ?? "";
    if (!/^\d+(\.\d+)?$/.test(hypeMid)) fail("no HYPE mid price on HyperCore");
    maxHype = ((1000n * 10n ** 8n) / parseUnits(hypeMid, 8)) * 10n ** 18n;
    if (maxHype === 0n) fail(`HYPE mid ${hypeMid} gives a zero cap`);
  }
  const args = [ELYSIUM_USDC, FEE_RECIPIENT, MAX_USDC, maxHype] as const;
  const lockArgs = encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }],
    [...args],
  );
  // The registry is bound to this lock, which is deployed first.
  const regArgs = encodeAbiParameters([{ type: "address" }], [lock]);

  // --- what goes out, and the operator's yes before anything is sent ---
  step = "plan";
  const nonce = await ely.getTransactionCount({ address: D, blockTag: "pending" });
  const regLive = (await code(registry)) !== "0x";
  const todo = [!lockLive && "BiloaLock", !regLive && "BiloaRegistry"].filter(Boolean) as string[];
  if (todo.length) {
    if (nonce !== (lockLive ? 1 : 0))
      fail(`D ${D} is at nonce ${nonce} but the ${lockLive ? "registry" : "lock"} is missing: a deploy may still be pending (wait and rerun), or nonce ${lockLive ? 1 : 0} went elsewhere and that address is lost`);
    say(`PLAN deploy ${todo.join(" and ")} from D ${D} (holds ${formatEther(await ely.getBalance({ address: D }))} HYPE)`);
    say(`PLAN BiloaLock at ${lock}${lockLive ? " (already deployed and checked on chain)" : ""}: USDC ${ELYSIUM_USDC}, fee recipient ${FEE_RECIPIENT} (fixed for good), fee 3 bps`);
    say(`PLAN caps per swap: ${MAX_USDC / 10n ** 6n} USDC and ${formatEther(maxHype)} HYPE (1,000 USDC at the HyperCore mid ${hypeMid})`);
    say(`PLAN BiloaRegistry at ${registry}, bound to the lock`);
    if (!process.stdin.isTTY) fail("run this from a terminal: the stage asks before it deploys");
    const rl = createInterface({ input: process.stdin });
    say("CONFIRM type yes and press Enter to deploy; anything else stops here");
    const asked = Date.now();
    const answer = await new Promise<string>((done) => {
      // Lines typed before the plan was shown arrive at once; only an answer typed after it counts.
      rl.on("line", (line) => {
        if (Date.now() - asked > 500) done(line.trim());
      });
      rl.once("close", () => fail("no answer; stopped before deploying"));
    });
    rl.removeAllListeners("close");
    rl.removeAllListeners("line");
    rl.close();
    if (answer !== "yes") fail("stopped before deploying");
    if (((await code(lock)) !== "0x") !== lockLive) fail("the lock appeared while waiting for the answer; run the stage again");
  }

  // --- each deploy is sent with its own nonce, so a repeat cannot create a second copy ---
  const old = (existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, "utf8")) : {}) as { txs?: Record<string, Hex>; blocks?: Record<string, string> };
  const txs: Record<string, Hex> = { ...old.txs };
  const blocks: Record<string, string> = { ...old.blocks };
  const record = () => ({
    chainId: ELYSIUM_CHAIN_ID,
    lockVersion: LOCK_VERSION,
    lock,
    registry,
    usdc: ELYSIUM_USDC,
    feeRecipient: FEE_RECIPIENT,
    maxUsdc: MAX_USDC.toString(),
    maxHype: maxHype.toString(),
    hypeMid,
    deployer: D,
    txs,
    blocks,
  });
  for (const [name, at, n, data] of [
    ["BiloaLock", lock, 0, (lockArt.bytecode.object + lockArgs.slice(2)) as Hex],
    ["BiloaRegistry", registry, 1, (regArt.bytecode.object + regArgs.slice(2)) as Hex],
  ] as const) {
    if ((await code(at)) !== "0x") continue;
    step = `deploy ${name}`;
    const hash = await wallet!.sendTransaction({ data, nonce: n });
    txs[name] = hash;
    // Saved at once, so a later run still knows the mid and the tx behind each contract.
    writeFileSync(RECORD, JSON.stringify(record(), null, 1) + "\n", { mode: 0o600 });
    say(`SENT ${name} (Elysium tx ${hash})`);
    const rc = await ely.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (rc.status !== "success" || rc.contractAddress?.toLowerCase() !== at.toLowerCase()) fail(`${name} deploy failed (tx ${hash})`);
    blocks[name] = rc.blockNumber.toString();
    writeFileSync(RECORD, JSON.stringify(record(), null, 1) + "\n", { mode: 0o600 });
    say(`DEPLOYED ${name} at ${at} in block ${rc.blockNumber}`);
  }

  // --- the chain holds exactly the build, set up as planned ---
  step = "check";
  const fee = await checkLock();
  if ((await read<bigint>("maxHype")) !== maxHype) fail("lock HYPE cap differs from the plan");
  if (!sameCode(await code(registry), regArt)) fail(`code at ${registry} is not this build of BiloaRegistry`);
  const bound = await ely.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "lock" });
  if (bound.toLowerCase() !== lock.toLowerCase()) fail(`registry ${registry} is bound to ${bound}, not the lock`);
  if ((await ely.readContract({ address: registry, abi: REGISTRY_ABI, functionName: "count" })) !== 0n) say("NOTE the registry already lists LPs");
  say(`CODE_OK BiloaLock ${lock} and BiloaRegistry ${registry} match the build; fee recipient ${fee}, caps ${MAX_USDC / 10n ** 6n} USDC and ${formatEther(maxHype)} HYPE`);

  // --- the records: DIR for the stages that follow, the repository for everyone ---
  step = "record";
  const final = JSON.stringify(record(), null, 1) + "\n";
  writeFileSync(RECORD, final, { mode: 0o600 });
  mkdirSync(dirname(PUBLIC_RECORD), { recursive: true });
  writeFileSync(PUBLIC_RECORD, final, { mode: 0o644 });
  writeFileSync(`${DIR}/verify.txt`, `${lock} ${lockArgs}\n${registry} ${regArgs}\n`, { mode: 0o600 });
  say("BILOA_DEPLOY_OK");
  process.exitCode = 0;
}

process.exitCode = 1; // set to 0 only after BILOA_DEPLOY_OK
main().catch((e) => {
  const err = e as { shortMessage?: string; message?: string; details?: string };
  const text = [err.shortMessage ?? err.message ?? String(e), err.details].filter(Boolean).join(" | ");
  fail(`deploy (${step}): ${text.replace(/\s+/g, " ").slice(0, 400)}`);
});
