// Deploys BiloaLock and BiloaRegistry on Elysium testnet once. A later run checks the saved
// deployment against the chain instead of deploying again. A deployment of an older lock version
// is set aside with the LP state and taker journal that belong to it, once none of their swaps is open.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { HYPE, LOCK_ABI, REGISTRY_ABI, info } from "@biloa/sdk";
import { type Abi, type Hex, formatEther, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAIN_ID, DIR, type Deployment, FEE_RECIPIENT, LOCK_VERSION, REPO, USDC, clients, fail, keyOf, readDeployment, assertGas, say } from "./common.js";

/** Stages of a swap that may still hold funds, in the LP state and in the taker journal ("stuck" needs a person). */
const LP_OPEN = ["opening", "escrowed", "claimed", "locked", "settling", "refunding", "stuck"];
const TAKER_FINAL = ["done", "refunded", "abandoned", "lost", "unconfirmed"];

/** Moves an older deployment and the files of its swaps aside, named after its lock. */
function setAside(d: Deployment) {
  const files = [`${DIR}/lp-state.json`, `${DIR}/taker-journal.json`].filter((f) => existsSync(f));
  for (const f of files) {
    const open = (JSON.parse(readFileSync(f, "utf8")) as { id: string; stage: string; dir: string }[]).filter((r) =>
      f.endsWith("lp-state.json") ? LP_OPEN.includes(r.stage) : r.dir !== "signing" && !TAKER_FINAL.includes(r.stage),
    );
    if (open.length) fail(`${f} has open swaps on lock ${d.lock} (${open.map((r) => `${r.id} ${r.stage}`).join(", ")}); finish them first`);
  }
  for (const f of [...files, `${DIR}/deployment.json`]) {
    const to = f.replace(/\.json$/, `-${d.lock}.json`);
    if (existsSync(to)) fail(`${to} already exists`);
    renameSync(f, to);
  }
  say(`SET_ASIDE lock ${d.lock} (version ${d.lockVersion ?? 1}) with ${files.length} state files`);
}

const artifact = (name: string) => {
  const a = JSON.parse(readFileSync(`${REPO}/out/${name}.sol/${name}.json`, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: a.abi, bytecode: a.bytecode.object };
};

async function main() {
  const { publicClient, wallet } = clients(keyOf("l"));
  if ((await publicClient.getChainId()) !== CHAIN_ID) fail("RPC is not Elysium testnet");
  // L deploys and runs the LP, U is the taker; fund.js funded both before this.
  await assertGas(publicClient, [["L", wallet.account.address], ["U", privateKeyToAccount(keyOf("u")).address]]);
  const path = `${DIR}/deployment.json`;

  if (existsSync(path) && (readDeployment().lockVersion ?? 1) !== LOCK_VERSION) setAside(readDeployment());
  if (existsSync(path)) {
    const d = readDeployment();
    const read = <T>(functionName: "usdc" | "maxUsdc" | "maxHype" | "FEE_BPS") =>
      publicClient.readContract({ address: d.lock, abi: LOCK_ABI, functionName }) as Promise<T>;
    const ok =
      d.chainId === CHAIN_ID &&
      (await read<string>("usdc")).toLowerCase() === USDC &&
      (await read<bigint>("maxUsdc")).toString() === d.maxUsdc &&
      (await read<bigint>("maxHype")).toString() === d.maxHype &&
      (await read<bigint>("FEE_BPS")) === 3n &&
      (await publicClient.readContract({ address: d.lock, abi: LOCK_ABI, functionName: "MIN_CLAIM_WINDOW" })) === 120n &&
      (await publicClient.readContract({ address: d.registry, abi: REGISTRY_ABI, functionName: "lock" }).catch(() => "none")).toLowerCase() ===
        d.lock.toLowerCase();
    if (!ok) fail(`${path} does not match the chain; inspect it by hand`);
    say(`DEPLOYMENT_OK lock ${d.lock} registry ${d.registry} (deployed before)`);
    return;
  }

  // The HYPE cap is 1,000 USDC at the HyperCore testnet mid price, rounded down to whole HYPE.
  const mids = (await info("Testnet", { type: "allMids" })) as Record<string, string>;
  const mid = mids.HYPE;
  if (!mid || !/^\d+(\.\d+)?$/.test(mid)) fail("no HYPE mid price on HyperCore testnet");
  const maxHype = ((1000n * 10n ** 8n) / parseUnits(mid, 8)) * 10n ** 18n;
  const maxUsdc = 1000n * 10n ** 6n;
  if (maxHype === 0n) fail(`HYPE mid ${mid} gives a zero cap`);

  const lockArt = artifact("BiloaLock");
  const regArt = artifact("BiloaRegistry");
  const lockTx = await wallet.deployContract({ abi: lockArt.abi, bytecode: lockArt.bytecode, args: [USDC, FEE_RECIPIENT, maxUsdc, maxHype] });
  const lockRc = await publicClient.waitForTransactionReceipt({ hash: lockTx });
  if (lockRc.status !== "success" || !lockRc.contractAddress) fail("BiloaLock deploy failed");
  const regTx = await wallet.deployContract({ abi: regArt.abi, bytecode: regArt.bytecode, args: [lockRc.contractAddress] });
  const regRc = await publicClient.waitForTransactionReceipt({ hash: regTx });
  if (regRc.status !== "success" || !regRc.contractAddress) fail("BiloaRegistry deploy failed");

  const d: Deployment = {
    chainId: CHAIN_ID,
    lockVersion: LOCK_VERSION,
    lock: lockRc.contractAddress,
    registry: regRc.contractAddress,
    usdc: USDC,
    feeRecipient: FEE_RECIPIENT,
    maxUsdc: maxUsdc.toString(),
    maxHype: maxHype.toString(),
    hypeMid: mid,
    block: lockRc.blockNumber.toString(),
    txs: [lockTx, regTx],
  };
  writeFileSync(path, JSON.stringify(d, null, 1) + "\n", { mode: 0o600 });
  const fees = await publicClient.readContract({ address: d.lock, abi: LOCK_ABI, functionName: "fees", args: [HYPE] });
  say(`DEPLOYED lock ${d.lock} (tx ${lockTx}) registry ${d.registry} (tx ${regTx})`);
  say(`CAPS maxUsdc 1000 USDC, maxHype ${formatEther(maxHype)} HYPE at mid ${mid}; fees ${fees}`);
}

main().catch((e) => fail(`deploy: ${String((e as { shortMessage?: string }).shortMessage ?? e).split("\n")[0]}`));
