// M3.6-b1-i acceptance test (docs/modules/M3.6.md rules 16, 16e, 16h): the bad-input half of AT13. Every caller value
// arrives as JSON text and is read into fresh, checked values; no caller object, getter or Proxy trap can reach it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LaneError, ROLES as LANE_ROLES, fields, id, readHistory, readConfig } from "../dist/lane-input.js";
import { ROLES, DEFAULT_CONFIG, RouterConfigError } from "../dist/index.js";

const code = (c) => (e) => e instanceof LaneError && e.code === c;
const rec = (runId, extra = {}) => ({ runId, status: "failed", model: "claude-sonnet-5-5", errorType: "internal", ...extra });

test("AT13 (b1-i) bad input is refused with typed errors, only JSON text is read, and nothing the caller holds is kept", () => {
  const J = JSON.stringify;
  let calls = 0;
  const trap = () => { calls++; return undefined; };

  // The lane role list equals the router's (the M1.1 enum, AT8).
  assert.deepEqual([...LANE_ROLES], [...ROLES]);
  assert.equal(Object.isFrozen(LANE_ROLES), true, "an exported list is frozen (AT10)");

  // Ids: letters, digits, . _ -, at most 200, never starting with a separator.
  assert.equal(id("p-1.a_b", "id"), "p-1.a_b");
  for (const bad of ["../x", "", ".a", "a/b", "a".repeat(201), 1, null, Symbol("s")]) assert.throws(() => id(bad, "id"), code("bad_input"));

  // Rule 16h: only a string of JSON text is read. Any caller object, Proxy, exotic object or non-JSON text is refused
  // without being touched, so no getter or trap can run.
  const getter = { get a() { calls++; return 1; } };
  const proxy = new Proxy({}, { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap });
  const toStr = { toString() { calls++; return "{}"; }, valueOf() { calls++; return "{}"; }, [Symbol.toPrimitive]() { calls++; return "{}"; } };
  const tagged = Object.defineProperty({}, Symbol.toStringTag, { get: trap });
  const set = new Set([getter]);
  const objects = [{ a: 1 }, [], getter, proxy, toStr, tagged, set, new Map([[1, getter]]), new Date(0), new WeakRef({}), Object(""), () => 1, 1, true, null, Symbol("s"), 1n];
  for (const bad of [...objects, undefined, "", "{", "{a:1}", "undefined", "NaN"]) assert.throws(() => fields(bad, ["a"], "x"), code("bad_input"));
  for (const bad of [...objects, "", "[", "NaN"]) {
    assert.throws(() => readHistory(bad), code("bad_input"));
    assert.throws(() => readConfig(bad), code("bad_input"));
  }

  // fields: only the named keys of a JSON object; values are JSON primitives, a list field a fresh array of them.
  assert.deepEqual(fields(J({ a: 1 }), ["a", "b"], "x"), { a: 1, b: undefined });
  assert.deepEqual(fields(J({ a: null, b: "s", c: false }), ["a", "b", "c"], "x"), { a: null, b: "s", c: false });
  for (const bad of ["null", "[]", '"s"', "1", J({ c: 1 }), '{"__proto__":{"a":1}}', '{"constructor":1}']) {
    assert.throws(() => fields(bad, ["a"], "x"), code("bad_input"));
  }
  assert.equal(fields("{}", ["constructor", "toString"], "x").constructor, undefined, "an inherited name reads as absent");
  for (const value of [{}, [], [1], { b: 1 }]) assert.throws(() => fields(J({ a: value }), ["a"], "x"), code("bad_input"));
  assert.deepEqual(fields(J({ a: ["e", 1, null] }), ["a"], "x", ["a"]).a, ["e", 1, null]);
  for (const value of [[{}], [["e"]], "e", {}, 1]) assert.throws(() => fields(J({ a: value }), ["a"], "x", ["a"]), code("bad_input"));

  // History: fresh, unfrozen records of checked values.
  const raw = [rec("r1", { errors: ["boom"], diff: "d", artifacts: ["a1"] }), rec("r2", { status: "succeeded", errorType: undefined })];
  const h = readHistory(J(raw));
  assert.deepEqual(h, [{ runId: "r1", status: "failed", model: "claude-sonnet-5-5", errorType: "internal", errors: ["boom"], diff: "d", artifacts: ["a1"] }, { runId: "r2", status: "succeeded", model: "claude-sonnet-5-5" }]);
  assert.equal(Object.isFrozen(h[0]), false, "returned records are plain, unfrozen copies");
  for (const bad of [
    null, {}, "r1", [null], [[rec("r1")]],
    [rec("r1"), rec("r1")], // a repeated run id
    [rec("r1", { status: "maybe" })], [rec("r1", { errorType: "oops" })], [rec("r1", { errorType: null })], [rec("../x")], [rec("r1", { model: "m".repeat(201) })],
    [rec("r1", { model: 1 })], [rec("r1", { extra: 1 })],
    [rec("r1", { errors: "boom" })], [rec("r1", { errors: [1] })], [rec("r1", { artifacts: [null] })], [rec("r1", { errors: null })],
    [rec("r1", { errors: [{}] })], [rec("r1", { diff: {} })], [rec("r1", { diff: 1 })],
    [], // every end carries its run (rule 16e, Codex PR448-r1)
    new Array(10_001).fill(0).map((_, i) => rec(`r${i}`)), // past the boundary's 10 000-run limit (rule 16e)
  ]) {
    assert.throws(() => readHistory(J(bad)), code("bad_input"), J(bad).slice(0, 80));
  }
  assert.throws(() => readHistory('[{"runId":"r1","status":"failed","model":"m","__proto__":{}}]'), code("bad_input"), "a __proto__ key is an unknown key");

  // Rule 16e (Codex PR448-r1): the boundary checks types, never content size. A 10 000-run history, a diff past
  // 10 million characters and long error and artifact lists are accepted whole; the router bounds the handoff (rule 6).
  assert.equal(readHistory(J(new Array(10_000).fill(0).map((_, i) => rec(`r${i}`)))).length, 10_000);
  const big = readHistory(J([rec("r1", { diff: "d".repeat(10_000_001), errors: new Array(1001).fill("e"), artifacts: new Array(1001).fill("a") })]));
  assert.equal(big[0].diff.length, 10_000_001);
  assert.equal(big[0].errors.length, 1001);
  assert.equal(big[0].artifacts.length, 1001);

  // Config: undefined is the default; valid text gives a fresh, validated config.
  assert.equal(readConfig(undefined), DEFAULT_CONFIG);
  const made = readConfig(J({ models: { codex: "gpt-x" }, roles: { builder: "opus" }, deadlockAttempts: 2 }));
  assert.equal(made.models.codex, "gpt-x");
  assert.equal(made.roles.builder, "opus");
  assert.equal(made.deadlockAttempts, 2);
  for (const bad of [
    null, [], "c", 1, { extra: 1 }, { models: [] }, { models: null }, { models: "m" }, { roles: [] },
    { models: { codex: 1 } }, { models: { codex: {} } }, { models: { codex: "m".repeat(201) } }, { roles: { builder: null } }, { roles: { builder: {} } },
    { deadlockAttempts: "3" }, { deadlockAttempts: null }, { deadlockAttempts: [3] },
    { models: Object.fromEntries(new Array(101).fill(0).map((_, i) => [`k${i}`, "m"])) }, // 100 keys per map
  ]) {
    assert.throws(() => readConfig(J(bad)), code("bad_input"), J(bad).slice(0, 80));
  }
  assert.throws(() => readConfig('{"__proto__":{"roles":{"builder":"opus"}}}'), code("bad_input"), "a top-level __proto__ key is an unknown key");
  // A config makeConfig refuses keeps its own error.
  assert.throws(() => readConfig(J({ deadlockAttempts: 9 })), (e) => e instanceof RouterConfigError);
  assert.throws(() => readConfig('{"deadlockAttempts":1e400}'), (e) => e instanceof RouterConfigError);
  assert.throws(() => readConfig(J({ roles: { nobody: "opus" } })), (e) => e instanceof RouterConfigError);
  assert.throws(() => readConfig(J({ models: { foo: "x" } })), (e) => e instanceof RouterConfigError, "an unknown tier key reaches makeConfig");
  assert.throws(() => readConfig(J({ models: { constructor: "x" } })), (e) => e instanceof RouterConfigError, "an inherited name is an own key makeConfig sees");
  assert.throws(() => readConfig(J({ roles: { constructor: "opus" } })), (e) => e instanceof RouterConfigError);
  // Fresh values: two reads of the same text never share a list, and a config read from text is newly built.
  const text = J([rec("r1", { errors: ["e"], artifacts: ["a"] })]);
  const [h1, h2] = [readHistory(text), readHistory(text)];
  assert.notEqual(h1[0], h2[0]);
  assert.notEqual(h1[0].errors, h2[0].errors);
  assert.notEqual(h1[0].artifacts, h2[0].artifacts);
  const f1 = fields(J({ a: ["e"] }), ["a"], "x", ["a"]);
  assert.notEqual(f1.a, fields(J({ a: ["e"] }), ["a"], "x", ["a"]).a);
  assert.notEqual(readConfig("{}"), DEFAULT_CONFIG);
  assert.notEqual(readConfig("{}"), readConfig("{}"));
  assert.throws(() => readConfig('{"roles":{"__proto__":"opus"}}'), code("bad_input"), "a __proto__ key is bad_input everywhere");
  assert.throws(() => readConfig('{"models":{"__proto__":"m"}}'), code("bad_input"));

  // A `__proto__` key is bad_input even when a caller names it (AT13, Codex PR451-r1); a caller key in an error message is cut.
  assert.throws(() => fields('{"__proto__":[1]}', ["__proto__"], "x", ["__proto__"]), code("bad_input"));
  assert.throws(() => fields('{"__proto__":1}', ["__proto__", "a"], "x"), code("bad_input"));
  assert.throws(() => readConfig(J({ ["k".repeat(100_000)]: 1 })), (e) => e instanceof LaneError && e.message.length < 200);
  assert.throws(() => readConfig(J({ models: { ["k".repeat(100_000)]: 1 } })), (e) => e instanceof LaneError && e.message.length < 200);
  assert.throws(() => readHistory(undefined), code("bad_input"));

  assert.equal(calls, 0, "no caller getter, method or Proxy trap ran");
});
