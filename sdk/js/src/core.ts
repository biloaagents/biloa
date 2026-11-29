// Adaptor signatures from the Rust core (biloa-core, compiled to wasm).
import { createRequire } from "node:module";
import type { Address, Hex } from "viem";

interface Wasm {
  newSecret(): string;
  pointOf(secret: string): string;
  addressOf(point: string): string;
  presign(key: string, point: string, digest: string): string;
  verify(signer: string, point: string, digest: string, presig: string): boolean;
  complete(presig: string, secret: string, digest: string, signerAddress: string): { r: Hex; s: Hex; v: number };
}

const wasm = createRequire(import.meta.url)("../../wasm/biloa_core.js") as Wasm;

export interface Signature {
  r: Hex;
  s: Hex;
  v: number;
}

/** A fresh random secret t. Use one per swap and never reuse it. */
export function newSecret(): Hex {
  return wasm.newSecret() as Hex;
}

/** Compressed point of a secret or private key (33 bytes). */
export function pointOf(secret: Hex): Hex {
  return wasm.pointOf(secret) as Hex;
}

/** Ethereum address of a point. BiloaLock stores T in this form. */
export function addressOf(point: Hex): Address {
  return wasm.addressOf(point) as Address;
}

/** Pre-signs a 32-byte digest with `key`, encrypted under point T. */
export function presign(key: Hex, point: Hex, digest: Hex): Hex {
  return wasm.presign(key, point, digest) as Hex;
}

/**
 * True if completing `presig` with the secret of T yields a signature over `digest` by the key
 * `signer`, and that key belongs to `signerAddress` (the escrow's authorized user).
 */
export function verifyPresig(signer: Hex, signerAddress: Address, point: Hex, digest: Hex, presig: Hex): boolean {
  try {
    if (addressOf(signer).toLowerCase() !== signerAddress.toLowerCase()) return false;
    return wasm.verify(signer, point, digest, presig);
  } catch {
    return false; // malformed input
  }
}

/** Completes a pre-signature with secret t; the result is low-s and recovers to `signerAddress`. */
export function complete(presig: Hex, secret: Hex, digest: Hex, signerAddress: Address): Signature {
  return wasm.complete(presig, secret, digest, signerAddress.toLowerCase());
}

/** Compressed form of an uncompressed public key (0x04 || x || y), as viem accounts expose it. */
export function compressKey(publicKey: Hex): Hex {
  if (!/^0x04[0-9a-fA-F]{128}$/.test(publicKey)) throw new Error("not an uncompressed public key");
  const y = BigInt(`0x${publicKey.slice(68)}`);
  return `0x${y % 2n === 0n ? "02" : "03"}${publicKey.slice(4, 68)}` as Hex;
}
