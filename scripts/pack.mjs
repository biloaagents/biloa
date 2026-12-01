#!/usr/bin/env node
// Packs @biloa/sdk and @biloa/lp for npm into <dir> (default: release). Run after both builds.
// In this repository the LP depends on the SDK through file:../sdk/js; its package names the
// SDK release instead.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const out = resolve(process.argv[2] ?? "release");
mkdirSync(out, { recursive: true });
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
function npmPack(dir) {
  const [p] = JSON.parse(execFileSync("npm", ["pack", dir, "--json", "--ignore-scripts", "--pack-destination", out], { encoding: "utf8" }));
  console.log(`PACKED ${p.filename} ${p.integrity}`);
}

const sdk = json(join(root, "sdk/js/package.json"));
const lp = json(join(root, "lp/package.json"));
if (lp.version !== sdk.version) throw new Error(`lp ${lp.version} and sdk ${sdk.version} are released together`);
lp.dependencies["@biloa/sdk"] = sdk.version;

const stage = mkdtempSync(join(tmpdir(), "biloa-lp-"));
try {
  writeFileSync(join(stage, "package.json"), JSON.stringify(lp, null, 2) + "\n");
  for (const f of ["README.md", "LICENSE", "dist/src"]) cpSync(join(root, "lp", f), join(stage, f), { recursive: true });
  npmPack(join(root, "sdk/js"));
  npmPack(stage);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
