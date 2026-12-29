// M3.1-c3-a-1 (DEVOS-302): the row is the stop before the start. Cases taken from the c3-a suite; the running-run cases are in c3-a-2.
// M1.5 AT16: a run is stopped from outside by ending its row (Archive, M3.1 AT15), and the process that executes it obeys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore, PrismaRunStore, RunEngine, RunFailure } from "../dist/index.js";
import { ProbeGateAdapter } from "../dist/probe-adapter.js";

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
    // PR537-r3: an updateMany drops an undefined id, so a start or a finish without one is refused before any write.
    await assert.rejects(never.markRunning(bad), /run-id-required/);
    await assert.rejects(never.finishRun(bad, "succeeded", 0), /run-id-required/);
  }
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

test("AT16 a stop that commits while the started event is written, before the next tick of the watch, starts no runtime", async () => {
  for (const stop of [(s) => s.cancelProjectRuns("p1", "project-archived"), (s) => s.stages.set("p1", "archived")]) {
    const s = storeWith(row()); const a = runtime(); const p = policy();
    const append = s.appendEvent.bind(s);
    s.appendEvent = async (e) => { await append(e); if (e.payload.state === "started") await stop(s); };
    assert.equal((await run(s, a, p, { stopPollMs: 60_000 })).status, "cancelled");
    assert.equal(a.started, 0);
    assert.deepEqual(p.released, ["res-1"]);
    assert.equal(s.runs.get("r1").status, "cancelled");
    assert.deepEqual(ends(s), [["error", "cancelled"]]);
  }
  // When that last read fails, nothing starts either, and the error reaches the queue.
  const s = storeWith(row()); const a = runtime(); let began = false;
  const append = s.appendEvent.bind(s);
  s.appendEvent = async (e) => { await append(e); if (e.payload.state === "started") began = true; };
  const real = s.isRunStopped.bind(s);
  s.isRunStopped = async (id) => { if (began) throw new Error("store-down"); return real(id); };
  await assert.rejects(run(s, a, policy(), { stopPollMs: 60_000 }), /store-down/);
  assert.equal(a.started, 0);
  assert.equal(a.cancels, 0, "no cancel for a runtime never started: the launcher would refuse the queue's retry (PR537-r1)");
  // The same through ProbeGateAdapter, which forwards a cancel to the provider's adapter.
  const s2 = storeWith(row()); const a2 = runtime(); let began2 = false;
  const append2 = s2.appendEvent.bind(s2);
  s2.appendEvent = async (e) => { await append2(e); if (e.payload.state === "started") began2 = true; };
  const real2 = s2.isRunStopped.bind(s2);
  s2.isRunStopped = async (id) => { if (began2) throw new Error("store-down"); return real2(id); };
  await assert.rejects(run(s2, new ProbeGateAdapter("anthropic", () => a2), policy(), { stopPollMs: 60_000 }), /store-down/);
  assert.deepEqual([a2.started, a2.cancels], [0, 0]);
});

test("AT16 a run whose worker was killed is ended, and the runtime it left is cancelled", async () => {
  const s = storeWith(row({ status: "running" })); const a = runtime({ failCancels: 1 });
  await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
  await s.saveCheckpoint("r1", 0, { turn: 1, lastSeq: 0, costUsd: 0, tokens: 0, state: {} });
  await s.cancelProjectRuns("p1", "x");
  assert.equal((await run(s, a)).status, "cancelled", "also when that cancel fails");
  assert.deepEqual([a.started, a.cancels], [0, 1]);
});

test("AT16 a killed worker's run stopped by any check before the start also cancels the runtime it left (Codex PR544-r1)", async () => {
  const denyAfter = (hook) => ({ decided: 0, released: [], async decide() { await hook(); return { outcome: "deny", enforcedOutcome: "deny", reason: "x", reservationId: null }; }, async reconcile() {}, async release() {} });
  const cases = {
    "during an allowed decision": (s) => ({ p: policy(() => s.cancelProjectRuns("p1", "project-archived")) }),
    "during a denied decision": (s) => ({ p: denyAfter(() => s.cancelProjectRuns("p1", "project-archived")) }),
    "while the resumed event is written": (s) => {
      const append = s.appendEvent.bind(s);
      s.appendEvent = async (e) => { await append(e); if (e.payload.state === "resumed" || e.payload.state === "started") s.stages.set("p1", "archived"); };
      return { p: policy(), o: { stopPollMs: 60_000 } };
    },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const s = storeWith(row({ status: "running" })); const a = runtime();
    await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } }); // killed before any checkpoint
    const { p, o } = setup(s);
    assert.equal((await run(s, a, p, o)).status, "cancelled", name);
    assert.deepEqual([a.started, a.cancels], [0, 1], `${name}: one cancel for the runtime the dead worker left`);
  }
  // A first delivery has no runtime to leave behind: no cancel.
  const s = storeWith(row()); const a = runtime();
  assert.equal((await run(s, a, policy(() => s.cancelProjectRuns("p1", "x")))).status, "cancelled");
  assert.deepEqual([a.started, a.cancels], [0, 0]);
});

test("AT16 a caller's cancel before the start of a killed worker's run is the one cancel it gets (Codex PR544-r2)", async () => {
  for (const at of ["markRunning", "the started event"]) {
    const s = storeWith(row({ status: "running" })); const a = runtime();
    await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } }); // killed before any checkpoint
    const engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000 });
    const stop = async () => { await s.cancelProjectRuns("p1", "project-archived"); assert.equal(await engine.cancel("r1"), true); };
    if (at === "markRunning") { const mark = s.markRunning.bind(s); s.markRunning = async (id) => { const ok = await mark(id); await stop(); return ok; }; }
    else { const append = s.appendEvent.bind(s); s.appendEvent = async (e) => { await append(e); if (e.payload.state === "resumed" || e.payload.state === "started") await stop(); }; }
    const out = await engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
    assert.equal(out.status, "cancelled", at);
    assert.deepEqual([a.started, a.cancels], [0, 1], `${at}: one cancel in all, not one from cancel() and one more from the engine`);
    assert.equal(await engine.cancel("r1"), false, "the run is no longer active");
  }
});

test("AT16 max_seconds that runs out during the last stop read starts no runtime (Codex PR544-r2)", async () => {
  let clock = 1_000_000;
  const s = storeWith(row({ maxSeconds: 5 })); const a = runtime(); const p = policy();
  const append = s.appendEvent.bind(s);
  let began = false;
  s.appendEvent = async (e) => { await append(e); if (e.payload.state === "started") began = true; };
  const real = s.isRunStopped.bind(s);
  s.isRunStopped = async (id) => { const r = await real(id); if (began) clock += 6_000; return r; }; // the read returns after the deadline
  const out = await new RunEngine({ store: s, policy: p, adapterFor: () => a, stopPollMs: 60_000, now: () => clock }).execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
  assert.deepEqual([out.status, out.errorType], ["limit_hit", "timeout"]);
  assert.deepEqual([a.started, a.cancels], [0, 0], "no runtime starts after its wall-clock budget, and none to cancel");
  assert.deepEqual(p.released, ["res-1"], "the reservation is freed");
});

test("AT16 the start is a conditional write on the row: a stop that commits while it is made starts nothing (Codex PR544-r3)", async () => {
  // The stop's UPDATE is ordered before the start's write by the row lock: modelled by Archive committing just before the
  // engine's last markRunning. The project's stage is read after that write, so an archive that came first is seen too.
  for (const stop of [(s) => s.cancelProjectRuns("p1", "project-archived"), (s) => s.stages.set("p1", "archived")]) {
    const s = storeWith(row()); const a = runtime(); const p = policy();
    let began = false;
    const append = s.appendEvent.bind(s);
    s.appendEvent = async (e) => { await append(e); if (e.payload.state === "started") began = true; };
    const mark = s.markRunning.bind(s);
    s.markRunning = async (id) => { if (began) await stop(s); return mark(id); };
    const out = await run(s, a, p, { stopPollMs: 60_000 });
    assert.equal(out.status, "cancelled");
    assert.equal(a.started, 0);
    assert.deepEqual(p.released, ["res-1"]);
    assert.equal(s.runs.get("r1").status, "cancelled");
  }
});

test("AT16 a caller's cancel before the start is bounded: a cancel that never answers rejects in resultTimeoutMs, and the run still ends (Codex PR544-r3)", async () => {
  const s = storeWith(row({ status: "running" })); const a = runtime();
  a.cancel = () => { a.cancels += 1; return new Promise(() => {}); };
  await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } }); // killed before any checkpoint
  const engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 50 });
  let asked;
  const mark = s.markRunning.bind(s);
  s.markRunning = async (id) => { const ok = await mark(id); await s.cancelProjectRuns("p1", "x"); asked ??= engine.cancel("r1"); return ok; };
  const t0 = Date.now();
  const out = await engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
  await assert.rejects(asked, /cancel/);
  assert.ok(Date.now() - t0 < 2_000, "bounded");
  assert.equal(out.status, "cancelled");
  assert.deepEqual([a.started, a.cancels], [0, 1]);
});

test("AT16 a killed worker's run that ends on a limit before the start also cancels the runtime it left, once (Codex PR545-r1)", async () => {
  // max_seconds runs out during the checks before the start.
  let clock = 1_000_000;
  const s = storeWith(row({ status: "running", maxSeconds: 5 })); const a = runtime();
  await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } }); // killed before any checkpoint
  const append = s.appendEvent.bind(s);
  s.appendEvent = async (e) => { await append(e); if (e.payload.state === "resumed" || e.payload.state === "started") clock += 6_000; };
  const out = await new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, now: () => clock }).execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
  assert.deepEqual([out.status, out.errorType], ["limit_hit", "timeout"]);
  assert.deepEqual([a.started, a.cancels], [0, 1]);
  // A resumed run that already used its turns.
  const s2 = storeWith(row({ status: "running", maxTurns: 1 })); const a2 = runtime();
  await s2.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
  await s2.saveCheckpoint("r1", 0, { turn: 1, lastSeq: 1, costUsd: 0, tokens: 0, state: {} });
  assert.equal((await run(s2, a2)).status, "limit_hit");
  assert.deepEqual([a2.started, a2.cancels], [0, 1]);
  // A budget stop: its max_cost_usd was spent before the worker died (PR545-r2).
  const s4 = storeWith(row({ status: "running", maxCostUsd: 1 })); const a4 = runtime();
  await s4.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
  await s4.saveCheckpoint("r1", 0, { turn: 1, lastSeq: 1, costUsd: 1, tokens: 0, state: {} });
  assert.equal((await run(s4, a4)).status, "limit_hit");
  assert.deepEqual([a4.started, a4.cancels], [0, 1]);
  // A policy deny ends `failed`, which may be re-queued: no cancel, so the launcher never refuses that later start.
  const s5 = storeWith(row({ status: "running" })); const a5 = runtime();
  await s5.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
  const deny = { async decide() { return { outcome: "deny", enforcedOutcome: "deny", reason: "rule", reservationId: null }; }, async reconcile() {}, async release() {} };
  assert.equal((await run(s5, a5, deny)).status, "failed");
  assert.deepEqual([a5.started, a5.cancels], [0, 0]);
  // A first delivery that runs out of time before the start sends none.
  let c3 = 1_000_000;
  const s3 = storeWith(row({ maxSeconds: 5 })); const a3 = runtime();
  const ap3 = s3.appendEvent.bind(s3);
  s3.appendEvent = async (e) => { await ap3(e); if (e.payload.state === "started") c3 += 6_000; };
  assert.equal((await new RunEngine({ store: s3, policy: policy(), adapterFor: () => a3, stopPollMs: 60_000, now: () => c3 }).execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." })).status, "limit_hit");
  assert.deepEqual([a3.started, a3.cancels], [0, 0]);
});

test("AT16 as the worker wires it (ProbeGateAdapter): a stop before the runtime's start, and a runtime left by a killed worker", async () => {
  // The stop is seen while the started event is still being written.
  for (const stop of [(s) => s.cancelProjectRuns("p1", "x"), (s) => s.stages.set("p1", "archived")]) {
    const s = storeWith(row({ maxSeconds: 3 })); const a = runtime();
    const real = s.appendEvent.bind(s);
    s.appendEvent = async (e) => { if (e.payload?.state === "started") { await stop(s); await new Promise((r) => setTimeout(r, 60)); } return real(e); };
    assert.equal((await run(s, new ProbeGateAdapter("anthropic", () => a))).status, "cancelled");
    assert.equal(a.started, 0, "the runtime never starts");
  }
  const s = storeWith(row({ status: "running" })); const a = runtime();
  await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } }); // killed before any checkpoint
  await s.cancelProjectRuns("p1", "x");
  assert.equal((await run(s, new ProbeGateAdapter("anthropic", () => a))).status, "cancelled");
  assert.deepEqual([a.started, a.cancels], [0, 1], "the provider's adapter gets the cancel");
});

test("AT16 a stop during a denied decision is a stop: no card, no pause", async () => {
  const s = storeWith(row()); const a = runtime();
  const p = { async decide() { await s.cancelProjectRuns("p1", "x"); return { outcome: "deny", enforcedOutcome: "deny", reason: "budget", stop: "budget_exceeded", reservationId: null }; }, async reconcile() {}, async release() {} };
  assert.equal((await run(s, a, p)).status, "cancelled");
  assert.deepEqual([s.cards.length, s.paused.size, a.started], [0, 0, 0]);
});

test("AT16 an ending before the start is a write: a stop that commits while it is made makes it the stop's (Codex PR545-r2)", async () => {
  const deny = (stop) => ({ async decide() { return { outcome: "deny", enforcedOutcome: "deny", reason: "rule", stop, reservationId: null }; }, async reconcile() {}, async release() {} });
  const onStopped = (s) => { const append = s.appendEvent.bind(s); s.appendEvent = async (e) => { await append(e); if (e.payload.state === "stopped") await s.cancelProjectRuns("p1", "project-archived"); }; };
  for (const [name, stop] of [["a policy deny", undefined], ["a budget deny", "budget_exceeded"]]) {
    // A killed worker's run: the stop commits while the deny's stopped event is written.
    const s = storeWith(row({ status: "running" })); const a = runtime();
    await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
    onStopped(s);
    const out = await run(s, a, deny(stop));
    assert.deepEqual([out.status, out.errorType], ["cancelled", "cancelled"], name);
    assert.equal(s.runs.get("r1").status, "cancelled", `${name}: the outcome matches the row`);
    assert.deepEqual([s.cards.length, s.paused.size, a.started, a.cancels], [0, 0, 0, 1], `${name}: no card, no pause, one cancel for the runtime left`);
    assert.deepEqual(ends(s), [["error", "cancelled"]]);
  }
  // A max-turns ending of a resumed run: a stop that commits before its write makes it the stop's.
  const s2 = storeWith(row({ status: "running", maxTurns: 1 })); const a2 = runtime();
  await s2.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
  await s2.saveCheckpoint("r1", 0, { turn: 1, lastSeq: 1, costUsd: 0, tokens: 0, state: {} });
  const save = s2.saveCheckpoint.bind(s2);
  s2.saveCheckpoint = async (id, seq, d) => { await save(id, seq, d); if (d.state.ending?.claim) await s2.cancelProjectRuns("p1", "x"); };
  assert.equal((await run(s2, a2)).status, "cancelled");
  assert.deepEqual([a2.started, a2.cancels], [0, 1]);
  // DEVOS-302 v4: a stop that commits during the bounded adapter cancel (a runtime a killed worker left) is read again before the error, card and pause.
  for (const [name, stop] of [["budget", "budget_exceeded"]]) { // a policy deny sends no cancel in the claim step, so none to stop during (the redelivery case below covers it)
    const s3 = storeWith(row({ status: "running" })); const a3 = runtime();
    await s3.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
    const ca = a3.cancel.bind(a3); let hit = false;
    a3.cancel = async (...args) => { const r = await ca(...args); if (!hit) { hit = true; await s3.cancelProjectRuns("p1", "x"); } return r; };
    const out3 = await run(s3, a3, deny(stop));
    assert.deepEqual([out3.status, s3.runs.get("r1").status, s3.cards.length, s3.paused.size], ["cancelled", "cancelled", 0, 0], `${name}: stop during the adapter cancel`);
  }
  // The same stop before a redelivered execute: the ending was checkpointed with its claim spent, the stop came after.
  for (const stop6 of ["budget_exceeded", undefined]) {
    const s6 = storeWith(row({ status: "running" })); const a6 = runtime();
    await s6.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
    const sv = s6.saveCheckpoint.bind(s6); let crashed = false;
    s6.saveCheckpoint = async (id, q, d) => { await sv(id, q, d); if (!crashed && d.state.ending && d.state.ending.claim === null && d.state.ending.pre) { crashed = true; await s6.cancelProjectRuns("p1", "x"); throw new Error("worker-killed"); } };
    await assert.rejects(run(s6, a6, deny(stop6)), /worker-killed/);
    const out6 = await run(s6, a6, deny(stop6));
    assert.deepEqual([out6.status, s6.runs.get("r1").status, s6.cards.length, s6.paused.size, a6.cancels], ["cancelled", "cancelled", 0, 0, 1], `redelivery after a stop (${stop6 ?? "policy"} deny): one cancel for the runtime left`);
  }
  // A cancelled ending ends the row early; a crash right after that write resumes to one terminal event and no card.
  {
    const s7 = storeWith(row({ status: "running" })); const a7 = runtime();
    await s7.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
    await s7.cancelProjectRuns("p1", "x");
    const fin7 = s7.finishOpenRun.bind(s7); let c7 = true;
    s7.finishOpenRun = async (...args) => { const r = await fin7(...args); if (c7) { c7 = false; throw new Error("worker-killed"); } return r; };
    await assert.rejects(run(s7, a7, deny()), /worker-killed/);
    const out7 = await run(s7, a7, deny());
    assert.deepEqual([out7.status, s7.cards.length, ends(s7)], ["cancelled", 0, [["error", "cancelled"]]]);
  }
  // A retry: the row is still `failed` from the earlier attempt, so Archive's stop is its stage (pre-review of PR545-r3).
  for (const stop of [undefined, "budget_exceeded"]) {
    const s5 = storeWith(row({ status: "failed" })); const a5 = runtime();
    await s5.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
    await s5.saveCheckpoint("r1", 0, { turn: 1, lastSeq: 1, costUsd: 0, tokens: 0, state: { ending: { step: "done", status: "failed", errorType: "rate_limited", message: "x", retryable: true, countsAsAttempt: true, reservationId: null, usd: 0, tokens: 0, usage: ZERO, costEstimated: false, provider: "anthropic", totalUsd: 0, seqBefore: 0 } } });
    const ap5 = s5.appendEvent.bind(s5);
    s5.appendEvent = async (e) => { await ap5(e); if (e.payload.state === "stopped") { await s5.cancelProjectRuns("p1", "x"); s5.stages.set("p1", "archived"); } };
    const out5 = await run(s5, a5, deny(stop));
    assert.deepEqual([out5.status, s5.cards.length, s5.paused.size, a5.started, a5.cancels], ["cancelled", 0, 0, 0, 1], `retry, ${stop ?? "policy"} deny`);
  }
  // DEVOS-302 v4: a failed ending does not end the row early. A crash in its record step leaves the row open (the stale sweep lists it); the next execute finishes the same ending.
  const s4 = storeWith(row()); const a4 = runtime();
  const re4 = s4.recordError.bind(s4); let crash = true;
  s4.recordError = async (...args) => { const r = await re4(...args); if (crash) { crash = false; throw new Error("worker-killed"); } return r; };
  await assert.rejects(run(s4, a4, deny()), /worker-killed/);
  assert.ok(["queued", "running"].includes(s4.runs.get("r1").status), "the row is still open");
  const out4 = await run(s4, a4, deny());
  assert.deepEqual([out4.status, s4.runs.get("r1").status, s4.cards.length], ["failed", "failed", 1]);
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

test("AT16 in Postgres a finish on a cancelled row writes the turns and a new end time, never the status or error", async () => {
  const writes = [];
  const run = { updateMany: async () => ({ count: 0 }), update: async (a) => { writes.push(a); } };
  const before = Date.now();
  await new PrismaRunStore({ $transaction: (f) => f({ $queryRaw: async () => [], run }) }).finishRun("r1", "succeeded", 3, "x");
  assert.equal(writes.length, 1);
  const { endedAt, ...rest } = writes[0].data;
  assert.deepEqual([writes[0].where, rest], [{ id: "r1" }, { turns: 3 }]);
  assert.ok(endedAt.getTime() >= before, "M3.6 rule 18b: later than the error the engine wrote just before");
});

