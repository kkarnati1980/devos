// M1.5 AT16: a run is stopped from outside by ending its row (Archive, M3.1 AT15), and the process that executes it obeys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore, PrismaRunStore, RunEngine } from "../dist/index.js";

const row = (o = {}) => ({ id: "r1", taskId: "t", projectId: "p1", role: "builder", model: "m", attempt: 1, status: "queued", maxTurns: 9, maxSeconds: 60, maxCostUsd: 1, turns: 0, ...o });
const storeWith = (...rows) => { const s = new MemoryRunStore(); for (const r of rows) s.runs.set(r.id, r); return s; };
const ZERO = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

function runtime({ failCancels = 0 } = {}) {
  let end;
  const ended = new Promise((r) => (end = r));
  const a = {
    name: "claude-agent-sdk", started: 0, cancels: 0, finish: () => end("succeeded"),
    async start() { a.started += 1; },
    async *events() { await ended; },
    async cancel() { a.cancels += 1; if (a.cancels <= failCancels) throw new Error("launcher-down"); end("cancelled"); },
    async result() { if (!a.started) return new Promise(() => {}); return { status: await ended, costUsd: 0, costEstimated: false, usage: ZERO }; },
  };
  return a;
}
function policy(hook) {
  const p = { decided: 0, released: [], async decide() { p.decided += 1; if (hook) await hook(); return { outcome: "allow", enforcedOutcome: "allow", reservationId: "res-1" }; }, async reconcile() {}, async release(id) { p.released.push(id); } };
  return p;
}
const run = (store, adapter, p = policy(), o = {}) => new RunEngine({ store, policy: p, adapterFor: () => adapter, stopPollMs: 5, ...o }).execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
const until = async (ok) => { for (let i = 0; i < 400; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 5)); } assert.fail("never happened"); };
const ends = (s) => s.events.filter((e) => e.type === "done" || e.type === "error").map((e) => [e.type, e.payload.status]);

test("AT16 cancelProjectRuns ends only the project's open runs and reports how many", async () => {
  const statuses = ["queued", "running", "succeeded", "failed", "limit_hit", "cancelled"];
  const s = storeWith(...statuses.map((status) => row({ id: status, status })), row({ id: "other", projectId: "p2", status: "running" }));
  assert.equal(await s.cancelProjectRuns("p1", "project-archived"), 2);
  assert.deepEqual(statuses.map((id) => s.runs.get(id).status), ["cancelled", "cancelled", "succeeded", "failed", "limit_hit", "cancelled"]);
  assert.equal(s.runs.get("other").status, "running");
  assert.equal(s.finished.get("running").error, "cancelled:project-archived");
  assert.equal(await s.cancelProjectRuns("p1", "project-archived"), 0, "safe to repeat");
  const never = new PrismaRunStore({ $transaction: async () => assert.fail("no transaction may start") });
  for (const bad of [undefined, null, "", 7]) {
    await assert.rejects(s.cancelProjectRuns(bad, "x"), /project-id-required/);
    await assert.rejects(never.cancelProjectRuns(bad, "x"), /project-id-required/);
  }
});

test("AT16 a running run stops its runtime when its row is cancelled, or its project is archived", async () => {
  for (const stop of [(s) => s.cancelProjectRuns("p1", "project-archived"), (s) => s.stages.set("p1", "archived"), (s) => s.stages.set("p1", "purged")]) {
    const s = storeWith(row()); const a = runtime(); const p = policy();
    const out = run(s, a, p);
    await until(() => a.started === 1);
    await stop(s);
    assert.equal((await out).status, "cancelled");
    assert.equal((await out).countsAsAttempt, false);
    assert.equal(a.cancels, 1);
    assert.equal(s.runs.get("r1").status, "cancelled");
    assert.deepEqual(ends(s), [["error", "cancelled"]]);
    assert.deepEqual(p.released, ["res-1"], "the reservation is settled");
  }
});

test("AT16 a failed read or a failed cancel is tried again", async () => {
  const s = storeWith(row()); const a = runtime({ failCancels: 2 });
  const real = s.isRunStopped.bind(s);
  let reads = 0;
  s.isRunStopped = async (id) => { reads += 1; if (reads === 2 || reads === 3) throw new Error("store-down"); return real(id); };
  const out = run(s, a);
  await until(() => a.started === 1);
  await s.cancelProjectRuns("p1", "x");
  assert.equal((await out).status, "cancelled");
  assert.equal(a.cancels, 3);
});

test("AT16 a run stopped before it starts never starts: no reservation, no runtime", async () => {
  for (const stop of [(s) => s.cancelProjectRuns("p1", "x"), (s) => s.stages.set("p1", "archived")]) {
    const s = storeWith(row()); const a = runtime(); const p = policy();
    await stop(s);
    const out = await run(s, a, p);
    assert.deepEqual([out.status, out.retryable, out.countsAsAttempt], ["cancelled", false, false]);
    assert.deepEqual([a.started, a.cancels, p.decided], [0, 0, 0]);
    assert.equal(s.runs.get("r1").status, "cancelled");
    assert.deepEqual(ends(s), [["error", "cancelled"]]);
    assert.equal((await run(s, a, p)).status, "cancelled", "a second delivery returns the same ending");
    assert.deepEqual(ends(s), [["error", "cancelled"]]);
  }
});

test("AT16 a stop between the check and the start wins: the row stays cancelled, the reservation is released", async () => {
  const s = storeWith(row()); const a = runtime();
  const p = policy(() => s.cancelProjectRuns("p1", "project-archived"));
  const t0 = Date.now();
  assert.equal((await run(s, a, p)).status, "cancelled");
  assert.ok(Date.now() - t0 < 5_000, "no wait for the result of a runtime that never started");
  assert.equal(a.started, 0);
  assert.deepEqual(p.released, ["res-1"]);
  assert.equal(s.runs.get("r1").status, "cancelled");
  assert.equal(s.finished.get("r1").error, "cancelled:project-archived", "the stop's own reason is kept");
});

test("AT16 a run whose worker was killed is ended, and the runtime it left is cancelled", async () => {
  const s = storeWith(row({ status: "running" })); const a = runtime({ failCancels: 1 });
  await s.saveCheckpoint("r1", 0, { turn: 1, lastSeq: 0, costUsd: 0, tokens: 0, state: {} });
  await s.cancelProjectRuns("p1", "x");
  assert.equal((await run(s, a)).status, "cancelled", "also when that cancel fails");
  assert.deepEqual([a.started, a.cancels], [0, 1]);
});

test("AT16 a retry of a failed run does not start once its project is archived", async () => {
  const s = storeWith(row()); let a = runtime();
  a.result = async () => ({ status: "failed", costUsd: 0, costEstimated: false, usage: ZERO, error: { type: "rate_limited", message: "x", retryable: true } });
  a.finish();
  assert.equal((await run(s, a)).status, "failed");
  assert.equal(await s.cancelProjectRuns("p1", "x"), 0, "a failed run is not open");
  s.stages.set("p1", "archived");
  a = runtime();
  assert.equal((await run(s, a)).status, "cancelled");
  assert.equal(a.started, 0);
});

test("AT16 a run that finishes just after a stop reports the stop; its finish never hides it", async () => {
  const s = storeWith(row()); const a = runtime();
  const out = run(s, a, policy(), { stopPollMs: 60_000 });
  await until(() => a.started === 1);
  await s.cancelProjectRuns("p1", "project-archived");
  a.finish();
  assert.equal((await out).status, "cancelled");
  await s.finishRun("r1", "succeeded", 4);
  assert.equal(s.runs.get("r1").status, "cancelled");
  assert.deepEqual(s.finished.get("r1"), { status: "cancelled", turns: 4, error: "cancelled:project-archived" });
});

test("AT16 a run on its limit keeps that ending", async () => {
  const s = storeWith(row({ maxSeconds: 0.05 })); const a = runtime();
  const real = a.cancel;
  a.cancel = async () => { await s.cancelProjectRuns("p1", "x"); await new Promise((r) => setTimeout(r, 40)); return real(); };
  const out = await run(s, a);
  assert.deepEqual([out.status, a.cancels], ["limit_hit", 1]);
});
