// M3.6-b1-ii-b acceptance tests (docs/modules/M3.6.md rules 14 and 17d): AT15, ADR-0012 AT12 (CR-c) offline.
import { test } from "node:test";
import assert from "node:assert/strict";
// Dynamic imports, in order: the build helper finishes (it may wait for another test process's build) before the lane
// module, which loads @devos/build-loop's dist at run time, is evaluated (static sibling imports can run concurrently, Codex PR466-r3).
await import("./ensure-build-loop.mjs");
const L = await import("../dist/lanes.js");

const { startNext, resume, contractReopened, contractApproved, LaneError } = L;
const text = (v) => (v === undefined ? undefined : JSON.stringify(v));
const openPhase = (p, plan, options) => L.openPhase(text(p), text(plan), text(options));
const runEnded = (lane, t, history, config, options) => L.runEnded(lane, text(t), text(history), text(config), text(options));

const mod = (id, ...dependsOn) => ({ id, dependsOn });
const code = (c) => (e) => e instanceof LaneError && e.code === c;
const project = (projectId, extra = {}) => ({ projectId, phase: 3, preflightOpen: true, previousGateOpen: true, ...extra });
const failed = (runId, errorType = "internal") => ({ runId, status: "failed", model: "claude-sonnet-5-5", errorType, errors: [`${runId} failed`] });
const task = (moduleId) => ({ taskId: `t-${moduleId}`, moduleId, role: "builder" });
const deny = (id) => ({ runId: id, status: "failed", model: "claude-sonnet-5-5", errorType: "policy_denied" });
const budget = (id) => ({ runId: id, status: "limit_hit", model: "claude-sonnet-5-5", errorType: "budget_exceeded" });
const cancel = (id) => ({ runId: id, status: "cancelled", model: "claude-sonnet-5-5", errorType: "cancelled" });
const lim = (i) => ({ runId: `l${i}`, status: "limit_hit", model: "claude-sonnet-5-5", errorType: "timeout" });
const plan = { modules: [mod("a"), mod("b"), mod("c")] };

test("AT15 a KK comment on one contract cancels and holds only that module; an idle module is held at once; approval unholds it", () => {
  // A KK comment on b's contract: b is cancelled and held; a and c keep going, and c takes b's lane.
  const q = startNext(openPhase(project("p3"), plan)).lane;
  const k = contractReopened(q, "b");
  assert.deepEqual(k.actions, [{ type: "cancel_run", moduleId: "b" }, { type: "next_ready" }]);
  const s = startNext(k.lane);
  assert.deepEqual(s.assignments.map((x) => x.moduleId), ["c"]);
  assert.equal(s.lane.schedule.status.a, "running");
  // b's cancelled run ends: it only completes the hold, and no run is queued for it.
  const e = runEnded(s.lane, task("b"), [failed("x1")]);
  assert.deepEqual(e.actions, []);
  assert.equal(e.lane.schedule.status.b, "held");
  assert.equal(contractApproved(e.lane, "b").lane.schedule.status.b, "pending");
  assert.throws(() => contractReopened(q, Symbol("m")), code("bad_input"));

  // A KK comment on an idle (paused) module: no run is in flight, so it is held at once, with no cancel_run.
  let lane = runEnded(startNext(openPhase(project("p2"), plan)).lane, task("a"), [budget("u2")]).lane;
  const ki = contractReopened(lane, "a");
  assert.deepEqual(ki.actions, [{ type: "next_ready" }]);
  assert.equal(ki.lane.schedule.status.a, "held");
  assert.deepEqual(ki.lane.idle, []);
  assert.equal(contractApproved(ki.lane, "a").lane.schedule.status.a, "pending");
  // The same for a module on a run limit.
  lane = runEnded(startNext(openPhase(project("p4"), plan)).lane, task("a"), [lim(1)]).lane;
  assert.equal(contractReopened(lane, "a").lane.schedule.status.a, "held");

  // A running module whose stale stop was resolved: its run in flight is still cancelled.
  lane = startNext(openPhase(project("p11"), plan)).lane;
  lane = runEnded(lane, task("a"), [budget("u7")]).lane;
  const q2 = runEnded(resume(lane, "budget_exceeded", undefined, "u7").lane, task("a"), [budget("u7")], undefined, { pauseCleared: true });
  assert.deepEqual(contractReopened(q2.lane, "a").actions, [{ type: "cancel_run", moduleId: "a" }, { type: "next_ready" }]);
});

test("AT15 a re-opened module's stop and the budget: a denial closes, a budget stop stays project state, a cancel wins", () => {
  // Two denials; b's card approved, then c's contract re-opened: its stop no longer holds the project, so b is decided again.
  let lane = startNext(openPhase(project("p9"), plan, { lanes: 3 })).lane;
  lane = runEnded(lane, task("b"), [deny("b1")]).lane;
  lane = runEnded(lane, task("c"), [deny("c1")]).lane;
  const r = resume(lane, "policy_denied", "b", "b1");
  const ro = contractReopened(r.lane, "c");
  assert.deepEqual(ro.actions, [{ type: "next_ready" }, { type: "redecide", moduleId: "b", pauseCleared: true }]);
  assert.deepEqual(ro.lane.paused, []);
  assert.deepEqual(startNext(ro.lane).assignments, [], "no ready module is left unassigned");

  // Re-opening the module that hit the budget does not lift the stop.
  lane = startNext(openPhase(project("p10"), { modules: [mod("a"), mod("b"), mod("c"), mod("d")] }, { lanes: 3 })).lane;
  lane = runEnded(lane, task("a"), [budget("u9")]).lane;
  lane = runEnded(lane, task("b"), [failed("f9")]).lane;
  const k2 = contractReopened(lane, "a");
  assert.deepEqual(k2.actions, [{ type: "next_ready" }]);
  assert.deepEqual(k2.lane.paused, ["budget_exceeded"]);
  assert.deepEqual(startNext(k2.lane).assignments, [], "the project stays paused");
  const rb = resume(k2.lane, "budget_exceeded", undefined, "u9");
  assert.deepEqual(rb.actions, [{ type: "redecide", moduleId: "b", pauseCleared: false }, { type: "next_ready" }]);

  // A cancelling module's end with an empty history is refused; the hold stays open until the run's record arrives.
  lane = startNext(openPhase(project("p5"), plan)).lane;
  const rc = contractReopened(lane, "a");
  assert.equal(rc.lane.schedule.status.a, "cancelling");
  assert.throws(() => runEnded(rc.lane, task("a"), []), code("bad_input"));
  assert.equal(runEnded(rc.lane, task("a"), [cancel("k1")]).lane.schedule.status.a, "held");

  // A run being cancelled that ended on the budget still stops the project; its hold completes.
  const freshLane = startNext(openPhase(project("p13"), plan)).lane;
  const cb = runEnded(contractReopened(freshLane, "a").lane, task("a"), [budget("e3")]);
  assert.deepEqual(cb.actions.map((x) => x.type), ["pause_project"]);
  assert.equal(cb.lane.schedule.status.a, "held");
  assert.deepEqual(cb.lane.paused, ["budget_exceeded"]);
  assert.deepEqual(startNext(cb.lane).assignments, [], "nothing starts while the budget is exceeded");
  // A cancel wins over any other error on the same record (rule 4, Codex PR452-r1): a cancelled budget record only completes the hold.
  const cc = runEnded(contractReopened(freshLane, "a").lane, task("a"), [{ ...cancel("e4"), errorType: "budget_exceeded" }]);
  assert.deepEqual(cc.actions, []);
  assert.equal(cc.lane.schedule.status.a, "held");
  assert.deepEqual(cc.lane.paused, []);
  assert.deepEqual(cc.lane.budgetStops, []);
});

test("AT15 an unheld module takes a new task, its old task's ends are ignored, and the seen bound spans tasks (rule 17d)", () => {
  // An end of the module's earlier task, or of a task it is not running, is ignored once a later task runs (pre-review).
  let m = startNext(openPhase(project("p7"), plan)).lane;
  m = runEnded(m, task("a"), [failed("r1"), failed("r2")]).lane;
  m = contractReopened(m, "a").lane;
  m = runEnded(m, task("a"), [failed("r1"), failed("r2"), cancel("r3")]).lane;
  m = startNext(contractApproved(m, "a").lane).lane;
  const t2 = { taskId: "t2-a", moduleId: "a", role: "builder" };
  const s1 = runEnded(m, t2, [failed("s1")]);
  assert.deepEqual(s1.actions.map((x) => [x.type, x.attempt]), [["queue_run", 2]], "the unheld module's new task is accepted");
  for (const late of [runEnded(s1.lane, task("a"), [failed("r1")]), runEnded(s1.lane, { ...t2, taskId: "t9-a" }, [failed("v1")])]) {
    assert.deepEqual(late.actions, []);
    assert.equal(late.lane, s1.lane);
  }
  // A cancelling module takes only a run it has not seen as its end: an old task's seen run in a new task's history
  // cannot complete the hold (Codex PR466-r1, rule 17b).
  const cx = contractReopened(s1.lane, "a").lane;
  assert.equal(cx.schedule.status.a, "cancelling");
  const stale = runEnded(cx, t2, [failed("s1"), failed("r1")]);
  assert.deepEqual(stale.actions, []);
  assert.equal(stale.lane, cx);
  assert.equal(runEnded(cx, t2, [failed("s1"), cancel("k9")]).lane.schedule.status.a, "held");
  // The seen bound counts runs across tasks: a held and unheld module's second task deadlocks when its end would pass it.
  const fresh = () => startNext(openPhase(project("p2"), { modules: [mod("a"), mod("b")] }, { lanes: 1 })).lane;
  const stops = (n) => Array.from({ length: n }, (_, i) => lim(i));
  const t1 = runEnded(fresh(), task("a"), [...stops(5000), cancel("c1")]);
  assert.equal(t1.lane.schedule.status.a, "held");
  const t2lane = startNext(contractApproved(t1.lane, "a").lane).lane;
  const more = (n) => Array.from({ length: n }, (_, i) => lim(`b${i}`));
  const s2 = runEnded(t2lane, t2, [...more(4998), failed("y1")]);
  assert.deepEqual(s2.actions.map((x) => x.type), ["runner_resolution", "next_ready"], "the module's 10 000th seen run deadlocks it");
  assert.equal(runEnded(t2lane, t2, [...more(4997), failed("y1")]).actions[0].type, "queue_run");
  // A held module already at the bound stays held: it is never given a task whose first end would be refused.
  const full = runEnded(fresh(), task("a"), [...stops(9999), cancel("c2")]);
  assert.throws(() => contractApproved(full.lane, "a"), code("bad_state"));

  // AT15 a cancelling end may not insert a processed run among the new ones (rule 17f, Codex PR469-r1)
  {
    const t0 = { taskId: "t-old", moduleId: "a", role: "builder" };
    const t1 = { taskId: "t-new", moduleId: "a", role: "builder" };
    let lane = startNext(openPhase(project("p20"), { modules: [mod("a")] })).lane;
    lane = runEnded(lane, t0, [failed("a1")]).lane;
    lane = runEnded(contractReopened(lane, "a").lane, t0, [failed("a1"), cancel("c1")]).lane; // the old task's hold completes
    lane = startNext(contractApproved(lane, "a").lane).lane;
    lane = runEnded(lane, t1, [failed("b1")]).lane; // bound to the new task: [b1]
    const k = contractReopened(lane, "a").lane;
    assert.equal(k.schedule.status.a, "cancelling");
    // a1 was processed for the old task; inserting it among the new task's runs is refused and the hold stays open.
    assert.throws(() => runEnded(k, t1, [failed("b1"), failed("a1"), cancel("x")]), code("bad_input"));
    assert.equal(k.schedule.status.a, "cancelling");
    // The well-formed end (the bound prefix, then the new run) completes the hold.
    assert.equal(runEnded(k, t1, [failed("b1"), cancel("x")]).lane.schedule.status.a, "held");
  }
  // AT15 a normal end may not insert a processed run of an old task either (rule 17f, Codex PR469-r2)
  {
    const t0 = { taskId: "t-old", moduleId: "a", role: "builder" };
    const t1 = { taskId: "t-new", moduleId: "a", role: "builder" };
    let lane = startNext(openPhase(project("p21"), { modules: [mod("a")] })).lane;
    lane = runEnded(lane, t0, [failed("a1")]).lane;
    lane = runEnded(contractReopened(lane, "a").lane, t0, [failed("a1"), cancel("c1")]).lane;
    lane = startNext(contractApproved(lane, "a").lane).lane;
    lane = runEnded(lane, t1, [failed("b1")]).lane;
    assert.throws(() => runEnded(lane, t1, [failed("b1"), failed("a1"), failed("b2")]), code("bad_input"));
    assert.equal(lane.schedule.status.a, "running");
    assert.equal(runEnded(lane, t1, [failed("b1"), failed("b2")]).lane.schedule.status.a, "running");
  }
});
