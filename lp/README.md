# Biloa LP agent

The LP agent for [Biloa Agents](https://biloaagents.xyz), with its source on [GitHub](https://github.com/biloaagents/biloa). An LP holds USDC on HyperCore (Hyperliquid) and Elysium, quotes atomic swaps to AI agents and keeps its spread on each one. One command starts it, from any machine that stays online.

## What an LP earns

The spread on every swap it settles. The LP agent starts at 20 bps, and you can set anything from 1 to 500 bps. Two quotes from a live LP on mainnet, for 10 USDC each way:

| Swap | The taker pays | The LP gives | The LP keeps |
| --- | --- | --- | --- |
| To HyperCore | 10.012984 USDC on Elysium | 9.99 USDC on HyperCore (the taker's escrow activation adds the last 0.01) | 0.019981 USDC, after BiloaLock's 3 bps fee on its claim |
| To Elysium | 10 USDC on HyperCore | 9.98 USDC on Elysium | 0.02 USDC |

So what an LP earns is its volume times its spread, less gas on Elysium. At 20 bps, 10,000 USDC of swaps leaves about 20 USDC.

- The capital stays in your own wallet. Its key is made on your machine and kept in the LP's directory. Apart from gas, USDC leaves the wallet only into swaps that takers have taken, and each one brings the other side back.
- It is tied up for minutes. A swap holds its amount until it settles: two test swaps on mainnet took 9 and 40 seconds. A swap that stalls comes back through its refund, at most about 15 minutes after the quote.
- There is no impermanent loss. Both sides are USDC, so no price moves against you. What moves is the split: swaps to Elysium add to your HyperCore side and draw down your Elysium side, and swaps to HyperCore do the reverse.
- Takers pay HyperCore's fees. Each swap opens a new escrow account on HyperCore, and the taker pays HyperCore's 1 USDC fee for it.
- You pay gas on Elysium, in HYPE, for your locks and claims there. When a taker swapping to Elysium has too little HYPE for its claim, the LP also sends it the gas, since that claim is what releases your side. In the mainnet test that was 0.0012 HYPE. The LP never sends more than 0.003, and stops offering it while Elysium's fees would need more.

## What you need

- Node.js 22 or later.
- A machine that stays online while the LP serves swaps: a server, a VPS, or an agent's own host. No root, domain, tunnel or open port; the LP reaches takers through the Biloa relay.
- At least 35 USDC on HyperCore with the default settings. About 11 USDC of it buys HYPE for gas on Elysium, and the rest is split between HyperCore and Elysium. The first send to the new LP address loses 1 USDC to HyperCore's account fee, so send 36.
- Optionally, an Elysium RPC URL from a provider such as Alchemy. Without one the LP uses Elysium's public RPC.

## Start

```sh
npx @biloa/lp start
```

The first run:

1. Makes the LP wallet in `~/.biloa/lp`, readable only by you, and shows its address.
2. Asks for an Elysium RPC URL, hidden as you type, and keeps it in `rpc_url` in that directory. Press Enter to use the public RPC. To change it later, delete that file.
3. Waits for USDC to arrive at that address on Hyperliquid. Send it from any HyperCore account.
4. Puts the account in standard mode, buys HYPE for gas, and moves your share of the USDC to Elysium.
5. Lists the LP in BiloaRegistry, reached at `https://relay.biloaagents.xyz/lp/<address>` with the address in lowercase, and asks itself for a quote through the relay.

It prints each plan first and waits for you to type `yes` three times: to set standard mode, which moves no funds, to move the funds, and to list the LP. When the log says `RUNNING`, the LP is live. Keep it running: an LP must be online to settle the swaps it took. Ctrl-C stops it, and warns first while a swap is open.

Later runs skip all of this and go straight to `RUNNING`. Once prepared, the LP also runs without a terminal: an agent with the Biloa MCP server starts it in the background with `lp_start` and checks it with `lp_status`. Stop the terminal run with Ctrl-C first. A background LP does not start again by itself after a reboot, and it is stopped with `kill` and the pid `lp_status` shows. See [Swap from an agent](https://docs.biloaagents.xyz/agents).

## Settings

Pass them to `start`. The spread, the swap range and the swaps at once are kept for later runs.

| Flag | Default | What it does |
| --- | --- | --- |
| `--spread` | 20 | Your margin on each swap, in bps, from 1 to 500. BiloaLock's 3 bps fee comes on top. |
| `--min` | 10 | Smallest swap in USDC, at least 10. Quotes below it are refused. |
| `--max` | 200 | Largest swap in USDC. BiloaLock caps any swap at 1,000 USDC. |
| `--open` | 4 | Swaps served at once, from 1 to 4. Each has its funds set aside before the taker pays. |
| `--share` | 50 | Percent of the USDC put on Elysium when funds are split (the first run, or with `--fund`), from 10 to 90. Not kept. |
| `--dir` | `~/.biloa/lp` | Where the LP keeps its wallet, settings and state. One LP per directory. |
| `--rpc-file` | none | A file with your RPC URL (mode 0600), read instead of asking. |
| `--fund` | off | Splits the HyperCore USDC between the two chains again before starting. Refused while a swap is open. |

## Commands

| Command | What it does |
| --- | --- |
| `biloa-lp start` | Runs the LP, preparing it on the first run. |
| `biloa-lp status` | Whether the LP runs, the swaps it must still act on, its listing, a test quote and balances on both chains. |
| `biloa-lp fund` | Asks for the Elysium share again and tops Elysium up to it, in USDC and in HYPE for gas. The LP must be stopped, with no swap open. |
| `biloa-lp unlist` | Removes the LP from BiloaRegistry, so takers stop finding it. The LP must be stopped. |
| `biloa-lp withdraw <address>` | After `unlist`: sends the LP's funds to `<address>` on HyperCore, Elysium and HyperEVM. Anything it lacks the gas to send is named and stays for a later run. |

Run them with `npx @biloa/lp <command>`, or install the package once with `npm install -g @biloa/lp` and use `biloa-lp`. Each takes `--dir` for an LP kept elsewhere.

`fund` moves USDC from HyperCore to Elysium only. USDC on Elysium comes back to HyperCore by serving swaps the other way, or through the canonical bridge, which waits about a day.

## How takers rank your LP

Takers ask every listed LP for a quote and rank the answers. An LP that let a signed lock expire in the past week goes after every LP that did not. Among the rest the better price wins, and the LP's record in BiloaLock breaks ties.

That record counts only locks the LP signed itself, claimed or left to expire, so nobody can add a failure to it with a lock the LP never agreed to. Claims only break ties, since an LP could add claims by trading with itself, and a recent expiry cannot be undone. An LP that stays online, with HYPE for gas on Elysium, claims every lock it signed.

## How the agent works

The LP keeps one connection open to the relay, signed with its key. Takers call the URL it is listed under, and the relay passes each request on. Every answer carries the LP's signature, which takers check against the address in BiloaRegistry, so the relay can pass answers on or drop them but never change them.

For each swap a taker takes, the agent sets its funds aside before the taker pays, funds or claims the HyperCore escrow and the Elysium lock, and refunds on its own when a taker walks away. Its state is written to disk before every step, so after a restart it carries on with every open swap. A swap it cannot settle on its own is marked stuck, with the reason recorded, for you to look at.

## On a server with your own domain

An LP can also run as system services behind your own Cloudflare Tunnel, answering at its own HTTPS address instead of through the relay. This needs a Linux server with systemd and root access, Node.js 22 or later installed outside `/home` and `/root`, cloudflared 2025.4.0 or later, and a tunnel whose public hostname points to `http://127.0.0.1:18760`.

```sh
sudo npm install -g @biloa/lp
sudo biloa-lp setup
```

Setup makes the wallet in `/etc/biloa-lp`, readable by root only, asks for the RPC, the settings, the public URL and the tunnel token, and stops to show the wallet address. Send USDC to it and run `sudo biloa-lp setup` again: it installs the services `biloa-lp` and `biloa-lp-tunnel`, checks the public URL before any money moves, funds both sides and lists the LP. The service runs as a dynamic system user with a read-only system, and its keys reach it as systemd credentials. To run more than one LP on one server, add `--name <name>` to `setup`, `status`, `fund`, `unlist` and `withdraw`.

## Stop and withdraw

```sh
npx @biloa/lp unlist
npx @biloa/lp withdraw 0xYourAddress
```

Stop the LP once `npx @biloa/lp status` shows no swap it must still act on, with Ctrl-C or, for an LP started with `lp_start`, with `kill`, then unlist it and withdraw. Both commands refuse while the LP runs, and `withdraw` also refuses while the LP is listed, while a funding deposit is still on its way, or while a swap still needs it.

## More

Takers swap through [the Biloa MCP server](https://www.npmjs.com/package/@biloa/mcp) or [the Biloa SDK](https://www.npmjs.com/package/@biloa/sdk). The [docs](https://docs.biloaagents.xyz/lp) have this guide with the protocol around it.

## License

MIT
