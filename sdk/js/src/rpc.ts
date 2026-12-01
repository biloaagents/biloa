// The Elysium RPC: an own endpoint if given (a provider's, with its API key), then the public one.
// Elysium's public RPC turns away bursts (HTTP 429, or code -32017 inside a 200 answer); those
// are waited out and sent again, then the next endpoint is asked.
import { BaseError, type Transport, fallback, http } from "viem";

/** Kinetiq's public Elysium mainnet RPC: no key, shared by everyone, rate limited. */
export const ELYSIUM_PUBLIC_RPC = "https://rpc.elysium.kinetiq.xyz";

// -32005 is left out: some nodes answer it for a log range that is too wide, which is halved instead.
const RATE_CODES = new Set([-32017, 429]);

/** A refusal for rate anywhere in the error's causes. */
export function rateLimited(e: unknown): boolean {
  const hit = (x: unknown) => {
    const v = x as { code?: unknown; status?: unknown; message?: unknown } | null;
    return !!v && (RATE_CODES.has(v.code as number) || v.status === 429 || /rate limit|too many requests/i.test(String(v.message ?? "")));
  };
  if (e instanceof BaseError) return !!e.walk(hit);
  return hit(e);
}

/**
 * A failure worth one more try at the same endpoint: a dropped connection or a 5xx answer. A
 * timeout is not, so a hanging endpoint is left to the next one within seconds.
 */
function transient(e: unknown): boolean {
  if (!(e instanceof BaseError) || e.walk((x) => (x as { name?: string } | null)?.name === "TimeoutError")) return false;
  const failed = e.walk((x) => (x as { name?: string } | null)?.name === "HttpRequestError") as { status?: number } | null;
  return !!failed && (failed.status === undefined || failed.status >= 500);
}

/**
 * A transport that waits out rate refusals (0.5, 1 and 2 s apart) and tries a read again twice
 * after a transient failure. A transaction is never sent again here: the next endpoint gets it.
 */
function patient(inner: Transport, tries = 3): Transport {
  return (params) => {
    const t = inner(params);
    return {
      ...t,
      request: (async (args: Parameters<typeof t.request>[0], options?: Parameters<typeof t.request>[1]) => {
        const read = (args as { method?: string }).method !== "eth_sendRawTransaction";
        for (let rate = 0, flaky = 0; ; ) {
          try {
            return await t.request(args, options);
          } catch (e) {
            if (rateLimited(e) && rate < tries) await new Promise((r) => setTimeout(r, 500 * 2 ** rate++));
            else if (read && transient(e) && flaky < 2) await new Promise((r) => setTimeout(r, 300 * ++flaky));
            else throw e;
          }
        }
      }) as typeof t.request,
    };
  };
}

/** The endpoints a client asks, in order: the own one if any, then the public one. */
export function elysiumUrls(own?: string): string[] {
  if (own !== undefined && !/^https:\/\/\S+$/.test(own)) throw new Error("the Elysium RPC URL must start with https://");
  return [...new Set([own, ELYSIUM_PUBLIC_RPC].filter((u): u is string => !!u))];
}

/**
 * A viem transport for Elysium: the own RPC first if given, the public RPC after it. Each try ends
 * after 5 s and the whole is not tried again, so a request that hangs costs seconds, not minutes:
 * a claim must reach the chain within its margin before the deadline. Callers retry on their own.
 */
export function elysiumTransport(own?: string): Transport {
  return fallback(
    elysiumUrls(own).map((u) => patient(http(u, { timeout: 5_000, retryCount: 0 }))),
    { retryCount: 0 },
  );
}
