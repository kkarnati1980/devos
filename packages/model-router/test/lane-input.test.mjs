// M3.6-b1-i acceptance test (docs/modules/M3.6.md rules 16, 16e): the bad-input half of AT13. Every caller value is
// read through descriptors into fresh, checked values; no caller getter, setter or Proxy trap runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LaneError, ROLES as LANE_ROLES, fields, id, readHistory, readConfig } from "../dist/lane-input.js";
import { ROLES, DEFAULT_CONFIG, RouterConfigError } from "../dist/index.js";

const code = (c) => (e) => e instanceof LaneError && e.code === c;
const rec = (runId, extra = {}) => ({ runId, status: "failed", model: "claude-sonnet-5-5", errorType: "internal", ...extra });

test("AT13 (b1-i) bad input is refused with typed errors before any caller value is used, and nothing the caller holds is kept", () => {
  let calls = 0;
  const trap = () => { calls++; return undefined; };

  // The lane role list equals the router's (the M1.1 enum, AT8).
  assert.deepEqual([...LANE_ROLES], [...ROLES]);
  assert.equal(Object.isFrozen(LANE_ROLES), true, "an exported list is frozen (AT10)");

  // Ids: letters, digits, . _ -, at most 200, never starting with a separator.
  assert.equal(id("p-1.a_b", "id"), "p-1.a_b");
  for (const bad of ["../x", "", ".a", "a/b", "a".repeat(201), 1, null, Symbol("s")]) assert.throws(() => id(bad, "id"), code("bad_input"));

  // Plain objects: only the named, string-keyed data properties.
  assert.deepEqual(fields({ a: 1 }, ["a", "b"], "x"), { a: 1, b: undefined });
  const getter = { get a() { calls++; return 1; } };
  for (const bad of [null, [], "s", { c: 1 }, { [Symbol("s")]: 1 }, getter, Object.create({ a: 1 }), new Proxy({}, { ownKeys() { calls++; return []; } })]) {
    assert.throws(() => fields(bad, ["a"], "x"), code("bad_input"));
  }
  // Codex PR449-r2: a built-in object with internal state is not a plain object, whatever its prototype.
  const nullProto = (v) => Object.setPrototypeOf(v, null);
  const exotic = () => [
    nullProto(new Date(0)), nullProto(new Map()), Object.setPrototypeOf(new Set(), Object.prototype), nullProto(Object(1)),
    nullProto(/x/), nullProto(new Error("e")), nullProto(new Uint8Array(1)), nullProto(new ArrayBuffer(1)),
    nullProto(Promise.resolve()), nullProto(new WeakMap()), nullProto(new WeakRef({})), nullProto(new Intl.Collator()),
    nullProto([1].values()), nullProto(new FinalizationRegistry(() => {})), nullProto(new (class Shape {})()),
    Object.setPrototypeOf(new WeakRef({}), Object.prototype), nullProto(function f() {}),
  ];
  for (const bad of exotic()) {
    assert.throws(() => fields(bad, ["a"], "x"), code("bad_input"));
    assert.throws(() => readConfig(bad), code("bad_input"));
    assert.throws(() => readConfig({ models: bad }), code("bad_input"));
    assert.throws(() => readHistory([bad]), code("bad_input"));
  }
  assert.deepEqual(fields(nullProto({ a: 1 }), ["a"], "x"), { a: 1 }, "a null-prototype plain object is still plain");
  // The config's 100-key cap per level (rule 16).
  assert.throws(() => readConfig({ models: Object.fromEntries(new Array(101).fill(0).map((_, i) => [`k${i}`, "m"])) }), code("bad_input"));
  // Codex PR449-r1: every value returned is a primitive; an object, array, function or Proxy value is refused, and a
  // field named as an array comes back as a fresh array of primitives.
  for (const value of [{}, [], () => 1, new Proxy({}, { get: trap, ownKeys: trap, getOwnPropertyDescriptor: trap }), new Proxy([], { get: trap })]) {
    assert.throws(() => fields({ a: value }, ["a"], "x"), code("bad_input"));
  }
  const arr = ["e"];
  const copied = fields({ a: arr }, ["a"], "x", ["a"]);
  assert.deepEqual(copied.a, ["e"]);
  assert.notEqual(copied.a, arr, "a list field is a fresh copy");
  for (const value of [[{}], [["e"]], new Proxy(["e"], { get: trap }), "e", {}]) {
    assert.throws(() => fields({ a: value }, ["a"], "x", ["a"]), code("bad_input"));
  }

  // History: fresh, unfrozen copies of checked values.
  const raw = [rec("r1", { errors: ["boom"], diff: "d", artifacts: ["a1"] }), rec("r2", { status: "succeeded", errorType: undefined })];
  delete raw[1].errorType;
  const h = readHistory(raw);
  assert.deepEqual(h, [{ runId: "r1", status: "failed", model: "claude-sonnet-5-5", errorType: "internal", errors: ["boom"], diff: "d", artifacts: ["a1"] }, { runId: "r2", status: "succeeded", model: "claude-sonnet-5-5" }]);
  assert.notEqual(h[0], raw[0]);
  assert.notEqual(h[0].errors, raw[0].errors);
  assert.equal(Object.isFrozen(raw[0]), false, "no caller object is frozen");
  const sparse = [rec("r1")];
  sparse.length = 2;
  const extraKey = [rec("r1")];
  extraKey.extra = 1;
  const accessorEntry = [rec("r1")];
  Object.defineProperty(accessorEntry, 0, { get: () => { calls++; return rec("r1"); }, enumerable: true });
  for (const bad of [
    null, {}, "r1", sparse, extraKey, accessorEntry,
    new Proxy([rec("r1")], { getOwnPropertyDescriptor: trap }),
    [rec("r1"), rec("r1")], // a repeated run id
    [rec("r1", { status: "maybe" })], [rec("r1", { errorType: "oops" })], [rec("../x")], [rec("r1", { model: "m".repeat(201) })],
    [rec("r1", { extra: 1 })], [{ ...rec("r1"), get model() { calls++; return "m"; } }],
    [rec("r1", { errors: "boom" })], [rec("r1", { errors: [1] })], [rec("r1", { artifacts: [null] })],
    [rec("r1", { errors: [{}] })], [rec("r1", { diff: new Proxy({}, { get: trap }) })], [rec("r1", { errors: new Proxy(["e"], { get: trap }) })],
    [], // every end carries its run (rule 16e, Codex PR448-r1)
    new Array(10_001).fill(0).map((_, i) => rec(`r${i}`)), // past the boundary's 10 000-run limit (rule 16e)
  ]) {
    assert.throws(() => readHistory(bad), code("bad_input"));
  }

  // Rule 16e (Codex PR448-r1): the boundary checks types, never content size. A 10 000-run history, a diff past
  // 10 million characters and long error and artifact lists are accepted whole; the router bounds the handoff (rule 6).
  assert.equal(readHistory(new Array(10_000).fill(0).map((_, i) => rec(`r${i}`))).length, 10_000);
  const big = readHistory([rec("r1", { diff: "d".repeat(10_000_001), errors: new Array(1001).fill("e"), artifacts: new Array(1001).fill("a") })]);
  assert.equal(big[0].diff.length, 10_000_001);
  assert.equal(big[0].errors.length, 1001);
  assert.equal(big[0].artifacts.length, 1001);

  // Config: undefined is the default; a valid one is copied into a fresh, validated config.
  assert.equal(readConfig(undefined), DEFAULT_CONFIG);
  const cfg = { models: { codex: "gpt-x" }, roles: { builder: "opus" }, deadlockAttempts: 2 };
  const made = readConfig(cfg);
  assert.equal(made.models.codex, "gpt-x");
  assert.equal(made.roles.builder, "opus");
  assert.equal(made.deadlockAttempts, 2);
  cfg.roles.builder = "haiku";
  assert.equal(made.roles.builder, "opus", "a later change to the caller's config changes nothing");
  assert.equal(Object.isFrozen(cfg.roles), false, "no caller object is frozen");
  const rev = Proxy.revocable({}, {});
  rev.revoke();
  for (const bad of [
    null, [], "c", { extra: 1 }, { [Symbol("x")]: 1 }, { get models() { calls++; return {}; } },
    { models: { get codex() { calls++; return "x"; } } }, { models: [] }, { roles: Object.create({ builder: "opus" }) },
    { models: { codex: 1 } }, { models: { codex: "m".repeat(201) } }, { roles: { builder: null } },
    { roles: { builder: new Proxy({}, { get: trap }) } }, { deadlockAttempts: "3" },
    { deadlockAttempts: new Proxy({}, { get: trap }) }, new Proxy({}, { ownKeys: trap }), rev.proxy, { models: rev.proxy },
  ]) {
    assert.throws(() => readConfig(bad), code("bad_input"));
  }
  // A config makeConfig refuses keeps its own error.
  assert.throws(() => readConfig({ deadlockAttempts: 9 }), (e) => e instanceof RouterConfigError);
  assert.throws(() => readConfig({ roles: { nobody: "opus" } }), (e) => e instanceof RouterConfigError);

  // Pre-review r3: the kind checks run only after every key and value is checked, so util.inspect never reads a caller
  // Symbol.toStringTag getter, error fields, or an own constructor's name or Symbol.hasInstance.
  const tagged = () => ({ get [Symbol.toStringTag]() { calls++; return "T"; } });
  class Tagged { get [Symbol.toStringTag]() { calls++; return "T"; } }
  const errGetters = Object.defineProperties(new Error("e"), { message: { get: trap }, stack: { get: trap }, name: { get: trap } });
  const ctor = Object.defineProperty(function f() {}, "name", { get: () => { calls++; return "f"; } });
  Object.defineProperty(ctor, Symbol.hasInstance, { value: () => { calls++; return false; } });
  const roleMap = new Map();
  Object.defineProperty(roleMap, Symbol.toStringTag, { get: () => { calls++; return "M"; } });
  for (const run of [
    () => fields(Object.defineProperty({ a: 1 }, Symbol.toStringTag, { get: trap }), ["a"], "x"), () => fields(tagged(), ["a"], "x"), () => readConfig(tagged()),
    () => fields({ a: tagged() }, ["a"], "x"), () => readConfig({ models: tagged() }), () => readConfig({ roles: roleMap }),
    () => readHistory([rec("r1", { errors: new Tagged() })]), () => fields({ a: errGetters }, ["a"], "x"),
    () => fields(Object.setPrototypeOf(errGetters, null), ["a"], "x"), () => fields({ constructor: ctor }, ["a"], "x"),
    () => readConfig({ constructor: ctor }), () => readHistory([{ constructor: ctor, ...rec("r1") }]),
  ]) assert.throws(run, code("bad_input"));
  assert.equal(calls, 0, "no caller getter or Proxy trap ran");
});
