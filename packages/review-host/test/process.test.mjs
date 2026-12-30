// M3.4-c3-b-1: the one way the host service starts a program.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
const { runProcess } = await import("../dist/index.js");

const on = () => new AbortController().signal;
const opts = (over = {}) => ({ env: { PATH: process.env.PATH }, signal: on(), timeoutMs: 10_000, maxBytes: 1_000, graceMs: 200, ...over });
const sh = (script, over) => runProcess("/bin/sh", ["-c", script], opts(over));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid) => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20)); return !alive(pid); };

test("an exit gives its code and its whole output; only the given environment is passed", async () => {
  process.env.PLANTED_KEY = "sk-planted"; // not a key
  try {
    const r = await runProcess("/usr/bin/env", [], opts({ env: { A: "1" } }));
    assert.deepEqual([r.end, r.code, r.stdout.toString()], ["exit", 0, "A=1\n"]);
  } finally { delete process.env.PLANTED_KEY; }
  const bad = await sh("echo out; echo err >&2; exit 3");
  assert.deepEqual([bad.end, bad.code, bad.stdout.toString()], ["exit", 3, "out\n"]);
});

test("a program that cannot start, a signal that is already up, too much output", async () => {
  assert.equal((await runProcess("/nonexistent/program", [], opts())).end, "spawn_failed");
  for (const arg of ["x".repeat(3_000_000), "a\0b"]) assert.equal((await runProcess("/bin/echo", [arg], opts())).end, "spawn_failed");
  const c = new AbortController();
  c.abort();
  assert.equal((await sh("echo never", { signal: c.signal })).end, "aborted");
  const big = await sh("yes", { maxBytes: 50 });
  assert.deepEqual([big.end, big.stdout.length], ["too_large", 0]);
  assert.equal((await sh("printf 12345", { maxBytes: 5 })).stdout.toString(), "12345");
});

test("a time limit and an abort end the program and everything it started, also when it ignores SIGTERM", async () => {
  for (const how of ["timeout", "abort"]) {
    const c = new AbortController();
    const dir = mkdtempSync(join(tmpdir(), "rh-"));
    const file = join(dir, "pid");
    const t0 = performance.now();
    const run = sh(`trap '' TERM; sh -c 'trap "" TERM; echo $$ > ${file}; while :; do sleep 0.1; done' & wait; while :; do sleep 0.1; done`, how === "timeout" ? { timeoutMs: 400 } : { signal: c.signal });
    if (how === "abort") setTimeout(() => c.abort(), 400);
    assert.equal((await run).end, how === "abort" ? "aborted" : "timeout");
    assert.ok(performance.now() - t0 < 5_000);
    assert.ok(await gone(Number(readFileSync(file, "utf8"))), "the grandchild has ended");
    rmSync(dir, { recursive: true });
  }
});

test("what a program leaves behind is ended with it; a holder outside the group costs the grace and voids the output", async () => {
  const r = await sh("sleep 60 >/dev/null 2>&1 & echo $!");
  assert.equal(r.end, "exit");
  assert.ok(await gone(Number(r.stdout.toString())));
  const t0 = performance.now();
  const held = await sh("setsid sleep 3 & sleep 0.2; echo part");
  assert.deepEqual([held.end, held.stdout.length], ["timeout", 0]);
  assert.ok(performance.now() - t0 < 2_000);
});
