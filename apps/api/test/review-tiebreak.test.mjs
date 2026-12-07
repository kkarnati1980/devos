// M3.4-c2-b-2b-3b (docs/modules/M3.4.md, design note "The tie-break asks once and is checked like a verdict"): the Opus
// tie-break port. One tie-break is one run, called at most once, its rulings written as one `ruling` log entry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore } from "@devos/run-engine";
import { runTieBreak, RULED } from "../dist/review-tiebreak.js";
import { CALL_STARTED, STORED } from "../dist/review-run.js";

const HEAD = "c".repeat(40);
const BASE = "a".repeat(40);
const D = (finding) => ({ finding, severity: "medium", file: "a.ts", line: 1, evidence: "x", consequence: "y", reason: "the contract allows it" });
const REQUEST = { projectSlug: "acme", base: BASE, head: HEAD, contract: "docs/modules/M1.md", kind: "tie-break", round: 1, disputes: [D("F1"), D("F2")] };
const DREQ = { projectId: "p1", prNumber: 7, head: HEAD, kind: "tie-break", round: 2, tieBreak: { round: 1, findings: ["F1", "F2"] } };
const U = { model: "claude-opus", inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
const PRICES = { "claude-opus": { input: 5, cachedInput: 0.5, output: 25 } };
const RULINGS = [{ finding: "F1", outcome: "upheld", reason: "r1" }, { finding: "F2", outcome: "dismissed", reason: "r2" }];
const ENTRY = { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F2", outcome: "dismissed" }] };

const seeded = () => {
  const store = new MemoryRunStore();
  store.runs.set("run-1", { id: "run-1", taskId: "t", projectId: "p1", role: "reviewer", model: "claude-opus", attempt: 1, status: "queued", maxTurns: 1, maxSeconds: 900, maxCostUsd: 5, turns: 0 });
  return store;
};
const job = (over = {}) => ({ runId: "run-1", projectId: "p1", round: 2, kind: "tie-break", request: REQUEST, ...over });
function deps(store, { answer = { status: "rulings", rulings: RULINGS, usage: U }, record } = {}) {
  const calls = [];
  const written = [];
  return {
    calls, written,
    d: {
      store, prices: PRICES, estimateUsd: 0.5,
      call: async (r) => { calls.push(r); if (answer instanceof Error) throw answer; return answer; },
      recordRuling: record ?? (async (pr, e) => { written.push([pr, e]); return "inserted"; }),
    },
  };
}
const events = (store) => store.events.filter((e) => e.runId === "run-1");

test("rulings are written as one ruling entry, the run succeeds, and the tokens are tagged review and priced", async () => {
  const store = seeded();
  const { d, calls, written } = deps(store);
  const out = await runTieBreak(d, job(), DREQ);
  assert.equal(out.status, "succeeded");
  assert.equal(calls.length, 1);
  assert.deepEqual(written, [[{ projectId: "p1", prNumber: 7 }, ENTRY]]);
  assert.equal(store.runs.get("run-1").status, "succeeded");
  assert.deepEqual(events(store).map((e) => e.payload.status), [CALL_STARTED, RULED, STORED]);
  assert.deepEqual(events(store)[1].payload.rulings, RULINGS);
  assert.equal(store.telemetry[0].tag, "review");
  assert.equal(store.costs[0].provider, "anthropic");
  assert.equal(store.costs[0].usd, 7.5);
});

test("a run delivered again never calls; an unstored ruling is written then, and only that", async () => {
  const store = seeded();
  let fails = 1;
  const first = deps(store, { record: async () => { if (fails-- > 0) throw new Error("db down"); return "inserted"; } });
  const out = await runTieBreak(first.d, job(), DREQ);
  assert.equal(out.status, "failed");
  assert.equal(out.reason, "review-store_failed");
  assert.equal(store.runs.get("run-1").status, "failed");
  const again = deps(store);
  const out2 = await runTieBreak(again.d, job(), DREQ);
  assert.equal(out2.status, "succeeded");
  assert.equal(again.calls.length, 0);
  assert.deepEqual(again.written, [[{ projectId: "p1", prNumber: 7 }, ENTRY]]);
  assert.equal(store.runs.get("run-1").status, "succeeded");
  assert.equal(store.costs.length, 1);
  // a third delivery finds it succeeded: nothing at all
  const third = deps(store);
  assert.deepEqual(await runTieBreak(third.d, job(), DREQ), { status: "already_finished", runStatus: "succeeded" });
  assert.equal(third.calls.length + third.written.length, 0);
});

test("a run that lost its worker mid-call ends review-interrupted, charged once, never called again", async () => {
  const store = seeded();
  await store.appendEvent({ runId: "run-1", seq: 1, ts: 1, type: "status", payload: { status: CALL_STARTED } });
  store.runs.get("run-1").status = "running";
  const { d, calls } = deps(store);
  const out = await runTieBreak(d, job(), DREQ);
  assert.equal(out.reason, "review-interrupted");
  assert.equal(calls.length, 0);
  assert.equal(store.costs.length, 1);
  assert.equal(store.costs[0].usd, 0.5);
});

test("a refused ruling entry is final and is never kept for a later write", async () => {
  const store = seeded();
  const { d } = deps(store, { record: async () => { throw new Error("review-log-conflict"); } });
  const out = await runTieBreak(d, job(), DREQ);
  assert.equal(out.reason, "review-ruling_refused");
  assert.ok(!events(store).some((e) => e.type === "error" && e.payload.unstoredRuling));
  const again = deps(store);
  assert.deepEqual(await runTieBreak(again.d, job(), DREQ), { status: "already_finished", runStatus: "failed" });
  assert.equal(again.calls.length + again.written.length, 0);
});

test("a call error or bad rulings is a final error with the usage kept; nothing is written to the log", async () => {
  for (const [answer, reason, cost] of [
    [{ status: "error", reason: "bad_rulings", usage: U }, "review-bad_rulings", 7.5],
    [{ status: "error", reason: "timeout" }, "review-timeout", 0.5],
    [{ status: "error", reason: "refused" }, "review-refused", null],
    [{ status: "rulings", rulings: [RULINGS[0]], usage: U }, "review-bad_reply", 7.5],
    [new Error("boom"), "review-closed", 0.5],
  ]) {
    const store = seeded();
    const { d, calls, written } = deps(store, { answer });
    const out = await runTieBreak(d, job(), DREQ);
    assert.equal(out.status, "failed", reason);
    assert.equal(out.reason, reason);
    assert.equal(out.retryable, false);
    assert.equal(calls.length, 1);
    assert.equal(written.length, 0);
    assert.equal(store.runs.get("run-1").status, "failed");
    assert.deepEqual(store.costs.map((c) => c.usd), cost === null ? [] : [cost], reason);
  }
});

test("a job that is not this decision is refused before the marker, with no call", async () => {
  for (const [j, r] of [
    [job({ request: { ...REQUEST, head: "d".repeat(40) } }), DREQ],
    [job({ request: { ...REQUEST, round: 0 } }), DREQ],
    [job({ request: { ...REQUEST, disputes: [D("F2"), D("F1")] } }), DREQ],
    [job({ request: { ...REQUEST, disputes: [D("F1")] } }), DREQ],
    [job({ request: { ...REQUEST, kind: "review" } }), DREQ],
    [job(), { ...DREQ, tieBreak: undefined }],
    [job(), { ...DREQ, projectId: "p2" }],
    [job({ projectId: "p2" }), DREQ],
  ]) {
    const store = seeded();
    const { d, calls } = deps(store);
    const out = await runTieBreak(d, j, r);
    assert.equal(out.status, "failed");
    assert.equal(out.errorType, "missing_input");
    assert.equal(calls.length, 0);
    assert.ok(!events(store).some((e) => e.payload?.status === CALL_STARTED));
  }
});

test("a paused project or an ended run is left as it is", async () => {
  const store = seeded();
  store.paused.add("p1");
  const { d, calls } = deps(store);
  assert.deepEqual(await runTieBreak(d, job(), DREQ), { status: "paused" });
  const s2 = seeded();
  s2.runs.get("run-1").status = "cancelled";
  const d2 = deps(s2);
  assert.deepEqual(await runTieBreak(d2.d, job(), DREQ), { status: "already_finished", runStatus: "cancelled" });
  assert.equal(calls.length, 0);
  assert.equal(d2.calls.length, 0);
});

test("a refusal on the repeat path is final too: no later delivery writes the entry (pre-review r1 M1)", async () => {
  const store = seeded();
  let n = 0;
  const first = deps(store, { record: async () => { n += 1; throw new Error(n === 1 ? "db down" : "review-log-conflict"); } });
  assert.equal((await runTieBreak(first.d, job(), DREQ)).reason, "review-store_failed");
  assert.equal((await runTieBreak(first.d, job(), DREQ)).reason, "review-ruling_refused");
  const third = deps(store);
  assert.deepEqual(await runTieBreak(third.d, job(), DREQ), { status: "already_finished", runStatus: "failed" });
  assert.equal(third.calls.length + third.written.length, 0);
  assert.equal(n, 2);
});

test("a worker lost after the rulings came back: the next delivery writes them, never review-interrupted (r1 L2)", async () => {
  const store = seeded();
  const lost = deps(store);
  // Simulate the crash: the ruled event is written, then the process dies before the entry and the error event.
  const real = store.appendEvent.bind(store);
  let dead = false;
  store.appendEvent = async (e) => { if (dead) throw new Error("dead"); await real(e); };
  store.recordError = async () => { throw new Error("dead"); };
  const finish = store.finishRun.bind(store);
  store.finishRun = async () => { throw new Error("dead"); };
  lost.d.recordRuling = async () => { dead = true; throw new Error("worker died"); };
  await runTieBreak(lost.d, job(), DREQ);
  store.appendEvent = real; delete store.recordError; store.finishRun = finish;
  assert.equal(events(store).at(-1).payload.status, RULED);
  const again = deps(store);
  const out = await runTieBreak(again.d, job(), DREQ);
  assert.equal(out.status, "succeeded");
  assert.equal(again.calls.length, 0);
  assert.deepEqual(again.written, [[{ projectId: "p1", prNumber: 7 }, ENTRY]]);
  assert.equal(store.costs.length, 1);
});

test("store failures after the call keep the result final and are counted (r1 L5)", async () => {
  const store = seeded();
  store.markRunning = async () => { throw new Error("x"); };
  store.addCost = async () => { throw new Error("x"); };
  const finish = store.finishRun.bind(store);
  store.finishRun = async () => { throw new Error("x"); };
  const { d, calls } = deps(store);
  const out = await runTieBreak(d, job(), DREQ);
  assert.equal(out.status, "succeeded");
  assert.equal(out.storeErrors, 3);
  assert.equal(calls.length, 1);
  // STORED was written but the row never finished: the next delivery finishes it with no call and no write.
  store.finishRun = finish;
  const again = deps(store);
  assert.deepEqual(await runTieBreak(again.d, job(), DREQ), { status: "already_finished", runStatus: "succeeded" });
  assert.equal(store.runs.get("run-1").status, "succeeded");
  assert.equal(again.calls.length + again.written.length, 0);
});

test("bad usage is bad_reply charged the estimate; a call that refused its own input is bad_call, unspent (r1 L3, L4)", async () => {
  const s1 = seeded();
  const out1 = await runTieBreak(deps(s1, { answer: { status: "rulings", rulings: RULINGS, usage: { ...U, inputTokens: "x" } } }).d, job(), DREQ);
  assert.equal(out1.reason, "review-bad_reply");
  assert.deepEqual(s1.costs.map((c) => c.usd), [0.5]);
  assert.equal(s1.telemetry.length, 0);
  const s2 = seeded();
  const { ReviewError } = await import("@devos/review");
  const out2 = await runTieBreak(deps(s2, { answer: new ReviewError("bad_input", "bad opts") }).d, job(), DREQ);
  assert.equal(out2.reason, "review-bad_call");
  assert.equal(s2.costs.length, 0);
});
