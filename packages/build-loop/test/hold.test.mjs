// M3.2-a3 acceptance test (docs/modules/M3.2.md rule 15): AT14 hold and unhold against the pure lane scheduler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSchedule, nextAssignments, taskEnded, hold, unhold, BuildLoopError } from "../dist/index.js";

const mod = (id, ...dependsOn) => ({ id, dependsOn });
const code = (c) => (e) => e instanceof BuildLoopError && e.code === c;

test("AT14 a held module and its dependents wait; every other module keeps running; unhold restores it", () => {
  // a -> b; c and d are independent. Lanes: a, c running; b, d pending.
  const input = { modules: [mod("a"), mod("b", "a"), mod("c"), mod("d")] };
  const { schedule: s } = nextAssignments(createSchedule(input));
  assert.deepEqual(s.lanes, ["a", "c"]);

  // Holding a running module frees its lane, cancels its run, and the next ready module takes the lane.
  const h = hold(s, "a");
  assert.deepEqual(h.actions, [{ type: "cancel_run", moduleId: "a" }, { type: "next_ready" }]);
  assert.equal(h.schedule.status.a, "held");
  assert.deepEqual(h.schedule.lanes, [null, "c"]);
  assert.ok(Object.isFrozen(h.schedule) && Object.isFrozen(h.actions));
  const n = nextAssignments(h.schedule);
  assert.deepEqual(n.assignments.map((x) => [x.lane, x.moduleId]), [[1, "d"]], "the unrelated module starts; the held one and its dependent wait");
  assert.equal(n.schedule.status.b, "pending", "a dependent of a held module waits, it is not blocked");
  assert.equal(n.schedule.status.c, "running", "the unrelated running module is untouched");

  // A late run end for the held module is refused; holding again is a no-op.
  assert.throws(() => taskEnded(n.schedule, "a", { kind: "done" }), code("bad_state"));
  const again = hold(n.schedule, "a");
  assert.equal(again.schedule, n.schedule);
  assert.deepEqual(again.actions, []);

  // Holding a pending module keeps every lane; a held module is never assigned.
  const hb = hold(n.schedule, "b");
  assert.deepEqual(hb.actions, []);
  assert.deepEqual(hb.schedule.lanes, n.schedule.lanes);
  const done = taskEnded(taskEnded(hb.schedule, "c", { kind: "done" }).schedule, "d", { kind: "done" }).schedule;
  assert.deepEqual(nextAssignments(done).assignments, [], "held modules are not assigned even with free lanes");

  // Unhold returns the module to pending, and it is assigned again.
  const u = unhold(done, "a");
  assert.deepEqual(u.actions, [{ type: "next_ready" }]);
  assert.equal(u.schedule.status.a, "pending");
  assert.deepEqual(nextAssignments(u.schedule).assignments.map((x) => x.moduleId), ["a"]);

  // Only pending, running or blocked modules can be held; only a held one can be unheld; unknown ids are refused.
  assert.throws(() => hold(done, "c"), code("bad_state"));
  assert.throws(() => unhold(done, "c"), code("bad_state"));
  assert.throws(() => hold(done, "zz"), code("unknown_module"));
  assert.throws(() => unhold(done, Symbol("x")), code("unknown_module"));
  assert.throws(() => hold({ ...done }, "a"), code("bad_state"), "only package-made schedules");
});

test("AT14 a module unheld after its dependency deadlocked is blocked, and so are its dependents", () => {
  const input = { modules: [mod("a"), mod("b", "a"), mod("c", "b")] };
  const { schedule: s } = nextAssignments(createSchedule(input, { lanes: 1 }));
  const h = hold(s, "b").schedule;
  const d = taskEnded(h, "a", { kind: "deadlocked", cause: "technical", attempts: 3, reason: "3 counted failures" }).schedule;
  assert.equal(d.status.b, "held", "a held module stays held while its dependency deadlocks");
  const u = unhold(d, "b").schedule;
  assert.equal(u.status.b, "blocked");
  assert.equal(u.status.c, "blocked");
  // A blocked module can be held, and unholding it blocks it again.
  const hb = hold(u, "c").schedule;
  assert.equal(hb.status.c, "held");
  assert.equal(unhold(hb, "c").schedule.status.c, "blocked");
});
