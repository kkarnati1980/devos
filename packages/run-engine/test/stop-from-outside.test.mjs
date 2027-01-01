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
  let reads = 0; // of the watch, once the runtime runs
  s.isRunStopped = async (id) => { if (a.started && ++reads <= 2) throw new Error("store-down"); return real(id); };
  const out = run(s, a);
  await until(() => a.started === 1);
  await s.cancelProjectRuns("p1", "x");
  assert.equal((await out).status, "cancelled");
  assert.equal(a.cancels, 3);
});

test("AT16 a cancel that keeps failing is sent less and less often, with jitter (ADR-0011 rule 9)", async (t) => {
  for (const random of [0, 0.99]) {
    const s = storeWith(row()); const a = runtime({ failCancels: 4 }); const at = [];
    const cancel = a.cancel;
    a.cancel = async () => { at.push(performance.now()); return cancel(); };
    const m = t.mock.method(Math, "random", () => random);
    const out = run(s, a, policy(), { stopPollMs: 10 });
    await until(() => a.started === 1);
    await s.cancelProjectRuns("p1", "x");
    assert.equal((await out).status, "cancelled");
    m.mock.restore();
    assert.equal(at.length, 5);
    for (let i = 1; i < 5; i++) assert.ok(at[i] - at[i - 1] >= 10 * 2 ** (i - 1) * (1 + random) - 2, `wait ${i} with random ${random}: ${at[i] - at[i - 1]}`);
  }
});

test("AT16a a direct cancel is bounded too, and one that does not answer is not a stop (PR521-r2)", async () => {
  const s = storeWith(row()); const a = runtime();
  let asked = 0; const real = a.cancel;
  a.cancel = () => (++asked === 1 ? new Promise(() => {}) : real());
  const engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 50 });
  const out = engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
  await until(() => a.started === 1);
  await assert.rejects(engine.cancel("r1"), /cancel/);
  assert.equal(await engine.cancel("r1"), true, "safe to repeat");
  assert.equal((await out).status, "cancelled");
});

test("AT16a an adapter call that throws at once counts as one that rejects", async () => {
  for (const call of ["events", "result"]) {
    const s = storeWith(row()); const a = runtime();
    const start = a.start;
    a.start = async () => { await start(); await s.cancelProjectRuns("p1", "x"); await until(() => a.cancels >= 1); };
    a[call] = () => { throw new Error("socket-gone"); };
    assert.equal((await run(s, a)).status, "cancelled", call);
    assert.deepEqual(ends(s), [["error", "cancelled"]]);
  }
  const s = storeWith(row({ status: "running" })); const a = runtime();
  await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
  await s.cancelProjectRuns("p1", "x");
  a.cancel = () => { throw new Error("socket-gone"); };
  assert.equal((await run(s, a)).status, "cancelled", "the cancel for a runtime that a killed worker left");
});

test("AT16 a stop while the runtime starts reaches it, however long its cancels fail, and what it used is charged", async () => {
  for (const early of ["works", "fails"]) {
    for (const outage of ["none", "rejects", "hangs"]) {
      const s = storeWith(row()); const spent = [];
      const p = { ...policy(), async reconcile(_id, usd) { spent.push(usd); }, async release() { spent.push("released"); } };
      let up = false; let stopped = false; let tried = 0; let after = 0; let turn = 0;
      const a = {
        name: "claude-agent-sdk",
        async start() { await s.cancelProjectRuns("p1", "x"); await until(() => tried >= 1); up = true; },
        async cancel() {
          tried += 1;
          if (!up) { if (early === "fails") throw new Error("launcher-down"); return; }
          after += 1;
          if (outage !== "none" && after <= 3) { if (outage === "rejects") throw new Error("launcher-down"); await new Promise(() => {}); }
          stopped = true;
        },
        async *events() { while (!stopped) { await new Promise((r) => setTimeout(r, 5)); turn += 1; yield { type: "usage", payload: { turn, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }; } },
        async result() { return { status: "cancelled", costUsd: 0.3, costEstimated: false, usage: { ...ZERO, inputTokens: turn } }; },
      };
      s.runs.get("r1").maxTurns = 100_000;
      const out = await run(s, a, p, { resultTimeoutMs: 40 });
      const what = `early cancel ${early}, then ${outage}`;
      assert.equal(out.status, "cancelled", what);
      assert.ok(stopped, `the runtime is stopped: ${what}`);
      assert.deepEqual(spent, [0.3], what);
      assert.ok(turn > 0 && out.turns > 0, `its turns are read: ${what}`);
    }
  }
});

test("AT16 a direct cancel while the runtime starts reaches it once it is up, however its first cancels go (PR537-r3)", async () => {
  for (const early of ["works", "fails"]) {
    for (const later of ["works", "fails-once"]) {
      const s = storeWith(row({ maxSeconds: 30 })); let up = false; let stopped = false; let tried = 0; let after = 0; let engine;
      const a = {
        name: "claude-agent-sdk",
        async start() { await engine.cancel("r1").catch(() => {}); up = true; },
        async cancel() {
          tried += 1;
          if (!up) { if (early === "fails") throw new Error("launcher-down"); return; }
          after += 1;
          if (later === "fails-once" && after === 1) throw new Error("launcher-down");
          stopped = true;
        },
        async *events() { while (!stopped) await new Promise((r) => setTimeout(r, 5)); },
        async result() { return { status: "cancelled", costUsd: 0, costEstimated: false, usage: ZERO }; },
      };
      engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 40 });
      const what = `early cancel ${early}, then ${later}`;
      const t0 = Date.now();
      const out = await engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
      assert.equal(out.status, "cancelled", what);
      assert.ok(stopped, `the runtime is stopped: ${what}`);
      assert.ok(Date.now() - t0 < 5_000, `not left to run to its deadline: ${what}`);
      assert.deepEqual(ends(s), [["error", "cancelled"]], what);
    }
  }
});

test("AT16 a caller's cancel that fails or hangs is sent again by the engine, with no second call and no stopped row (PR537-r4)", async () => {
  for (const how of ["rejects", "hangs"]) {
    const s = storeWith(row({ maxSeconds: 30 })); const a = runtime(); let tried = 0; const real = a.cancel;
    a.cancel = async () => { if (++tried === 1) { if (how === "rejects") throw new Error("launcher-down"); await new Promise(() => {}); } return real(); };
    const engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 5, resultTimeoutMs: 40 });
    const out = engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
    await until(() => a.started === 1);
    await assert.rejects(engine.cancel("r1"), how === "hangs" ? /cancel/ : /launcher-down|cancel/);
    const t0 = Date.now();
    assert.equal((await out).status, "cancelled", how);
    assert.ok(Date.now() - t0 < 5_000, `not left to run to its deadline: ${how}`);
    assert.equal(a.cancels, 1, how);
    assert.equal(s.runs.get("r1").status, "cancelled", how);
  }
});

test("AT16a no ending is recorded over a runtime that may run: a failed last cancel is followed by one more, whichever path sent it", async () => {
  // PR521-r3: the start never answers, the run's time is up, and the first cancel fails.
  for (const how of ["rejects", "hangs"]) {
    const s = storeWith(row({ maxSeconds: 0.05 })); const a = runtime(); let tried = 0; const real = a.cancel;
    a.start = async () => { a.started += 1; await new Promise(() => {}); };
    a.cancel = async () => { if (++tried === 1) { if (how === "rejects") throw new Error("launcher-down"); await new Promise(() => {}); } return real(); };
    const out = await run(s, a, policy(), { stopPollMs: 60_000, resultTimeoutMs: 40 });
    assert.equal(out.status, "limit_hit", how);
    assert.deepEqual([tried, a.cancels], [2, 1], how);
  }
  // A cancel that worked while the runtime was still starting is no proof: the runtime then came up, and failed as a sandbox does.
  const s = storeWith(row()); const a = runtime(); let tried = 0;
  a.start = async () => { await s.cancelProjectRuns("p1", "x"); await until(() => tried >= 1); a.started += 1; };
  a.cancel = async () => { tried += 1; if (a.started) a.cancels += 1; };
  a.events = () => { throw new RunFailure("sandbox_error", "gone", false); };
  a.result = async () => null;
  assert.equal((await run(s, a, policy(), { stopPollMs: 20 })).status, "cancelled");
  assert.ok(a.cancels >= 1, "cancelled once it had started");
  // An early cancel (sent while the runtime was still starting), then a start that never answers or whose answer is lost: the
  // first cancel of the runtime that is up fails once, and one more follows, however and whenever the early one is answered.
  for (const how of ["never answers", "rejects"]) for (const early of ["resolved before", "resolves in flight", "rejects in flight"]) {
    const s = storeWith(row()); const a = runtime(); let live = false; const sent = []; let late;
    const answered = new Promise((ok, no) => { late = early === "rejects in flight" ? () => no(new Error("slow-no")) : ok; });
    a.start = async () => {
      await s.cancelProjectRuns("p1", "x"); await until(() => sent.length >= 1);
      a.started += 1; live = true;
      if (how === "rejects") throw new Error("answer-lost");
      await new Promise(() => {});
    };
    a.cancel = async () => {
      sent.push(live);
      if (!live) { if (early !== "resolved before") await answered; return; }
      if (sent.filter(Boolean).length === 1) { late(); await new Promise((r) => setTimeout(r, 10)); throw new Error("launcher-down"); }
      live = false;
    };
    a.result = async () => null;
    // The watch's next tick comes only after the start's limit, so the failure path sends the second cancel.
    assert.equal((await run(s, a, policy(), { stopPollMs: 100, startTimeoutMs: 180, resultTimeoutMs: 400 })).status, "cancelled", `${how}, ${early}`);
    assert.equal(live, false, `${how}, ${early}: the runtime is stopped`);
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

test("AT16 a stop that commits after the last tick is seen by the last read, also when that read fails at first (PR537-r1)", async () => {
  // The stop commits as the runtime reports: no tick of the watch can run before the last read.
  const stopAtResult = (s, a, fails) => {
    const result = a.result;
    a.result = async () => { await s.cancelProjectRuns("p1", "x"); failing = fails; return result(); };
  };
  let failing = 0;
  const flaky = (s) => { const real = s.isRunStopped.bind(s); s.isRunStopped = async (id) => { if (failing > 0) { failing -= 1; throw new Error("store-down"); } return real(id); }; };
  const s = storeWith(row()); const a = runtime(); const p = policy(); flaky(s); stopAtResult(s, a, 2);
  const out = run(s, a, p);
  await until(() => a.started === 1);
  a.finish();
  const o = await out;
  assert.deepEqual([o.status, o.countsAsAttempt, o.retryable], ["cancelled", false, false]);
  assert.deepEqual(ends(s), [["error", "cancelled"]]);
  assert.deepEqual(p.released, ["res-1"]);
  // A read that keeps failing is a store error: no ending is recorded, the money is settled, the error reaches the queue.
  const s2 = storeWith(row()); const a2 = runtime(); flaky(s2); stopAtResult(s2, a2, Infinity);
  const out2 = run(s2, a2);
  await until(() => a2.started === 1);
  a2.finish();
  await assert.rejects(out2, /store-down/);
  assert.deepEqual(ends(s2), []);
  assert.equal(s2.costs.length, 1, "what the runtime used is recorded");
  failing = 0;
});

test("AT16 a direct cancel after a limit does not replace it, while that limit's cancel is still on its way (PR537-r1)", async () => {
  const s = storeWith(row({ maxTurns: 1, maxSeconds: 5 })); const a = runtime();
  const real = a.cancel; let asked = 0; let stopped = false;
  a.cancel = async () => { asked += 1; if (asked === 1) await new Promise((r) => setTimeout(r, 100)); await real(); stopped = true; };
  a.events = async function* () { yield { type: "usage", payload: { turn: 1, ...ZERO, inputTokens: 1, contextTokens: 1 } }; await until(() => stopped); };
  const engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 1_000 });
  const out = engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
  await until(() => asked === 1);
  assert.equal(await engine.cancel("r1"), true);
  const o = await out;
  assert.deepEqual([o.status, s.errors.at(-1).message], ["limit_hit", "max-turns"]);
});

test("AT16 a run whose worker was killed is ended, and the runtime it left is cancelled", async () => {
  const s = storeWith(row({ status: "running" })); const a = runtime({ failCancels: 1 });
  await s.appendEvent({ runId: "r1", seq: 1, ts: 0, type: "status", payload: { state: "started" } });
  await s.saveCheckpoint("r1", 0, { turn: 1, lastSeq: 0, costUsd: 0, tokens: 0, state: {} });
  await s.cancelProjectRuns("p1", "x");
  assert.equal((await run(s, a)).status, "cancelled", "also when that cancel fails");
  assert.deepEqual([a.started, a.cancels], [0, 1]);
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

test("AT16 a cancel that hangs is tried again; a limit that comes after the stop does not replace it", async () => {
  const s = storeWith(row({ maxSeconds: 0.2 })); const a = runtime();
  const real = a.cancel; let n = 0;
  a.cancel = async () => { n += 1; if (n === 1) return new Promise(() => {}); await new Promise((r) => setTimeout(r, 400)); return real(); };
  const out = run(s, a, policy(), { resultTimeoutMs: 1_000 });
  await until(() => a.started === 1);
  await s.cancelProjectRuns("p1", "x");
  assert.equal((await out).status, "cancelled");
  assert.ok(n >= 2);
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
  const bare = storeWith(row({ status: "cancelled" }));
  await bare.finishRun("r1", "succeeded", 1);
  assert.equal(bare.runs.get("r1").status, "cancelled", "as in Postgres, whoever cancelled it");
  assert.deepEqual(s.finished.get("r1"), { status: "cancelled", turns: 4, error: "cancelled:project-archived" });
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

test("AT16 a run on its limit keeps that ending", async () => {
  const s = storeWith(row({ maxSeconds: 0.05 })); const a = runtime();
  const real = a.cancel;
  a.cancel = async () => { await s.cancelProjectRuns("p1", "x"); await new Promise((r) => setTimeout(r, 40)); return real(); };
  const out = await run(s, a);
  assert.deepEqual([out.status, a.cancels], ["limit_hit", 1]);
});

test("AT18 a limit whose cancel fails or hangs is still that limit, ended in bounded time, never a retried error", async () => {
  for (const cancel of [async () => { throw new Error("launcher-down"); }, () => new Promise(() => {})]) {
    const s = storeWith(row({ maxSeconds: 0.05 })); const a = runtime();
    a.cancel = cancel;
    const t0 = Date.now();
    const out = await run(s, a, policy(), { resultTimeoutMs: 200, stopPollMs: 60_000 });
    assert.deepEqual([out.status, out.errorType, out.retryable], ["limit_hit", "timeout", false]);
    assert.ok(Date.now() - t0 < 3_000);
    assert.deepEqual(ends(s), [["error", "limit_hit"]]);
  }
});

test("AT18 at max_turns a runtime that cannot be cancelled is left at once: no further turn is read", async () => {
  for (const cancel of [async () => { throw new Error("launcher-down"); }, () => new Promise(() => {}), () => { throw new Error("sync"); }]) {
    const s = storeWith(row({ maxTurns: 2, maxSeconds: 5 })); const a = runtime();
    a.cancel = cancel;
    a.events = async function* () { for (let turn = 1; ; turn++) { await new Promise((r) => setTimeout(r, 10)); yield { type: "usage", payload: { turn, ...ZERO, inputTokens: 1, contextTokens: 1 } }; } };
    const t0 = Date.now();
    const out = await run(s, a, policy(), { resultTimeoutMs: 100 });
    assert.deepEqual([out.status, out.turns, s.telemetry.length, out.retryable], ["limit_hit", 2, 2, false]);
    assert.equal(s.errors.at(-1).message, "max-turns");
    assert.ok(Date.now() - t0 < 2_000);
    assert.ok(out.costUsd > 0, "unreported spend is charged the whole reservation");
  }
});

test("AT16a a runtime that fails to report after a limit or a cancel ends the run once, for the reason it had", async () => {
  const turn = { turn: 1, model: "m", inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, contextSize: 0, toolResultBytes: {}, outputBytes: {}, repeatedCalls: 0 };
  const broken = (usage) => { const a = runtime(); const { events } = a; a.events = async function* () { if (usage) yield { type: "usage", payload: usage }; yield* events(); }; a.result = async () => { throw new Error("launcher-down"); }; return a; };
  const cases = {
    "max seconds": [row({ maxSeconds: 0.05 }), undefined, "limit_hit", 0],
    "max turns": [row({ maxTurns: 1 }), turn, "limit_hit", 1],
    "cancelled": [row(), undefined, "cancelled", 0],
  };
  for (const [name, [r, usage, status, usd]] of Object.entries(cases)) {
    const s = storeWith(r); const a = broken(usage);
    const out = run(s, a);
    if (status === "cancelled") { await until(() => a.started === 1); await s.cancelProjectRuns("p1", "x"); }
    const o = await out;
    assert.deepEqual([o.status, o.countsAsAttempt, o.retryable, o.costUsd], [status, false, false, usd], `${name}: tokens with no reported cost charge the reservation`);
    assert.deepEqual(ends(s), [["error", status]], name);
    assert.equal((await run(s, a)).status, status, `${name}: delivered again, the ending stands`);
    assert.equal(a.started, 1, name);
  }
  // The launcher is down for a moment: the cancel fails too. It is sent again, and the run still ends once.
  for (const [name, r, usage, status] of [["max seconds", row({ maxSeconds: 0.05 }), undefined, "limit_hit"], ["max turns", row({ maxTurns: 1 }), turn, "limit_hit"], ["cancelled", row(), undefined, "cancelled"]]) {
    const s = storeWith(r); const a = broken(usage);
    let live = true;
    a.cancel = async () => { a.cancels += 1; if (a.cancels === 1) { if (name === "cancelled") a.finish(); throw new Error("launcher-down"); } live = false; a.finish(); };
    const out = run(s, a);
    if (status === "cancelled") { await until(() => a.started === 1); await s.cancelProjectRuns("p1", "x"); }
    // A cancel from outside that fails leaves the stop to the next tick or to the end of the stream.
    assert.equal((await out).status, status, name);
    assert.deepEqual([a.started, live], [1, false], `${name}: the runtime is stopped, not left or started again`);
    assert.deepEqual(ends(s), [["error", status]], name);
  }
  // What the runtime reports after the failed cancel does not matter: it is cancelled once more, and only once.
  const reports = {
    "a sandbox error": async () => { throw new RunFailure("sandbox_error", "launcher-down", true); },
    "a result": async () => ({ status: "failed", costUsd: 0, costEstimated: false, usage: ZERO }),
  };
  for (const [what, result] of Object.entries(reports)) {
    for (const [name, r, usage, status] of [["max seconds", row({ maxSeconds: 0.05 }), undefined, "limit_hit"], ["max turns", row({ maxTurns: 1 }), turn, "limit_hit"], ["cancelled", row(), undefined, "cancelled"]]) {
      const s = storeWith(r); const a = broken(usage);
      a.result = result;
      let live = true;
      a.cancel = async () => { a.cancels += 1; if (a.cancels === 1) { if (name === "cancelled") a.finish(); throw new Error("launcher-down"); } live = false; };
      const out = run(s, a, policy(), { stopPollMs: name === "cancelled" ? 5 : 60_000 });
      if (status === "cancelled") { await until(() => a.started === 1); await s.cancelProjectRuns("p1", "x"); }
      assert.equal((await out).status, status, `${name}, ${what}`);
      assert.deepEqual([a.started, a.cancels, live], [1, 2, false], `${name}, ${what}: the runtime is cancelled once more`);
      assert.deepEqual(ends(s), [["error", status]], `${name}, ${what}`);
    }
  }
  // A stop from outside whose cancel hangs, and a runtime that then reports on its own: cancelled once more too.
  {
    const s = storeWith(row()); const a = broken();
    a.result = reports["a result"];
    a.cancel = async () => { a.cancels += 1; if (a.cancels === 1) { setTimeout(a.finish, 60); return new Promise(() => {}); } };
    const out = run(s, a, policy(), { resultTimeoutMs: 30, stopPollMs: 100 });
    await until(() => a.started === 1);
    await s.cancelProjectRuns("p1", "x");
    assert.deepEqual([(await out).status, a.cancels], ["cancelled", 2]);
  }
  // The runtime reports while the stop's cancel is still on its way, and that cancel then fails: cancelled once more too.
  for (const [what, result] of Object.entries(reports)) {
    const s = storeWith(row()); const a = broken();
    a.result = result;
    let live = true;
    a.cancel = async () => { a.cancels += 1; if (a.cancels === 1) { a.finish(); await new Promise((r) => setTimeout(r, 60)); throw new Error("launcher-down"); } live = false; };
    const out = run(s, a);
    await until(() => a.started === 1);
    await s.cancelProjectRuns("p1", "x");
    assert.deepEqual([(await out).status, a.cancels, live], ["cancelled", 2, false], `a cancel in flight, ${what}`);
  }
  // The stream ends just past max seconds, where no cancel had been sent yet.
  {
    const s = storeWith(row({ maxSeconds: 0.05 })); const a = broken();
    let t = 0;
    a.events = async function* () { t = 60; };
    const o = await run(s, a, policy(), { now: () => t });
    assert.deepEqual([o.status, a.cancels, a.started], ["limit_hit", 1, 1]);
  }
  // The store's own failure is never taken for the runtime's, whatever the run was ending on. (At a limit no further event
  // is read since PR542-r2, so the ending here is a stop the watch saw.)
  {
    const s = storeWith(row()); const a = runtime(); let go;
    const gate = new Promise((r) => (go = r));
    a.events = async function* () { yield { type: "usage", payload: turn }; await gate; yield { type: "text", payload: { text: "after the stop" } }; };
    a.cancel = async () => { a.cancels += 1; };
    const { appendEvent } = s;
    s.appendEvent = async (e) => { if (e.type === "text") throw new Error("store-down"); return appendEvent.call(s, e); };
    const out = run(s, a, policy(), { stopPollMs: 5 });
    await until(() => a.started === 1);
    await s.cancelProjectRuns("p1", "x");
    await until(() => a.cancels >= 1);
    go();
    await assert.rejects(out, /store-down/);
  }
  // A cancel that never answers is bounded like every adapter call: the limit's, the failure path's and the end's are three
  // in all (design note "One stop, one sender"), never more.
  {
    const s = storeWith(row({ maxTurns: 1 })); const a = broken(turn);
    a.cancel = () => { a.cancels += 1; return new Promise(() => {}); };
    assert.equal((await run(s, a, policy(), { resultTimeoutMs: 50 })).status, "limit_hit");
    assert.equal(a.cancels, 3);
  }
  // With no such reason a failed report is still the engine's error, so the queue retries it.
  const s = storeWith(row()); const a = broken();
  const out = run(s, a);
  await until(() => a.started === 1);
  a.finish();
  await assert.rejects(out, /launcher-down/);
});

test("AT16 a stop the engine has seen is kept until a cancel works, even when the row is restored before the next poll (PR540-r1)", async () => {
  const s = storeWith(row({ maxSeconds: 30 })); const a = runtime({ failCancels: 1 }); let seen = false;
  s.isRunStopped = async () => { if (a.started === 0 || seen) return false; seen = true; return true; }; // stopped once after the start, then restored
  const t0 = Date.now();
  const out = await run(s, a, policy(), { stopPollMs: 5, resultTimeoutMs: 40 });
  assert.equal(out.status, "cancelled");
  assert.equal(a.cancels, 2, "the failed cancel was sent again and worked");
  assert.ok(Date.now() - t0 < 5_000, "not left to run to its deadline");
});

test("AT16 the last read before the start cannot use up max_seconds and still start the runtime (PR540-r1, behaviour 6)", async () => {
  const s = storeWith(row({ maxSeconds: 0.05 })); const a = runtime();
  s.isRunStopped = async () => { await new Promise((r) => setTimeout(r, 150)); return false; };
  const out = await run(s, a, policy(), { stopPollMs: 60_000, resultTimeoutMs: 40 });
  assert.equal(a.started, 0, "no start after the deadline");
  assert.equal(out.status, "limit_hit");
});

test("AT16 a stop seen while the runtime starts is kept after the row is restored, whether the early cancel was a no-op or failed (PR540-r1)", async () => {
  for (const early of ["no-op", "rejects"]) {
    const s = storeWith(row({ maxSeconds: 30 })); let up = false; let stopped = false; let seen = false; let cancelsUp = 0;
    s.isRunStopped = async () => { if (seen || a.starts === 0) return false; seen = true; return true; }; // stopped once, during the start, then restored
    const a = {
      name: "claude-agent-sdk", starts: 0,
      async start() { a.starts += 1; await new Promise((r) => setTimeout(r, 80)); up = true; },
      async cancel() { if (!up) { if (early === "rejects") throw new Error("launcher-down"); return; } cancelsUp += 1; stopped = true; },
      async *events() { while (!stopped) await new Promise((r) => setTimeout(r, 5)); },
      async result() { return { status: "cancelled", costUsd: 0, costEstimated: false, usage: ZERO }; },
    };
    const t0 = Date.now();
    const out = await run(s, a, policy(), { stopPollMs: 5, resultTimeoutMs: 40 });
    assert.equal(out.status, "cancelled", early);
    assert.ok(cancelsUp >= 1, `the runtime that is up was cancelled: ${early}`);
    assert.ok(Date.now() - t0 < 5_000, `not left to run to its deadline: ${early}`);
  }
});

test("AT16 AT16a a stop the watch saw during the start is sent to the runtime once it is up, and a failed last cancel is tried again (PR540-r2)", async () => {
  // The watch sees Archive while the runtime starts; its early cancel works but finds nothing to stop; the row is then restored.
  // The runtime comes up and fails as a sandbox does at once, and the first cancels of the runtime that is up fail.
  for (const failUp of [0, 1, 2]) {
    const s = storeWith(row({ maxSeconds: 30 })); let up = false; let seen = false; let triesUp = 0; let stopped = false;
    s.isRunStopped = async () => { if (seen || a.starts === 0) return false; seen = true; return true; }; // stopped once, during the start
    const a = {
      name: "claude-agent-sdk", starts: 0,
      async start() { a.starts += 1; await new Promise((r) => setTimeout(r, 80)); up = true; },
      async cancel() { if (!up) return; triesUp += 1; if (triesUp <= failUp) throw new Error("launcher-down"); stopped = true; },
      events() { throw new RunFailure("sandbox_error", "gone", false); },
      async result() { return null; },
    };
    const out = await run(s, a, policy(), { stopPollMs: 5, resultTimeoutMs: 40 });
    assert.equal(out.status, "cancelled", `failUp=${failUp}`);
    assert.equal(stopped, true, `the runtime that is up was stopped: failUp=${failUp}`);
    assert.equal(triesUp, failUp + 1, `one cancel per failure, then the one that worked: failUp=${failUp}`);
  }
});

test("AT16a the end of a run sends its cancel again with backoff, at most 3 in all, when none works", async () => {
  const s = storeWith(row({ maxSeconds: 0.05 })); const a = runtime(); let tried = 0;
  a.start = async () => { a.started += 1; await new Promise(() => {}); };
  a.cancel = async () => { tried += 1; throw new Error("launcher-down"); };
  const out = await run(s, a, policy(), { stopPollMs: 5, resultTimeoutMs: 40 });
  assert.equal(out.status, "limit_hit");
  assert.equal(tried, 3, "bounded: three cancels in all, none worked");
});

test("AT16 a stop first seen by the last read, after the runtime failed as a sandbox does, still reaches the runtime (PR542-r1)", async () => {
  const s = storeWith(row()); let cancels = 0; let go;
  const gate = new Promise((r) => (go = r));
  const a = {
    name: "claude-agent-sdk",
    async start() {},
    async *events() { await gate; throw new RunFailure("sandbox_error", "gone", false); },
    async cancel() { cancels += 1; },
    async result() { return null; },
  };
  const out = run(s, a, policy(), { stopPollMs: 60_000, resultTimeoutMs: 40 });
  await new Promise((r) => setTimeout(r, 20));
  await s.cancelProjectRuns("p1", "x"); // between two polls of the watch
  go();
  assert.equal((await out).status, "cancelled");
  assert.equal(cancels, 1, "the runtime this attempt started is cancelled");
});

test("AT16a AT18 after a limit, a slow result and cancels that reject at once stay within 3 cancels in all (PR542-r1)", async () => {
  const s = storeWith(row({ maxTurns: 1 })); let cancels = 0;
  const a = {
    name: "claude-agent-sdk",
    async start() {},
    async *events() { yield { type: "usage", payload: { turn: 1, model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }; await new Promise(() => {}); },
    async cancel() { cancels += 1; throw new Error("launcher-down"); },
    async result() { await new Promise((r) => setTimeout(r, 300)); throw new Error("launcher-down"); },
  };
  const t0 = Date.now();
  const out = await run(s, a, policy(), { stopPollMs: 5, resultTimeoutMs: 400 });
  assert.equal(out.status, "limit_hit");
  assert.equal(cancels, 3, "the limit's, the failure path's and the end's, never more");
  assert.ok(Date.now() - t0 < 5_000);
});

test("AT18 at max_turns no further turn is read even when the cancel works and turns are still buffered (PR542-r2)", async () => {
  const s = storeWith(row({ maxTurns: 1 })); let read = 0; let cancels = 0;
  const usage = (turn) => ({ type: "usage", payload: { turn, model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  const a = {
    name: "claude-agent-sdk",
    async start() {},
    async *events() { for (let t = 1; t <= 3; t++) { read = t; yield usage(t); } },
    async cancel() { cancels += 1; },
    async result() { return { status: "cancelled", costUsd: 0, costEstimated: false, usage: ZERO }; },
  };
  const out = await run(s, a, policy(), { stopPollMs: 60_000, resultTimeoutMs: 40 });
  assert.equal(out.status, "limit_hit");
  assert.equal(cancels, 1);
  assert.equal(read, 1, "the buffered second turn is never read");
  assert.equal(out.turns, 1);
});

test("AT16a every cancel after the first to a started runtime waits, whichever path sends it, and a caller's cancel never makes a 4th (PR542-r2)", async () => {
  // A limit's cancel and the result both reject at once: the failure path's cancel and the end's still wait between them.
  {
    const s = storeWith(row({ maxTurns: 1 })); const at = [];
    const a = {
      name: "claude-agent-sdk",
      async start() {},
      async *events() { yield { type: "usage", payload: { turn: 1, model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }; },
      async cancel() { at.push(performance.now()); throw new Error("launcher-down"); },
      async result() { throw new Error("launcher-down"); },
    };
    const out = await run(s, a, policy(), { stopPollMs: 60_000, resultTimeoutMs: 400 });
    assert.equal(out.status, "limit_hit");
    assert.equal(at.length, 3);
    for (let i = 1; i < 3; i++) assert.ok(at[i] - at[i - 1] >= 150 * 2 ** (i - 1) - 2, `wait ${i}: ${at[i] - at[i - 1]}`);
  }
  // A caller's cancels while the end of the run waits to send its 3rd: still 3 in all.
  {
    const s = storeWith(row({ maxTurns: 1 })); let cancels = 0;
    const a = {
      name: "claude-agent-sdk",
      async start() {},
      async *events() { yield { type: "usage", payload: { turn: 1, model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }; },
      async cancel() { cancels += 1; throw new Error("launcher-down"); },
      async result() { throw new Error("launcher-down"); },
    };
    const engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 400 });
    const out = engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
    const asks = [];
    while (cancels < 2) await new Promise((r) => setTimeout(r, 1));
    for (let i = 0; i < 5; i++) { asks.push(engine.cancel("r1").catch(() => undefined)); await new Promise((r) => setTimeout(r, 20)); }
    assert.equal((await out).status, "limit_hit");
    await Promise.all(asks);
    assert.equal(cancels, 3, "never more than 3 cancels in all");
  }
});

test("AT16 a stop committed after the last tick, then a plain adapter error from the result, ends the run cancelled (PR542-r3)", async () => {
  const s = storeWith(row()); let cancels = 0;
  const a = {
    name: "claude-agent-sdk",
    async start() {},
    async *events() {},
    async cancel() { cancels += 1; },
    async result() { await s.cancelProjectRuns("p1", "x"); throw new Error("launcher-down"); },
  };
  const out = await run(s, a, policy(), { stopPollMs: 60_000, resultTimeoutMs: 40 });
  assert.equal(out.status, "cancelled");
  assert.deepEqual(ends(s), [["error", "cancelled"]]);
  assert.ok(cancels >= 1, "the runtime this attempt started is cancelled");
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


test("AT16a a caller's cancel while the row is read after an adapter error ends the run cancelled, not a retried error (Codex PR582-r1)", async () => {
  const s = storeWith(row()); let cancels = 0; let failed = false; let engine;
  const a = {
    name: "claude-agent-sdk",
    async start() {},
    async *events() {},
    async cancel() { cancels += 1; },
    async result() { failed = true; throw new Error("launcher-down"); },
  };
  const read = s.isRunStopped.bind(s);
  // The cancel lands while the engine waits for the row, which still reads "not stopped".
  s.isRunStopped = async (id) => { if (failed) { failed = false; engine.cancel("r1").catch(() => {}); await new Promise((r) => setTimeout(r, 5)); return false; } return read(id); };
  engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 40 });
  const out = await engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
  assert.equal(out.status, "cancelled");
  assert.deepEqual(ends(s), [["error", "cancelled"]]);
  assert.ok(cancels >= 1, "the cancel reaches the runtime");
});

test("AT18 behaviour 6: a stream that ends past max_seconds with a normal result still sends the runtime its cancel (Codex PR582-r2)", async () => {
  for (const when of ["at the stream's end", "after the result"]) {
    const s = storeWith(row({ maxSeconds: 0.05 })); let t = 0; let cancels = 0;
    const a = {
      name: "claude-agent-sdk",
      async start() {},
      async *events() { if (when === "at the stream's end") t = 60; },
      async cancel() { cancels += 1; },
      async result() { if (when === "after the result") t = 60; return { status: "succeeded", costUsd: 0, costEstimated: false, usage: ZERO }; },
    };
    const out = await run(s, a, policy(), { now: () => t, stopPollMs: 60_000 });
    assert.equal(out.status, "limit_hit", when);
    assert.equal(cancels, 1, `${when}: one cancel for the runtime`);
  }
});

test("AT18 behaviour 6: an adapter call that rejects after max_seconds ends the run once as limit_hit, never a retried error (Codex PR583-r1)", async () => {
  const cases = [
    ["result() rejects with a plain error", { result: () => { throw new Error("launcher-down"); } }],
    ["the stream rejects with a plain error", { events: () => { throw new Error("stream-broke"); } }],
    ["result() throws a retryable provider_error", { result: () => { throw new RunFailure("provider_error", "upstream-502"); } }],
  ];
  for (const [when, fail] of cases) {
    const s = storeWith(row({ maxSeconds: 0.05 })); let t = 0; let cancels = 0;
    const a = {
      name: "claude-agent-sdk",
      async start() {},
      // The clock passes max_seconds and the call then fails, before any deadline timer could fire.
      async *events() { if (fail.events) { t = 60; fail.events(); } },
      async cancel() { cancels += 1; },
      async result() { if (fail.result) { t = 60; fail.result(); } return { status: "succeeded", costUsd: 0, costEstimated: false, usage: ZERO }; },
    };
    const out = await run(s, a, policy(), { now: () => t, stopPollMs: 60_000, resultTimeoutMs: 40 });
    assert.equal(out.status, "limit_hit", when);
    assert.deepEqual(ends(s), [["error", "limit_hit"]], `${when}: one ending, the limit`);
    assert.equal(cancels, 1, `${when}: one cancel for the runtime`);
  }
});

test("AT16a a caller's cancel while a failed run settles its money is refused, not accepted and then retried (Codex PR582-r2)", async () => {
  const s = storeWith(row()); let engine; let answer;
  const a = {
    name: "claude-agent-sdk",
    async start() {},
    async *events() {},
    async cancel() {},
    async result() { throw new Error("launcher-down"); },
  };
  const p = policy();
  const release = p.release.bind(p); const reconcile = p.reconcile.bind(p);
  const during = async () => { if (answer === undefined) answer = await engine.cancel("r1"); };
  p.release = async (id) => { await during(); return release(id); };
  p.reconcile = async (...args) => { await during(); return reconcile(...args); };
  engine = new RunEngine({ store: s, policy: p, adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 40 });
  await assert.rejects(engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." }), /launcher-down/);
  assert.equal(answer, false, "the run is no longer stoppable: cancel() says so");
});

test("AT16a a caller's cancel while a store error's run stops its runtime is refused, not accepted and then retried (pre-review PR582 r3)", async () => {
  const s = storeWith(row()); let engine; let answer;
  const a = {
    name: "claude-agent-sdk",
    async start() {},
    async *events() { yield { type: "text", payload: { text: "hi" } }; await new Promise(() => {}); },
    async cancel() { if (answer === undefined) { answer = "pending"; answer = await engine.cancel("r1"); } },
    async result() { return { status: "cancelled", costUsd: 0, costEstimated: false, usage: ZERO }; },
  };
  const append = s.appendEvent.bind(s);
  s.appendEvent = async (e) => { if (e.type === "text") throw new Error("db-down"); return append(e); };
  engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => a, stopPollMs: 60_000, resultTimeoutMs: 40 });
  await assert.rejects(engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." }), /db-down/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(answer, false, "the store error goes to the queue: cancel() says the run is no longer stoppable");
});

test("AT16 a run stopped before the start ends cancelled even when its adapter cannot be made (Codex PR582-r3)", async () => {
  const s = storeWith(row());
  await s.cancelProjectRuns("p1", "x");
  const engine = new RunEngine({ store: s, policy: policy(), adapterFor: () => { throw new Error("provider-refused"); }, stopPollMs: 60_000, resultTimeoutMs: 40 });
  const o = await engine.execute({ runId: "r1", provider: "anthropic", prompt: "x", cwd: "." });
  assert.equal(o.status, "cancelled");
});
