import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { holdDir, holderOf } from "../src/lock.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, "../src/cli.js");
const LOCK = join(HERE, "../src/lock.js");
const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "biloa-home-")) } });
const scratch = () => mkdtempSync(join(tmpdir(), "biloa-cli-"));

test("the CLI refuses flags it does not take, missing values and mixed LP choices, before touching anything", () => {
  const d = join(scratch(), "lp");
  for (const [args, why] of [
    [["start", "--dir", d, "--spred", "30"], /start does not take --spred/],
    [["start", "--dir", "--fund"], /--dir needs a value/],
    [["start", "--dir", d, "--dir", d], /--dir is given twice/],
    [["status", "--dir", d, "--name", "x"], /--dir and --name exclude each other/],
    [["setup", "--dir", d], /setup does not take --dir/],
    [["start", "--dir", d, "--relay", "http://relay.example.com"], /relay must use https/],
    [["start", "--dir", d, "-x"], /start does not take -x/],
    [["status", "--dir", d, "extra"], /status does not take extra/],
    [["withdraw", "0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002", "--dir", d], /withdraw does not take 0x0+2/],
    [["start", "lp.json", "--fund"], /takes no other arguments/],
  ] as const) {
    const r = cli(...args);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stdout, why, args.join(" "));
  }
  const dir = scratch();
  assert.match(cli("start", dir).stdout, /is a directory: biloa-lp start --dir/);
  assert.match(cli("start", "--help").stdout, /biloa-lp start \[--dir DIR\]/);
});

test("start makes the wallet once, 0600 in a 0700 directory, and refuses to move funds without a terminal", () => {
  const d = join(scratch(), "lp");
  const first = cli("start", "--dir", d);
  assert.equal(first.status, 1);
  assert.match(first.stdout, /^WALLET 0x[0-9a-fA-F]{40} /m);
  assert.match(first.stdout, /run it from a terminal/);
  const key = readFileSync(join(d, "lp.key"), "utf8");
  assert.equal(cli("start", "--dir", d).stdout.split(" ")[1], first.stdout.split(" ")[1]);
  assert.equal(readFileSync(join(d, "lp.key"), "utf8"), key);
  assert.equal(statSync(d).mode & 0o777, 0o700);
  assert.equal(statSync(join(d, "lp.key")).mode & 0o777, 0o600);
  const open = scratch();
  chmodSync(open, 0o755);
  assert.match(cli("start", "--dir", open).stdout, /must be 0700/);
});

test("a service LP's directory is refused as --dir", () => {
  const d = scratch();
  writeFileSync(join(d, "endpoint"), "https://lp.example.com/\n");
  assert.match(cli("status", "--dir", d).stdout, /runs as a service: use --name/);
  const half = scratch();
  writeFileSync(join(half, "lp.json"), JSON.stringify({ port: 18742, behindTunnel: true }));
  assert.match(cli("start", "--dir", half).stdout, /runs as a service: use --name/);
});

test("one process holds an LP directory; a stale pid file is taken over", () => {
  const d = scratch();
  mkdirSync(d, { recursive: true });
  // A live process that is not this one holds it.
  const other = spawnSync(process.execPath, ["--input-type=module", "-e", `import { holdDir } from ${JSON.stringify(LOCK)}; holdDir(${JSON.stringify(d)}); console.log("held")`], { encoding: "utf8" });
  assert.equal(other.stdout.trim(), "held");
  // That process exited and removed its pid file; a dead pid left behind is stale.
  writeFileSync(join(d, "lp.pid"), "999999\n");
  assert.equal(holderOf(d), 0);
  holdDir(d);
  assert.equal(readFileSync(join(d, "lp.pid"), "utf8").split(" ")[0], String(process.pid));
  holdDir(d);
  const second = spawnSync(process.execPath, ["--input-type=module", "-e", `import { holdDir } from ${JSON.stringify(LOCK)}; try { holdDir(${JSON.stringify(d)}); console.log("held") } catch (e) { console.log(e.message) }`], { encoding: "utf8" });
  assert.match(second.stdout, new RegExp(`process ${process.pid} is using`));
  assert.equal(holderOf(d), 0, "this process is not another holder");
});

test("a pid reused after a crash or a reboot does not hold the directory", () => {
  const d = scratch();
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = readFileSync("/proc/1/stat", "utf8");
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  writeFileSync(join(d, "lp.pid"), `1 ${boot} ${start}\n`);
  assert.equal(holderOf(d), 1, "pid 1 itself, as recorded, holds it");
  writeFileSync(join(d, "lp.pid"), `1 ${boot} 1${start}\n`);
  assert.equal(holderOf(d), 0, "another start time is another process");
  writeFileSync(join(d, "lp.pid"), `1 00000000-0000-0000-0000-000000000000 ${start}\n`);
  assert.equal(holderOf(d), 0, "another boot");
  holdDir(d);
  assert.match(readFileSync(join(d, "lp.pid"), "utf8"), new RegExp(`^${process.pid} ${boot} \\d+\n$`));
});
