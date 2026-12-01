// Biloa relay: lets an LP agent serve takers without a public server. The LP keeps one outbound
// WebSocket to its own Durable Object here; takers POST to https://<relay>/lp/<address>/<op> as
// they would to any LP endpoint. LP answers are signed by the LP's key and checked by the SDK, so
// the relay cannot change one; it can only drop it or report a refusal. It holds no funds and no keys.
import { DurableObject } from "cloudflare:workers";
import { type Hex, recoverMessageAddress } from "viem";

interface Env {
  LP: DurableObjectNamespace<LpRoom>;
}

const OPS = new Set(["quote", "hold", "refund", "locked", "escrow", "presig"]);
const MAX_BODY = 16 * 1024;
const MAX_ANSWER = 64 * 1024;
/** Longer than the SDK's own 180 s limit for one call, so the taker's limit decides. */
const ANSWER_MS = 185_000;
/** How far an LP's connect timestamp may be from the relay's clock. */
const SKEW_MS = 60_000;
/** The LP pings every 30 s; a socket silent for longer than this is treated as gone. */
const SILENT_MS = 90_000;
const MAX_PENDING = 64;

const ADDRESS = /^0x[0-9a-f]{40}$/;

const json = (status: number, obj: unknown) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/**
 * The message an LP signs to attach to its room: this relay's host, the room and the time. The
 * signature rides on the upgrade request, so no unauthenticated socket is ever accepted.
 */
export function connectMessage(host: string, lp: string, ts: number): string {
  return `biloa-relay-v2\n${host}\n${lp.toLowerCase()}\n${ts}`;
}

/** The request body, read up to MAX_BODY; null once it is larger. */
async function readCapped(req: Request): Promise<Uint8Array | null> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return null;
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const [empty, kind, lp, op, ...rest] = url.pathname.split("/");
    // Only the canonical form reaches a room (lowercase address, no empty segments), so one LP
    // cannot be listed under many spellings of its endpoint and asked once for each.
    if (empty !== "" || !lp || !ADDRESS.test(lp) || rest.length || op === "") return json(404, { error: "not found" });
    const room = env.LP.get(env.LP.idFromName(lp));
    if (kind === "connect" && !op && req.method === "GET") {
      // Checked here, before the room: a flood of bad attempts costs a signature check, not a socket.
      const ts = Number(url.searchParams.get("ts"));
      const sig = url.searchParams.get("sig") ?? "";
      if (!Number.isSafeInteger(ts) || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return json(400, { error: "ts and sig are required" });
      const skew = ts - Date.now();
      if (Math.abs(skew) > SKEW_MS) return json(401, { error: `the LP's clock is off by ${Math.round(skew / 1000)} s` });
      const signer = await recoverMessageAddress({ message: connectMessage(url.host, lp, ts), signature: sig as Hex }).catch(() => "");
      if (signer.toLowerCase() !== lp) return json(401, { error: "signature is not the LP's" });
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json(426, { error: "websocket expected" });
      return room.fetch(req);
    }
    if (kind === "lp" && !op && req.method === "GET") return room.fetch(req);
    if (kind === "lp" && op && OPS.has(op) && req.method === "POST") {
      // Read here with a cap, so a large body never reaches the room.
      const body = await readCapped(req);
      if (!body) return json(413, { error: "body too large" });
      const headers = new Headers({ "content-type": "application/json", "x-client": req.headers.get("cf-connecting-ip") ?? "" });
      return room.fetch(new Request(url.toString(), { method: "POST", headers, body }));
    }
    return json(404, { error: "not found" });
  },
} satisfies ExportedHandler<Env>;

interface Attachment {
  nonce: string;
  since: number;
  /** Set when the room closed it; a peer may never acknowledge the close. */
  closed?: boolean;
}

interface Pending {
  /** The nonce of the socket the request went out on. */
  socket: string;
  resolve: (r: Response) => void;
  timer: ReturnType<typeof setTimeout>;
}

const attachment = (ws: WebSocket) => ws.deserializeAttachment() as Attachment | null;

/** One LP's room: its live socket and the taker requests waiting for an answer. */
export class LpRoom extends DurableObject<Env> {
  private pending = new Map<string, Pending>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered here without waking the object, so an idle LP costs no duration.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** The LP's newest authenticated socket that pinged recently. */
  private live(): WebSocket | undefined {
    const now = Date.now();
    let best: WebSocket | undefined;
    let bestSince = -1;
    for (const ws of this.ctx.getWebSockets()) {
      const a = attachment(ws);
      if (!a || a.closed) continue;
      const last = Math.max(this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0, a.since);
      if (now - last < SILENT_MS && a.since > bestSince) {
        best = ws;
        bestSince = a.since;
      }
    }
    return best;
  }

  /** Answers every request that went out on `socket` with `status`, as it will get no answer there. */
  private drop(socket: string, why: string) {
    for (const [id, p] of this.pending) {
      if (p.socket !== socket) continue;
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(json(503, { error: why }));
    }
  }

  /** Closes a socket and marks it so it no longer counts, even if the peer never acknowledges. */
  private shut(ws: WebSocket, code: number, reason: string) {
    try {
      const a = attachment(ws);
      if (a && !a.closed) ws.serializeAttachment({ ...a, closed: true });
    } catch {
      // a socket that failed may refuse new state; it is closed below all the same
    }
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const [, kind, lp, op] = url.pathname.split("/") as [string, string, string, string | undefined];
    if (kind === "connect") return this.attach(Number(url.searchParams.get("ts")));
    if (!op) return json(200, { lp, connected: !!this.live() });
    return this.forward(req, `/${op}`);
  }

  /** Takes a socket the Worker already authenticated; a newer timestamp than any before is required. */
  private async attach(ts: number): Promise<Response> {
    // Stops a replayed connect URL from taking the room from the live LP.
    const last = (await this.ctx.storage.get<number>("lastTs")) ?? 0;
    if (ts <= last) return json(409, { error: "connect timestamp already used" });
    await this.ctx.storage.put("lastTs", ts);
    const pair = new WebSocketPair();
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    const a: Attachment = { nonce: crypto.randomUUID(), since: Date.now() };
    server.serializeAttachment(a);
    // One LP, one socket: a new connection replaces the old one, and the old one's requests end now.
    for (const other of this.ctx.getWebSockets()) {
      const o = attachment(other);
      if (!o || other === server || o.closed) continue;
      this.drop(o.nonce, "LP reconnected");
      this.shut(other, 4000, "replaced by a newer connection");
    }
    server.send(JSON.stringify({ t: "ready" }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private async forward(req: Request, path: string): Promise<Response> {
    if (!this.live()) return json(503, { error: "LP is not connected" });
    if (this.pending.size >= MAX_PENDING) return json(429, { error: "LP has too many requests waiting" });
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.length > MAX_BODY) return json(413, { error: "body too large" });
    // Picked after the body was read, so a socket replaced meanwhile is not used.
    const ws = this.live();
    const socket = ws && attachment(ws)?.nonce;
    if (!ws || !socket) return json(503, { error: "LP is not connected" });
    const id = crypto.randomUUID();
    const client = req.headers.get("x-client") ?? "";
    const answer = new Promise<Response>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(json(504, { error: "LP did not answer in time" }));
      }, ANSWER_MS);
      this.pending.set(id, { socket, resolve, timer });
    });
    try {
      ws.send(JSON.stringify({ t: "req", id, path, client, body: toBase64(raw) }));
    } catch {
      this.drop(socket, "LP is not connected");
    }
    return answer;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const a = attachment(ws);
    if (!a || a.closed) return;
    if (typeof message !== "string" || message.length > MAX_ANSWER) return this.shut(ws, 4002, "bad message");
    let msg: unknown;
    try {
      msg = JSON.parse(message);
    } catch {
      return this.shut(ws, 4002, "bad message");
    }
    if (!msg || typeof msg !== "object") return this.shut(ws, 4002, "bad message");
    const m = msg as { t?: unknown; id?: unknown; status?: unknown; body?: unknown };
    if (m.t !== "res" || typeof m.id !== "string" || typeof m.body !== "string") return;
    const p = this.pending.get(m.id);
    if (!p || p.socket !== a.nonce) return;
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    const status = m.status === 200 || m.status === 404 || m.status === 413 || m.status === 429 ? m.status : 502;
    p.resolve(new Response(m.body, { status, headers: { "content-type": "application/json", "cache-control": "no-store" } }));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const a = attachment(ws);
    if (a) this.drop(a.nonce, "LP disconnected");
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const a = attachment(ws);
    if (a) this.drop(a.nonce, "LP disconnected");
    this.shut(ws, 1011, "error");
  }
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
