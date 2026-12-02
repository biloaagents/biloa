#!/usr/bin/env node
// Packs @biloa/sdk, @biloa/lp and @biloa/mcp for npm into <dir> (default: release). Run after
// the three builds. In this repository the LP and the MCP server depend on the others through
// file: links; their packages name the release instead.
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
const mcp = json(join(root, "mcp/package.json"));
for (const p of [lp, mcp]) if (p.version !== sdk.version) throw new Error(`${p.name} ${p.version} and sdk ${sdk.version} are released together`);
lp.dependencies["@biloa/sdk"] = sdk.version;
mcp.dependencies["@biloa/sdk"] = sdk.version;
mcp.dependencies["@biloa/lp"] = lp.version;

/** Packs a package from a copy whose package.json names the release instead of file: links. */
function packStaged(dir, pkg) {
  const stage = mkdtempSync(join(tmpdir(), `biloa-${dir}-`));
  try {
    writeFileSync(join(stage, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    for (const f of ["README.md", "LICENSE", "dist/src"]) cpSync(join(root, dir, f), join(stage, f), { recursive: true });
    npmPack(stage);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

npmPack(join(root, "sdk/js"));
packStaged("lp", lp);
packStaged("mcp", mcp);
