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
import { DRAIN_MS, REVIEW_TIMEOUT_MS, requestReview } from "@devos/review";
import { MARKER_LEASE_MS, RESUME_LEASE_MS, STORE_BOUND_MS, SENDING, reviewTag, runReview } from "../dist/review-run.js";

const HEAD = "b".repeat(40);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BASE = "a".repeat(40);
// c1 v4 ("One project identity per job"): the job's request is the commit; the slug is looked up from the run's project.
const PID = "11111111-1111-4111-8111-111111111111";
const REQ = { base: BASE, head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const SLUG_OF = async (id) => { assert.equal(id, PID); return "acme"; };
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const U = { model: "gpt-5-codex", inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
const PRICES = { "gpt-5-codex": { input: 1.25, cachedInput: 0.125, output: 10 } };

const seeded = () => {
  const store = new MemoryRunStore();
  store.runs.set("run-1", { id: "run-1", taskId: "t", projectId: PID, role: "reviewer", model: "gpt-5-codex", attempt: 1, status: "queued", maxTurns: 1, maxSeconds: 900, maxCostUsd: 5, turns: 0 });
  return store;
};

function deps(store, call, record = async () => {}) {
  // The clock is moved past the resume lease, so a repeat delivery finishes what an earlier one left (as after a crash).
  return { store, slugOf: SLUG_OF, call, record, verdictAt: async () => null, prices: PRICES, estimateUsd: 0.12, now: () => Date.now() + 3_600_000 };
}
/**
 * Design note "The send gate is one function, owned by the run, evaluated last" (Codex PR423-r3): the runner's only send
 * check is the `beforeSend` it passes to the client. A fake call that stands in for the client therefore awaits it first,
 * as `requestReview` does after its connect, and sends (runs `send`) only on `true`.
 */
const gated = (send) => async (r, opts) => ((await opts.beforeSend()) === true ? send(r, opts) : { status: "error", reason: "not_sent" });
/** Codex PR422-r2 (3): a refused job logs only its refusal (seq 1, billed nothing) and its settle, never a marker. */
const refusedOnly = (s) => {
  assert.equal(s.events[0]?.seq, 1);
  assert.equal(s.events[0]?.payload.refused, true);
  assert.ok(!s.events.some((e) => e.payload.status === "review-calling"));
  assert.equal(s.costs.length + s.telemetry.length, 0);
};
const job = (over = {}) => ({ runId: "run-1", projectId: PID, round: 0, kind: "review", request: REQ, ...over });

/** A fake host service on a unix socket: answers with `answer(line, socket)`. */
async function fake(answer) {
  const dir = mkdtempSync(join(tmpdir(), "rv-"));
  const path = join(dir, "s.sock");
  let calls = 0;
  const lines = [];
  const srv = createServer((s) => { calls++; let buf = ""; s.on("data", (c) => { buf += c; if (buf.includes("\n")) { lines.push(buf); answer(buf, s); } }); });
  await new Promise((r) => srv.listen(path, r));
  return { path, calls: () => calls, lines: () => lines, close: () => new Promise((r) => srv.close(() => { rmSync(dir, { recursive: true, force: true }); r(); })) };
}

test("AT11: review and tie-break tokens are tagged review, a challenge's standard_selection", () => {
  assert.equal(reviewTag("review"), "review");
  assert.equal(reviewTag("tie-break"), "review");
  assert.equal(reviewTag("challenge"), "standard_selection");
  assert.throws(() => reviewTag("other"));
});

test("AT9/AT11: a verdict is stored once, its tokens tagged review, its cost metered, the run succeeded", async () => {
  const svc = await fake((_l, s) => s.end(`${JSON.stringify({ ok: true, usage: U, verdict: PASS })}\n`));
  const store = seeded();
  const rows = [];
  try {
    const out = await runReview(deps(store, (r) => requestReview(svc.path, r, { timeoutMs: 2000 }), async (r) => { rows.push(r); }), job());
    assert.deepEqual(out, { status: "succeeded", verdict: "PASS", storeErrors: 0, usage: U });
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
  const store = seeded();
  const rows = [];
  try {
    const out = await runReview(deps(store, (r) => requestReview(svc.path, r, { timeoutMs: 150 }), async (r) => { rows.push(r); }), job());
    assert.deepEqual(out, { status: "failed", reason: "review-timeout", errorType: "timeout", retryable: false, storeErrors: 0 });
    assert.equal(svc.calls(), 1);
    assert.equal(rows.length, 0);
    assert.deepEqual(store.errors, [{ runId: "run-1", type: "timeout", message: "review-timeout", retryable: false, countsAsAttempt: true }]);
    assert.equal(store.finished.get("run-1").status, "failed");
    assert.equal(store.finished.get("run-1").error, "review-timeout");
    // The error is stored for that SHA: the run's error event names the head and round it was asked for.
    const errEv = store.events.filter((e) => e.runId === "run-1" && e.type === "error");
    // PR423-r1 (3): the outcome carries its writer's token (`by`), never part of the outcome it records.
    assert.ok(errEv.every((e) => UUID.test(e.payload.by)));
    assert.deepEqual(errEv.map(({ payload: { by, ...p } }) => p), [{ reason: "review-timeout", errorType: "timeout", headSha: HEAD, round: 0, bill: { usage: null, usd: 0.12, tag: "review" } }]);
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
  ];
  for (const [res, reason, costs] of cases) {
    const store = seeded();
    let calls = 0;
    const out = await runReview(deps(store, async () => { calls++; return res; }), job());
    assert.deepEqual(out, { status: "failed", reason, errorType: "provider_error", retryable: false, storeErrors: 0 }, reason);
    assert.equal(calls, 1);
    assert.equal(store.errors.length, 1);
    assert.equal(store.errors[0].type, "provider_error");
    assert.equal(store.errors[0].retryable, false);
    assert.equal(store.costs.length, costs, reason);
    assert.equal(store.telemetry.length, 0);
  }
});

test("AT9: a store failure keeps the paid verdict in the run's error event and tags its tokens; no second call", async () => {
  const store = seeded();
  let calls = 0;
  const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }, async () => { throw new Error("db down"); }), job());
  assert.deepEqual(out, { status: "failed", reason: "review-store_failed", errorType: "provider_error", retryable: false, storeErrors: 0, usage: U, unstored: { projectId: PID, headSha: HEAD, round: 0, verdict: PASS } });
  assert.equal(calls, 1);
  assert.equal(store.telemetry.length, 1);
  assert.equal(store.telemetry[0].tag, "review");
  assert.equal(store.costs.length, 1);
  // v4-2 (design note "The paid answer is logged before anything acts on it", (a)): the answer is logged first, and the
  // refused store is recorded as `review-verdict-refused`, whose outcome is the `review-store_failed` error carrying it.
  assert.equal(store.events[1].payload.status, "review-answered");
  assert.deepEqual(store.events[1].payload.unstored, { projectId: PID, headSha: HEAD, round: 0, verdict: PASS });
  const ev = store.events.filter((e) => e.runId === "run-1" && e.payload.status === "review-verdict-refused");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].payload.outcome.type, "error");
  assert.deepEqual(ev[0].payload.outcome.payload.unstored, { projectId: PID, headSha: HEAD, round: 0, verdict: PASS });
  assert.equal(store.errors[0].retryable, false);
});

test("a bad job is a final missing_input before any call; c2-a refuses non-review kinds and a bad estimate", async () => {
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const out = await runReview(deps(store, call), job({ request: { ...REQ, head: "x" } }));
  assert.deepEqual(out, { status: "failed", reason: "review-bad_input", errorType: "missing_input", retryable: false, storeErrors: 0 });
  assert.equal(store.errors[0].type, "missing_input");
  assert.equal(store.errors[0].retryable, false);
  assert.equal(store.costs.length, 0);
  // The request is parsed before the marker: no review-calling event, so a retry never sees an interrupted call.
  refusedOnly(store);
  // Refused kinds, rounds and projects are final missing_input too, never a throw the queue would retry, and none
  // writes the marker.
  for (const [d, j, reason] of [[deps(seeded(), call), job({ kind: "challenge" }), "review-kind_not_supported"],
    [deps(seeded(), call), job({ kind: "other" }), "review-bad_kind"],
    [deps(seeded(), call), job({ round: -1 }), "review-bad_input"],
    [deps(seeded(), call), job({ round: 1.5 }), "review-bad_input"],
    [deps(seeded(), call), job({ projectId: "p2" }), "review-project_mismatch"]]) {
    const r = await runReview(d, j);
    assert.equal(r.status, "failed");
    assert.equal(r.reason, reason);
    assert.equal(r.errorType, "missing_input");
    // Codex PR399-r2: a job naming another project writes nothing for this run, so it can never end it.
    if (reason === "review-project_mismatch") assert.equal(d.store.errors.length, 0);
    else assert.equal(d.store.errors[0].retryable, false);
    if (reason === "review-project_mismatch") assert.equal(d.store.events.length, 0);
    else refusedOnly(d.store);
  }
  // A bad estimate is the worker's configuration: final, and nothing is written, so no run is rewritten.
  for (const est of [-1, Number.NaN, 0, 1e-13, 1_000_000]) {
    for (const status of ["queued", "succeeded"]) {
      const st = seeded();
      st.runs.get("run-1").status = status;
      const r = await runReview({ ...deps(st, call), estimateUsd: est }, job());
      assert.deepEqual(r, { status: "failed", reason: "review-bad_estimate", errorType: "missing_input", retryable: false, storeErrors: 0 });
      assert.equal(st.errors.length, 0);
      assert.equal(st.finished.size, 0);
      assert.equal(st.runs.get("run-1").status, status);
    }
  }
  assert.equal(calls, 0);
});

test("a job naming another project is refused before the pause check, so a paused project's review never spends", async () => {
  const store = seeded();
  let calls = 0;
  let pausedAsked = null;
  store.isProjectPaused = async (id) => { pausedAsked = id; return id === PID; };
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const out = await runReview(deps(store, call), job({ projectId: "p2" }));
  assert.equal(out.reason, "review-project_mismatch");
  assert.equal(pausedAsked, null);
  // The pause check reads the run row's project.
  const ok = seeded();
  ok.isProjectPaused = async (id) => { pausedAsked = id; return true; };
  assert.deepEqual(await runReview(deps(ok, call), job()), { status: "paused" });
  assert.equal(pausedAsked, PID);
  assert.equal(calls, 0);
});

test("markRunningIfOpen failing after the marker never throws: the one call still runs and the verdict is stored", async () => {
  const store = seeded();
  let calls = 0;
  store.failMarkRunningTimes = 1;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const out = await runReview(deps(store, call), job());
  assert.deepEqual(out, { status: "succeeded", verdict: "PASS", storeErrors: 1, usage: U });
  assert.equal(calls, 1);
  assert.equal(store.finished.get("run-1").status, "succeeded");
});

test("a stored verdict whose finishRun failed is finished succeeded on the next delivery, never interrupted or charged again", async () => {
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const finish = store.finishOpenRun.bind(store);
  store.finishOpenRun = async () => { throw new Error("store blip"); };
  const first = await runReview(deps(store, call), job());
  // Design note "The event log is the lock and the ledger": the run stays open and the result says so.
  assert.deepEqual(first, { status: "incomplete", outcome: "succeeded", reason: "review-stored", storeErrors: 1, usage: U });
  assert.equal(store.events.at(-1).payload.status, "review-cost-done");
  // v4-2: the answer is logged at seq 2, then stored (seq 3) before its bill.
  assert.equal(store.events[1].payload.status, "review-answered");
  assert.equal(store.events[2].payload.status, "review-stored");
  store.finishOpenRun = finish;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("an unpriced model is charged the fixed estimate, never zero", async () => {
  const store = seeded();
  await runReview(deps(store, async () => ({ status: "verdict", usage: { ...U, model: "other" }, verdict: PASS })), job());
  assert.equal(store.costs[0].usd, 0.12);
  assert.equal(store.costs[0].model, "other");
});

test("a paid bad verdict is priced and tagged from its reported usage, never the estimate", async () => {
  const store = seeded();
  const out = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: { ...PASS, sha: BASE } })), job());
  assert.deepEqual(out, { status: "failed", reason: "review-bad_verdict", errorType: "provider_error", retryable: false, storeErrors: 0, usage: U });
  assert.equal(store.costs.length, 1);
  assert.equal(store.costs[0].usd, 1.25 + 1);
  assert.equal(store.telemetry.length, 1);
  assert.equal(store.telemetry[0].tag, "review");
  assert.equal(store.telemetry[0].contextTokens, U.inputTokens + U.cacheReadTokens);
});

test("a run store failing after the call never throws: one call, a final result, the paid verdict in the result", async () => {
  // The cost step writes only through M1.5 `addCostOnce` (design note "Each write is done once by the store" (a)), so its
  // failure hook is `failAddCostOnceTimes`.
  for (const hook of ["failAddTelemetryOnceTimes", "failAddCostOnceTimes", "failFinishOpenTimes"]) {
    for (const recordFails of [false, true]) {
      const store = seeded();
      store[hook] = 5;
      let calls = 0;
      const record = recordFails ? async () => { throw new Error("db down"); } : async () => {};
      const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }, record), job());
      assert.equal(calls, 1, hook);
      assert.ok(out.storeErrors >= 1, hook);
      // The write failed after the outcome event: the run stays open, and the result says which outcome it holds.
      assert.equal(out.status, "incomplete", hook);
      assert.equal(out.outcome, recordFails ? "failed" : "succeeded", hook);
      if (recordFails) assert.deepEqual(out.unstored, { projectId: PID, headSha: HEAD, round: 0, verdict: PASS });
      // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
    }
  }
  // The error event write failing (store fully down after the call) still returns the unstored verdict.
  const store = seeded();
  store.failAppendAt = 2; // the review-calling event (1st) succeeds, every later append fails
  store.failAddTelemetryOnceTimes = 5; store.failAddCostOnceTimes = 5; store.failFinishOpenTimes = 5;
  const out = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), async () => { throw new Error("db down"); }), job());
  assert.equal(out.status, "incomplete");
  assert.equal(out.outcome, "failed");
  assert.ok(out.unstored);
});

test("the marker names the head and round; a redelivered timeout whose end failed finishes and reports that timeout (Codex PR399-r3)", async () => {
  const store = seeded();
  const failingFinish = store.finishOpenRun.bind(store);
  let finishCalls = 0;
  store.finishOpenRun = async (...a) => { finishCalls++; if (finishCalls === 1) throw new Error("db down"); return failingFinish(...a); };
  const out = await runReview(deps(store, async () => ({ status: "error", reason: "timeout" })), job({ round: 3 }));
  assert.equal(out.reason, "review-timeout");
  // Codex PR408-r2 (1): the marker also carries this delivery's own token.
  const { delivery, ...marker } = store.events[0].payload;
  assert.deepEqual(marker, { status: "review-calling", headSha: HEAD, round: 3 });
  assert.match(delivery, /^[0-9a-f-]{36}$/);
  let calls = 0;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("a job refused by the client is refused before the marker: round bounds and a request that is not a plain object", async () => {
  const proto = Object.create({ base: BASE }); Object.assign(proto, { head: HEAD, contract: REQ.contract, kind: "review" });
  const accessor = { ...REQ }; Object.defineProperty(accessor, "head", { get: () => HEAD, enumerable: true });
  for (const over of [{ round: 1000 }, { round: -0 }, { request: proto }, { request: accessor }, { request: new Proxy({ ...REQ }, {}) }]) {
    const store = seeded();
    let calls = 0;
    const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }), job(over));
    assert.equal(calls, 0);
    assert.equal(out.status, "failed");
    assert.equal(out.errorType, "missing_input");
    refusedOnly(store);
  }
});

test("M1.5's pre-run checks: a paused project, a run that is not queued, or no run row never spends", async () => {
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const paused = seeded();
  paused.paused.add(PID);
  assert.deepEqual(await runReview(deps(paused, call), job()), { status: "paused" });
  assert.equal(paused.runs.get("run-1").status, "queued");
  for (const st of ["cancelled", "limit_hit", "succeeded", "failed"]) {
    const store = seeded();
    store.runs.get("run-1").status = st;
    assert.deepEqual(await runReview(deps(store, call), job()), { status: "already_finished", runStatus: st });
    assert.equal(store.errors.length, 0);
  }
  assert.deepEqual(await runReview(deps(new MemoryRunStore(), call), job()), { status: "already_finished", runStatus: "missing" });
  assert.equal(calls, 0);
});

test("KK's dead-letter retry of a store failure stores the paid verdict and never calls the service again", async () => {
  const store = seeded();
  let calls = 0;
  const rows = [];
  let down = true;
  const record = async (r) => { if (down) throw new Error("db down"); rows.push(r); };
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const first = await runReview(deps(store, call, record), job());
  assert.equal(first.reason, "review-store_failed");
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("a marker write that fails (another worker owns the run, or the store is down) ends without a call or a write", async () => {
  const store = seeded();
  store.failAppendAt = 1;
  let calls = 0;
  const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }), job());
  // Pre-review of the PR408-r2 fix: the store was down and no marker stands (read back), so nothing was spent and the
  // run is left for a later delivery at no cost (`incomplete`); another worker's marker is the final failure (PR408-r2 test).
  assert.deepEqual(out, { status: "incomplete", outcome: "failed", reason: "review-marker_failed", storeErrors: 1 });
  assert.equal(store.events.length, 0);
  assert.equal(calls, 0);
  assert.equal(store.errors.length, 0);
  assert.equal(store.costs.length, 0);
});

test("a malformed price never makes a review free or negative", async () => {
  for (const bad of [{ input: Number.NaN, cachedInput: 0, output: 1 }, { input: -1, cachedInput: 0, output: 1 }, { input: 1, cachedInput: 0 }]) {
    const store = seeded();
    await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS })), prices: { "gpt-5-codex": bad } }, job());
    assert.equal(store.costs[0].usd, 0.12);
  }
});

test("a cancelled run that dead-lettered as store_failed still stores its paid verdict on retry; a null price map is charged the estimate", async () => {
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  await runReview(deps(store, call, async () => { throw new Error("db down"); }), job());
  store.runs.get("run-1").status = "cancelled";
  const rows = [];
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("c1 v4 (design note \"One project identity per job\"): the slug is looked up before the marker; a failed lookup writes nothing and calls nothing", async () => {
  let calls = 0;
  const call = async (r) => { calls++; assert.equal(r.projectSlug, "acme"); return { status: "verdict", verdict: PASS, usage: U }; };
  const down = seeded();
  const d = { ...deps(down, call), slugOf: async () => { throw new Error("db down"); } };
  assert.deepEqual(await runReview(d, job()), { status: "lookup_failed" });
  assert.equal(calls, 0);
  assert.equal(await down.lastEventSeq("run-1"), 0);
  assert.equal(down.runs.get("run-1").status, "queued");
  // A request that names its own project is refused before the marker, and nothing is called.
  const named = seeded();
  const out = await runReview(deps(named, call), job({ request: { ...REQ, projectSlug: "other" } }));
  assert.equal(out.status, "failed");
  assert.equal(out.reason, "review-bad_input");
  assert.equal(calls, 0);
  // The slug sent is the one looked up for the run's project.
  const ok = seeded();
  assert.equal((await runReview(deps(ok, call), job())).status, "succeeded");
  assert.equal(calls, 1);
});

test("usage the run store cannot hold (int4) is bad_reply: nothing stored, the estimate charged", async () => {
  const store = seeded();
  const rows = [];
  const out = await runReview(deps(store, async () => ({ status: "verdict", usage: { ...U, inputTokens: 2_147_483_648 }, verdict: PASS }), async (r) => { rows.push(r); }), job());
  assert.equal(out.reason, "review-bad_reply");
  assert.equal(rows.length, 0);
  assert.equal(store.telemetry.length, 0);
  assert.deepEqual(store.costs.map((c) => c.usd), [0.12]);
});

test("a failed write of the head's error event ends nothing: the next delivery stores the error for that head, no call", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  // Codex PR408-r1 (1): one failed write is read back and retried, so this case now fails the seq 2 append every time
  // (both attempts), which is the double fault the marker path covers.
  store.appendEvent = async (e) => { if (e.seq === 2 && e.payload.status !== "review-not-called") throw new Error("db down"); return append(e); };
  const out = await runReview(deps(store, async () => ({ status: "error", reason: "timeout" })), job({ round: 1 }));
  store.appendEvent = append;
  assert.equal(out.reason, "review-timeout");
  assert.equal(out.storeErrors, 2);
  assert.equal(store.runs.get("run-1").status, "running");
  assert.equal(store.errors.length, 0);
  let calls = 0;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("a refused kind is final even while the project lookup fails", async () => {
  const store = seeded();
  const d = { ...deps(store, async () => { throw new Error("no call"); }), slugOf: async () => { throw new Error("db down"); } };
  const out = await runReview(d, job({ kind: "challenge" }));
  assert.equal(out.status, "failed");
  assert.equal(out.reason, "review-kind_not_supported");
});

test("Codex PR399-r1: values written are ones the store holds; the run row owns the project on a repeat delivery", async () => {
  // A request with an own __proto__ key is refused before the marker (never dropped unseen).
  const st1 = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const proto = JSON.parse(`{"base":"${BASE}","head":"${HEAD}","contract":"docs/modules/M1.md","kind":"review","__proto__":1}`);
  const r1 = await runReview(deps(st1, call), job({ request: proto }));
  assert.equal(r1.errorType, "missing_input");
  assert.equal(calls, 0);
  refusedOnly(st1);
  // A model name with a NUL is bad_reply: the verdict is not stored and the estimate is charged.
  const st2 = seeded();
  const rows = [];
  const r2 = await runReview(deps(st2, async () => ({ status: "verdict", usage: { ...U, model: "gpt\u0000x" }, verdict: PASS }), async (r) => { rows.push(r); }), job());
  assert.equal(r2.reason, "review-bad_reply");
  assert.equal(rows.length, 0);
  assert.deepEqual(st2.costs.map((c) => c.usd), [0.12]);
  // An all-zero price, or a cost too large for cost_entry.usd, is charged the estimate.
  for (const price of [{ input: 0, cachedInput: 0, output: 0 }, { input: 1e-12, cachedInput: 1e-12, output: 1e-12 }, { input: 1e12, cachedInput: 1e12, output: 1e12 }]) {
    const st = seeded();
    await runReview({ ...deps(st, async () => ({ status: "verdict", usage: U, verdict: PASS })), prices: { "gpt-5-codex": price } }, job());
    assert.deepEqual(st.costs.map((c) => c.usd), [0.12]);
  }
  // The bounds themselves are accepted: an estimate of one micro-dollar is charged as is, and so is a priced cost of 1.1e-6.
  const st4 = seeded();
  await runReview({ ...deps(st4, async () => ({ status: "verdict", usage: { ...U, model: "unpriced" }, verdict: PASS })), estimateUsd: 0.000001 }, job());
  assert.deepEqual(st4.costs.map((c) => c.usd), [0.000001]);
  const st5 = seeded();
  await runReview({ ...deps(st5, async () => ({ status: "verdict", usage: U, verdict: PASS })), prices: { "gpt-5-codex": { input: 1e-6, cachedInput: 0, output: 1e-6 } } }, job());
  assert.equal(st5.costs.length, 1);
  assert.ok(Math.abs(st5.costs[0].usd - 1.1e-6) < 1e-15);
  // A repeat delivery naming another project writes, charges and stores nothing.
  const st3 = seeded();
  st3.runs.get("run-1").status = "running";
  await st3.appendEvent({ runId: "run-1", seq: 1, ts: Date.now(), type: "status", payload: { status: "review-calling", headSha: HEAD, round: 0 } });
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR399-r2 (design note \"The event log is the lock and the ledger\"): a mismatch never ends another project's run; concurrent redeliveries charge once", async () => {
  // A first delivery naming another project writes nothing: the run stays queued and its own job still reviews it.
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const other = "22222222-2222-4222-8222-222222222222";
  assert.deepEqual(await runReview(deps(store, call), job({ projectId: other })),
    { status: "failed", reason: "review-project_mismatch", errorType: "missing_input", retryable: false, storeErrors: 0 });
  assert.equal(store.runs.get("run-1").status, "queued");
  assert.equal(store.errors.length + store.events.length + store.finished.size, 0);
  assert.equal((await runReview(deps(store, call), job())).status, "succeeded");
  assert.equal(calls, 1);
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("a row ended by another actor before the bill is settled still gets its telemetry and cost, and keeps its end", async () => {
  for (const recordFails of [false, true]) {
    const store = seeded();
    store.failAddTelemetryOnceTimes = 1;
    let calls = 0;
    const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
    const first = await runReview(deps(store, call, recordFails ? async () => { throw new Error("db down"); } : async () => {}), job());
    assert.equal(first.status, "incomplete");
    // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
  }
});

test("a price map that throws when read is charged the estimate after a stored verdict, never a bad_input", async () => {
  const store = seeded();
  const prices = { get "gpt-5-codex"() { throw new Error("bad config"); } };
  const out = await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS })), prices }, job());
  assert.deepEqual(out, { status: "succeeded", verdict: "PASS", storeErrors: 0, usage: U });
  assert.equal(store.costs[0].usd, 0.12);
  assert.equal(store.telemetry.length, 1);
});

test("Codex PR399-r3 (2): a run cancelled or limit-stopped during its call keeps that end; the bill and the verdict are still settled", async () => {
  for (const end of ["cancelled", "limit_hit"]) {
    for (const answer of [{ status: "verdict", usage: U, verdict: PASS }, { status: "error", reason: "timeout" }]) {
      const store = seeded();
      const rows = [];
      // Another actor ends the row while the call is running.
      const call = async () => { store.runs.get("run-1").status = end; return answer; };
      const out = await runReview(deps(store, call, async (r) => { rows.push(r); }), job());
      assert.deepEqual(out, { status: "already_finished", runStatus: end });
      assert.equal(store.runs.get("run-1").status, end);
      assert.equal(store.finished.size, 0, "the review run wrote no end");
      assert.equal(store.costs.length, 1);
      if (answer.status === "verdict") {
        assert.equal(rows.length, 1, "the paid verdict is stored for its head");
        assert.equal(store.telemetry.length, 1);
      } else {
        assert.equal(store.errors.length, 1, "the error row is still written");
        assert.equal(store.costs[0].usd, 0.12);
      }
      // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
    }
  }
});

test("a job refused before the marker keeps another actor's end", async () => {
  const store = seeded();
  // Codex PR422-r2 (3): the refusal's error row is written by settle's once-only write.
  const orig = store.recordErrorOnce.bind(store);
  store.recordErrorOnce = async (...a) => { store.runs.get("run-1").status = "cancelled"; return orig(...a); };
  assert.deepEqual(await runReview(deps(store, async () => assert.fail("no call")), job({ round: 1000 })), { status: "already_finished", runStatus: "cancelled" });
  assert.equal(store.runs.get("run-1").status, "cancelled");
});

test("pre-review v3-2 (1): a row ended during the lookup is never revived or called for", async () => {
  for (const end of ["cancelled", "limit_hit"]) {
    const store = seeded();
    let calls = 0;
    const d = { ...deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }), slugOf: async () => { store.runs.get("run-1").status = end; return "acme"; } };
    assert.deepEqual(await runReview(d, job()), { status: "already_finished", runStatus: end });
    assert.equal(calls, 0);
    assert.equal(store.runs.get("run-1").status, end);
    assert.equal(store.costs.length + store.telemetry.length + store.errors.length, 0);
    assert.deepEqual(store.events.map((e) => e.payload.status), ["review-calling", "review-not-called"]);
    // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
  }
});

test("pre-review v3-2 (2): a store_failed verdict on a row cancelled during the call is kept for KK's retry, never lost", async () => {
  // Codex PR411-r3 (a): the first store is the only one a delivery makes; refused, the answer is the final failure
  // carrying the paid verdict on the cancelled row (billed once), and only KK's retry (`storeRetry`) stores it.
  const store = seeded();
  const rows = [];
  let attempts = 0;
  const record = async (r) => { attempts++; if (attempts === 1) throw new Error("db down"); rows.push(r); };
  const call = async () => { store.runs.get("run-1").status = "cancelled"; return { status: "verdict", usage: U, verdict: PASS }; };
  const first = await runReview(deps(store, call, record), job());
  assert.deepEqual(first, { status: "failed", reason: "review-store_failed", errorType: "provider_error", retryable: false, storeErrors: 0, usage: U, unstored: { projectId: PID, headSha: HEAD, round: 0, verdict: PASS } });
  assert.equal(rows.length, 0);
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review v3-2 (3): a verdict stored on a row another actor failed during the call keeps that end on redelivery", async () => {
  const store = seeded();
  const call = async () => { store.runs.get("run-1").status = "failed"; return { status: "verdict", usage: U, verdict: PASS }; };
  assert.deepEqual(await runReview(deps(store, call), job()), { status: "already_finished", runStatus: "failed" });
  // A redelivery with nothing left to settle writes nothing and keeps the end.
  const n = store.events.length;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review v3-2 r2: a store_failed verdict on a row another actor failed keeps that end, first delivery and retry", async () => {
  for (const firstStoreWorks of [true, false]) {
    const store = seeded();
    const rows = [];
    let attempts = 0;
    const record = async (r) => { attempts++; if (attempts === 1 || !firstStoreWorks) throw new Error("db down"); rows.push(r); };
    // Another actor ends the row `failed` (with its own error row) during the call.
    const call = async () => { await store.recordError("run-1", "internal", "kk:stopped", false, false); store.runs.get("run-1").status = "failed"; return { status: "verdict", usage: U, verdict: PASS }; };
    const first = await runReview(deps(store, call, record), job());
    assert.equal(store.runs.get("run-1").status, "failed");
    assert.equal(store.errors.length, 1, "no second error row on a row already failed");
    assert.equal(store.events.some((e) => e.payload.status === "review-error-ended"), false);
    // Codex PR411-r3 (a): the first store is the only one a delivery makes, so a refused one is the final failure
    // whether or not a second store would have worked (the store-after-bill retry is gone).
    assert.equal(first.reason, "review-store_failed");
    assert.ok(first.unstored);
    assert.equal(rows.length, 0);
    assert.equal(attempts, 1);
    // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
  }
});

test("Codex PR403-r1 (4): the run's own store_failed end is never rewritten; a retry stores the verdict and keeps it", async () => {
  const store = seeded();
  const call = async () => ({ status: "verdict", usage: U, verdict: PASS });
  const first = await runReview(deps(store, call, async () => { throw new Error("db down"); }), job());
  assert.equal(first.reason, "review-store_failed");
  assert.equal(store.runs.get("run-1").status, "failed");
  let finishRuns = 0;
  const orig = store.finishRun.bind(store);
  store.finishRun = async (...a) => { finishRuns++; return orig(...a); };
  const rows = [];
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR403-r1 (1): a start that throws is read again; a row ended meanwhile, or a read that fails, is never called for", async () => {
  // The row was cancelled during the lookup and the conditional start then throws: no call.
  const store = seeded();
  store.failMarkRunningTimes = 1;
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const slugOf = async () => { store.runs.get("run-1").status = "cancelled"; return "acme"; };
  assert.deepEqual(await runReview({ ...deps(store, call), slugOf }, job()), { status: "already_finished", runStatus: "cancelled" });
  assert.equal(calls, 0);
  assert.equal(store.events.at(-1).payload.status, "review-not-called");
  assert.equal(store.costs.length, 0);
  // The start throws and the re-read fails too: nothing is sent; the open run is left `incomplete`, and the next delivery
  // ends it `failed` with nothing charged.
  const s2 = seeded();
  s2.failMarkRunningTimes = 1;
  const load = s2.loadRun.bind(s2);
  let loads = 0;
  s2.loadRun = async (id) => { loads++; if (loads === 2) throw new Error("store-down"); return load(id); };
  const out = await runReview(deps(s2, call), job());
  assert.equal(out.status, "incomplete");
  assert.equal(out.reason, "review-not_called");
  assert.equal(calls, 0);
  assert.equal(s2.events.at(-1).payload.status, "review-not-called");
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR411-r3 (a), replacing the PR403-r1 store-after-bill retry: a refused first store is the final failure; only KK's retry stores it", async () => {
  // Design note "A side effect is gated only by what cannot change before it happens" (a): the first delivery stores an
  // answer once. A refusal is the final `review-store_failed` outcome (billed, error row, row ended `failed`); no later
  // step of the same or an ordinary delivery retries the store.
  const store = seeded();
  const rows = [];
  let attempts = 0;
  const record = async (r) => { attempts++; if (attempts === 1) throw new Error("db down"); rows.push(r); };
  const out = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), job());
  assert.deepEqual(out, { status: "failed", reason: "review-store_failed", errorType: "provider_error", retryable: false, storeErrors: 0, usage: U, unstored: { projectId: PID, headSha: HEAD, round: 0, verdict: PASS } });
  assert.equal(rows.length, 0);
  assert.equal(attempts, 1);
  assert.equal(store.errors.length, 1);
  assert.equal(store.costs.length, 1);
  assert.equal(store.runs.get("run-1").status, "failed");
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review of PR403-r1: record gets its own frozen copy; what it does to it never changes the verdict the run keeps", async () => {
  const store = seeded();
  const record = async (r) => { try { r.headSha = "c".repeat(40); r.verdict.verdict = "CHANGES_REQUESTED"; } catch { /* frozen */ } throw new Error("db down"); };
  const out = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), job());
  assert.equal(out.reason, "review-store_failed");
  assert.deepEqual(out.unstored, { projectId: PID, headSha: HEAD, round: 0, verdict: PASS });
  for (const e of store.events) {
    const u = e.payload.unstored ?? e.payload.outcome?.payload?.unstored;
    if (u) assert.deepEqual(u, { projectId: PID, headSha: HEAD, round: 0, verdict: PASS });
  }
  // A repeat delivery whose run-store read fails writes nothing and does not throw.
  const n = store.events.length;
  const load = store.loadRun.bind(store);
  store.loadRun = async () => { throw new Error("store-down"); };
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR403-r2 (1): a verdict stored whose event write failed is recognised on redelivery, never dead-lettered", async () => {
  const store = seeded();
  const held = [];
  let attempts = 0;
  const exists = () => Object.assign(new Error("exists"), { code: "review-verdict-exists" });
  // Codex PR411-r3 (a): the first delivery's one store commits (there is no store-after-bill retry any more).
  const record = async (r) => { attempts++; if (held.length) throw exists(); held.push(r); };
  const verdictAt = async (pid, sha, round) => { const r = held.find((h) => h.projectId === pid && h.headSha === sha && h.round === round); return r ? JSON.parse(JSON.stringify(r.verdict)) : null; };
  // The verdict step's store commits, then its review-stored event fails.
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => { if (e.payload?.status === "review-stored") throw new Error("store-down"); return append(e); };
  const first = await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), verdictAt }, job());
  assert.deepEqual(first, { status: "incomplete", outcome: "succeeded", reason: "review-stored", storeErrors: 1, usage: U });
  store.appendEvent = append;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR403-r2 (2): a call that ended before its request was sent charges nothing", async () => {
  const store = seeded();
  const out = await runReview(deps(store, async () => ({ status: "error", reason: "not_sent" })), job());
  assert.equal(out.status, "failed");
  assert.equal(out.reason, "review-not_sent");
  assert.equal(out.errorType, "timeout");
  assert.equal(store.costs.length, 0);
  // A timeout after the request was sent is still charged the estimate.
  const s2 = seeded();
  await runReview(deps(s2, async () => ({ status: "error", reason: "timeout" })), job());
  assert.equal(s2.costs.length, 1);
  assert.equal(s2.costs[0].usd, 0.12);
});

test("Codex PR403-r2 (3): a pause that lands during the project lookup stops the review before the marker", async () => {
  const store = seeded();
  let calls = 0;
  const slugOf = async () => { await store.pauseProject(PID); return "acme"; };
  const out = await runReview({ ...deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }), slugOf }, job());
  assert.deepEqual(out, { status: "paused" });
  assert.equal(calls, 0);
  assert.equal(store.events.length, 0);
  assert.equal(store.runs.get("run-1").status, "queued");
});

test("Codex PR403-r3 (1): a stored verdict whose review-stored append failed is finished succeeded with its real usage, never the estimate", async () => {
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const held = new Map();
  const record = async (r) => {
    const k = `${r.projectId}/${r.headSha}/${r.round}`;
    if (held.has(k)) throw Object.assign(new Error("exists"), { code: "review-verdict-exists" });
    held.set(k, r.verdict);
  };
  const d = { ...deps(store, call, record), verdictAt: async (p, h, n) => held.get(`${p}/${h}/${n}`) ?? null };
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => { if (e.payload.status === "review-stored") throw new Error("db down"); return append(e); };
  const first = await runReview(d, job());
  assert.deepEqual(first, { status: "incomplete", outcome: "succeeded", reason: "review-stored", storeErrors: 1, usage: U });
  assert.equal(held.size, 1);
  assert.equal(store.events.at(-1).payload.status, "review-answered");
  assert.equal(store.costs.length, 0);
  store.appendEvent = append;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR403-r3 (2): a lost reply of a recorded timeout is replayed as that timeout, so the queue dead-letters it", async () => {
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "error", reason: "timeout" }; };
  const first = await runReview(deps(store, call), job());
  assert.deepEqual(first, { status: "failed", reason: "review-timeout", errorType: "timeout", retryable: false, storeErrors: 0 });
  const events = store.events.length;
  const errors = store.errors.length;
  const costs = store.costs.length;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR403-r3 (3): two concurrent first deliveries against MemoryRunStore call the service once", async () => {
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return { status: "verdict", usage: U, verdict: PASS }; };
  const both = await Promise.all([runReview(deps(store, call), job()), runReview(deps(store, call), job())]);
  assert.equal(calls, 1);
  assert.ok(both.some((r) => r.status === "succeeded"));
  assert.ok(both.some((r) => r.status === "failed" && r.reason === "review-marker_failed"));
  assert.equal(store.costs.length, 1);
  assert.equal(store.events.filter((e) => e.seq === 1).length, 1);
});

test("pre-review v4-2 (1): a redelivered answer whose store is refused reports review-store_failed, the same as its replay", async () => {
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  const exists = async () => { throw Object.assign(new Error("exists"), { code: "review-verdict-exists" }); };
  let lookup = async () => { throw new Error("db down"); };
  const d = { ...deps(store, call, exists), verdictAt: (...a) => lookup(...a) };
  const first = await runReview(d, job());
  assert.equal(first.status, "incomplete");
  assert.equal(first.outcome, "failed");
  assert.equal(first.reason, "review-store_failed");
  assert.equal(store.events.at(-1).payload.status, "review-answered");
  // Another run's different verdict holds this commit and round: the store is refused.
  lookup = async () => ({ ...PASS, verdict: "CHANGES_REQUESTED" });
  const unstored = { projectId: PID, headSha: HEAD, round: 0, verdict: PASS };
  // The redelivery and the replay both carry the paid verdict and its usage (from the logged bill) for the caller's log.
  const want = { status: "failed", reason: "review-store_failed", errorType: "provider_error", retryable: false, storeErrors: 0, usage: U, unstored };
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR408-r1 (1): one failed write of the paid answer is survived: retried, or recognised when it committed", async () => {
  for (const committed of [false, true]) {
    const store = seeded();
    const append = store.appendEvent.bind(store);
    let failed = false;
    store.appendEvent = async (e) => {
      if (e.seq === 2 && !failed) { failed = true; if (committed) await append(e); throw new Error("reply lost"); }
      return append(e);
    };
    let calls = 0;
    const rows = [];
    const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }, async (r) => { rows.push(r); }), job());
    assert.deepEqual(out, { status: "succeeded", verdict: "PASS", storeErrors: 1, usage: U }, `committed=${committed}`);
    assert.equal(calls, 1);
    assert.equal(rows.length, 1);
    assert.equal(store.events.filter((e) => e.seq === 2).length, 1);
    assert.equal(store.costs.length, 1);
    assert.equal(store.costs[0].usd, 2.25);
    assert.equal(store.telemetry.length, 1);
  }
});

test("Codex PR408-r1 (1): if the paid answer cannot be logged at all, its verdict is still stored for the head", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => { if (e.seq === 2) throw new Error("db down"); return append(e); };
  const rows = [];
  const out = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), async (r) => { rows.push(r); }), job());
  assert.equal(out.status, "incomplete");
  assert.equal(out.outcome, "succeeded");
  assert.deepEqual(out.usage, U);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].verdict, PASS);
  assert.equal(store.costs.length, 0);
  // The documented double-fault gap (contract, PR408-r1 build record): the redelivery records the interruption for the
  // head, bills the estimate once, writes no telemetry and ends the row failed, while the verdict stays stored.
  store.appendEvent = append;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("PR408 pre-review: seq 2 held by another delivery's event is never taken as this delivery's answer", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  const interrupted = { reason: "review-interrupted", errorType: "provider_error", headSha: HEAD, round: 0, bill: { usage: null, usd: 0.12, tag: "review" } };
  // A redelivery wins seq 2 after the marker's lease while this worker is still in its call.
  const call = async () => { await append({ runId: "run-1", seq: 2, ts: Date.now(), type: "error", payload: interrupted }); return { status: "verdict", usage: U, verdict: PASS }; };
  let appends2 = 0;
  store.appendEvent = async (e) => { if (e.seq === 2) appends2++; return append(e); };
  const rows = [];
  const out = await runReview(deps(store, call, async (r) => { rows.push(r); }), job());
  assert.equal(appends2, 1);
  // Note (b) of "Every time limit is judged on every clock that bounds it" (PR415-r3): seq 2 is the fence. This delivery
  // no longer holds the marker, so it stores nothing (previously it stored the verdict directly) and writes nothing more.
  // Pre-review 1 of v6-2 (low 5): the answer carries the paid usage and verdict, written nowhere.
  assert.deepEqual(out, { status: "incomplete", outcome: "failed", reason: "review-interrupted", storeErrors: 1, usage: U, unstored: { projectId: PID, headSha: HEAD, round: 0, verdict: PASS } });
  assert.equal(rows.length, 0);
  assert.equal(store.telemetry.length, 0);
  assert.equal(store.errors.length, 0);
  assert.deepEqual(store.events.find((e) => e.seq === 2).payload, interrupted);
  assert.equal(store.costs.length, 0);
});

test("Codex PR408-r1 (2): a run another actor failed during its call answers the same on the first delivery and its replay", async () => {
  const store = seeded();
  const call = async () => { store.runs.get("run-1").status = "failed"; return { status: "error", reason: "timeout" }; };
  const first = await runReview(deps(store, call), job());
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR408-r2 (1): a marker write that committed but lost its reply is this delivery's: the call goes ahead, nothing billed as interrupted", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  let lost = false;
  store.appendEvent = async (e) => { if (e.seq === 1 && !lost) { lost = true; await append(e); throw new Error("reply lost"); } return append(e); };
  let calls = 0;
  const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }), job());
  assert.deepEqual(out, { status: "succeeded", verdict: "PASS", storeErrors: 0, usage: U });
  assert.equal(calls, 1);
  assert.equal(store.costs[0].usd, 2.25);
  assert.equal(store.errors.length, 0);
  // Another delivery's marker at seq 1 (another token) is never taken as this one's.
  const s2 = seeded();
  await s2.appendEvent({ runId: "run-1", seq: 1, ts: Date.now(), type: "status", payload: { status: "review-calling", headSha: HEAD, round: 0, delivery: "other" } });
  const orig = s2.lastEventSeq.bind(s2);
  s2.lastEventSeq = async () => 0;
  let c2 = 0;
  const o2 = await runReview(deps(s2, async () => { c2++; return { status: "verdict", usage: U, verdict: PASS }; }), job());
  s2.lastEventSeq = orig;
  assert.equal(o2.reason, "review-marker_failed");
  assert.equal(c2, 0);
});

test("Codex PR408-r2 (3): a failed read of a row another actor ended is incomplete, never already_finished missing", async () => {
  const store = seeded();
  const load = store.loadRun.bind(store);
  // After the call: the error-row step reads the row (1st), the conditional end does not apply, and the result's read of
  // the row (2nd) fails.
  let after = -1;
  const call = async () => { store.runs.get("run-1").status = "failed"; after = 0; return { status: "error", reason: "timeout" }; };
  store.loadRun = async (id) => { if (after >= 0 && ++after === 2) throw new Error("db blip"); return load(id); };
  const first = await runReview(deps(store, call), job());
  assert.equal(first.status, "incomplete");
  assert.equal(first.outcome, "failed");
  assert.equal(first.reason, "review-timeout");
  store.loadRun = load;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR408-r3 (1): two deliveries interleaved at the cost step write one cost row", async () => {
  // Delivery B runs to its end inside delivery A's cost step: after A's read of the run's cost (if any) and before A's
  // insert. With a check-then-insert cost step both would insert; with M1.5 `addCostOnce` only the first does.
  const store = seeded();
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  let b = null;
  const runB = async () => { if (b) return; b = runReview(deps(store, call), job()); await b; };
  const cost = store.runCostUsd.bind(store);
  store.runCostUsd = async (id) => { const v = await cost(id); await runB(); return v; };
  const once = store.addCostOnce.bind(store);
  store.addCostOnce = async (row) => { await runB(); return once(row); };
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR408-r3 (2): a redelivered and a replayed paid bad_verdict failure carry the logged usage", async () => {
  const store = seeded();
  store.failFinishOpenTimes = 1;
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: { ...PASS, sha: BASE } }; };
  const first = await runReview(deps(store, call), job());
  assert.deepEqual(first, { status: "incomplete", outcome: "failed", reason: "review-bad_verdict", storeErrors: 1, usage: U });
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR411-r1 (1): a call is sent only inside its marker's deadline (PR413-r3 (a): with the full answer timer)", async () => {
  // The call gets the time left on the delivery's own clock, never more than REVIEW_TIMEOUT_MS.
  const s1 = seeded();
  let t = 0;
  let seen = null;
  const slow = s1.markRunningIfOpen.bind(s1);
  s1.markRunningIfOpen = async (id) => { t += 1000; return slow(id); };
  const ok = await runReview({ ...deps(s1, async (_r, opts) => { seen = opts; return { status: "verdict", usage: U, verdict: PASS }; }), clock: () => t }, job());
  assert.equal(ok.status, "succeeded");
  // PR413-r3 (a): the answer timer is the full REVIEW_TIMEOUT_MS, never the time left; the deadline bounds only the send.
  assert.equal(seen.timeoutMs, REVIEW_TIMEOUT_MS);
  assert.ok(Number.isSafeInteger(seen.deadlineAt) && seen.deadlineAt <= Date.now() + REVIEW_TIMEOUT_MS, String(seen.deadlineAt));
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR411-r1 (2): an ordinary redelivery of a dead-lettered store failure replays it; only KK's retry stores the verdict", async () => {
  const store = seeded();
  const rows = [];
  let down = true;
  const record = async (r) => { if (down) throw new Error("db down"); rows.push(r); };
  const call = async () => ({ status: "verdict", usage: U, verdict: PASS });
  const first = await runReview(deps(store, call, record), job());
  assert.equal(first.reason, "review-store_failed");
  down = false;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR411-r1 (3): a verdict stored after its error keeps the logged usage, and is never billed twice", async () => {
  // Codex PR411-r3 (a): the verdict is stored after its error only by KK's retry (`storeRetry`).
  const store = seeded();
  let n = 0;
  const record = async () => { n++; if (n === 1) throw new Error("db down"); };
  const first = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), job());
  assert.equal(first.reason, "review-store_failed");
  assert.deepEqual(first.usage, U);
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review of the PR411-r1 fix: a stopped monotonic clock is bounded by the wall clock, and a throwing clock sends nothing", async () => {
  const call = gated(async () => { throw new Error("must not be called"); });
  // The monotonic clock stands still (a suspended host) while the wall clock passes the deadline.
  const s1 = seeded();
  const realNow = Date.now;
  const start = s1.markRunningIfOpen.bind(s1);
  s1.markRunningIfOpen = async (id) => { const r = await start(id); const t = realNow() + REVIEW_TIMEOUT_MS; Date.now = () => t; return r; };
  let out;
  try { out = await runReview({ ...deps(s1, call), clock: () => 0 }, job()); } finally { Date.now = realNow; }
  assert.equal(out.reason, "review-not_sent");
  assert.equal(s1.costs.length, 0);
  // A clock that throws is never billed as a call that may have been made.
  const s2 = seeded();
  let reads = 0;
  const out2 = await runReview({ ...deps(s2, call), clock: () => { reads++; if (reads > 1) throw new Error("clock"); return 0; } }, job());
  assert.deepEqual(out2, { status: "failed", reason: "review-not_sent", errorType: "timeout", retryable: false, storeErrors: 0 });
  assert.equal(s2.costs.length, 0);
});

test("Codex PR411-r2 (2): KK's retry is acknowledged only once review-stored is in the log; otherwise it is delivered again", async () => {
  const store = seeded();
  const held = new Map();
  let down = true;
  const record = async (r) => {
    if (down) throw new Error("db down");
    const k = `${r.projectId}/${r.headSha}/${r.round}`;
    if (held.has(k)) throw Object.assign(new Error("exists"), { code: "review-verdict-exists" });
    held.set(k, r.verdict);
  };
  const d = { ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), verdictAt: async (p, h, n) => held.get(`${p}/${h}/${n}`) ?? null };
  assert.equal((await runReview(d, job())).reason, "review-store_failed");
  down = false;
  const append = store.appendEvent.bind(store);
  let failStored = 1;
  store.appendEvent = async (e) => { if (e.payload.status === "review-stored" && failStored-- > 0) throw new Error("db down"); return append(e); };
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR411-r3 (1): a row cancelled during an ordinary redelivery's bill gets no verdict stored", async () => {
  // The first store is refused and the bill's telemetry write fails, so the run is left open for a redelivery.
  const store = seeded();
  let records = 0;
  store.failAddTelemetryOnceTimes = 1;
  const first = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), async () => { records++; throw new Error("db down"); }), job());
  assert.equal(first.status, "incomplete");
  assert.equal(records, 1);
  // The redelivery settles the bill; another actor cancels the row while it does. The store accepts now, but an ordinary
  // redelivery never stores an error's paid verdict, whatever the row's status: only KK's retry (`storeRetry`) does.
  const add = store.addTelemetryOnce.bind(store);
  store.addTelemetryOnce = async (...a) => { store.runs.get("run-1").status = "cancelled"; return add(...a); };
  const rows = [];
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review 1 of v6-2 (low 4): an unknown outcome write stores the verdict directly only inside the marker's lease", async () => {
  // Codex PR422-r2 (1): "bound" starts the store with less than STORE_BOUND_MS of the marker's lease left.
  // PR423-r1 (3): `forever` keeps reads down after the outcome write too, so ownership cannot be proved and nothing is stored.
  for (const [pastLease, forever] of [[false, false], [true, false], ["bound", false], [false, true]]) {
    const store = seeded();
    const append = store.appendEvent.bind(store);
    const last = store.lastEvent.bind(store);
    const realNow = Date.now;
    let markerDone = false;
    store.appendEvent = async (e) => { if (e.seq === 2) throw new Error("store-down"); if (e.seq === 1) markerDone = true; return append(e); };
    // The two read-backs of the outcome write fail, so it is "unknown" (neither ours nor another delivery's); the
    // ownership read before the store then works (unless `forever`) and finds this delivery's own marker newest.
    let readsDown = 0;
    store.lastEvent = async (id) => { if (forever && readsDown) throw new Error("store-down"); if (readsDown > 0) { readsDown -= 1; throw new Error("store-down"); } return last(id); };
    const call = async () => {
      readsDown = 2;
      if (pastLease) { const base = realNow(); const jump = pastLease === "bound" ? MARKER_LEASE_MS - STORE_BOUND_MS + 1_000 : MARKER_LEASE_MS + 1; Date.now = () => base + jump; }
      return { status: "verdict", usage: U, verdict: PASS };
    };
    const rows = [];
    try {
      const out = await runReview(deps(store, call, async (r) => { rows.push(r); }), job());
      assert.equal(out.status, "incomplete");
    } finally { Date.now = realNow; }
    assert.ok(markerDone);
    assert.equal(rows.length, pastLease || forever ? 0 : 1, `pastLease=${pastLease} forever=${forever}`);
  }
});

test("Codex PR422-r1 (1): a verdict stored by a suspended delivery after a redelivery logged its refusal is brought into the log", async () => {
  const store = seeded();
  const held = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  let records = 0;
  // The first delivery's store is suspended (past every lease) before it commits; the redelivery's store is refused.
  const record = async (r) => { if (records++ === 0) { await gate; held.push(r); return; } throw new Error("db down"); };
  const verdictAt = async (pid, sha, round) => { const r = held.find((h) => h.projectId === pid && h.headSha === sha && h.round === round); return r ? JSON.parse(JSON.stringify(r.verdict)) : null; };
  const d = (call) => ({ ...deps(store, call, record), verdictAt });
  const firstP = runReview(d(async () => ({ status: "verdict", usage: U, verdict: PASS })), job());
  while (records === 0) await new Promise((r) => setImmediate(r));
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR422-r1 (2): a store error whose transaction committed is read back as this run's stored verdict", async () => {
  const store = seeded();
  const held = [];
  // The verdict commits and the reply is lost: M3.4-b reports review-verdict-store-error.
  const record = async (r) => { held.push(r); throw Object.assign(new Error("lost"), { code: "review-verdict-store-error" }); };
  const verdictAt = async () => (held.length ? JSON.parse(JSON.stringify(held[0].verdict)) : null);
  const out = await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), verdictAt }, job());
  assert.deepEqual(out, { status: "succeeded", verdict: "PASS", storeErrors: 0, usage: U });
  assert.equal(store.runs.get("run-1").status, "succeeded");
  // An unreadable store leaves it unknown: the run stays open for a later delivery, nothing refused or dead-lettered.
  const s2 = seeded();
  const r2 = await runReview({ ...deps(s2, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), verdictAt: async () => { throw new Error("down"); } }, job());
  assert.equal(r2.status, "incomplete");
  assert.equal(s2.runs.get("run-1").status, "running");
  // `review-verdict-invalid` is refused before the transaction: the final failure, with no read.
  const s3 = seeded();
  let reads = 0;
  const r3 = await runReview({ ...deps(s3, async () => ({ status: "verdict", usage: U, verdict: PASS }), async () => { throw Object.assign(new Error("bad"), { code: "review-verdict-invalid" }); }), verdictAt: async () => { reads++; return null; } }, job());
  assert.equal(r3.status, "failed");
  assert.equal(r3.reason, "review-store_failed");
  // No read-back in the store step; the one read is note (c)'s check after the refusal was settled.
  assert.equal(reads, 1);
});

test("Codex PR422-r1 (3): a queued request with a key runReviewJob refuses is refused before the marker", async () => {
  for (const extra of [{ deadlineAt: Date.now() + 60_000 }, { projectSlug: "acme" }, { extra: 1 }]) {
    const store = seeded();
    let calls = 0;
    const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }), job({ request: { ...REQ, ...extra } }));
    assert.equal(out.status, "failed", JSON.stringify(extra));
    assert.equal(out.reason, "review-bad_input", JSON.stringify(extra));
    assert.equal(calls, 0);
    refusedOnly(store);
    assert.equal(store.costs.length, 0);
  }
  // A request missing a key is refused the same way.
  const s2 = seeded();
  const { contract: _c, ...short } = REQ;
  const out = await runReview(deps(s2, async () => assert.fail("no call")), job({ request: short }));
  assert.equal(out.reason, "review-bad_input");
  refusedOnly(s2);
});

test("Codex PR422-r1 (1): a redelivery whose refusal is overtaken during its own settle answers from the store", async () => {
  const store = seeded();
  const held = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  let records = 0;
  const record = async (r) => { if (records++ === 0) { await gate; held.push(r); return; } throw new Error("db down"); };
  const verdictAt = async (pid, sha, round) => { const r = held.find((h) => h.projectId === pid && h.headSha === sha && h.round === round); return r ? JSON.parse(JSON.stringify(r.verdict)) : null; };
  const d = (call) => ({ ...deps(store, call, record), verdictAt });
  const firstP = runReview(d(async () => ({ status: "verdict", usage: U, verdict: PASS })), job());
  while (records === 0) await new Promise((r) => setImmediate(r));
  // The suspended store commits while the redelivery writes the refusal's error row.
  const orig = store.recordErrorOnce.bind(store);
  let first;
  store.recordErrorOnce = async (...a) => { release(); first = await firstP; return orig(...a); };
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review 1 of the PR422-r1 fix (medium 2): a delivery past its event's lease never tries the verdict store", async () => {
  const store = seeded();
  const held = [];
  let records = 0;
  const record = async (r) => { records++; held.push(r); };
  const verdictAt = async () => (held.length ? JSON.parse(JSON.stringify(held[0].verdict)) : null);
  // The first delivery is suspended right after its review-answered append, past that event's lease.
  let t = Date.now();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => { const r = await append(e); if (e.payload?.status === "review-answered") t += RESUME_LEASE_MS + 1; return r; };
  const first = await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), verdictAt, now: () => t }, job());
  assert.equal(first.status, "incomplete");
  assert.equal(records, 0);
  store.appendEvent = append;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review 1 of the PR422-r1 fix (medium 1): a refusal overtaken on a row another actor ended answers from the store too", async () => {
  const store = seeded();
  const held = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  let records = 0;
  const record = async (r) => { if (records++ === 0) { await gate; held.push(r); return; } throw new Error("db down"); };
  const verdictAt = async (pid, sha, round) => { const r = held.find((h) => h.projectId === pid && h.headSha === sha && h.round === round); return r ? JSON.parse(JSON.stringify(r.verdict)) : null; };
  const d = (call) => ({ ...deps(store, call, record), verdictAt });
  const firstP = runReview(d(async () => ({ status: "verdict", usage: U, verdict: PASS })), job());
  while (records === 0) await new Promise((r) => setImmediate(r));
  store.runs.get("run-1").status = "cancelled";
  const orig = store.addTelemetryOnce.bind(store);
  let first;
  store.addTelemetryOnce = async (...a) => { release(); first = await firstP; return orig(...a); };
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("pre-review 2 of the PR422-r1 fix (medium): an unknown outcome write stores nothing once that outcome's own lease has passed", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  const last = store.lastEvent.bind(store);
  let t = Date.now() + 3_600_000;
  // The outcome append commits but its reply is lost; the read-backs fail while the delivery is suspended past the lease
  // a redelivery would judge that committed event by.
  store.appendEvent = async (e) => { if (e.seq === 2) { await append(e); throw new Error("reply lost"); } return append(e); };
  let readsDown = false;
  // Pre-review 4 (low 2): within STORE_BOUND_MS of the lease end is already too late.
  store.lastEvent = async (id) => { if (readsDown) { t += (RESUME_LEASE_MS - STORE_BOUND_MS + 1) / 2; throw new Error("store-down"); } return last(id); };
  const rows = [];
  const call = async () => { readsDown = true; return { status: "verdict", usage: U, verdict: PASS }; };
  const out = await runReview({ ...deps(store, call, async (r) => { rows.push(r); }), now: () => t }, job());
  assert.equal(out.status, "incomplete");
  assert.equal(rows.length, 0);
});

test("pre-review 3 of the PR422-r1 fix (low 1): a store is not started with less than STORE_BOUND_MS of the lease left", async () => {
  for (const [late, stores] of [[RESUME_LEASE_MS - STORE_BOUND_MS + 1, false], [RESUME_LEASE_MS - STORE_BOUND_MS - 1_000, true]]) {
    const store = seeded();
    let records = 0;
    let t = Date.now();
    const append = store.appendEvent.bind(store);
    store.appendEvent = async (e) => { const r = await append(e); if (e.payload?.status === "review-answered") t += late; return r; };
    const out = await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), async () => { records++; }), now: () => t }, job());
    assert.equal(records, stores ? 1 : 0, String(late));
    assert.equal(out.status, stores ? "succeeded" : "incomplete", String(late));
  }
});

test("pre-review 4 of the PR422-r1 fix (low 1): the first delivery reads the store after settling its own refusal", async () => {
  const store = seeded();
  const held = [];
  // The store error's transaction commits only after the read-back found nothing, while the bill is being written.
  let pending = null;
  const record = async (r) => { pending = r; throw Object.assign(new Error("lost"), { code: "review-verdict-store-error" }); };
  const verdictAt = async () => (held.length ? JSON.parse(JSON.stringify(held[0].verdict)) : null);
  const orig = store.addTelemetryOnce.bind(store);
  store.addTelemetryOnce = async (...a) => { if (pending) held.push(pending); return orig(...a); };
  const out = await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), verdictAt }, job());
  assert.deepEqual(out, { status: "already_finished", runStatus: "failed" });
  assert.equal(store.events.at(-1).payload.status, "review-stored");
  assert.equal(store.costs.length, 1);
});

test("Codex PR422-r2 (2): two deliveries of KK's retry never both reach the verdict store", async () => {
  const store = seeded();
  const held = new Map();
  let down = true;
  let records = 0;
  const record = async (r) => {
    records++;
    if (down) throw new Error("db down");
    await new Promise((res) => setTimeout(res, 20));
    held.set(`${r.projectId}/${r.headSha}/${r.round}`, r.verdict);
  };
  const d = { ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), record), verdictAt: async (p, h, n) => held.get(`${p}/${h}/${n}`) ?? null };
  assert.equal((await runReview(d, job())).reason, "review-store_failed");
  down = false;
  records = 0;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("Codex PR422-r2 (3): a refusal whose end committed with its reply lost is replayed as the same final failure", async () => {
  const store = seeded();
  const finish = store.finishOpenRun.bind(store);
  let lose = 1;
  store.finishOpenRun = async (...a) => { const r = await finish(...a); if (lose-- > 0) throw new Error("reply lost"); return r; };
  const first = await runReview(deps(store, async () => assert.fail("no call")), job({ round: 1000 }));
  assert.equal(first.status, "incomplete");
  assert.equal(store.runs.get("run-1").status, "failed");
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

// Design note "A delivery proves what it owns before it acts" (c), Codex PR422-r3 (3): every own append reads back by
// content and token, so a lost reply is the delivery's own write, and the same outcome at the same seq from another
// delivery is never taken for it.

test("PR422-r3 (c): a refusal that loses seq 1 to another delivery's refusal answers incomplete, never a throw; the replay is final", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  let rival = null;
  store.appendEvent = async (e) => {
    if (e.seq === 1 && !rival) { rival = { ...e, payload: { ...e.payload, by: "00000000-0000-4000-8000-000000000000" } }; await append(rival); throw new Error("run_event seq taken"); }
    return append(e);
  };
  const out = await runReview(deps(store, async () => assert.fail("no call")), job({ round: -1 }));
  assert.deepEqual(out, { status: "incomplete", outcome: "failed", reason: "review-bad_input", storeErrors: 1 });
  assert.deepEqual(store.events.map((e) => e.seq), [1]);
  // The redelivery finishes the logged refusal and answers the final failure.
  store.appendEvent = append;
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("PR422-r3 (c): a refusal whose reply is lost is read back as its own and settled to the final failure", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => { await append(e); if (e.seq === 1) throw new Error("reply lost"); };
  const out = await runReview(deps(store, async () => assert.fail("no call")), job({ round: -1 }));
  assert.deepEqual(out, { status: "failed", reason: "review-bad_input", errorType: "missing_input", retryable: false, storeErrors: 0 });
  refusedOnly(store);
  assert.equal(store.runs.get("run-1").status, "failed");
});

test("PR422-r3 (c): a progress event whose reply is lost is read back as its own, so the run settles in one delivery", async () => {
  const svc = await fake((_l, s) => s.end(`${JSON.stringify({ ok: true, usage: U, verdict: PASS })}\n`));
  const store = seeded();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => { await append(e); if (e.payload.status === "review-telemetry-done") throw new Error("reply lost"); };
  try {
    const out = await runReview(deps(store, (r) => requestReview(svc.path, r, { timeoutMs: 2000 }), async () => {}), job());
    assert.deepEqual(out, { status: "succeeded", verdict: "PASS", storeErrors: 0, usage: U });
    assert.equal(store.telemetry.length, 1);
    assert.equal(store.costs.length, 1);
    assert.equal(store.finished.get("run-1").status, "succeeded");
  } finally { await svc.close(); }
});

// Design note "A delivery proves what it owns before it acts" (a), (b) and the store re-read (Codex PR422-r3, PR423-r1).
test("PR423-r1 (1): a wall clock stepped past the lease during the start, with a redelivery in between, sends nothing", async () => {
  const store = seeded();
  const start = store.markRunningIfOpen.bind(store);
  store.markRunningIfOpen = async (id) => {
    // A redelivery whose clock saw the marker's lease pass has recorded `review-interrupted` and is still settling it.
    await store.appendEvent({ runId: "run-1", seq: 2, ts: Date.now(), type: "error", payload: { reason: "review-interrupted", errorType: "provider_error", headSha: HEAD, round: 0, bill: { usage: null, usd: 0.12, tag: "review" }, by: "00000000-0000-4000-8000-000000000000" } });
    return start(id);
  };
  let calls = 0;
  const out = await runReview(deps(store, gated(async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; })), job());
  assert.equal(calls, 0);
  assert.deepEqual(out, { status: "incomplete", outcome: "failed", reason: "review-interrupted", storeErrors: 1 });
  assert.deepEqual(store.events.map((e) => e.seq), [1, 2]);
});

test("PR423-r1 (2): a cancelled start whose review-not-called append fails once still records it, and no redelivery bills", async () => {
  const store = seeded();
  store.markRunningIfOpen = async () => { store.runs.get("run-1").status = "cancelled"; return false; };
  const append = store.appendEvent.bind(store);
  let failed = 0;
  store.appendEvent = async (e) => { if (e.payload.status === "review-not-called" && failed++ === 0) throw new Error("db down"); return append(e); };
  const out = await runReview(deps(store, async () => assert.fail("no call")), job());
  assert.equal(out.status, "already_finished");
  assert.equal(store.events.at(-1).payload.status, "review-not-called");
  // v6-2-i-a: the redelivery part of this test returns with `repeat` in v6-2-i-b.
});

test("PR423-r1 (3): a delivery whose logged answer was claimed by a redelivery never starts the verdict store", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => {
    await append(e);
    // A redelivery (its clock saw the lease pass) claims the seq after the answer before this delivery stores.
    if (e.seq === 2 && e.payload.status === "review-answered") await append({ runId: "run-1", seq: 3, ts: Date.now(), type: "status", payload: { status: "review-resumed", next: "verdict", outcome: { type: "status", payload: e.payload }, by: "00000000-0000-4000-8000-000000000000" } });
  };
  const rows = [];
  const out = await runReview(deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), async (r) => { rows.push(r); }), job());
  assert.equal(rows.length, 0);
  assert.equal(out.status, "incomplete");
});


test("Codex PR423-r2 (1): the verdict store's lease is judged after its ownership read, so a read that uses it up never reaches record", async () => {
  // Design note "Every guard is evaluated after the last await before its act".
  const store = seeded();
  let t = Date.now();
  const last = store.lastEvent.bind(store);
  // The ownership read of the logged answer (seq 2) takes the whole lease on the clock redeliveries judge it by.
  store.lastEvent = async (id) => { const ev = await last(id); if (ev && ev.seq === 2) t += RESUME_LEASE_MS; return ev; };
  let records = 0;
  const out = await runReview({ ...deps(store, async () => ({ status: "verdict", usage: U, verdict: PASS }), async () => { records++; }), now: () => t }, job());
  assert.equal(records, 0);
  assert.equal(out.status, "incomplete");
  assert.equal(out.reason, "review-store_failed");
});

test("Codex PR423-r2 (2): the send's ownership re-read is passed to the client, which checks it after its connect", async () => {
  const svc = await fake((_l, s) => s.end(`${JSON.stringify({ ok: true, usage: U, verdict: PASS })}\n`));
  try {
    const store = seeded();
    // A redelivery takes over (seq 2, another token) after this delivery's own check and before the client's connect.
    const out = await runReview(deps(store, async (r, opts) => {
      await store.appendEvent({ runId: "run-1", seq: 2, ts: Date.now(), type: "error", payload: { reason: "review-interrupted", by: "other" } });
      return requestReview(svc.path, r, opts);
    }), job());
    assert.equal(svc.calls(), 1);
    assert.equal(svc.lines().length, 0);
    assert.equal(out.status, "incomplete");
    assert.equal(out.reason, "review-interrupted");
    // Untouched, the same path sends.
    const s2 = seeded();
    const ok = await runReview(deps(s2, (r, opts) => requestReview(svc.path, r, opts)), job());
    assert.equal(ok.status, "succeeded");
    assert.equal(svc.lines().length, 1);
  } finally { await svc.close(); }
});

test("Codex PR423-r2 (3): an ended row read after an empty log is answered from the log when an outcome landed in between", async () => {
  const store = seeded();
  const first = await runReview(deps(store, async () => assert.fail("no call")), job({ round: -1 }));
  assert.equal(first.status, "failed");
  const replay = await runReview(deps(store, async () => assert.fail("no call")), job({ round: -1 }));
  // The event check runs before the other delivery's refusal; the row read after it sees the row it ended.
  const seq = store.lastEventSeq.bind(store);
  let n = 0;
  store.lastEventSeq = async (id) => (n++ === 0 ? 0 : seq(id));
  const raced = await runReview(deps(store, async () => assert.fail("no call")), job({ round: -1 }));
  assert.notEqual(raced.status, "already_finished");
  assert.deepEqual(raced, replay);
});

test("Codex PR423-r2 (1): on an unknown outcome write the leases are judged after the ownership reads, never before", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  const last = store.lastEvent.bind(store);
  const realNow = Date.now;
  store.appendEvent = async (e) => { if (e.seq === 2) throw new Error("store-down"); return append(e); };
  // The outcome's two read-backs fail ("unknown"); the ownership read after them works, but the marker's lease (on the
  // wall clock) runs out while it is pending.
  let readsDown = 0;
  let crossOnRead = false;
  store.lastEvent = async (id) => {
    if (readsDown > 0) { readsDown -= 1; if (readsDown === 0) crossOnRead = true; throw new Error("store-down"); }
    const ev = await last(id);
    if (crossOnRead) { crossOnRead = false; const base = realNow(); Date.now = () => base + MARKER_LEASE_MS + 1; }
    return ev;
  };
  const rows = [];
  try {
    const out = await runReview(deps(store, async () => { readsDown = 2; return { status: "verdict", usage: U, verdict: PASS }; }, async (r) => { rows.push(r); }), job());
    assert.equal(out.status, "incomplete");
  } finally { Date.now = realNow; }
  assert.equal(rows.length, 0);
});

test("Codex PR423-r3 (1): a row cancelled or limit-stopped after the start sends no request line through the real client", async () => {
  const svc = await fake((_l, s) => s.end(`${JSON.stringify({ ok: true, usage: U, verdict: PASS })}\n`));
  try {
    for (const status of ["cancelled", "limit_hit"]) {
      const store = seeded();
      // The row is ended after the start (markRunningIfOpen) and before the client's connect.
      const out = await runReview(deps(store, async (r, opts) => {
        store.runs.set("run-1", { ...store.runs.get("run-1"), status });
        return requestReview(svc.path, r, opts);
      }), job());
      assert.equal(svc.lines().length, 0, status);
      assert.equal(store.costs.length, 0, status);
      assert.notEqual(out.status, "succeeded", status);
      assert.ok(!store.events.some((e) => e.payload.status === "review-answered"), status);
    }
  } finally { await svc.close(); }
});

test("Codex PR423-r3 (2): a monotonic window spent before the client, with the wall clock moved back, sends no request line", async () => {
  const svc = await fake((_l, s) => s.end(`${JSON.stringify({ ok: true, usage: U, verdict: PASS })}\n`));
  const realNow = Date.now;
  try {
    const store = seeded();
    let t = 0;
    let out;
    try {
      out = await runReview({
        ...deps(store, async (r, opts) => {
          // The delivery's own clock passes the deadline before the call; the wall clock is stepped back an hour.
          t = REVIEW_TIMEOUT_MS + 1;
          const back = realNow() - 3_600_000;
          Date.now = () => back;
          return requestReview(svc.path, r, opts);
        }),
        clock: () => t,
      }, job());
    } finally { Date.now = realNow; }
    assert.equal(svc.lines().length, 0);
    assert.equal(out.reason, "review-not_sent");
    assert.equal(store.costs.length, 0);
    // The same path with time left sends once.
    const s2 = seeded();
    const ok = await runReview({ ...deps(s2, (r, opts) => requestReview(svc.path, r, opts)), clock: () => 0 }, job());
    assert.equal(ok.status, "succeeded");
    assert.equal(svc.lines().length, 1);
  } finally { await svc.close(); }
});

test("v6-2-i-a: a redelivery sends nothing, writes nothing and answers incomplete (the redelivery path is v6-2-i-b's)", async () => {
  // A worker lost mid-call (marker newest), a logged outcome, and an ended run: each redelivery leaves the store as it is.
  for (const status of ["running", "succeeded", "failed"]) {
    const store = seeded();
    await store.appendEvent({ runId: "run-1", seq: 1, ts: Date.now() - 3_600_000, type: "status", payload: { status: "review-calling", headSha: HEAD, round: 0, delivery: "00000000-0000-4000-8000-000000000000" } });
    store.runs.set("run-1", { ...store.runs.get("run-1"), status });
    const before = JSON.stringify([store.events, [...store.runs.values()], store.costs, store.telemetry, store.errors]);
    let calls = 0;
    const out = await runReview(deps(store, async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; }), job());
    assert.deepEqual(out, { status: "incomplete", outcome: "failed", reason: "review-redelivery_deferred", storeErrors: 0 }, status);
    assert.equal(calls, 0, status);
    assert.equal(JSON.stringify([store.events, [...store.runs.values()], store.costs, store.telemetry, store.errors]), before, status);
  }
});

test("Codex PR425-r1: a project paused after the start sends no request line through the real client", async () => {
  const svc = await fake((_l, s) => s.end(`${JSON.stringify({ ok: true, usage: U, verdict: PASS })}\n`));
  try {
    const store = seeded();
    // The pause commits after the run started and before the client's connect.
    const out = await runReview(deps(store, async (r, opts) => { store.paused.add(PID); return requestReview(svc.path, r, opts); }), job());
    assert.equal(svc.lines().length, 0);
    assert.equal(out.reason, "review-not_sent");
    assert.equal(store.costs.length, 0);
    // A send claim that fails (and was not written) sends nothing either.
    const s2 = seeded();
    const out2 = await runReview(deps(s2, async (r, opts) => { s2.failClaimTimes = 1; return requestReview(svc.path, r, opts); }), job());
    assert.equal(svc.lines().length, 0);
    assert.equal(out2.reason, "review-not_sent");
  } finally { await svc.close(); }
});

test("Codex PR425-r2 (1)/r3 (1): a cancel, limit stop or pause that commits before the send claim sends nothing", async () => {
  // Every store call the send gate makes is counted from the client's start to the send. A stop is then committed just
  // before the last of those calls runs (the claim): the claim judges it and refuses. (The Postgres lock order, a stop in
  // flight while the claim starts, is M1.5 AT15.)
  const READS = ["lastEvent", "lastEventSeq", "loadRun", "isProjectPaused", "claimSend"];
  const instrument = (store, onRead) => {
    for (const m of READS) {
      const orig = store[m].bind(store);
      store[m] = async (...a) => { await onRead(m); return orig(...a); };
    }
  };
  // Dry run: how many reads does the gate make before it lets the send through?
  const dry = seeded();
  let inGate = false;
  let reads = 0;
  let atSend = -1;
  instrument(dry, () => { if (inGate) reads++; });
  const ok = await runReview(deps(dry, async (r, opts) => { inGate = true; return gated(async () => { atSend = reads; inGate = false; return { status: "verdict", usage: U, verdict: PASS }; })(r, opts); }), job());
  assert.equal(ok.status, "succeeded");
  assert.ok(atSend >= 1);
  for (const stop of ["cancelled", "limit_hit", "paused"]) {
    const store = seeded();
    let n = 0;
    let gate = false;
    instrument(store, () => {
      if (!gate || ++n !== atSend) return;
      if (stop === "paused") store.paused.add(PID);
      else store.runs.set("run-1", { ...store.runs.get("run-1"), status: stop });
    });
    let sent = 0;
    const out = await runReview(deps(store, async (r, opts) => { gate = true; return gated(async () => { sent++; return { status: "verdict", usage: U, verdict: PASS }; })(r, opts); }), job());
    assert.equal(sent, 0, stop);
    assert.equal(store.costs.length, 0, stop);
    assert.notEqual(out.status, "succeeded", stop);
  }
});

test("Design note \"A send is allowed by one locked claim\": the claim is seq 2, the outcome seq 3; a stop after the claim is a stop after the call started", async () => {
  // A cancel committed after the claim (while the request is in flight) does not unsend it: the call is billed, and the
  // row keeps the cancel (the run is not revived and no verdict ends it succeeded).
  const store = seeded();
  const out = await runReview(deps(store, gated(async () => {
    store.runs.set("run-1", { ...store.runs.get("run-1"), status: "cancelled" });
    return { status: "verdict", usage: U, verdict: PASS };
  })), job());
  const evs = store.events.filter((e) => e.runId === "run-1");
  assert.equal(evs[1].seq, 2);
  assert.equal(evs[1].payload.status, SENDING);
  assert.equal(evs[2].seq, 3);
  assert.ok(store.costs.length === 1, "the call after the claim is billed");
  assert.equal(store.runs.get("run-1").status, "cancelled");
  assert.notEqual(out.status, "succeeded");
});

test("Design note \"A send is allowed by one locked claim\": a claim whose reply was lost is recognised and the call goes ahead once", async () => {
  const store = seeded();
  const orig = store.claimSend.bind(store);
  let calls = 0;
  store.claimSend = async (...a) => { calls++; await orig(...a); throw new Error("reply lost"); };
  let sent = 0;
  const out = await runReview(deps(store, gated(async () => { sent++; return { status: "verdict", usage: U, verdict: PASS }; })), job());
  assert.equal(calls, 1);
  assert.equal(sent, 1);
  assert.equal(out.status, "succeeded");
  assert.equal(store.events.filter((e) => e.runId === "run-1" && e.payload.status === SENDING).length, 1);
});

test("Design note \"A send is allowed by one locked claim\": another delivery's event at seq 2 refuses the claim and nothing is sent", async () => {
  const store = seeded();
  let sent = 0;
  const out = await runReview(deps(store, async (r, opts) => {
    store.events.push({ runId: "run-1", seq: 2, ts: Date.now(), type: "error", payload: { reason: "review-interrupted", by: "other" } });
    return gated(async () => { sent++; return { status: "verdict", usage: U, verdict: PASS }; })(r, opts);
  }), job());
  assert.equal(sent, 0);
  assert.equal(store.costs.length, 0);
  assert.notEqual(out.status, "succeeded");
});

test("Pre-review of a2 (low 2): a client that gives up while the claim is pending logs its outcome after the claim, at seq 3", async () => {
  const store = seeded();
  const orig = store.claimSend.bind(store);
  store.claimSend = async (...a) => { await new Promise((r) => setTimeout(r, 50)); return orig(...a); };
  const out = await runReview(deps(store, async (_r, opts) => { void opts.beforeSend(); return { status: "error", reason: "not_sent" }; }), job());
  const evs = store.events.filter((e) => e.runId === "run-1");
  assert.equal(evs[1].payload.status, SENDING);
  assert.equal(evs[2].seq, 3);
  assert.equal(evs[2].payload.reason, "review-not_sent");
  assert.equal(store.costs.length, 0);
  assert.notEqual(out.reason, "review-interrupted");
});

test("Pre-review 2 of a2 (low 2): a paid answer that cannot be logged after its claim still has its verdict stored for the head", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (e) => { if (e.seq === 3) throw new Error("db down"); return append(e); };
  const rows = [];
  const out = await runReview(deps(store, gated(async () => ({ status: "verdict", usage: U, verdict: PASS })), async (r) => { rows.push(r); }), job());
  assert.equal(store.events.filter((e) => e.runId === "run-1").at(-1).payload.status, SENDING);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].verdict, PASS);
  assert.equal(out.status, "incomplete");
  assert.deepEqual(out.usage, U);
});

test("Pre-review 2 of a2 (low 3): a claim that committed, with its reply and its read-back lost, sends nothing and is never left as a call that may have been sent", async () => {
  const store = seeded();
  const claim = store.claimSend.bind(store);
  const last = store.lastEvent.bind(store);
  let failReads = 0;
  store.lastEvent = async (id) => { if (failReads > 0) { failReads--; throw new Error("db down"); } return last(id); };
  store.claimSend = async (...a) => { await claim(...a); failReads = 1; throw new Error("reply lost"); };
  let sent = 0;
  const out = await runReview(deps(store, gated(async () => { sent++; return { status: "verdict", usage: U, verdict: PASS }; })), job());
  const evs = store.events.filter((e) => e.runId === "run-1");
  assert.equal(sent, 0);
  assert.equal(evs[1].payload.status, SENDING);
  assert.equal(evs[2].seq, 3);
  assert.equal(evs[2].payload.reason, "review-not_sent");
  assert.equal(store.costs.length, 0);
  // The run is settled from seq 3 on and ended, not left open.
  assert.equal(out.status, "failed");
  assert.equal(out.reason, "review-not_sent");
  assert.equal(store.runs.get("run-1").status, "failed");
});
