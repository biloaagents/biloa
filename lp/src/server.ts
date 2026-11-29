// HTTP front of the LP agent: POST JSON only, small bodies, and refusals as { error } with
// any URL removed (an RPC URL can carry an API key).
import { type IncomingMessage, createServer } from "node:http";
import { isIP } from "node:net";

const PATHS = new Set(["/quote", "/hold", "/refund", "/locked", "/escrow", "/presig"]);
const MAX_BODY = 16 * 1024;

export function clean(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  const text = err?.shortMessage ?? err?.message ?? String(e);
  return (text.split("\n")[0] ?? "").replace(/\b[a-z]+:\/\/\S+/gi, "[url]").slice(0, 300);
}

/** An IPv6 address's /64, so one host cannot spread its calls over its whole prefix. */
function prefix64(ip: string): string {
  const [head, tail] = ip.toLowerCase().split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/**
 * The caller's address for rate limits. Behind a Cloudflare Tunnel every request reaches the LP
 * from cloudflared on this machine, and Cloudflare names the client in CF-Connecting-IP; the header
 * is trusted only then, as anyone could send it to a public port.
 */
export function clientOf(req: IncomingMessage, behindTunnel: boolean): string {
  const peer = req.socket.remoteAddress ?? "";
  const header = req.headers["cf-connecting-ip"];
  const local = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  const ip = behindTunnel && local && typeof header === "string" && isIP(header) ? header : peer;
  return isIP(ip) === 6 && !ip.startsWith("::ffff:") ? prefix64(ip) : ip;
}

export function startServer(
  handle: (path: string, body: unknown, client: string) => Promise<unknown>,
  o: {
    host: string;
    port: number;
    log: (line: string) => void;
    quotesPerMinute?: number;
    callsPerMinute?: number;
    /** True when the LP is reached only through a Cloudflare Tunnel on this machine. */
    behindTunnel?: boolean;
  },
) {
  const seen = new Map<string, number[]>();
  let swept = 0;
  /** True while `key` made fewer than `limit` calls in the last minute; old entries are dropped. */
  const allow = (key: string, limit: number) => {
    const now = Date.now();
    if (seen.size > 10_000 && now - swept > 60_000) {
      swept = now;
      for (const [k, v] of seen) if (!v.some((t) => t > now - 60_000)) seen.delete(k);
    }
    const recent = (seen.get(key) ?? []).filter((t) => t > now - 60_000);
    if (recent.length >= limit) return false;
    recent.push(now);
    seen.set(key, recent);
    return true;
  };
  const server = createServer((req, res) => {
    const send = (code: number, obj: unknown) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    };
    const path = new URL(req.url ?? "/", "http://lp").pathname;
    if (req.method !== "POST" || !PATHS.has(path)) return send(404, { error: "not found" });
    const ip = clientOf(req, o.behindTunnel ?? false);
    if (!allow(ip, o.callsPerMinute ?? 120)) return send(429, { error: "too many requests" });
    if (path === "/quote" && !allow(`q ${ip}`, o.quotesPerMinute ?? 30)) return send(429, { error: "too many quotes" });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        send(413, { error: "body too large" });
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY) return;
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(200, { error: "body is not JSON" });
      }
      handle(path, body, ip).then(
        (r) => send(200, r),
        (e) => {
          o.log(`${path} refused: ${clean(e)}`);
          send(200, { error: clean(e) });
        },
      );
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  return new Promise<typeof server>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, () => resolve(server));
  });
}
