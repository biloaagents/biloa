// The default Elysium RPC on mainnet: the public endpoint asked in a burst without retries (how
// often it turns requests away), then through elysiumTransport (every request must get its answer),
// then own endpoints that refuse or never answer, which must fall back to the public one in seconds.
// Bursts use client.request: getBlockNumber shares one request among concurrent calls.
import { createServer } from "node:net";
import { ELYSIUM_PUBLIC_RPC, elysiumMainnet, elysiumTransport, rateLimited } from "@biloa/sdk";
import { createPublicClient, http } from "viem";
import { fail, say } from "./common.js";

const BURST = 60;

// The public RPC's answers as they arrive: requests sent and refusals for rate.
const seen = { sent: 0, refused: 0 };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const ours = String(input instanceof Request ? input.url : input).startsWith(ELYSIUM_PUBLIC_RPC);
  if (ours) seen.sent++;
  const res = await realFetch(input, init);
  if (ours && (res.status === 429 || (res.ok && (await res.clone().text()).includes("-32017")))) seen.refused++;
  return res;
};

async function burst(client: ReturnType<typeof createPublicClient>) {
  Object.assign(seen, { sent: 0, refused: 0 });
  const all = await Promise.allSettled(Array.from({ length: BURST }, () => client.request({ method: "eth_blockNumber" })));
  if (seen.sent < BURST) fail(`a burst of ${BURST} sent only ${seen.sent} requests`);
  const refused = (all.filter((r) => r.status === "rejected") as PromiseRejectedResult[]).map((r) => r.reason);
  const other = refused.find((e) => !rateLimited(e)) ?? refused[0];
  return { refused: refused.length, forRate: refused.filter((e) => rateLimited(e)).length, why: other ? String(other?.shortMessage ?? other).slice(0, 160) : "" };
}

const chain = elysiumMainnet();
const raw = createPublicClient({ chain, transport: http(ELYSIUM_PUBLIC_RPC, { retryCount: 0 }) });
if ((await raw.getChainId()) !== 99901) fail("the public RPC does not serve Elysium mainnet");
const r = await burst(raw);
say(`BURST_RAW ${BURST} requests at once to the public RPC without retries: ${r.refused} refused, ${r.forRate} of them for rate${r.why ? ` (${r.why})` : ""}`);
if (r.refused > r.forRate) fail(`a request failed for another reason than rate (${r.why})`);

await new Promise((ok) => setTimeout(ok, 5_000));
const patient = createPublicClient({ chain, transport: elysiumTransport() });
const p = await burst(patient);
if (p.refused) fail(`through elysiumTransport ${p.refused} of ${BURST} requests still failed (${p.why})`);
say(`BURST_OK ${BURST} requests at once through elysiumTransport, all answered; ${seen.refused} rate refusals waited out in ${seen.sent} requests`);
if (!seen.refused) say("RETRY_NOT_EXERCISED the public RPC refused nothing this time, so the wait path did not run");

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
