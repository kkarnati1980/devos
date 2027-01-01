#!/usr/bin/env node
// DEVOS-325 (docs/decisions/0016-ci-throughput.md, "Step 2"): runs one shard of `scripts/test/*.test.mjs`, so CI can
// run the root script tests as several named jobs in parallel instead of one job that outgrew its ceiling.
// Every file is in exactly one shard: the shards are a longest-first greedy split of the sorted file list over the
// measured weights below (seconds, 1 Jan 2027, DEVOS-325 AT1); a file with no weight counts as light (LIGHT_S). So a new
// file can never be left out, and `scripts/test/test-shard.test.mjs` proves the shards cover every file exactly once.
// Usage: node scripts/ci/test-shard.mjs --shard <k> --of <n> [--list]   (1 <= k <= n <= 8)
// Exit: node --test's own exit code; 2 for bad arguments or an empty shard (never a pass).
import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const WEIGHTS = Object.freeze({
  "sandbox-install": 335, "sandbox-install-1": 147, "sandbox-install-2": 139, "isolation-apply": 130, "review-watch": 100,
  "server-agent": 99, "project-isolation": 89, "review-watch-carry": 88, "floor-guard": 50, template: 25,
});
export const LIGHT_S = 6;
export const TEST_DIR = fileURLToPath(new URL("../test/", import.meta.url));

export const testFiles = (dir = TEST_DIR) => readdirSync(dir).filter((f) => f.endsWith(".test.mjs")).sort();
const weight = (f) => WEIGHTS[f.slice(0, -".test.mjs".length)] ?? LIGHT_S;

/** The n shards of `files`: longest first, each file to the lightest shard so far (ties to the lowest index). */
export function shards(files, n) {
  if (!Number.isInteger(n) || n < 1 || n > 8) throw new Error("bad shard count");
  const out = Array.from({ length: n }, () => ({ files: [], total: 0 }));
  const order = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const f of order) {
    let best = 0;
    for (let i = 1; i < n; i++) if (out[i].total < out[best].total) best = i;
    out[best].files.push(f);
    out[best].total += weight(f);
  }
  return out.map((s) => ({ files: s.files.sort(), total: s.total }));
}

function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const k = Number(arg("--shard"));
  const n = Number(arg("--of"));
  if (!Number.isInteger(k) || !Number.isInteger(n) || k < 1 || n < 1 || n > 8 || k > n) { console.error("usage: test-shard.mjs --shard <k> --of <n> [--list]"); return 2; }
  const mine = shards(testFiles(), n)[k - 1];
  if (mine.files.length === 0) { console.error(`shard ${k}/${n} is empty`); return 2; }
  if (argv.includes("--list")) { console.log(mine.files.join("\n")); return 0; }
  console.log(`test-shard ${k}/${n}: ${mine.files.length} files, about ${mine.total} s measured`);
  const r = spawnSync(process.execPath, ["--test", ...mine.files.map((f) => join(TEST_DIR, f))], { stdio: "inherit" });
  return r.status ?? 1;
}

const isMain = (() => { try { return process.argv[1] !== undefined && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) process.exit(main(process.argv.slice(2)));
