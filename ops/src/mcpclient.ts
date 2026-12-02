// An MCP client for the ops runs: starts the server as a client does (its own process, newline
// JSON-RPC on stdin and stdout) and fails the run on anything that is not a clean answer.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { fail, say } from "./common.js";

// BILOA_MCP_MAIN runs another copy of the server, such as the one installed from a packed release.
const MAIN = process.env.BILOA_MCP_MAIN ?? join(import.meta.dirname, "../../mcp/dist/src/main.js");
export const clean = (s: string) => s.replace(/\b[a-z]+:\/\/\S+/gi, "[url]");

/** The server as an MCP client starts it: its own process, newline JSON-RPC on stdin and stdout. */
export class Server {
  private child: ChildProcessWithoutNullStreams;
  private waiting = new Map<number, (m: { result?: any; error?: { code: number; message: string } }) => void>();
  private n = 0;
  /** `env` is all the server sees besides PATH and HOME (its key, agent directory, RPC). */
  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, [MAIN], { env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/root", ...env } });
    createInterface({ input: this.child.stdout }).on("line", (l) => {
      let m: { id?: number; result?: any; error?: { code: number; message: string } };
      try {
        m = JSON.parse(l);
      } catch {
        fail(`the server wrote a line that is not JSON-RPC on stdout: ${clean(l).slice(0, 200)}`);
      }
      if (typeof m.id === "number") this.waiting.get(m.id)?.(m);
    });
    createInterface({ input: this.child.stderr }).on("line", (l) => say(`  server: ${clean(l).slice(0, 300)}`));
    this.child.on("exit", (code) => this.waiting.size && fail(`the server exited (${code}) with ${this.waiting.size} call(s) unanswered`));
  }
  call(method: string, params?: unknown, ms = 180_000): Promise<any> {
    const id = ++this.n;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => no(new Error(`${method} got no answer in ${ms / 1000} s`)), ms);
      this.waiting.set(id, (m) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        if (m.error) no(new Error(`${method}: ${m.error.code} ${m.error.message}`));
        else ok(m.result);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  notify(method: string) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  }
  /** A tool's text, or its error text when `error` is true; anything else fails the run. */
  async tool(name: string, args: Record<string, unknown>, error = false): Promise<string> {
    const r = (await this.call("tools/call", { name, arguments: args })) as { content: { type: string; text: string }[]; isError?: boolean };
    const text = r.content?.[0]?.text ?? "";
    if (!!r.isError !== error) fail(`${name} ${error ? "should have failed" : "failed"}: ${clean(text).slice(0, 400)}`);
    return text;
  }
  stop() {
    this.child.stdin.end();
  }
}

