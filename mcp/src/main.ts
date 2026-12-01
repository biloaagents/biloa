#!/usr/bin/env node
// biloa-mcp: Biloa for agents over MCP (stdio). Five tools: quote, swap, swap_status, lp_start, lp_status.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lpStart, lpStatus } from "./lp.js";
import { type Tool, serve } from "./rpc.js";
import { finishOpen, log, quote, swap, swapStatus } from "./swaps.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const VERSION = (JSON.parse(readFileSync(join(HERE, "../../package.json"), "utf8")) as { version: string }).version;

const direction = {
  type: "string",
  enum: ["toElysium", "toCore"],
  description: "toElysium: pay USDC on HyperCore, receive USDC on Elysium. toCore: pay USDC on Elysium, receive USDC on HyperCore.",
};
const usdc = { type: "string", pattern: "^\\d+(\\.\\d{1,6})?$", description: 'USDC amount on HyperCore, as a string, e.g. "10"' };
const dir = { type: "string", description: "The LP's directory (default ~/.biloa/lp)" };

const tools: Tool[] = [
  {
    name: "quote",
    description: "Ask the LPs listed in BiloaRegistry for a swap's price, best first, with the agent wallet's balances. Moves nothing.",
    inputSchema: { type: "object", properties: { direction, usdc }, required: ["direction", "usdc"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: quote,
  },
  {
    name: "swap",
    description:
      "Swap USDC between HyperCore and Elysium with the best LP, atomically: either both sides settle or the agent's funds come back. Without a limit it takes the best quote, and only within 1% of 1:1. The swap runs in its own process, which keeps going after this session; one swap at a time per wallet. Answers within about 40 s; swap_status follows a swap still running.",
    inputSchema: {
      type: "object",
      properties: {
        direction,
        usdc,
        limit: { type: "string", pattern: "^\\d+(\\.\\d{1,6})?$", description: "toCore: the most USDC to pay on Elysium. toElysium: the least USDC to receive on Elysium after the protocol fee." },
        standard_mode: { type: "boolean", description: "Allow switching a wallet in HyperCore's unified mode to standard mode, which Biloa swaps need" },
      },
      required: ["direction", "usdc"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: swap,
  },
  {
    name: "swap_status",
    description: "The agent's recent swaps, the swap process if one runs, open swaps in its journal and its balances. Open swaps with no process on them are finished on chain.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "One swap job's id" } }, additionalProperties: false },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    run: swapStatus,
  },
  {
    name: "lp_start",
    description:
      "Run the agent's LP (prepared once with npx @biloa/lp start in a terminal) as a background process that answers takers through the Biloa relay and keeps running after this session. Answers within about 40 s; lp_status follows a slower start.",
    inputSchema: { type: "object", properties: { dir }, additionalProperties: false },
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    run: lpStart,
  },
  {
    name: "lp_status",
    description: "The agent's LP: running or not, its listing and relay link, balances on both sides and swaps it must still act on.",
    inputSchema: { type: "object", properties: { dir }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: lpStatus,
  },
];

serve({
  name: "biloa",
  version: VERSION,
  instructions:
    "Biloa swaps USDC between Hyperliquid's HyperCore and Elysium atomically, with LPs listed on chain. Call quote first, then swap. The agent's wallet (~/.biloa/agent/key unless BILOA_KEY_FILE is set) needs USDC on the side it pays from, 1 to 1.01 USDC on HyperCore for the escrow account, and for toCore at least 0.001 HYPE on Elysium for gas (for toElysium the LP sends the claim's gas to a wallet that has none).",
  tools,
});

// A client that went away closes stdout; nothing here needs to outlive it (swaps run in workers).
process.stdout.on("error", () => process.exit(0));
process.stderr.on("error", () => {});

// Swaps an earlier session left open are finished on chain as soon as the server starts.
try {
  const job = finishOpen();
  if (job) log(`finishing the journal's open swaps (job ${job.id})`);
} catch (e) {
  log(`open swaps not checked: ${String((e as Error).message ?? e).slice(0, 200)}`);
}
