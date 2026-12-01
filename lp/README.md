# Biloa LP agent

The LP agent for [Biloa Agents](https://biloaagents.xyz), with its source on [GitHub](https://github.com/biloaagents/biloa). It quotes and settles atomic USDC swaps between HyperCore (Hyperliquid) and Elysium, and earns its spread on every swap. `biloa-lp setup` takes a server from a funded HyperCore account to a live LP listed in BiloaRegistry, where takers find it.

## What you need

- A Linux server with systemd, and root access.
- Node.js 22 or later, installed outside `/home` and `/root`, for example from NodeSource or the distribution's packages. The service runs as an unprivileged user that cannot read either.
- [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) 2025.4.0 or later.
- A Cloudflare Tunnel with a public hostname, for example `lp.example.com`, pointing to `http://127.0.0.1:18760`. Keep its token at hand.
- An Elysium mainnet RPC URL.
- At least 35 USDC on HyperCore with the default settings. About 11 USDC of it buys HYPE for gas on Elysium, and the rest is split between HyperCore and Elysium.

## Set up

```sh
sudo npm install -g @biloa/lp
sudo biloa-lp setup
```

Setup asks for:

1. A wallet for the LP. Setup creates a new one, or imports a key that nothing else uses. The key stays on this server in `/etc/biloa-lp`, readable by root only.
2. The RPC URL and the settings: spread (default 20 bps), smallest and largest swap (10 and 200 USDC), swaps open at once (4) and the local port (18760).
3. The public URL and the tunnel token.

Then it stops and shows the wallet address. Send USDC to that address on Hyperliquid and run `sudo biloa-lp setup` again. Setup picks up where it left off:

- It puts the HyperCore account in standard mode.
- It installs two services, `biloa-lp` and `biloa-lp-tunnel`. They start at boot and restart on failure.
- It checks that the public URL reaches the agent. This happens before any money moves.
- It buys HYPE for gas and moves your share of the USDC to Elysium.
- It asks for a quote through the public URL, and then lists the LP in BiloaRegistry.

Setup asks you to type `yes` before every step that moves funds and before the listing. It is safe to run again at any point.

## Commands

| Command | What it does |
| --- | --- |
| `biloa-lp setup` | Wallet, settings, public URL, funding, services and listing |
| `biloa-lp fund` | Moves more HyperCore USDC to Elysium; the agent pauses between swaps meanwhile |
| `biloa-lp status` | Service, listing, public URL, quotes and balances |
| `biloa-lp unlist` | Removes the LP from BiloaRegistry, so takers stop finding it |
| `biloa-lp withdraw <address>` | After `unlist`: turns the LP off and sends its funds to `<address>` on HyperCore, Elysium and HyperEVM. Anything it lacks the gas to send is named and stays for a later run |
| `biloa-lp start <config.json>` | Runs the agent in the foreground, as the service does |

Add `--name <name>` to run more than one LP on one server. Each LP gets its own wallet, directory and services.

## How the agent works

The agent answers takers over HTTPS:

1. It sets its funds aside for each swap a taker takes, before the taker pays.
2. It funds or claims the HyperCore escrow and the Elysium lock.
3. It refunds on its own when a taker walks away.

Its state is written to disk before every step, so after a restart it carries on with every open swap. A swap it cannot settle on its own is marked stuck, with the reason recorded, for the operator. The service runs as a dynamic system user with a read-only system, no access to `/home` or `/root`, and its keys passed in as systemd credentials.

Takers use [the Biloa SDK](https://www.npmjs.com/package/@biloa/sdk).

## License

MIT
