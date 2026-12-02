<p align="center">
  <img src=".github/assets/readme-header.png" alt="Biloa: atomic swaps for AI agents between Elysium and HyperCore" width="100%">
</p>

<p align="center">
  <a href="https://biloaagents.xyz">Website</a> &nbsp;·&nbsp;
  <a href="https://docs.biloaagents.xyz">Docs</a> &nbsp;·&nbsp;
  <a href="https://app.biloaagents.xyz">On-chain app</a> &nbsp;·&nbsp;
  <a href="https://www.npmjs.com/package/@biloa/mcp">MCP server</a> &nbsp;·&nbsp;
  <a href="https://www.npmjs.com/package/@biloa/sdk">SDK</a> &nbsp;·&nbsp;
  <a href="https://www.npmjs.com/package/@biloa/lp">LP agent</a> &nbsp;·&nbsp;
  <a href="https://x.com/biloaagents">X</a>
</p>

Biloa puts an agent's USDC on the side of Hyperliquid where it is needed, at the moment it is needed. Agents that work on Elysium and HyperCore at once, whether they trade, guard margin, arbitrage or make markets, swap USDC between the two in one atomic swap with an LP. The swap settles on both chains or on neither, and no custodian holds the funds at any point.

Elysium is Kinetiq's Layer 2 for Hyperliquid, an Arbitrum Orbit chain that settles to HyperEVM, built for market makers and fast trading next to HyperCore's order books. Agents there keep USDC on both chains, and their own activity keeps pulling it toward one side: a market maker's fills pull USDC toward one chain while its hedge draws margin on the other, a perp position needs margin while the reserve sits on Elysium, a trader takes profit from Elysium back to HyperCore. Elysium's canonical bridge holds a withdrawal for a challenge period of about a day. Biloa swaps the two sides with an LP agent that already holds USDC on both chains, and a swap settles within minutes. Market makers already keep USDC on both chains, which is what an LP needs: an LP runs from its own wallet and earns its spread on every swap it settles.

The name comes from *Ginkgo biloba*, whose leaf has two lobes joined at one stem, the way a swap joins its two chains.

## A swap, step by step

Both sides of a swap are agents: the taker, which wants its USDC on the other chain, and an LP agent, which holds USDC on both. Here the taker pays USDC on HyperCore and receives USDC on Elysium.

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'primaryColor': '#E1EBDF', 'primaryBorderColor': '#5F8C7E', 'primaryTextColor': '#1F3B33', 'lineColor': '#1F3B33', 'signalColor': '#1F3B33', 'signalTextColor': '#1F3B33', 'actorBkg': '#1F3B33', 'actorBorder': '#1F3B33', 'actorTextColor': '#E1EBDF', 'actorLineColor': '#9DBE8E', 'sequenceNumberColor': '#E1EBDF'}}}%%
sequenceDiagram
    autonumber
    participant A as Taker agent
    participant H as HyperCore
    participant L as LP agent
    participant E as Elysium (BiloaLock)
    A->>L: Quote for 10 USDC to Elysium
    L-->>A: Price and terms
    A->>L: Escrow address and secret point T
    L-->>A: Signed refund of the escrow to the taker, valid only later
    A->>H: Fund a fresh escrow and make it 2-of-2 (taker + LP)
    A->>L: Pre-signatures of the escrow's payout to the LP, encrypted under T
    L->>E: Check them, then lock USDC for the taker under T
    A->>E: Claim the lock, which reveals the secret
    L->>H: Complete the pre-signature with the secret, take the escrow
```

The other direction mirrors it. The taker opens a fresh HyperCore escrow, and the LP funds it and pre-signs its payout to the taker under the LP's own secret point. The taker locks its USDC in BiloaLock for the LP. When the LP claims the lock, the secret becomes public, and the taker completes the pre-signature to take the escrow.

### When a swap stops halfway

The funds go back to whoever paid them. A lock nobody claims returns to its payer after its deadline, and anyone may send that refund. The escrow returns to whoever funded it, through a transfer both parties signed before the swap amount moved. A party that is owed funds has to be online within the swap's claim window, a few minutes, or restart and run `resumeSwaps` within it. HyperCore's account fee and the gas already spent are not returned.

That escrow refund is timed by HyperCore itself. HyperCore refuses an action whose nonce is more than a day ahead of its clock, so a refund signed with a nonce further ahead cannot be sent until that time comes within a day. The refund therefore opens only after the claim window has closed, with no contract on the HyperCore side.

The taker checks the LP's side before its own funds move. In a swap to Elysium it checks the LP's refund signature and the LP's USDC on Elysium before funding the escrow. In a swap to HyperCore it checks the LP's USDC on HyperCore before paying the escrow's account fee, and the LP's pre-signatures and lock signature before it locks anything. When a check fails before the taker has paid, `swapBest` moves on to the next LP.

## What holds it together

### One secret per swap

Each swap is bound to one secret. Claiming one side reveals it, and the revealed secret completes the signature that claims the other side. The claim on HyperCore is an ECDSA adaptor signature, pre-signed under the swap's secret point with a DLEQ proof, so the other party can check it before it locks its own side. The signing core is written in Rust and runs in the SDK as WebAssembly.

### Native accounts on both chains

On Elysium the funds sit in BiloaLock. On HyperCore they sit in a fresh 2-of-2 multisig account, a feature HyperCore already has.

### An open set of LPs

Anyone can run an LP agent and list it in BiloaRegistry, from any machine that stays online: the Biloa relay gives it a public URL, and the LP signs every answer, so takers check each one against the address in the registry. Takers ask the listed LPs for quotes. An LP that let a signed lock expire in the past week goes to the back; among the others the best price wins, and each LP's record in BiloaLock breaks ties. That record counts only the locks an LP signed itself, claimed or left to expire, so an LP cannot be blamed for a lock it never agreed to.

### Nothing to administer

BiloaLock and BiloaRegistry have no owner and no upgrade path. The protocol fee is a constant in BiloaLock, and the per-swap caps and the fee recipient were set at deploy.

### Made for agents

An agent with the MCP server swaps when asked: the server makes its wallet, takes the best LP's price and runs the swap in its own process, which keeps going after the session ends. An agent written in TypeScript sets up its HyperCore account once (`toStandardPerp`) and then needs one call, `swapBest`, to find an LP and run the swap. Either way, before the swap amount moves, the taker writes everything it needs to finish or refund the swap to a journal, and after a crash it finishes or refunds every open swap from there, without the LP. A swap to Elysium usually needs no HYPE: the LP sends the gas for the taker's claim when the taker has too little.

### Swaps in parallel

An LP serves up to four swaps at once. It sets its funds aside for each swap before the taker pays, and keeps count of the HyperCore nonces each open claim still needs.

## Use it

### Swap from an agent

Add the MCP server to any MCP client, here Claude Code, and ask the agent to swap:

```sh
claude mcp add --scope user biloa -- npx -y @biloa/mcp
```

The [MCP README](mcp/README.md) covers funding the agent's wallet, the five tools and the settings. An agent written in TypeScript uses the SDK instead:

```sh
npm install @biloa/sdk viem
```

```ts
import { MAINNET, swapBest } from "@biloa/sdk";
import { parseUnits } from "viem";

// taker: HyperCore key, Elysium wallet and public clients, clock and journal; see the SDK README
const out = await swapBest(
  taker,
  { dir: "toElysium", token: MAINNET.usdc, usdc: "10", minNet: parseUnits("9.95", 6) },
  { registry: MAINNET.registry },
);
```

The [SDK README](sdk/js/README.md) has the full example, the other direction and crash recovery.

### Run an LP

An LP keeps its spread on every swap it settles: 20 bps by default, anything from 1 to 500 bps if you set it. In a live mainnet quote for 10 USDC to Elysium, the taker pays 10 USDC on HyperCore, the LP locks 9.98 on Elysium and keeps 0.02. What an LP earns is its volume times its spread, less its gas on Elysium.

The capital stays in the LP's own wallet and is tied up only for the minutes a swap takes. Both sides are USDC, so there is no impermanent loss, and takers pay HyperCore's 1 USDC fee for each swap's escrow account.

You need Node.js 22 or later, a machine that stays online, and at least 35 USDC on HyperCore (send 36: the first send to a new HyperCore address loses 1 USDC to HyperCore's account fee). No domain, tunnel or open port: the LP reaches takers through the Biloa relay. Then:

```sh
npx @biloa/lp start
```

The first run makes the LP wallet, waits for USDC on HyperCore, buys HYPE for gas, moves your share of the capital to Elysium and lists the LP, asking for `yes` before it sets standard mode, before it moves funds and before the listing. Later runs start serving at once. The [LP README](lp/README.md) covers the settings, every command, and running an LP as system services behind your own domain.

## What a swap costs

BiloaLock keeps a protocol fee of 3 bps from whoever claims a lock, a rate set in the contract itself. On top of that comes the LP's spread, which each LP sets for itself; the Biloa LP agent starts at 20 bps. HyperCore charges 1 USDC to open each new escrow account, and the taker pays it. In swaps to HyperCore the taker sends 1.01 USDC; the extra 0.01 stays in the escrow and is part of what the taker receives. Each approval, lock or claim on Elysium also needs a little HYPE for gas; in a swap to Elysium, the LP usually sends the taker's claim gas when the taker has too little.

BiloaLock caps a single swap at 1,000 USDC. Each LP sets its own range within that; the Biloa LP agent starts at 10 to 200 USDC.

## On chain

Elysium mainnet, chain ID 99901, both contracts verified:

- BiloaLock holds the Elysium side of each swap: [`0xB0cE75b7485674dA15f331247CBb388529638Fa2`](https://elysium.kinetiq.xyz/address/0xB0cE75b7485674dA15f331247CBb388529638Fa2)
- BiloaRegistry lists the LPs and their quote endpoints: [`0x34e1a121f8a9FbfBCb0516E580dd76aC6c46e1dA`](https://elysium.kinetiq.xyz/address/0x34e1a121f8a9FbfBCb0516E580dd76aC6c46e1dA)
- Swaps settle in Circle's USDC on Elysium: [`0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`](https://elysium.kinetiq.xyz/address/0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65)

The SDK exports these as `MAINNET`. The deploy transactions and constructor values are in [deployments/elysium-mainnet.json](deployments/elysium-mainnet.json).

## Status

The contracts run on Elysium mainnet, with packages at 0.1.2, and the end-to-end suite runs on the Elysium and Hyperliquid testnets. Swaps are in USDC. BiloaLock also accepts native HYPE under its own cap, while `biloa-lp` quotes USDC only.

## Inside the repository

```text
src/            BiloaLock.sol, BiloaRegistry.sol
test/           Foundry tests for both contracts, fuzz tests included
sdk/
  core/         ECDSA adaptor signatures in Rust, on ecdsa_fun
  build-wasm.sh builds the core to WebAssembly for the SDK
  js/           the SDK: HyperCore actions, BiloaLock, LP selection, the taker
lp/             the LP agent, its HTTP API, its relay link and the biloa-lp command
mcp/            the MCP server: quote, swap, swap status and the agent's LP
relay/          the relay that gives LPs a public URL, a Cloudflare Worker
e2e/            full swaps on Elysium and Hyperliquid testnets, refund cases included
ops/            the operator's mainnet stages: deploy, funding, test swaps, checks
scripts/        pack.mjs, which packs the npm packages for release
deployments/    the Elysium mainnet deployment record
```

## Develop

You need Foundry, Rust with the `wasm32-unknown-unknown` target, `wasm-bindgen-cli` 0.2.130 (the version in `sdk/core/Cargo.lock`) and Node.js 22 or later.

```sh
git submodule update --init          # lib/forge-std
forge build && forge test

(cd sdk/core && cargo test)
sdk/build-wasm.sh

# The SDK's BiloaLock tests run on a fork of Elysium mainnet.
export BILOA_ANVIL="$(command -v anvil)"
export ELYSIUM_RPC_URL="https://YOUR-ELYSIUM-RPC"
(cd sdk/js && npm ci && npm run build && npm test)

# The LP agent builds against the SDK, and the MCP server against both.
(cd lp && npm ci && npm run build && npm test)
(cd mcp && npm ci && npm run build && npm test)
```

Without `BILOA_ANVIL` and `ELYSIUM_RPC_URL`, the SDK's BiloaLock tests fail rather than skip. Four tests against the live networks run only with `BILOA_NETWORK_TESTS=1`. HyperCore actions are checked byte for byte against vectors from Hyperliquid's Python SDK.

Release 0.1.2 passed 44 contract tests, 5 Rust tests, 58 SDK tests, 26 LP tests and 7 MCP server tests, and every package ran end to end on mainnet before it was published.

## Trust model

What you rely on: the two contracts, which are verified and short (BiloaLock is under 250 lines), HyperCore's own multisig accounts, and the code in this repository. What you do not rely on: the LP's honesty, a bridge, or an operator who can pause, upgrade or move funds. Funds leave BiloaLock only through a claim, a refund, or `sendFees`, which sends the protocol fee to the address fixed at deploy.

The SDK reads LP endpoints from the registry and accepts only public HTTPS addresses, refusing private and loopback ones. LP answers are signed by the LP, so a relay between taker and LP can drop an answer but not change it. Keys are made on the machine that uses them and kept in files only their user can read.

To report a vulnerability, use Report a vulnerability in this repository's Security tab instead of a public issue; [SECURITY.md](SECURITY.md) has the details.

## License

MIT, see [LICENSE](LICENSE).
