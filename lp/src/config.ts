// Secret files and the Elysium chain definition, shared by the LP agent and the testnet run.
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { type Chain, type Hex, defineChain } from "viem";

/**
 * Reads a secret from a file only its owner can read. A systemd credential is exempt: systemd
 * grants the service user read access by an ACL, which shows as group bits in the mode.
 */
export function secret(path: string): string {
  const creds = process.env.CREDENTIALS_DIRECTORY;
  const isCredential = !!creds && resolve(path).startsWith(resolve(creds) + "/");
  if (!isCredential && statSync(path).mode & 0o077) throw new Error(`${path} must be 0600`);
  return readFileSync(path, "utf8").trim();
}

export function key(path: string): Hex {
  const raw = secret(path);
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`${path} is not a 32-byte hex key`);
  return (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
}

export function elysiumChain(id: number, url: string): Chain {
  return defineChain({
    id,
    name: "Elysium",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
}
