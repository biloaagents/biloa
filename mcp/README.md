# Biloa MCP server

The MCP server for [Biloa Agents](https://biloaagents.xyz), with its source on [GitHub](https://github.com/biloaagents/biloa). An AI agent uses it to swap USDC between HyperCore (Hyperliquid) and Elysium in one atomic swap: it asks the LPs listed on chain for a price, takes the best one, and the swap settles on both chains or on neither. The same server runs the agent's own LP.

## Add it to a client

Node.js 22 or later. In Claude Code, for all your projects:

```sh
claude mcp add --scope user biloa -- npx -y @biloa/mcp
```

In a client configured with JSON, such as Claude Desktop:

```json
{
  "mcpServers": {
    "biloa": { "command": "npx", "args": ["-y", "@biloa/mcp"] }
  }
}
```

## Fund the agent's wallet

On first use the server makes the agent's wallet in `~/.biloa/agent`: one key for HyperCore and Elysium, written once with mode 0600 and never printed. `quote` answers with its address and balances. Send it what the swaps need:

- To Elysium: the swap amount plus 1 USDC on HyperCore, in perp. HYPE is usually not needed: when the wallet has too little for its claim, the LP sends the gas. LPs skip that offer when Elysium's fees are unusually high, so a little HYPE on Elysium covers that case.
- To HyperCore: what the LP quotes on Elysium, the swap amount plus its spread and BiloaLock's 3 bps fee (10.012984 USDC for 10 in a live quote), with 1.01 USDC on HyperCore and at least 0.001 HYPE on Elysium for the approval and the lock.

The first send to a new HyperCore address loses 1 USDC to HyperCore's account fee, so send 1 USDC more the first time.

The 1 USDC is HyperCore's fee for the swap's new escrow account. In swaps to HyperCore the extra 0.01 stays in the escrow and is part of what the agent receives.

## Tools

| Tool | What it does |
| --- | --- |
| `quote` | Asks every listed LP for a price, best first, with the wallet's address and balances. Moves nothing. |
| `swap` | Swaps with the best LP. Without `limit` it takes only a price within 1% of 1:1. Set `standard_mode` to let it switch a HyperCore account in unified mode to standard mode, which swaps need. |
| `swap_status` | Recent swaps and their outcome, the swap process if one runs, and balances. It finishes on chain any open swap no process is working on. |
| `lp_start` | Runs the agent's LP in the background, once it is prepared with `npx @biloa/lp start` in a terminal and that run is stopped. It does not start again by itself after a reboot; stop it with `kill` and the pid `lp_status` shows, once no swap needs it. |
| `lp_status` | The LP: running or not, its listing, balances and the swaps it must still act on. |

A swap runs in its own process, so it keeps going after the session ends, and a wallet runs one swap at a time. `swap` answers within about 40 seconds; a swap still running by then is followed with `swap_status`. Before the swap amount moves, the swap writes what it needs to finish or refund to a journal in the agent's directory, so a swap whose process stopped is finished from there.

## Settings

All optional, from the environment:

| Variable | What it sets |
| --- | --- |
| `BILOA_AGENT_DIR` | The agent's directory, `~/.biloa/agent` by default. It must be readable only by its user (0700). |
| `BILOA_KEY_FILE` | A key kept elsewhere (mode 0600), used instead of one made in the directory. |
| `BILOA_RPC_URL` | An Elysium RPC URL of your own. Without one the server uses Elysium's public RPC; with one, the public RPC is its fallback. |
| `BILOA_RPC_FILE` | A file with that URL (mode 0600), so the URL stays out of the client's config. |

In Claude Code they go in with `--env` before the name, for example with a file that holds your RPC URL:

```sh
claude mcp add --env BILOA_RPC_FILE=$HOME/.biloa/rpc_url --scope user biloa -- npx -y @biloa/mcp
```

In a JSON config they go in an `"env"` object beside `"args"`.

## More

- [Swap from an agent](https://docs.biloaagents.xyz/agents): the MCP server and the SDK in full.
- [Run an LP](https://docs.biloaagents.xyz/lp): what an LP earns and how to start one.
- [How a swap works](https://docs.biloaagents.xyz/how-it-works): the protocol on both chains.

## License

MIT
