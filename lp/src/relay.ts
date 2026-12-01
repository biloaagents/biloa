// Link from the LP agent to a Biloa relay: one outbound WebSocket, so the LP needs no public
// server, domain or tunnel. Takers reach it at <relay>/lp/<address>; each answer is signed by the
// LP's key before it leaves, so the relay cannot change it, only drop it or report a refusal.
import type { LocalAccount } from "viem";
import { MAX_BODY, PATHS, clean, clientKey, limiter } from "./server.js";

const PING_MS = 30_000;
/** No message (a pong or a request) for this long and the link is restarted. */
const QUIET_MS = 75_000;
/** Not accepted by the relay this long after opening and the link is restarted. */
const READY_MS = 15_000;
/** Matches the relay's connectMessage: the signature rides on the upgrade request itself. */
const connectMessage = (host: string, lp: string, ts: number) => `biloa-relay-v2\n${host}\n${lp.toLowerCase()}\n${ts}`;
const MAX_BACKOFF_MS = 30_000;
/** After another process of this LP took the link: how often to look whether it still holds it. */
const TAKEN_CHECK_MS = 5 * 60_000;

export interface RelayLink {
  /** True once the relay accepted the LP's signature and until the link drops. */
  ready(): boolean;
  /** Resolves when the link is ready; rejects after `ms` without it. */
  whenReady(ms: number): Promise<void>;
  close(): void;
}

/** The https endpoint takers use for this LP through `relay`, as listed in BiloaRegistry. */
export function relayEndpoint(relay: string, lp: string): string {
  const url = new URL(relay);
  // Plain http only for a relay running on this machine (wrangler dev); a listing must be https.
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("relay must use https");
  if (url.pathname !== "/" || url.search || url.hash) throw new Error("relay is a bare origin such as https://relay.biloaagents.xyz");
  return `${url.origin}/lp/${lp.toLowerCase()}`;
}

export function connectRelay(o: {
  relay: string;
  account: LocalAccount;
  /** The same handler the HTTP server uses: answers come back signed. */
  handle: (path: string, body: unknown, client: string, raw: Buffer) => Promise<unknown>;
  log: (line: string) => void;
  quotesPerMinute?: number;
  callsPerMinute?: number;
}): RelayLink {
  const endpoint = relayEndpoint(o.relay, o.account.address);
  const base = new URL(endpoint);
  const lp = o.account.address.toLowerCase();
  const connectUrl = async () => {
    const ts = Date.now();
    const sig = await o.account.signMessage({ message: connectMessage(base.host, lp, ts) });
    return `${base.protocol === "https:" ? "wss" : "ws"}://${base.host}/connect/${lp}?ts=${ts}&sig=${sig}`;
  };
  const refused = limiter(o.quotesPerMinute, o.callsPerMinute);
  let ws: WebSocket | undefined;
  let ok = false;
  let stopped = false;
  let backoff = 1_000;
  let heard = 0;
  let opened = 0;
  let lastPing = 0;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let waiters: (() => void)[] = [];

  /** Opens a new socket after a pause, logging the first failure and then every twentieth. */
  const later = (why: string, url?: string) => {
    if (stopped) return;
    failures++;
    if (failures === 1 || failures % 20 === 0) {
      // A refused upgrade gives no reason to the socket; the same URL without upgrade tells why.
      const reason = url
        ? fetch(url.replace(/^ws/, "http"), { signal: AbortSignal.timeout(10_000) })
            .then((r) => r.json() as Promise<{ error?: unknown }>)
            .then((b) => {
              if (typeof b.error !== "string") return why;
              // 426: the signature and clock passed, so the room refused the timestamp as not newer.
              if (b.error === "websocket expected") return `${why}: connect timestamp not newer than the last one used (did this machine's clock go back, or did another process of this LP connect with a clock ahead?)`;
              return `${why}: ${clean(b.error).slice(0, 200)}`;
            })
            .catch(() => why)
        : Promise.resolve(why);
      void reason.then((r) => o.log(`relay link not up (${r}); retrying`));
    }
    clearTimeout(retry);
    retry = setTimeout(() => void open(), backoff + Math.floor(Math.random() * 1_000));
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  };

  /** Drops the current socket without waiting for its close to come back (a dead peer never sends it). */
  const restart = (why: string, url?: string) => {
    const old = ws;
    ws = undefined;
    if (ok) o.log(`relay link down (${why})`);
    ok = false;
    try {
      old?.close();
    } catch {
      // already closed
    }
    later(why, url);
  };

  const open = async () => {
    if (stopped) return;
    let url: string;
    try {
      url = await connectUrl();
    } catch (e) {
      return later(`connect not signed: ${clean(e)}`);
    }
    if (stopped) return;
    const sock = new WebSocket(url);
    ws = sock;
    heard = opened = lastPing = Date.now();
    const send = (obj: unknown) => {
      if (ws === sock && sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(obj));
    };
    sock.addEventListener("message", (ev) => {
      if (ws !== sock) return;
      heard = Date.now();
      if (typeof ev.data !== "string" || ev.data === "pong") return;
      let msg: unknown;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      const m = msg as { t?: unknown; id?: unknown; path?: unknown; client?: unknown; body?: unknown };
      if (m.t === "ready") {
        ok = true;
        backoff = 1_000;
        failures = 0;
        o.log(`relay link up: takers reach this LP at ${endpoint}`);
        for (const w of waiters) w();
        waiters = [];
        return;
      }
      if (m.t !== "req" || !ok || typeof m.id !== "string" || typeof m.path !== "string" || typeof m.body !== "string") return;
      const id = m.id;
      const path = m.path;
      const reply = (status: number, answer: unknown) => send({ t: "res", id, status, body: JSON.stringify(answer) });
      if (!PATHS.has(path)) return reply(404, { error: "not found" });
      const raw = Buffer.from(m.body, "base64");
      if (raw.length > MAX_BODY) return reply(413, { error: "body too large" });
      const client = clientKey(typeof m.client === "string" ? m.client : "") || "relay";
      const limit = refused(client, path);
      if (limit) return reply(limit.code, { error: limit.error });
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        return reply(200, { error: "body is not JSON" });
      }
      o.handle(path, body, client, raw).then(
        (answer) => reply(200, answer),
        (e) => {
          o.log(`${path} refused: ${clean(e)}`);
          reply(200, { error: clean(e) });
        },
      );
    });
    sock.addEventListener("close", (ev) => {
      if (ws !== sock) return;
      ws = undefined;
      const was = ok;
      ok = false;
      if (stopped) return;
      const why = `closed with ${ev.code}${ev.reason ? ` ${ev.reason}` : ""}`;
      if (was) o.log(`relay link down (${why})`);
      if (ev.code === 4000) return taken();
      later(why);
    });
    // A failed handshake (refused or a 5xx) fires only error on Node 22, without close.
    sock.addEventListener("error", () => {
      if (ws === sock) restart(ok ? "connection error" : "could not connect to the relay", ok ? undefined : url);
    });
  };

  /**
   * Another process of this LP took the link. Two would take it from each other forever, so this
   * one waits and takes it back only once the relay shows nobody holds it.
   */
  const taken = () => {
    o.log("relay link taken by another process of this LP; this one waits until that one is gone");
    const check = async () => {
      if (stopped) return;
      const connected = await fetch(endpoint, { signal: AbortSignal.timeout(15_000) })
        .then((r) => r.json() as Promise<{ connected?: unknown }>)
        .then((s) => s.connected === true)
        .catch(() => true);
      if (stopped) return;
      if (connected) retry = setTimeout(check, TAKEN_CHECK_MS);
      else void open();
    };
    retry = setTimeout(check, TAKEN_CHECK_MS);
  };

  const watch = setInterval(() => {
    if (!ws) return;
    const now = Date.now();
    if (!ok && now - opened > READY_MS) return restart("the relay did not accept the link in time");
    if (now - heard > QUIET_MS) return restart("no answer from the relay");
    if (ok && now - lastPing >= PING_MS && ws.readyState === WebSocket.OPEN) {
      lastPing = now;
      ws.send("ping");
    }
  }, 5_000);
  void open();

  return {
    ready: () => ok,
    whenReady: (ms) =>
      ok
        ? Promise.resolve()
        : new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error(`relay link not up after ${ms / 1000} s`)), ms);
            waiters.push(() => {
              clearTimeout(t);
              resolve();
            });
          }),
    close: () => {
      stopped = true;
      clearInterval(watch);
      clearTimeout(retry);
      ws?.close(1000, "LP stopped");
    },
  };
}
