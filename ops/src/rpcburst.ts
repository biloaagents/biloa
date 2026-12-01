// The default Elysium RPC on mainnet: the public endpoint asked in a burst without retries (how
// often it turns requests away), then through elysiumTransport (every request must get its answer),
// then own endpoints that refuse or never answer, which must fall back to the public one in seconds.
import { createServer } from "node:net";
import { ELYSIUM_PUBLIC_RPC, elysiumMainnet, elysiumTransport, rateLimited } from "@biloa/sdk";
import { createPublicClient, http } from "viem";
import { fail, say } from "./common.js";

const BURST = 60;

async function burst(client: ReturnType<typeof createPublicClient>) {
  const all = await Promise.allSettled(Array.from({ length: BURST }, () => client.getBlockNumber({ cacheTime: 0 })));
  const refused = all.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  return { refused: refused.length, forRate: refused.filter((r) => rateLimited(r.reason)).length, why: refused[0] ? String(refused[0].reason?.shortMessage ?? refused[0].reason).slice(0, 160) : "" };
}

const chain = elysiumMainnet();
const raw = createPublicClient({ chain, transport: http(ELYSIUM_PUBLIC_RPC, { retryCount: 0 }) });
if ((await raw.getChainId()) !== 99901) fail("the public RPC does not serve Elysium mainnet");
const r = await burst(raw);
say(`BURST_RAW ${BURST} requests at once to the public RPC without retries: ${r.refused} refused, ${r.forRate} of them for rate${r.why ? ` (${r.why})` : ""}`);

await new Promise((ok) => setTimeout(ok, 5_000));
const patient = createPublicClient({ chain, transport: elysiumTransport() });
const p = await burst(patient);
if (p.refused) fail(`through elysiumTransport ${p.refused} of ${BURST} requests still failed (${p.why})`);
say(`BURST_OK ${BURST} requests at once through elysiumTransport, all answered`);

const down = createPublicClient({ chain: elysiumMainnet("https://127.0.0.1:9"), transport: elysiumTransport("https://127.0.0.1:9") });
if ((await down.getChainId()) !== 99901) fail("the fallback did not reach Elysium mainnet");
say("FALLBACK_OK an own RPC that refuses falls back to the public one");

// An own endpoint that takes the connection and never answers: each request must still be served
// by the public RPC within seconds, so a claim checked against its deadline is sent in time.
const hole = createServer(() => undefined);
await new Promise<void>((ok) => hole.listen(0, "127.0.0.1", ok));
const url = `https://127.0.0.1:${(hole.address() as { port: number }).port}`;
const slow = createPublicClient({ chain: elysiumMainnet(url), transport: elysiumTransport(url) });
const from = Date.now();
if ((await slow.getBlockNumber({ cacheTime: 0 })) <= 0n) fail("no block number through the fallback");
const ms = Date.now() - from;
hole.close();
if (ms > 12_000) fail(`a hanging own RPC delayed a request ${ms} ms`);
say(`HANG_OK an own RPC that never answers delays a request ${ms} ms, then the public one answers`);
say("BILOA_RPC_OK");
process.exit(0);
