// M3.4-c2-a (docs/modules/M3.4.md, design note "A review is a run"): AT9's "stores `error`" half and AT11's tags.
// One review call is one M1.5 run: a verdict is stored with its tokens tagged `review`, every failure is a final
// (non-retryable) run error the queue dead-letters, and nothing ever calls the service twice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryRunStore, settleOutcome } from "@devos/run-engine";
import { requestReview } from "@devos/review";
import { reviewTag, runReview } from "../dist/review-run.js";

const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);
const REQ = { projectSlug: "acme", base: BASE, head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const U = { model: "gpt-5-codex", inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
const PRICES = { "gpt-5-codex": { input: 1.25, cachedInput: 0.125, output: 10 } };

function deps(store, call, record = async () => {}) {
  return { store, call, record, prices: PRICES, estimateUsd: 0.12 };
}
const job = (over = {}) => ({ runId: "run-1", projectId: "p1", round: 0, kind: "review", request: REQ, ...over });

/** A fake host service on a unix socket: answers with `answer(line, socket)`. */
async function fake(answer) {
  const dir = mkdtempSync(join(tmpdir(), "rv-"));
  const path = join(dir, "s.sock");
  let calls = 0;
  const srv = createServer((s) => { calls++; let buf = ""; s.on("data", (c) => { buf += c; if (buf.includes("\n")) answer(buf, s); }); });
  await new Promise((r) => srv.listen(path, r));
  return { path, calls: () => calls, close: () => new Promise((r) => srv.close(() => { rmSync(dir, { recursive: true, force: true }); r(); })) };
}

test("AT11: review and tie-break tokens are tagged review, a challenge's standard_selection", () => {
  assert.equal(reviewTag("review"), "review");
  assert.equal(reviewTag("tie-break"), "review");
  assert.equal(reviewTag("challenge"), "standard_selection");
  assert.throws(() => reviewTag("other"));
});

test("AT9/AT11: a verdict is stored once, its tokens tagged review, its cost metered, the run succeeded", async () => {
  const svc = await fake((_l, s) => s.end(`${JSON.stringify({ ok: true, usage: U, verdict: PASS })}\n`));
  const store = new MemoryRunStore();
  const rows = [];
  try {
    const out = await runReview(deps(store, (r) => requestReview(svc.path, r, { timeoutMs: 2000 }), async (r) => { rows.push(r); }), job());
    assert.deepEqual(out, { status: "succeeded", verdict: "PASS" });
    assert.equal(svc.calls(), 1);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].headSha, HEAD);
    assert.equal(store.telemetry.length, 1);
    assert.equal(store.telemetry[0].tag, "review");
    assert.equal(store.telemetry[0].inputTokens, 1_000_000);
    assert.equal(store.costs.length, 1);
    assert.equal(store.costs[0].provider, "openai");
    assert.equal(store.costs[0].role, "reviewer");
    assert.equal(store.costs[0].usd, 1.25 + 1);
    assert.equal(store.finished.get("run-1").status, "succeeded");
    assert.equal(store.errors.length, 0);
  } finally { await svc.close(); }
});

test("AT9: a service timeout stores error for the run, is never retryable, and the queue dead-letters it", async () => {
  const svc = await fake(() => {}); // accepts and never answers
  const store = new MemoryRunStore();
  const rows = [];
  try {
    const out = await runReview(deps(store, (r) => requestReview(svc.path, r, { timeoutMs: 150 }), async (r) => { rows.push(r); }), job());
    assert.deepEqual(out, { status: "failed", reason: "review-timeout", errorType: "timeout", retryable: false });
    assert.equal(svc.calls(), 1);
    assert.equal(rows.length, 0);
    assert.deepEqual(store.errors, [{ runId: "run-1", type: "timeout", message: "review-timeout", retryable: false, countsAsAttempt: true }]);
    assert.equal(store.finished.get("run-1").status, "failed");
    assert.equal(store.finished.get("run-1").error, "review-timeout");
    // M1.5's RETRYABLE has `timeout`; the run's outcome says retryable false, so the queue fails it for good.
    const outcome = { runId: "run-1", status: "failed", errorType: out.errorType, retryable: out.retryable, countsAsAttempt: true, costUsd: 0.12, costEstimated: true, turns: 0, lastSeq: 0 };
    assert.throws(() => settleOutcome(outcome), (e) => e.name === "UnrecoverableError");
    // The service may have run Codex: the fixed estimate is charged, no tokens are invented, nothing is tagged.
    assert.equal(store.costs.length, 1);
    assert.equal(store.costs[0].usd, 0.12);
    assert.equal(store.telemetry.length, 0);
  } finally { await svc.close(); }
});

test("AT9: refused, crashed and malformed calls are final provider errors; a refused call charges nothing", async () => {
  const cases = [
    [{ status: "error", reason: "refused" }, "review-refused", 0],
    [{ status: "error", reason: "service_error" }, "review-service_error", 1],
    [{ status: "verdict", verdict: PASS }, "review-bad_reply", 1], // no usage
    [{ status: "verdict", usage: U, verdict: { ...PASS, sha: BASE } }, "review-bad_verdict", 1],
  ];
  for (const [res, reason, costs] of cases) {
    const store = new MemoryRunStore();
    let calls = 0;
    const out = await runReview(deps(store, async () => { calls++; return res; }), job());
    assert.deepEqual(out, { status: "failed", reason, errorType: "provider_error", retryable: false }, reason);
    assert.equal(calls, 1);
    assert.equal(store.errors.length, 1);
    assert.equal(store.errors[0].type, "provider_error");
    assert.equal(store.errors[0].retryable, false);
    assert.equal(store.costs.length, costs, reason);
    assert.equal(store.telemetry.length, 0);
  }
});

test("AT9: a store failure keeps the paid verdict in the run's error event and tags its tokens; no second call", async () => {
  const store = new MemoryRunStore();
  let calls = 0;
  const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }, async () => { throw new Error("db down"); }), job());
  assert.deepEqual(out, { status: "failed", reason: "review-store_failed", errorType: "provider_error", retryable: false });
  assert.equal(calls, 1);
  assert.equal(store.telemetry.length, 1);
  assert.equal(store.telemetry[0].tag, "review");
  assert.equal(store.costs.length, 1);
  const ev = store.events.filter((e) => e.runId === "run-1" && e.type === "error");
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].payload.unstored, { projectId: "p1", headSha: HEAD, round: 0, verdict: PASS });
  assert.equal(store.errors[0].retryable, false);
});

test("a bad job is a final missing_input before any call; c2-a refuses non-review kinds and a bad estimate", async () => {
  const store = new MemoryRunStore();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const out = await runReview(deps(store, call), job({ request: { ...REQ, head: "x" } }));
  assert.deepEqual(out, { status: "failed", reason: "review-bad_input", errorType: "missing_input", retryable: false });
  assert.equal(store.errors[0].type, "missing_input");
  assert.equal(store.errors[0].retryable, false);
  assert.equal(store.costs.length, 0);
  await assert.rejects(runReview(deps(new MemoryRunStore(), call), job({ kind: "challenge" })));
  await assert.rejects(runReview({ ...deps(new MemoryRunStore(), call), estimateUsd: -1 }, job()));
  await assert.rejects(runReview({ ...deps(new MemoryRunStore(), call), estimateUsd: Number.NaN }, job()));
  assert.equal(calls, 0);
});

test("an unpriced model is charged the fixed estimate, never zero", async () => {
  const store = new MemoryRunStore();
  await runReview(deps(store, async () => ({ status: "verdict", usage: { ...U, model: "other" }, verdict: PASS })), job());
  assert.equal(store.costs[0].usd, 0.12);
  assert.equal(store.costs[0].model, "other");
});
