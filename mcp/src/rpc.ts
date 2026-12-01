// A minimal MCP server over stdio: newline-delimited JSON-RPC 2.0 with the tools capability only.
import { createInterface } from "node:readline";

export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** The text the agent reads; a thrown error comes back to it as a tool error, not a protocol one. */
  run(args: Record<string, unknown>): Promise<string>;
}

/** Protocol versions this server speaks, newest first (the MCP specification's revisions). */
export const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** An error as the agent reads it: viem's short message, with no URL (an RPC URL can carry an API key). */
export function errorText(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  const text = err?.shortMessage ?? err?.message ?? String(e);
  return text.replace(/\b[a-z]+:\/\/\S+/gi, "[url]").slice(0, 2000);
}

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

export function serve(o: { name: string; version: string; instructions: string; tools: Tool[]; input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream }) {
  const out = o.output ?? process.stdout;
  const send = (msg: Record<string, unknown>) => out.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  const fail = (id: Message["id"], code: number, message: string) => send({ id: id ?? null, error: { code, message } });
  const byName = new Map(o.tools.map((t) => [t.name, t]));

  const handle = async (m: Message) => {
    // Notifications (no id) need no answer, and answers to calls of ours (no method) do not come.
    if (m.id === undefined || m.method === undefined) return;
    switch (m.method) {
      case "initialize": {
        const asked = String(m.params?.protocolVersion ?? "");
        return send({
          id: m.id,
          result: {
            protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: o.name, version: o.version },
            instructions: o.instructions,
          },
        });
      }
      case "ping":
        return send({ id: m.id, result: {} });
      case "tools/list":
        return send({ id: m.id, result: { tools: o.tools.map(({ run: _r, ...t }) => t) } });
      case "tools/call": {
        const tool = byName.get(String(m.params?.name ?? ""));
        if (!tool) return fail(m.id, -32602, `unknown tool ${String(m.params?.name)}`);
        const args = (m.params?.arguments ?? {}) as Record<string, unknown>;
        try {
          return send({ id: m.id, result: { content: [{ type: "text", text: await tool.run(args) }] } });
        } catch (e) {
          return send({ id: m.id, result: { content: [{ type: "text", text: errorText(e) }], isError: true } });
        }
      }
      default:
        return fail(m.id, -32601, `method ${String(m.method)} is not supported`);
    }
  };

  const lines = createInterface({ input: o.input ?? process.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let m: Message;
    try {
      m = JSON.parse(line) as Message;
    } catch {
      return fail(null, -32700, "parse error");
    }
    if (!m || typeof m !== "object" || Array.isArray(m)) return fail(null, -32600, "invalid request");
    // Calls run side by side: a long swap does not hold up a status call.
    void handle(m).catch((e) => fail(m.id, -32603, errorText(e)));
  });
  return lines;
}
