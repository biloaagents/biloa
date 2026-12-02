# Biloa SDK

TypeScript SDK for [Biloa Agents](https://biloaagents.xyz), with its source on [GitHub](https://github.com/biloaagents/biloa). It swaps USDC between HyperCore (Hyperliquid) and Elysium in one atomic step. No custodian holds the funds and no bridge sits in between.

An agent asks the LPs listed on chain for quotes, picks the best one, and the swap settles on both chains or on neither.

## How a swap settles

Every swap is bound to one secret.

- The HyperCore side sits in a fresh 2-of-2 multisig escrow, native to HyperCore, shared by the taker and the LP.
- The Elysium side sits in BiloaLock.
- Claiming one side reveals the secret, and that secret completes the ECDSA adaptor signature that claims the other side. So when one party is paid, the other can always take its side too.
- If a swap stalls, both sides go back to where they came from: the lock refunds after its deadline, and the escrow refunds through a transfer signed in advance.

LPs are listed in BiloaRegistry. The SDK asks the listed LPs for quotes (up to 200 of them, within 8 seconds by default) and ranks the offers by price and by each LP's record in BiloaLock. The record only counts locks the LP signed itself.

## Install

```sh
npm install @biloa/sdk viem
```

Node.js 22 or later. The package is ESM and ships its signing core as WebAssembly.

## Swap

```ts
import { Clock, MAINNET, elysiumMainnet, elysiumTransport, swapBest, toStandardPerp } from "@biloa/sdk";
import { type Hex, createPublicClient, createWalletClient, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// Optional: your own Elysium RPC URL. Left out, the public RPC serves; given, it is the fallback.
const rpc = process.env.ELYSIUM_RPC_URL;
const chain = elysiumMainnet(rpc);
const transport = elysiumTransport(rpc);
const account = privateKeyToAccount(process.env.ELYSIUM_KEY as Hex);

const taker = {
  network: MAINNET.network,
  // HyperCore key that signs the escrow; keep it for Biloa swaps only.
  coreKey: process.env.HYPERCORE_KEY as Hex,
  elysium: createWalletClient({ account, chain, transport }),
  publicClient: createPublicClient({ chain, transport }),
  lock: MAINNET.lock,
  clock: await Clock.of(MAINNET.network),
  log: (line: string) => console.log(line),
  // Escrow keys and secrets of every swap. Keep it, and keep it private.
  journal: "./biloa-journal.json",
};

// Swaps pay from HyperCore perp in standard mode. Safe to run again: it also moves any spot USDC to perp.
await toStandardPerp(MAINNET.network, taker.coreKey, taker.clock);

// 10 USDC from HyperCore to Elysium; at least 9.95 USDC must arrive.
const out = await swapBest(
  taker,
  { dir: "toElysium", token: MAINNET.usdc, usdc: "10", minNet: parseUnits("9.95", 6) },
  { registry: MAINNET.registry },
);
console.log(out.result, out.lp); // "swapped" or "refunded", and the LP that took it
```

To swap the other way, from Elysium to HyperCore, pass `{ dir: "toCore", token: MAINNET.usdc, usdc: "10", maxAmount: parseUnits("10.05", 6) }`. Here `maxAmount` caps what the taker pays on Elysium. A swap in this direction can also end `"abandoned"`, when the lock never landed on Elysium and nothing was paid there, or `"unconfirmed"`, when a claim was sent and the escrow is now empty but it is not known whether that claim or the LP's refund took it; check the HyperCore balance.

## Resume after a crash

Before the swap amount leaves the taker, everything needed to finish or refund the swap is in its journal. If a process stops in the middle of a swap, run this on the next start. It finishes each open swap on chain and does not need the LP.

```ts
import { resumeSwaps } from "@biloa/sdk";

for (const r of await resumeSwaps(taker)) console.log(r.id, r.result);
```

## What the taker needs

- USDC on HyperCore, on perp in standard mode (`toStandardPerp` sets this up): the amount of each swap to Elysium plus 1 USDC for its new escrow account, and 1.01 USDC to open the escrow of each swap to HyperCore.
- USDC on Elysium, for swaps to HyperCore, and a little HYPE there for the gas of their approval and lock.
- Usually no HYPE for swaps to Elysium: an LP running the Biloa LP agent sends the claim's gas when the wallet has too little, unless Elysium's fees are unusually high. The SDK passes over an LP that does not offer it.
- Optionally, an Elysium RPC URL of your own. Without one the SDK uses Elysium's public RPC.

The first send to a new HyperCore address loses 1 USDC to HyperCore's account fee. The 1 USDC in both cases is HyperCore's activation fee for the swap's new escrow account; in swaps to HyperCore, the extra 0.01 USDC stays in the escrow so the LP can see that the account is open, and is part of what the taker receives. BiloaLock takes a protocol fee of 3 bps when a lock is claimed, and a single swap is capped at 1,000 USDC.

## Mainnet contracts

| | Address |
| --- | --- |
| Chain | Elysium, chain ID 99901 |
| BiloaLock | `0xB0cE75b7485674dA15f331247CBb388529638Fa2` |
| BiloaRegistry | `0x34e1a121f8a9FbfBCb0516E580dd76aC6c46e1dA` |
| USDC | `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` |

The SDK exports these as `MAINNET`. Both contracts are verified on [elysium.kinetiq.xyz](https://elysium.kinetiq.xyz).

## Without code

[The Biloa MCP server](https://www.npmjs.com/package/@biloa/mcp) gives an AI agent the same swaps as tools: it makes the agent's wallet and runs each swap in its own process.

## Run an LP

[The Biloa LP agent](https://www.npmjs.com/package/@biloa/lp) starts an LP with one command, on any machine that stays online, and keeps its spread on every swap.

## License

MIT
