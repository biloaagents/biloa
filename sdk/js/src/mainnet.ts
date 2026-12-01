// Biloa on mainnet: the contracts on Elysium (chain 99901), verified on elysium.kinetiq.xyz.
import { type Address, type Chain, defineChain } from "viem";
import { ELYSIUM_PUBLIC_RPC } from "./rpc.js";

export const MAINNET = {
  network: "Mainnet",
  chainId: 99901,
  /** BiloaLock: holds the Elysium side of each swap. */
  lock: "0xB0cE75b7485674dA15f331247CBb388529638Fa2" as Address,
  /** BiloaRegistry: the LPs takers ask for quotes. */
  registry: "0x34e1a121f8a9FbfBCb0516E580dd76aC6c46e1dA" as Address,
  /** Circle's USDC on Elysium, the token swaps settle. */
  usdc: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" as Address,
} as const;

/** Elysium mainnet for viem clients; pair it with elysiumTransport. `rpcUrl` defaults to the public RPC. */
export function elysiumMainnet(rpcUrl: string = ELYSIUM_PUBLIC_RPC): Chain {
  return defineChain({
    id: MAINNET.chainId,
    name: "Elysium",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}
