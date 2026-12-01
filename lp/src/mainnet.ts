// Biloa on mainnet: the contracts an LP uses and the bridge from HyperCore to Elysium.
import type { Address } from "viem";

export const NETWORK = "Mainnet" as const;
export const CHAIN_ID = 99901;
/** BiloaLock and BiloaRegistry (deployed and verified 30 Nov 2026; setup checks both on chain). */
export const LOCK: Address = "0xB0cE75b7485674dA15f331247CBb388529638Fa2";
export const REGISTRY: Address = "0x34e1a121f8a9FbfBCb0516E580dd76aC6c46e1dA";
/** The Biloa relay: it gives an LP a public URL over the LP's own outbound link, with no server or domain. */
export const RELAY = "https://relay.biloaagents.xyz";
/** Circle's USDC on Elysium, the token the lock settles. */
export const USDC: Address = "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65";

/** HyperEVM, Circle's USDC there, and Elysium's bridge contracts on it (Kinetiq docs). */
export const HYPEREVM_CHAIN_ID = 999;
export const HYPEREVM_RPC = "https://rpc.hyperliquid.xyz/evm";
export const EVM_USDC: Address = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";
export const INBOX: Address = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
export const EVM_ROUTER: Address = "0x5D24f760DD7664b4214bDD4B04a3f62B9edd68c0";
/** HyperCore system addresses: a spot send to one moves the token to the sender's HyperEVM account. */
export const HYPE_SYSTEM: Address = "0x2222222222222222222222222222222222222222";
export const USDC_SYSTEM: Address = "0x2000000000000000000000000000000000000000";
