// M3.6-b1 acceptance tests (docs/modules/M3.6.md rules 11–15): AT11–AT13, ADR-0012 AT12 (CR-c) offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openPhase, startNext, runEnded, resume, contractReopened, contractApproved, setPreflight, LaneError } from "../dist/lanes.js";

const mod = (id, ...dependsOn) => ({ id, dependsOn });
const code = (c) => (e) => e instanceof LaneError && e.code === c;
const project = (projectId, extra = {}) => ({ projectId, phase: 3, preflight: "approved", previousGateOpen: true, ...extra });
const failed = (runId, errorType = "tool_error") => ({ runId, status: "failed", model: "claude-sonnet-5-5", errorType, errors: [`${runId} failed`] });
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
});

test("AT12 a budget stop pauses only that project; a KK comment on one contract leaves the unrelated tasks running", () => {
  const plan = { modules: [mod("a"), mod("b"), mod("c")] };
  let p1 = startNext(openPhase(project("p1"), plan)).lane;
  let p2 = startNext(openPhase(project("p2"), plan)).lane;

  // A budget stop on p1's module a: p1 is paused, p2 is untouched.
  const stop = { runId: "r1", status: "limit_hit", model: "claude-sonnet-5-5", errorType: "budget_exceeded" };
  let r = runEnded(p1, task("a"), [stop]);
  assert.deepEqual(r.actions, [{ type: "pause_project", projectId: "p1", moduleId: "a", reason: "budget_exceeded" }]);
  p1 = r.lane;
  assert.equal(p1.paused, "budget_exceeded");
  assert.equal(p2.paused, null);

  // p1's other running module ends a failed attempt: it waits; nothing new starts in p1.
  r = runEnded(p1, task("b"), [failed("q1")]);
  assert.deepEqual(r.actions, [{ type: "wait_resume", moduleId: "b" }]);
  p1 = r.lane;
  p1 = runEnded(p1, task("b"), [failed("q1")]).lane; // the same end reported twice waits once
  assert.deepEqual(p1.waiting, [{ moduleId: "a", pauseCleared: true }, { moduleId: "b", pauseCleared: false }]);
  const done = runEnded(p2, task("a"), [{ runId: "s1", status: "succeeded", model: "claude-sonnet-5-5" }]);
  assert.deepEqual(startNext(done.lane).assignments.map((x) => x.moduleId), ["c"], "p2 still starts tasks");

  // Once the budget is raised, both waiting modules are decided again; the stopped one runs attempt 1 again.
  const res = resume(p1);
  assert.deepEqual(res.actions, [{ type: "redecide", moduleId: "a", pauseCleared: true }, { type: "redecide", moduleId: "b", pauseCleared: false }]);
  assert.equal(res.lane.paused, null);
  const again = runEnded(res.lane, task("a"), [stop], undefined, { pauseCleared: true });
  assert.deepEqual(again.actions.map((x) => [x.type, x.attempt, x.route.tier]), [["queue_run", 1, "sonnet"]]);

  // A KK comment on b's contract: b is cancelled and held; a and c keep going, and c takes b's lane.
  let q = startNext(openPhase(project("p3"), plan)).lane;
  const k = contractReopened(q, "b");
  assert.deepEqual(k.actions, [{ type: "cancel_run", moduleId: "b" }, { type: "next_ready" }]);
  const s = startNext(k.lane);
  assert.deepEqual(s.assignments.map((x) => x.moduleId), ["c"]);
  assert.equal(s.lane.schedule.status.a, "running");
  // b's cancelled run ends: it only completes the hold, and no run is queued for it.
  const e = runEnded(s.lane, task("b"), [failed("x1")]);
  assert.deepEqual(e.actions, []);
  assert.equal(e.lane.schedule.status.b, "held");
  const ap = contractApproved(e.lane, "b");
  assert.equal(ap.lane.schedule.status.b, "pending");

  // A run cancelled by the run engine is held, not retried or counted, and its lane moves on.
  q = startNext(openPhase(project("p4"), plan)).lane;
  const c = runEnded(q, task("a"), [{ runId: "c1", status: "cancelled", model: "claude-sonnet-5-5", errorType: "cancelled" }]);
  assert.deepEqual(c.actions, [{ type: "cancelled", moduleId: "a" }, { type: "next_ready" }]);
  assert.equal(c.lane.schedule.status.a, "held");

  // A run limit keeps the lane and only reports the limit.
  q = startNext(openPhase(project("p5"), plan)).lane;
  const l = runEnded(q, task("a"), [{ runId: "m1", status: "limit_hit", model: "claude-sonnet-5-5", errorType: "max_turns" }]);
  assert.deepEqual(l.actions, [{ type: "report_limit", moduleId: "a", errorType: "max_turns" }]);
  assert.equal(l.lane, q);
});

test("AT13 no next-phase task starts while the phase's gate card is pending; preflight gates every start", () => {
  const plan = { modules: [mod("a")] };
  assert.throws(() => openPhase(project("p1", { phase: 4, previousGateOpen: false }), plan), code("gate_pending"));
  const open = openPhase(project("p1", { phase: 4, previousGateOpen: true }), plan);
  assert.equal(open.phase, 4);

  // Preflight not approved: nothing starts until it is.
  const pending = openPhase(project("p1", { preflight: "pending" }), plan);
  assert.deepEqual(startNext(pending).assignments, []);
  assert.deepEqual(startNext(setPreflight(pending, "approved")).assignments.map((x) => x.moduleId), ["a"]);
  assert.deepEqual(startNext(setPreflight(pending, "rejected")).assignments, []);

  // Bad input and hand-built state are refused with typed errors.
  for (const bad of [project("p1", { phase: -1 }), project("p1", { phase: 1.5 }), project("p1", { preflight: "maybe" }), project("p1", { previousGateOpen: "yes" }), project("../x"), null, [], { get projectId() { throw new Error("boom"); } }]) {
    assert.throws(() => openPhase(bad, plan), code("bad_input"));
  }
  assert.throws(() => startNext({ ...open }), code("bad_state"));
  assert.throws(() => resume(null), code("bad_state"));
  const started = startNext(open).lane;
  assert.throws(() => runEnded(started, { ...task("a"), moduleId: "zz" }, []), code("bad_input"));
  assert.throws(() => runEnded(started, { ...task("a"), taskId: Symbol("t") }, []), code("bad_input"));
  assert.throws(() => runEnded(started, task("a"), [], undefined, { pauseCleared: "yes" }), code("bad_input"));
  assert.throws(() => runEnded(open, task("a"), []), code("bad_state"), "a module that is not running");
  assert.throws(() => contractReopened(open, Symbol("m")), code("bad_input"));
  assert.throws(() => setPreflight(open, "maybe"), code("bad_input"));
});
