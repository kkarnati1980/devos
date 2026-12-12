// M3.6-b1-ii-a acceptance tests (docs/modules/M3.6.md rules 11–13c, 15, 17–17c, 17e, 17f): AT11, AT12, AT14, ADR-0012 AT12 (CR-c) offline.
import { test } from "node:test";
import assert from "node:assert/strict";
// Dynamic imports, in order: the helper builds a private copy of @devos/build-loop and sets DEVOS_BUILD_LOOP_ENTRY before
// the lane module (which loads build-loop at run time) is evaluated; static sibling imports can run concurrently (Codex PR466-r3).
await import("./ensure-build-loop.mjs");
const L = await import("../dist/lanes.js");

test("the real workspace link and exports target of @devos/build-loop point at the entry the private build mirrors (read from package.json and the link; dist is never touched)", async () => {
  const { readFileSync, realpathSync } = await import("node:fs");
  const { dirname, join, basename } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const loopDir = realpathSync(fileURLToPath(new URL("../../build-loop/", import.meta.url)));
  // the workspace link model-router resolves the package name through (a symlink read, no file under dist is opened)
  const link = realpathSync(fileURLToPath(new URL("../node_modules/@devos/build-loop", import.meta.url)));
  assert.equal(link, loopDir);
  const pkg = JSON.parse(readFileSync(join(loopDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "@devos/build-loop");
  assert.equal(pkg.exports["."].default, "./dist/index.js");
  // every runtime condition of the "." export (walked the way Node does, nested conditions included; `types` is not a runtime
  // condition) must target the same file, so an `import` or `node` condition ahead of `default` cannot point elsewhere
  const targets = [];
  const walk = (v, key) => {
    if (typeof v === "string") { if (key !== "types") targets.push(v); }
    else if (Array.isArray(v)) v.forEach((x) => walk(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(pkg.exports["."], ".");
  assert.ok(targets.length >= 1);
  for (const t of targets) assert.equal(t, "./dist/index.js");
  // the private build compiles the same tsconfig to a sibling directory, so its index.js is the same relative file
  assert.equal(basename(process.env.DEVOS_BUILD_LOOP_ENTRY), "index.js");
  assert.equal(dirname(dirname(process.env.DEVOS_BUILD_LOOP_ENTRY)), loopDir);
});

test("with the override unset, the port loads the package by its default specifier @devos/build-loop (a resolve hook maps that name to this run's private build)", async () => {
  // Always runs, reads no shared dist: the child never sets DEVOS_BUILD_LOOP_ENTRY, so build-loop-port.ts takes its default branch
  // (`import("@devos/build-loop")`); the hook answers only that exact specifier, with the private build the helper compiled.
  const { execFileSync } = await import("node:child_process");
  const hook = "export async function resolve(s, c, next) { if (s === '@devos/build-loop') return { url: process.env.PRIVATE_ENTRY_URL, shortCircuit: true }; return next(s, c); }";
  const reg = `import { register } from 'node:module'; register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hook)}));`;
  const { pathToFileURL } = await import("node:url");
  const env = { ...process.env, PRIVATE_ENTRY_URL: pathToFileURL(process.env.DEVOS_BUILD_LOOP_ENTRY).href };
  delete env.DEVOS_BUILD_LOOP_ENTRY;
  delete env.NODE_OPTIONS;
  const port = new URL("../dist/build-loop-port.js", import.meta.url).href;
  const out = execFileSync(process.execPath, ["--input-type=module", "--import", `data:text/javascript,${encodeURIComponent(reg)}`, "-e", `import(${JSON.stringify(port)}).then((m) => console.log(typeof m.createSchedule, typeof m.hold))`], { env, encoding: "utf8", timeout: 60000 });
  assert.equal(out.trim(), "function function");
});

const { startNext, resume, setPreflight, LaneError } = L;
// Rule 16h: callers hand over JSON text. These helpers write the test's plain values as text; the hostile cases below
// call L.openPhase and L.runEnded directly with caller objects.
const text = (v) => (v === undefined ? undefined : JSON.stringify(v));
const openPhase = (p, plan, options) => L.openPhase(text(p), text(plan), text(options));
const runEnded = (lane, t, history, config, options) => L.runEnded(lane, text(t), text(history), text(config), text(options));

const mod = (id, ...dependsOn) => ({ id, dependsOn });
const code = (c) => (e) => e instanceof LaneError && e.code === c;
const project = (projectId, extra = {}) => ({ projectId, phase: 3, preflightOpen: true, previousGateOpen: true, ...extra });
const failed = (runId, errorType = "internal") => ({ runId, status: "failed", model: "claude-sonnet-5-5", errorType, errors: [`${runId} failed`] });
const task = (moduleId) => ({ taskId: `t-${moduleId}`, moduleId, role: "builder" });

test("AT11 a forced deadlock on one task frees its lane, the next ready task starts in it, and its dependents are blocked", () => {
  // a -> c; b and d independent. Two lanes: a and b run.
  let { lane, assignments } = startNext(openPhase(project("p1"), { modules: [mod("a"), mod("b"), mod("c", "a"), mod("d")] }));
  assert.deepEqual(assignments.map((x) => [x.lane, x.moduleId]), [[1, "a"], [2, "b"]]);

  // Two failures run again on the same lane (Sonnet, Sonnet, then Opus with the handoff).
  let r = runEnded(lane, task("a"), [failed("r1")]);
  assert.deepEqual(r.actions.map((x) => [x.type, x.attempt, x.route?.tier]), [["queue_run", 2, "sonnet"]]);
  r = runEnded(r.lane, task("a"), [failed("r1"), failed("r2")]);
  assert.equal(r.actions[0].route.tier, "opus");
  assert.equal(r.actions[0].handoff.failedAttempts.length, 2);
  assert.deepEqual(r.lane.schedule.lanes, ["a", "b"], "a failed attempt keeps the lane");

  // The third counted failure deadlocks: technical, so runner resolution and no card; the lane moves on.
  r = runEnded(r.lane, task("a"), [failed("r1"), failed("r2"), failed("r3")]);
  assert.deepEqual(r.actions.map((x) => x.type), ["runner_resolution", "next_ready"]);
  assert.equal(r.actions[0].attempts, 3);
  assert.doesNotMatch(r.actions[0].reason, /r3 failed/, "no model text in the reason");
  assert.equal(r.lane.schedule.status.c, "blocked");
  const n = startNext(r.lane);
  assert.deepEqual(n.assignments.map((x) => [x.lane, x.moduleId]), [[1, "d"]], "the freed lane starts the next ready task");
  assert.ok(Object.isFrozen(n.lane) && Object.isFrozen(n.assignments));

  // Rule 17d (Codex PR452-r1): 1 001 counted failures still deadlock (M3.2 takes at most 1 000; the reason keeps the count).
  const fresh = () => startNext(openPhase(project("p2"), { modules: [mod("a"), mod("b")] }, { lanes: 1 })).lane;
  const many = Array.from({ length: 1001 }, (_, i) => failed(`f${i}`));
  const big = runEnded(fresh(), task("a"), many);
  assert.deepEqual(big.actions.map((x) => x.type), ["runner_resolution", "next_ready"]);
  assert.equal(big.actions[0].attempts, 1000);
  assert.match(big.actions[0].reason, /^1001 counted failed attempts/);
  // A run whose end could not be accepted is never queued: at 10 000 runs the task deadlocks and frees its lane.
  const lim = (i) => ({ runId: `l${i}`, status: "limit_hit", model: "claude-sonnet-5-5", errorType: "timeout" });
  const stops = (n) => Array.from({ length: n }, (_, i) => lim(i));
  const under = runEnded(fresh(), task("a"), [...stops(9998), failed("x1")]);
  assert.deepEqual(under.actions.map((x) => [x.type, x.attempt]), [["queue_run", 2]], "9 999 runs: the next end still fits");
  const at = runEnded(fresh(), task("a"), [...stops(9999), failed("x1")]);
  assert.deepEqual(at.actions.map((x) => x.type), ["runner_resolution", "next_ready"]);
  assert.match(at.actions[0].reason, /rule 17d/);
  assert.equal(at.lane.schedule.status.a, "deadlocked");
});

test("AT12 a budget stop pauses only that project; a cancelled run is held and a run limit only reported", () => {
  const plan = { modules: [mod("a"), mod("b"), mod("c")] };
  let p1 = startNext(openPhase(project("p1"), plan)).lane;
  let p2 = startNext(openPhase(project("p2"), plan)).lane;

  // A budget stop on p1's module a: p1 is paused, p2 is untouched.
  const stop = { runId: "r1", status: "limit_hit", model: "claude-sonnet-5-5", errorType: "budget_exceeded" };
  let r = runEnded(p1, task("a"), [stop]);
  assert.deepEqual(r.actions, [{ type: "pause_project", projectId: "p1", moduleId: "a", runId: "r1", reason: "budget_exceeded" }]);
  p1 = r.lane;
  assert.deepEqual(p1.paused, ["budget_exceeded"]);
  assert.deepEqual(p2.paused, []);

  // p1's other running module ends a failed attempt: it waits; nothing new starts in p1.
  r = runEnded(p1, task("b"), [failed("q1")]);
  assert.deepEqual(r.actions, [{ type: "wait_resume", moduleId: "b" }]);
  p1 = r.lane;
  p1 = runEnded(p1, task("b"), [failed("q1")]).lane; // the same end reported twice keeps one idle entry for b
  assert.deepEqual(p1.idle, [{ moduleId: "a", cause: "budget_exceeded", pauseCleared: false }, { moduleId: "b", cause: "pause", pauseCleared: false }]);
  const done = runEnded(p2, task("a"), [{ runId: "s1", status: "succeeded", model: "claude-sonnet-5-5" }]);
  assert.deepEqual(startNext(done.lane).assignments.map((x) => x.moduleId), ["c"], "p2 still starts tasks");

  // Once the budget is raised, both waiting modules are decided again; the stopped one runs attempt 1 again.
  const res = resume(p1, "budget_exceeded", undefined, "r1");
  assert.deepEqual(res.actions, [{ type: "redecide", moduleId: "a", pauseCleared: true }, { type: "redecide", moduleId: "b", pauseCleared: false }, { type: "next_ready" }]);
  assert.deepEqual(res.lane.paused, []);
  const again = runEnded(res.lane, task("a"), [stop], undefined, { pauseCleared: true });
  assert.deepEqual(again.actions.map((x) => [x.type, x.attempt, x.route.tier]), [["queue_run", 1, "sonnet"]]);

  // A run cancelled by the run engine is held, not retried or counted, and its lane moves on.
  let q = startNext(openPhase(project("p4"), plan)).lane;
  const c = runEnded(q, task("a"), [{ runId: "c1", status: "cancelled", model: "claude-sonnet-5-5", errorType: "cancelled" }]);
  assert.deepEqual(c.actions, [{ type: "cancelled", moduleId: "a" }, { type: "next_ready" }]);
  assert.equal(c.lane.schedule.status.a, "held");

  // A run limit keeps the lane and only reports the limit.
  q = startNext(openPhase(project("p5"), plan)).lane;
  const l = runEnded(q, task("a"), [{ runId: "m1", status: "limit_hit", model: "claude-sonnet-5-5", errorType: "timeout" }]);
  assert.deepEqual(l.actions, [{ type: "report_limit", moduleId: "a", errorType: "timeout" }]);
  assert.deepEqual(l.lane.idle, [{ moduleId: "a", cause: "run_limit", pauseCleared: false }]);
  assert.deepEqual(l.lane.schedule.lanes, q.schedule.lanes, "the lane is kept");
});

test("AT14 no next-phase task starts while the previous milestone is open; preflight gates every start; caller objects are never read", () => {
  const plan = { modules: [mod("a")] };
  assert.throws(() => openPhase(project("p1", { phase: 4, previousGateOpen: false }), plan), code("gate_pending"));
  const open = openPhase(project("p1", { phase: 4, previousGateOpen: true }), plan);
  assert.equal(open.phase, 4);

  // Preflight not approved: nothing starts until it is.
  const pending = openPhase(project("p1", { preflightOpen: false }), plan);
  assert.deepEqual(startNext(pending).assignments, []);
  const ok = setPreflight(pending, true);
  assert.deepEqual(ok.actions, [{ type: "next_ready" }]);
  assert.deepEqual(startNext(ok.lane).assignments.map((x) => x.moduleId), ["a"]);
  assert.deepEqual(startNext(setPreflight(pending, false).lane).assignments, []);

  // Bad input and hand-built state are refused with typed errors.
  for (const bad of [project("p1", { phase: -1 }), project("p1", { phase: 1.5 }), project("p1", { preflightOpen: "approved" }), project("p1", { previousGateOpen: "yes" }), project("../x"), null, []]) {
    assert.throws(() => openPhase(bad, plan), code("bad_input"));
  }
  assert.throws(() => L.openPhase(text(project("p1")), "{not json"), code("bad_input"), "the plan is JSON text");
  // Rule 16 for the plan and options (Codex PR452-r1): any key M3.2 would ignore, a `__proto__` key included, is refused.
  for (const [pl, op] of [
    [{ ...plan, extra: 1 }, undefined],
    [{ modules: [{ ...mod("a"), extra: 1 }] }, undefined],
    [plan, { lanes: 2, extra: 1 }],
  ]) assert.throws(() => openPhase(project("p1"), pl, op), code("bad_input"));
  for (const [pt, ot] of [
    ['{"modules":[{"id":"a","dependsOn":[]}],"__proto__":{}}', undefined],
    ['{"modules":[{"id":"a","dependsOn":[],"__proto__":{}}]}', undefined],
    [text(plan), '{"lanes":2,"__proto__":{}}'],
  ]) assert.throws(() => L.openPhase(text(project("p1")), pt, ot), code("bad_input"));
  assert.throws(() => openPhase(project("p1"), { modules: [] }), (e) => e.name === "PlanError" && e.code === "bad_input", "M3.2 checks the plan's shape (its error passes through)");
  assert.throws(() => startNext({ ...open }), code("bad_state"));
  assert.throws(() => resume(null, "budget_exceeded"), code("bad_state"));
  assert.throws(() => resume(open, "maybe"), code("bad_input"));
  const started = startNext(open).lane;
  assert.throws(() => runEnded(started, { ...task("a"), moduleId: "zz" }, [failed("n0")]), code("bad_input"));
  assert.throws(() => runEnded(started, { ...task("a"), taskId: 7 }, [failed("n0")]), code("bad_input"));
  assert.throws(() => runEnded(started, task("a"), [failed("n0")], undefined, { pauseCleared: "yes" }), code("bad_input"));
  assert.throws(() => runEnded(open, task("a"), [failed("n1")]), code("bad_state"), "a module that is not running");
  // Bad histories give typed errors.
  for (const h of [null, {}, [null], [{ runId: "r1", status: "failed", model: "m", errorType: { x: 1 } }], [{ runId: { x: 1 }, status: "failed", model: "m" }], [{ runId: "r1", status: "failed", model: "m", errors: [{ x: 1 }] }], [{ runId: "r1", status: "weird", model: "m" }]]) {
    assert.throws(() => runEnded(started, task("a"), h), code("bad_input"));
  }
  assert.throws(() => runEnded(started, task("a"), [failed("n0")], null), code("bad_input"));
  assert.throws(() => runEnded(started, { ...task("a"), role: "boss" }, [failed("n0")]), code("bad_input"));
  const errs = ["e1"];
  const rec = { runId: "r1", status: "failed", model: "claude-sonnet-5-5", errorType: "internal", errors: errs };
  const q = runEnded(started, task("a"), [rec]);
  assert.equal(q.actions[0].type, "queue_run");
  assert.ok(!Object.isFrozen(errs) && !Object.isFrozen(rec), "caller objects are never frozen");
  assert.notEqual(q.actions[0].handoff.failedAttempts[0].errors, errs);
  assert.throws(() => setPreflight(open, "approved"), code("bad_input"));
  // Extra keys anywhere in the task, options or history are refused.
  for (const [tk, h, o] of [
    [{ ...task("a"), extra: 1 }, [rec], {}],
    [task("a"), [{ ...rec, sessionId: "s" }], {}],
    [task("a"), [rec], { pauseCleared: false, zz: 1 }],
  ]) assert.throws(() => runEnded(started, tk, h, undefined, o), code("bad_input"));
  // Rule 16h: a caller object is never read, at any entry point. Getters, Proxy traps and conversion methods never run.
  let got = 0;
  const trap = new Proxy({}, { get() { got++; return "x"; }, ownKeys() { got++; return []; } });
  const getter = { get projectId() { got++; return "p1"; }, toString() { got++; return "{}"; }, toJSON() { got++; return {}; } };
  const rev = Proxy.revocable({}, {});
  rev.revoke();
  for (const obj of [trap, getter, rev.proxy, new String("{}"), [rec], { ...task("a") }]) {
    assert.throws(() => L.openPhase(obj, text(plan)), code("bad_input"));
    assert.throws(() => L.openPhase(text(project("p1")), obj), code("bad_input"));
    assert.throws(() => L.openPhase(text(project("p1")), text(plan), obj), code("bad_input"));
    assert.throws(() => L.runEnded(started, obj, text([rec])), code("bad_input"));
    assert.throws(() => L.runEnded(started, text(task("a")), obj), code("bad_input"));
    assert.throws(() => L.runEnded(started, text(task("a")), text([rec]), obj), code("bad_input"));
    assert.throws(() => L.runEnded(started, text(task("a")), text([rec]), undefined, obj), code("bad_input"));
  }
  assert.equal(got, 0, "no caller getter, trap or conversion method ran");
});

test("AT12 pause causes are kept apart and a raised run limit survives a pause (pre-review)", () => {
  const plan = { modules: [mod("a"), mod("b"), mod("c")] };
  const deny = (id) => ({ runId: id, status: "failed", model: "claude-sonnet-5-5", errorType: "policy_denied" });
  const budget = (id) => ({ runId: id, status: "limit_hit", model: "claude-sonnet-5-5", errorType: "budget_exceeded" });
  const limit = { runId: "l1", status: "limit_hit", model: "claude-sonnet-5-5", errorType: "timeout" };
  let lane = startNext(openPhase(project("p1", { phase: 1 }), plan, { lanes: 3 })).lane;

  // a stops at a run limit, b on a policy denial, c on the budget.
  lane = runEnded(lane, task("a"), [limit]).lane;
  lane = runEnded(lane, task("b"), [deny("d1")]).lane;
  lane = runEnded(lane, task("c"), [budget("u1")]).lane;
  assert.deepEqual(lane.paused, ["budget_exceeded", "policy_denied"]);

  // The run limit is raised while paused: a waits and keeps pauseCleared.
  let r = runEnded(lane, task("a"), [limit], undefined, { pauseCleared: true });
  assert.deepEqual(r.actions, [{ type: "wait_resume", moduleId: "a" }]);
  lane = r.lane;

  // Only the policy card is approved: nothing is decided again while the budget is still exceeded.
  r = resume(lane, "policy_denied", "b", "d1");
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.lane.paused, ["budget_exceeded"]);
  assert.deepEqual(startNext(r.lane).assignments, []);
  // Then the budget is raised: all three are decided again, each with the pauseCleared its own stop needs.
  r = resume(r.lane, "budget_exceeded", undefined, "u1");
  assert.deepEqual(r.actions, [
    { type: "redecide", moduleId: "a", pauseCleared: true },
    { type: "redecide", moduleId: "b", pauseCleared: true },
    { type: "redecide", moduleId: "c", pauseCleared: true },
    { type: "next_ready" },
  ]);
  const a = runEnded(r.lane, task("a"), [limit], undefined, { pauseCleared: true });
  assert.deepEqual(a.actions.map((x) => [x.type, x.attempt]), [["queue_run", 1]], "the raised limit was not forgotten");
  assert.deepEqual(resume(r.lane, "budget_exceeded", undefined, "u1").actions, [], "resuming a cause that is not open does nothing");
  assert.throws(() => resume(r.lane, "policy_denied"), code("bad_input"), "a policy denial is resolved per module");
  assert.throws(() => resume(r.lane, "budget_exceeded", "a", "u1"), code("bad_input"), "a budget stop is resolved for the project");
  assert.throws(() => resume(r.lane, "budget_exceeded"), code("bad_input"), "the stop's run id is required (rule 17)");

  // Two denials, two cards: approving b's card leaves c stopped and the project paused.
  lane = startNext(openPhase(project("p9"), plan, { lanes: 3 })).lane;
  lane = runEnded(lane, task("b"), [deny("b1")]).lane;
  lane = runEnded(lane, task("c"), [deny("c1")]).lane;
  r = resume(lane, "policy_denied", "b", "b1");
  assert.deepEqual(r.actions, []);
  assert.deepEqual(r.lane.paused, ["policy_denied"]);
  assert.deepEqual(r.lane.idle, [{ moduleId: "b", cause: "pause", pauseCleared: true }, { moduleId: "c", cause: "policy_denied", pauseCleared: false }]);
  // A duplicate of b's stopped run's end after its card was approved does not re-open the stop.
  const dup = runEnded(r.lane, task("b"), [deny("b1")]);
  assert.deepEqual(dup.actions, [], "it waits on the open denial with its clearance kept, same state");
  assert.equal(dup.lane, r.lane);
  assert.deepEqual(dup.lane.idle.find((w) => w.moduleId === "b"), { moduleId: "b", cause: "pause", pauseCleared: true });
  // A budget stop is project state: a later end of the module that hit it does not lift it.
  lane = startNext(openPhase(project("p10"), { modules: [mod("a"), mod("b"), mod("c"), mod("d")] }, { lanes: 3 })).lane;
  lane = runEnded(lane, task("a"), [budget("u9")]).lane;
  lane = runEnded(lane, task("b"), [failed("f9")]).lane; // waits on the pause
  // Rule 17e: an idle module has no run in flight, so a later end for it (a cancel included) is ignored and the stop stays.
  const cx = runEnded(lane, task("a"), [budget("u9"), { runId: "x9", status: "cancelled", model: "claude-sonnet-5-5", errorType: "cancelled" }]);
  assert.equal(cx.lane, lane);
  assert.deepEqual(cx.lane.paused, ["budget_exceeded"]);
  // Rule 17f: the stopped run reported again with another end is refused, so it can never clear the stop; the same end is ignored (rule 17e).
  for (const changed of [failed("u9"), { runId: "u9", status: "succeeded", model: "claude-sonnet-5-5" }, { runId: "u9", status: "cancelled", model: "claude-sonnet-5-5", errorType: "cancelled" }]) {
    assert.throws(() => runEnded(lane, task("a"), [changed]), code("bad_input"));
  }
  const same = runEnded(lane, task("a"), [budget("u9")]);
  assert.deepEqual(same.actions, []);
  assert.equal(same.lane, lane);
  let pd = runEnded(startNext(openPhase(project("p20"), plan)).lane, task("a"), [deny("pd1")]).lane;
  assert.throws(() => runEnded(pd, task("a"), [failed("pd1")]), code("bad_input"), "a changed record never clears an unanswered denial");
  assert.deepEqual(pd.paused, ["policy_denied"]);
  // Only resolving the budget lifts it: b is decided again and free lanes are filled.
  const rb = resume(lane, "budget_exceeded", undefined, "u9");
  assert.deepEqual(rb.actions, [{ type: "redecide", moduleId: "a", pauseCleared: true }, { type: "redecide", moduleId: "b", pauseCleared: false }, { type: "next_ready" }]);
  assert.deepEqual(rb.lane.paused, []);

  // A late duplicate of a stopped end, after the module's next run was queued, is ignored.
  lane = startNext(openPhase(project("p11"), plan)).lane;
  lane = runEnded(lane, task("a"), [budget("u7")]).lane;
  const rr = resume(lane, "budget_exceeded", undefined, "u7");
  const q2 = runEnded(rr.lane, task("a"), [budget("u7")], undefined, { pauseCleared: true });
  assert.deepEqual(q2.actions.map((x) => [x.type, x.attempt]), [["queue_run", 1]]);
  const late = runEnded(q2.lane, task("a"), [budget("u7")]);
  assert.deepEqual(late.actions, []);
  assert.equal(late.lane, q2.lane, "the duplicate neither re-opens the stop nor marks the running module idle");
  // The same stop again while still stopped raises no second card; an empty history for a running module is refused.
  const again = runEnded(lane, task("a"), [budget("u7")]);
  assert.deepEqual(again.actions, []);
  assert.equal(again.lane, lane);
  assert.throws(() => runEnded(q2.lane, task("a"), []), code("bad_input"));

});

test("AT12 a stale or replayed end never clears a stop; preflight gates a retry; config is JSON text (Codex PR446-r1, rule 16h)", () => {
  const plan = { modules: [mod("a"), mod("b"), mod("c")] };
  const deny = (id) => ({ runId: id, status: "failed", model: "claude-sonnet-5-5", errorType: "policy_denied" });
  const budgetStop = (id) => ({ runId: id, status: "limit_hit", model: "claude-sonnet-5-5", errorType: "budget_exceeded" });

  // r1 fails, r2 stops on a policy denial; replaying r1's end with its original history is ignored.
  let lane = startNext(openPhase(project("p1"), plan)).lane;
  lane = runEnded(lane, task("a"), [failed("r1")]).lane;
  const stop = runEnded(lane, task("a"), [failed("r1"), deny("r2")]);
  assert.deepEqual(stop.actions, [{ type: "pause_project", projectId: "p1", moduleId: "a", runId: "r2", reason: "policy_denied" }]);
  const replay = runEnded(stop.lane, task("a"), [failed("r1")]);
  assert.deepEqual(replay.actions, []);
  assert.equal(replay.lane, stop.lane, "the replay neither replaces the denial nor clears the pause");
  assert.deepEqual(startNext(replay.lane).assignments, []);
  // An older end that was never processed (its newer end was) is ignored too: its history lacks the newer run.
  lane = startNext(openPhase(project("p2"), plan)).lane;
  const newer = runEnded(lane, task("a"), [failed("x1"), deny("x2")]);
  const older = runEnded(newer.lane, task("a"), [failed("x1")]);
  assert.deepEqual(older.actions, []);
  assert.equal(older.lane, newer.lane);
  assert.deepEqual(older.lane.paused, ["policy_denied"]);
  // The stopped run's own end is still a redecision once its card is answered.
  const ans = resume(newer.lane, "policy_denied", "a", "x2");
  const re = runEnded(ans.lane, task("a"), [failed("x1"), deny("x2")]);
  assert.deepEqual(re.actions.map((x) => [x.type, x.attempt]), [["queue_run", 2]]);

  // Preflight returns to pending while a runs: its failed run waits instead of queueing; approval decides it again.
  lane = startNext(openPhase(project("p3"), plan)).lane;
  const pend = setPreflight(lane, false);
  assert.deepEqual(pend.actions, []);
  const w = runEnded(pend.lane, task("a"), [failed("y1")]);
  assert.deepEqual(w.actions, [{ type: "wait_resume", moduleId: "a" }]);
  assert.deepEqual(w.lane.idle, [{ moduleId: "a", cause: "pause", pauseCleared: false }]);
  const wDup = runEnded(w.lane, task("a"), [failed("y1")]);
  assert.deepEqual(wDup.actions, [], "the same end again while still waiting changes nothing");
  assert.equal(wDup.lane, w.lane);
  assert.deepEqual(startNext(w.lane).assignments, []);
  const ap = setPreflight(w.lane, true);
  assert.deepEqual(ap.actions, [{ type: "redecide", moduleId: "a", pauseCleared: false }, { type: "next_ready" }]);
  const go = runEnded(ap.lane, task("a"), [failed("y1")]);
  assert.deepEqual(go.actions.map((x) => [x.type, x.attempt]), [["queue_run", 2]]);
  // Approving the preflight while a pause cause is open decides nothing yet.
  const paused = runEnded(startNext(openPhase(project("p4"), plan)).lane, task("a"), [deny("z1")]).lane;
  const pp = setPreflight(setPreflight(paused, false).lane, true);
  assert.deepEqual(pp.actions, []);

  // Config: unknown keys and wrong JSON types are refused before any value is used.
  const started = startNext(openPhase(project("p6"), plan)).lane;
  for (const cfg of [{ extra: 1 }, { models: [] }, { roles: [] }, { deadlockAttempts: "3" }, null]) {
    assert.throws(() => runEnded(started, task("a"), [failed("c1")], cfg), code("bad_input"));
  }
  const fine = runEnded(started, task("a"), [failed("c1")], { models: { sonnet: "sonnet-x" }, deadlockAttempts: 3 });
  assert.equal(fine.actions[0].route.model, "sonnet-x");
  assert.throws(() => runEnded(started, task("a"), [failed("c1")], { models: { sonnet: "" } }), (e) => e.name === "RouterConfigError");

  // pauseCleared from the caller never lifts a policy stop; only its card's resume does. A repeated run limit reports once.
  const den = runEnded(startNext(openPhase(project("p8"), plan)).lane, task("a"), [deny("d1")]).lane;
  const forced = runEnded(den, task("a"), [deny("d1")], undefined, { pauseCleared: true });
  assert.deepEqual(forced.actions, []);
  assert.deepEqual(forced.lane.paused, ["policy_denied"]);
  const lim = { runId: "m1", status: "limit_hit", model: "claude-sonnet-5-5", errorType: "timeout" };
  const l1 = runEnded(startNext(openPhase(project("p12"), plan)).lane, task("a"), [lim]);
  assert.deepEqual(l1.actions, [{ type: "report_limit", moduleId: "a", errorType: "timeout" }]);
  assert.deepEqual(runEnded(l1.lane, task("a"), [lim]).actions, []);

  // A fresh stop is never resolved by the caller's pauseCleared; only a redecision after resume can be.
  const freshLane = startNext(openPhase(project("p13"), plan)).lane;
  assert.deepEqual(runEnded(freshLane, task("a"), [deny("e1")], undefined, { pauseCleared: true }).actions, [{ type: "pause_project", projectId: "p13", moduleId: "a", runId: "e1", reason: "policy_denied" }]);
  const fb = runEnded(freshLane, task("a"), [{ runId: "e2", status: "limit_hit", model: "claude-sonnet-5-5", errorType: "budget_exceeded" }], undefined, { pauseCleared: true });
  assert.deepEqual(fb.lane.paused, ["budget_exceeded"]);
  // A repeated run id in one history is refused; the deadlock reason names the last counted failure's type.
  assert.throws(() => runEnded(freshLane, task("a"), [failed("g1"), failed("g1")]), code("bad_input"));
  const dl = runEnded(freshLane, task("a"), [failed("h1"), failed("h2", "timeout"), failed("h3", "sandbox_error"), { runId: "h4", status: "failed", model: "claude-sonnet-5-5" }]);
  assert.match(dl.actions[0].reason, /last error type sandbox_error$/);

  // Codex PR446-r2: a policy approval is for one card (its run); a replayed approval of an earlier card clears nothing.
  let pc = startNext(openPhase(project("p14"), plan)).lane;
  pc = runEnded(pc, task("a"), [deny("pa")]).lane;
  assert.throws(() => resume(pc, "policy_denied", "a"), code("bad_input"), "the card's run id is required");
  pc = resume(pc, "policy_denied", "a", "pa").lane;
  pc = runEnded(pc, task("a"), [deny("pa")]).lane; // redecision: queues attempt 1 again
  const second = runEnded(pc, task("a"), [deny("pa"), deny("pb")]);
  assert.deepEqual(second.actions.map((x) => x.type), ["pause_project"]);
  const replayed = resume(second.lane, "policy_denied", "a", "pa");
  assert.deepEqual(replayed.actions, []);
  assert.equal(replayed.lane, second.lane);
  assert.deepEqual(resume(second.lane, "policy_denied", "a", "pb").lane.paused, []);
  // A fresh end never inherits a stored clearance: a cleared module waiting on pending preflight that then reports a budget stop stops the project.
  let fc = startNext(openPhase(project("p15"), plan)).lane;
  fc = runEnded(fc, task("a"), [budgetStop("fa")]).lane;
  fc = setPreflight(resume(fc, "budget_exceeded", undefined, "fa").lane, false).lane;
  fc = runEnded(fc, task("a"), [budgetStop("fa")]).lane; // redecision while preflight is pending: waits, cleared
  assert.deepEqual(fc.idle, [{ moduleId: "a", cause: "pause", pauseCleared: true }]);
  // Rule 17e (Codex PR452-r2): an idle module has no run in flight, so an unseen end for it is ignored.
  const fresh2 = runEnded(fc, task("a"), [budgetStop("fa"), budgetStop("fb")]);
  assert.deepEqual(fresh2.actions, []);
  assert.equal(fresh2.lane, fc);
  // An unanswered denial is never cleared by a later end of the same task: only its card's resume clears it.
  let dn = startNext(openPhase(project("p19"), plan)).lane;
  dn = runEnded(dn, task("a"), [deny("dr1")]).lane;
  const later2 = runEnded(dn, task("a"), [deny("dr1"), failed("dr2")]);
  assert.deepEqual(later2.actions, []);
  assert.equal(later2.lane, dn);
  assert.deepEqual(later2.lane.paused, ["policy_denied"]);
  // Rule 17e (Codex PR454-r1): an unseen end that does not extend the processed runs is ignored too, never an error.
  const alone = runEnded(dn, task("a"), [failed("dr3")]);
  assert.deepEqual(alone.actions, []);
  assert.equal(alone.lane, dn);
  assert.deepEqual(startNext(later2.lane).assignments, []);
  // Rule 17c (Codex PR446-r3): a budget resume names its stop. Stop A is resumed; a later stop B is not cleared by a replay of A's resume.
  let bs = startNext(openPhase(project("p16"), plan, { lanes: 2 })).lane;
  bs = runEnded(bs, task("a"), [budgetStop("ba")]).lane;
  assert.deepEqual(bs.budgetStops, ["ba"]);
  bs = resume(bs, "budget_exceeded", undefined, "ba").lane;
  bs = runEnded(bs, task("a"), [budgetStop("ba")], undefined, { pauseCleared: true }).lane; // queued again
  const stopB = runEnded(bs, task("b"), [budgetStop("bb")]);
  assert.deepEqual(stopB.actions, [{ type: "pause_project", projectId: "p16", moduleId: "b", runId: "bb", reason: "budget_exceeded" }]);
  const replayA = resume(stopB.lane, "budget_exceeded", undefined, "ba");
  assert.deepEqual(replayA.actions, [], "a replayed resume of an earlier stop clears nothing");
  assert.equal(replayA.lane, stopB.lane);
  assert.deepEqual(startNext(replayA.lane).assignments, [], "the project stays paused");
  const answerB = resume(stopB.lane, "budget_exceeded", undefined, "bb");
  assert.deepEqual(answerB.lane.paused, []);
  assert.deepEqual(answerB.actions, [{ type: "redecide", moduleId: "b", pauseCleared: true }, { type: "next_ready" }]);
  // Rule 17c (Codex PR448-r3): a second budget stop joins the open one with its own card; any card of the stop
  // resolves the whole stop, and every card of it answered afterwards (or replayed) matches nothing.
  let jn = startNext(openPhase(project("p18"), plan, { lanes: 2 })).lane;
  jn = runEnded(jn, task("a"), [budgetStop("ja")]).lane;
  const join = runEnded(jn, task("b"), [budgetStop("jb")]);
  assert.deepEqual(join.actions, [{ type: "pause_project", projectId: "p18", moduleId: "b", runId: "jb", reason: "budget_exceeded" }]);
  assert.deepEqual(join.lane.budgetStops, ["ja", "jb"]);
  assert.deepEqual(resume(join.lane, "budget_exceeded", undefined, "zz").actions, [], "a run outside the stop resolves nothing");
  const viaB = resume(join.lane, "budget_exceeded", undefined, "jb");
  assert.deepEqual(viaB.lane.paused, []);
  assert.deepEqual(viaB.lane.budgetStops, []);
  assert.deepEqual(viaB.actions, [{ type: "redecide", moduleId: "a", pauseCleared: true }, { type: "redecide", moduleId: "b", pauseCleared: true }, { type: "next_ready" }]);
  assert.deepEqual(resume(join.lane, "budget_exceeded", undefined, "ja").lane.paused, [], "the opening run's card resolves it too");
  // After the stop is resolved, a later stop C is not cleared by the stale card of A or B.
  let later = runEnded(viaB.lane, task("a"), [budgetStop("ja")], undefined, { pauseCleared: true }).lane;
  later = runEnded(later, task("a"), [budgetStop("ja"), budgetStop("jc")]).lane;
  assert.deepEqual(later.budgetStops, ["jc"]);
  for (const stale of ["ja", "jb"]) assert.deepEqual(resume(later, "budget_exceeded", undefined, stale).actions, [], "a stale card clears no later stop");
  // Rule 17c(b): the lane takes ADR-0012 CR-c's effective preflightOpen, never the raw intake state.
  assert.throws(() => openPhase(project("p17", { preflightOpen: undefined, preflight: "approved" }), plan), code("bad_input"));
  assert.throws(() => setPreflight(bs, "approved"), code("bad_input"));
  // A configured model longer than a run record's model bound is refused, so a queued run's end is never refused.
  assert.throws(() => runEnded(started, task("a"), [failed("c1")], { models: { sonnet: "s".repeat(201) } }), code("bad_input"));
  assert.equal(runEnded(started, task("a"), [failed("c1")], { models: { sonnet: "s".repeat(200) } }).actions[0].route.model, "s".repeat(200));
});

test("AT12 a run has one end: a decided run reported again with another end is refused, and every no-op comes before a bound (rule 17f, Codex PR452-r3)", () => {
  const plan = { modules: [mod("a")] };
  const limit = (id) => ({ runId: id, status: "limit_hit", model: "claude-sonnet-5-5", errorType: "timeout" });
  const deny = (id) => ({ runId: id, status: "failed", model: "claude-sonnet-5-5", errorType: "policy_denied" });
  // A run limit waits for its redecision with pauseCleared; the same run reported as a technical failure is refused,
  // so no run is queued before the limit is raised and the ladder does not move.
  let lane = startNext(openPhase(project("p20"), plan)).lane;
  const hit = runEnded(lane, task("a"), [limit("l1")]);
  assert.deepEqual(hit.actions, [{ type: "report_limit", moduleId: "a", errorType: "timeout" }]);
  lane = hit.lane;
  assert.throws(() => runEnded(lane, task("a"), [failed("l1")]), code("bad_input"), "a changed end of a decided run is refused");
  assert.throws(() => runEnded(lane, task("a"), [failed("l1")], undefined, { pauseCleared: true }), code("bad_input"));
  const again = runEnded(lane, task("a"), [limit("l1")]);
  assert.deepEqual(again.actions, [], "the same limit on the same run reports nothing new");
  assert.equal(again.lane, lane);
  const raised = runEnded(lane, task("a"), [limit("l1")], undefined, { pauseCleared: true });
  assert.deepEqual(raised.actions.map((x) => [x.type, x.attempt]), [["queue_run", 1]], "once raised, attempt 1 runs again");
  // An earlier run of the history is held to its decided end too, so a changed count can never move the ladder.
  const f1 = runEnded(raised.lane, task("a"), [limit("l1"), failed("f1")]);
  assert.deepEqual(f1.actions.map((x) => [x.type, x.attempt]), [["queue_run", 2]]);
  assert.throws(() => runEnded(f1.lane, task("a"), [limit("l1"), { ...failed("f1"), status: "succeeded", errorType: undefined }, failed("f2")]), code("bad_input"));
  // A history that leaves out, reorders or inserts a processed run could change the count: refused (pre-review).
  let lad = startNext(openPhase(project("p22"), plan)).lane;
  lad = runEnded(lad, task("a"), [failed("g1")]).lane;
  lad = runEnded(lad, task("a"), [failed("g1"), failed("g2")]).lane; // attempt 3 on Opus is queued
  assert.throws(() => runEnded(lad, task("a"), [failed("g2"), failed("g3")]), code("bad_input"), "a dropped run never resets the ladder");
  assert.throws(() => runEnded(lad, task("a"), [failed("g2"), failed("g1"), failed("g3")]), code("bad_input"));
  assert.deepEqual(runEnded(lad, task("a"), [failed("g1"), failed("g2"), failed("g3")]).actions.map((x) => x.type), ["runner_resolution", "next_ready"]);
  const bud = (id) => ({ runId: id, status: "limit_hit", model: "claude-sonnet-5-5", errorType: "budget_exceeded" });
  const st = runEnded(lad, task("a"), [failed("g1"), failed("g2"), bud("g3")]).lane;
  const rs = resume(st, "budget_exceeded", undefined, "g3").lane;
  assert.throws(() => runEnded(rs, task("a"), [bud("g3")]), code("bad_input"), "a truncated redecision is refused");
  assert.throws(() => runEnded(rs, task("a"), [failed("gx"), failed("g1"), failed("g2"), bud("g3")]), code("bad_input"), "an inserted run is refused");
  const ok3 = runEnded(rs, task("a"), [failed("g1"), failed("g2"), bud("g3")]);
  assert.deepEqual(ok3.actions.map((x) => [x.type, x.attempt, x.route.tier]), [["queue_run", 3, "opus"]]);
  // A held module has no run in flight: an end for it is ignored, never an error.
  const held = runEnded(startNext(openPhase(project("p23"), plan)).lane, task("a"), [{ runId: "k1", status: "cancelled", model: "claude-sonnet-5-5", errorType: "cancelled" }]).lane;
  assert.equal(held.schedule.status.a, "held");
  const hl = runEnded(held, task("a"), [failed("k2")]);
  assert.deepEqual(hl.actions, []);
  assert.equal(hl.lane, held);
  const dl = runEnded(startNext(openPhase(project("p24"), plan)).lane, task("a"), [{ runId: "s1", status: "succeeded", model: "claude-sonnet-5-5" }]).lane;
  assert.equal(dl.schedule.status.a, "done");
  assert.equal(runEnded(dl, task("a"), [{ runId: "s1", status: "succeeded", model: "claude-sonnet-5-5" }, failed("s2")]).lane, dl, "a done module ignores a later end");
  // Codex PR452-r3 (low): at 10 000 seen runs, the redecision of an unanswered denial is still a no-op, not an error.
  const many = Array.from({ length: 9_999 }, (_, i) => limit(`h${i}`));
  let full = startNext(openPhase(project("p21"), plan)).lane;
  full = runEnded(full, task("a"), [...many, deny("dz")]).lane;
  assert.equal(Object.keys(full.seen.a).length, 10_000);
  assert.deepEqual(full.paused, ["policy_denied"]);
  const redo = runEnded(full, task("a"), [limit("hx"), ...many.slice(1), deny("dz")]);
  assert.deepEqual(redo.actions, []);
  assert.equal(redo.lane, full);
});
