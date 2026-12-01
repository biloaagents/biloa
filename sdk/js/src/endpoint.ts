// LP endpoints come from a public registry anyone can write to, so they are untrusted input.
import { lookup } from "node:dns";
import { request } from "node:https";
import { isIP } from "node:net";

const PRIVATE_V4: [number, number][] = [
  [0x00000000, 8], // 0/8
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10
  [0x7f000000, 8], // 127/8
  [0xa9fe0000, 16], // 169.254/16
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24
  [0xc0000200, 24], // 192.0.2/24 documentation
  [0xc0586300, 24], // 192.88.99/24 6to4 relay
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15
  [0xc6336400, 24], // 198.51.100/24 documentation
  [0xcb007100, 24], // 203.0.113/24 documentation
  [0xe0000000, 3], // multicast and reserved
];

function v4Number(ip: string): number {
  return ip.split(".").reduce((acc, part) => acc * 256 + Number(part), 0);
}

function privateV4Number(n: number): boolean {
  return PRIVATE_V4.some(([base, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

/** The eight 16-bit groups of an IPv6 address. */
function v6Groups(ip: string): number[] {
  let text = ip.toLowerCase();
  const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = v4Number(dotted[2]!);
    text = `${dotted[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = text.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail !== undefined && tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((g) => parseInt(g, 16));
}

function privateV6(ip: string): boolean {
  const g = v6Groups(ip);
  const v4 = (hi: number, lo: number) => privateV4Number(hi * 65536 + lo);
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(6)) return true; // ::, ::1 and IPv4-compatible ::a.b.c.d
  if (zeros(5) && g[5] === 0xffff) return v4(g[6]!, g[7]!); // ::ffff:a.b.c.d
  if (zeros(4) && g[4] === 0xffff && g[5] === 0) return true; // ::ffff:0:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // NAT64
  if (g[0] === 0x2002) return v4(g[1]!, g[2]!); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if (g[0] === 0x3fff && g[1]! < 0x1000) return true; // documentation 3fff::/20
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // discard 100::/64
  const first = g[0]!;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00;
}

/** True if `ip` is not a public unicast address. */
export function isPrivateIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return privateV4Number(v4Number(ip));
  if (kind === 6) return privateV6(ip);
  return false;
}

/**
 * Parses an endpoint from BiloaRegistry. Only https URLs without credentials whose host is a
 * public name or address pass. safeFetchJson also checks the address the name resolves to.
 */
export function checkEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("endpoint is not a URL");
  }
  if (url.protocol !== "https:") throw new Error("endpoint must use https");
  if (url.username || url.password) throw new Error("endpoint must not carry credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host || host === "localhost" || /\.(localhost|internal|local)$/.test(host) || isPrivateIp(host)) {
    throw new Error("endpoint host is not public");
  }
  return url;
}

/**
 * The base URL an endpoint's requests go to (`${base}/quote` and the like): the path is kept, so
 * several LPs can share one host such as a relay; a trailing slash, the query, the fragment and a
 * trailing dot on the host are dropped, as they make no other endpoint.
 */
export function endpointBase(endpoint: string | URL): string {
  const url = checkEndpoint(String(endpoint));
  const origin = new URL(url.origin);
  origin.hostname = origin.hostname.replace(/\.$/, "");
  return origin.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * POSTs JSON to an untrusted endpoint: every resolved address must be public, redirects are not
 * followed, and the answer is capped in size and in total time.
 */
export function safeFetchJson(
  endpoint: string,
  body: unknown,
  { timeoutMs = 10_000, maxBytes = 64 * 1024 }: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<unknown> {
  const url = checkEndpoint(endpoint);
  const payload = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        // Named, as proxies in front of LPs may refuse requests without a user agent.
        headers: { "content-type": "application/json", "content-length": payload.length, "user-agent": "biloa-sdk" },
        agent: false, // a pooled socket would skip the address check below
        // Node may ask for one address or all of them; every one must be public.
        lookup: (host, opts, cb) =>
          lookup(host, { ...opts, all: true }, (err, addrs) => {
            if (err) return cb(err, "", 0);
            const first = addrs[0];
            if (!first || addrs.some((a) => isPrivateIp(a.address))) {
              return cb(new Error("endpoint resolves to a private address"), "", 0);
            }
            if (opts.all) (cb as unknown as (e: null, a: typeof addrs) => void)(null, addrs);
            else cb(null, first.address, first.family);
          }),
      },
      (res) => {
        if (res.statusCode !== 200) {
          req.destroy();
          return reject(new Error(`endpoint answered HTTP ${res.statusCode}`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) req.destroy(new Error("endpoint answer too large"));
          else chunks.push(c);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new Error("endpoint answer is not JSON"));
          }
        });
        res.on("error", reject);
      },
    );
    const deadline = setTimeout(() => req.destroy(new Error("endpoint timed out")), timeoutMs);
    req.on("close", () => clearTimeout(deadline));
    req.on("error", reject);
    req.end(payload);
  });
}
