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
  assert.equal(h.schedule.status.a, "cancelling", "held, waiting for its cancelled run to end");
  assert.deepEqual(h.schedule.lanes, [null, "c"]);
  assert.ok(Object.isFrozen(h.schedule) && Object.isFrozen(h.actions));
  const n = nextAssignments(h.schedule);
  assert.deepEqual(n.assignments.map((x) => [x.lane, x.moduleId]), [[1, "d"]], "the unrelated module starts; the held one and its dependent wait");
  assert.equal(n.schedule.status.b, "pending", "a dependent of a held module waits, it is not blocked");
  assert.equal(n.schedule.status.c, "running", "the unrelated running module is untouched");

  // Until the cancelled run ends, the module cannot be unheld; holding again is a no-op.
  assert.throws(() => unhold(n.schedule, "a"), code("bad_state"));
  const again = hold(n.schedule, "a");
  assert.equal(again.schedule, n.schedule);
  assert.deepEqual(again.actions, []);
  // The cancelled run's end, whatever it reports, only completes the hold: "done" does not mark it done.
  assert.throws(() => taskEnded(n.schedule, "a", { kind: "maybe" }), code("bad_input"));
  assert.throws(() => taskEnded(n.schedule, "a", { kind: "deadlocked" }), code("bad_input"), "a malformed end cannot complete the hold");
  assert.throws(() => taskEnded(n.schedule, "a", { kind: "deadlocked", cause: "technical", attempts: 0, reason: "x" }), code("bad_input"));
  const ended = taskEnded(n.schedule, "a", { kind: "done" });
  assert.equal(ended.schedule.status.a, "held");
  assert.deepEqual(ended.actions, []);
  assert.deepEqual(ended.schedule.lanes, n.schedule.lanes, "no lane changes");
  // A second late end is refused, and so is any end while held.
  assert.throws(() => taskEnded(ended.schedule, "a", { kind: "done" }), code("bad_state"));
  const heldAgain = hold(ended.schedule, "a");
  assert.equal(heldAgain.schedule, ended.schedule, "holding a held module is a no-op");
  assert.deepEqual(heldAgain.actions, []);

  // Holding a pending module keeps every lane; a held module is never assigned.
  const hb = hold(ended.schedule, "b");
  assert.deepEqual(hb.actions, []);
  assert.deepEqual(hb.schedule.lanes, ended.schedule.lanes);
  const done = taskEnded(taskEnded(hb.schedule, "c", { kind: "done" }).schedule, "d", { kind: "done" }).schedule;
  assert.deepEqual(nextAssignments(done).assignments, [], "held modules are not assigned even with free lanes");

  // Unhold returns the module to pending, and it is assigned again.
  const u = unhold(done, "a");
  assert.deepEqual(u.actions, [{ type: "next_ready" }]);
  assert.equal(u.schedule.status.a, "pending");
  assert.deepEqual(nextAssignments(u.schedule).assignments.map((x) => x.moduleId), ["a"]);

  // Only pending, running or blocked modules can be held; only a held one can be unheld; unknown ids are refused.
  assert.ok(Object.isFrozen(u.schedule) && Object.isFrozen(u.actions));
  assert.throws(() => hold(done, "c"), code("bad_state"));
  assert.throws(() => unhold(done, "c"), code("bad_state"));
  assert.throws(() => hold(done, "zz"), code("unknown_module"));
  assert.throws(() => unhold(done, Symbol("x")), code("unknown_module"));
  assert.throws(() => hold({ ...done }, "a"), code("bad_state"), "only package-made schedules");
  assert.throws(() => unhold({ ...done }, "a"), code("bad_state"), "only package-made schedules");
  const throwing = { get kind() { throw new Error("boom"); }, toString() { throw new Error("boom"); } };
  for (const fn of [hold, unhold]) {
    for (const id of [Symbol("x"), throwing, 1n, null]) assert.throws(() => fn(done, id), code("unknown_module"));
    for (const bad of [throwing, null, Symbol("s")]) assert.throws(() => fn(bad, "a"), code("bad_state"));
  }
});

test("AT14 a cancelled run's late end can never be read as a later assignment's end", () => {
  const { schedule: s } = nextAssignments(createSchedule({ modules: [mod("a")] }, { lanes: 1 }));
  const h = hold(s, "a").schedule;
  assert.throws(() => unhold(h, "a"), code("bad_state"), "no unhold, so no reassignment, before run 1 ends");
  const u = unhold(taskEnded(h, "a", { kind: "done" }).schedule, "a").schedule;
  const r2 = nextAssignments(u).schedule; // run 2 starts
  assert.equal(r2.status.a, "running");
  // Run 1 already ended, so the next end is run 2's own.
  const d = taskEnded(r2, "a", { kind: "done" }).schedule;
  assert.equal(d.status.a, "done");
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
  // A deadlocked module cannot be held.
  assert.throws(() => hold(u, "a"), code("bad_state"));
  // A blocked module can be held, and unholding it blocks it again.
  const hb = hold(u, "c").schedule;
  assert.equal(hb.status.c, "held");
  assert.equal(unhold(hb, "c").schedule.status.c, "blocked");
});

test("AT14 the order of a hold and a deadlock never changes what is blocked (Codex PR445-r1)", () => {
  // a -> b -> c, one lane: a runs.
  const input = { modules: [mod("a"), mod("b", "a"), mod("c", "b")] };
  const dead = { kind: "deadlocked", cause: "technical", attempts: 3, reason: "3 counted failures" };
  const { schedule: s } = nextAssignments(createSchedule(input, { lanes: 1 }));
  // Deadlock first, then hold b: b is held and c, whose only dependency is held, waits pending.
  const first = hold(taskEnded(s, "a", dead).schedule, "b").schedule;
  // Hold b first, then deadlock: the same result.
  const second = taskEnded(hold(s, "b").schedule, "a", dead).schedule;
  for (const x of [first, second]) {
    assert.equal(x.status.b, "held");
    assert.equal(x.status.c, "pending");
  }
  assert.deepEqual(first.status, second.status);
  // Unholding b blocks it and c again.
  assert.equal(unhold(first, "b").schedule.status.c, "blocked");
});
