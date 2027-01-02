// DEVOS-325 AT2: the CI shards of `scripts/test` cover every test file exactly once, for the shard count CI uses, so
// splitting the job never drops a test; and ci.yml runs exactly those shards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { shards, testFiles, WEIGHTS } from "../ci/test-shard.mjs";

const SCRIPT = new URL("../ci/test-shard.mjs", import.meta.url).pathname;
const CI = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
const SHARD_JOBS = Object.entries(CI.jobs).filter(([id]) => id.startsWith("script-tests-"));

test("DEVOS-325: ci.yml runs shards 1..n of n, one job each, with its own timeout", () => {
  const n = SHARD_JOBS.length;
  assert.ok(n >= 2, "at least two shard jobs");
  const seen = SHARD_JOBS.map(([id, job]) => {
    const runs = job.steps.map((s) => s.run ?? "").filter((r) => r.includes("test-shard.mjs"));
    assert.equal(runs.length, 1, `${id} runs one shard`);
    const m = runs[0].match(/^node scripts\/ci\/test-shard\.mjs --shard (\d+) --of (\d+)$/);
    assert.ok(m, `${id}: ${runs[0]}`);
    assert.equal(Number(m[2]), n, `${id} uses the shard count`);
    assert.equal(typeof job["timeout-minutes"], "number");
    return Number(m[1]);
  });
  assert.deepEqual(seen.sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i + 1));
  // The build job no longer runs scripts/test itself, so no file runs twice; every file runs in a shard (below).
  const buildRuns = CI.jobs.build.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(!buildRuns.includes("scripts/test"));
  assert.match(buildRuns, /^pnpm -r --if-present test$/m);
});

test("DEVOS-325: for every count 1..8 the shards partition the files, and none is empty for CI's count", () => {
  const files = testFiles();
  assert.ok(files.length >= 40);
  for (let n = 1; n <= 8; n++) {
    const s = shards(files, n);
    const all = s.flatMap((x) => x.files);
    assert.equal(all.length, files.length, `n=${n}: no file twice`);
    assert.deepEqual([...all].sort(), files, `n=${n}: every file once`);
  }
  for (const x of shards(files, SHARD_JOBS.length)) assert.ok(x.files.length > 0);
  // A new file, unknown to the weights, is still placed.
  const more = shards([...files, "zz-new.test.mjs"], 3).flatMap((x) => x.files);
  assert.ok(more.includes("zz-new.test.mjs"));
  // Every weighted name is a real file, so a rename cannot leave a stale weight unnoticed.
  for (const w of Object.keys(WEIGHTS)) assert.ok(files.includes(`${w}.test.mjs`), w);
});

test("DEVOS-325: the split is balanced: no shard over half the measured total for 3 shards", () => {
  const s = shards(testFiles(), 3);
  const total = s.reduce((a, x) => a + x.total, 0);
  for (const x of s) assert.ok(x.total <= total / 2, `${x.total} of ${total}`);
});

test("DEVOS-325: --list prints the shard's files; bad arguments exit 2", () => {
  const files = testFiles();
  const listed = [1, 2, 3].flatMap((k) => spawnSync(process.execPath, [SCRIPT, "--shard", String(k), "--of", "3", "--list"], { encoding: "utf8" }).stdout.trim().split("\n"));
  assert.deepEqual(listed.sort(), files);
  for (const bad of [[], ["--shard", "0", "--of", "3"], ["--shard", "4", "--of", "3"], ["--shard", "1", "--of", "9"], ["--shard", "x", "--of", "3"]]) {
    assert.equal(spawnSync(process.execPath, [SCRIPT, ...bad]).status, 2, bad.join(" "));
  }
  // More shards than files would leave one empty: that is exit 2, never a pass.
});
