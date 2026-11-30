// M3.3-a1 (docs/modules/M3.3.md): the test plan (AT1, AT4). Evidence and module status (AT2, AT3) are M3.3-a2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { testPlan, validCommand, validCwd, TesterError, TIMEOUT, MODULE_ID, TEST_ID, REQUIREMENT_ID } from "../dist/index.js";

const code = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof TesterError); return e.code; } return "no-error"; };
const t = (id, module, extra = {}) => ({ id, ...(module ? { module } : {}), requirementIds: module ? [] : ["FR-1"], command: ["pnpm", "--filter", "@app/web", "test"], cwd: ".", ...extra });

test("AT1: the plan keeps the floor, the selected modules and functional tests, and drops unselected ones with the reason", () => {
  const plan = testPlan({ contractTests: [t("AT1", "F1"), t("AT2", "SM-02"), t("AT3", "SM-17"), t("AT4"), t("AT5", "F3")], selected: ["SM-02", "SM-03"] });
  assert.deepEqual(plan.entries.map((e) => e.id), ["AT1", "AT2", "AT4", "AT5"]);
  assert.deepEqual(plan.dropped, [{ id: "AT3", reason: "unselected:SM-17" }], "a project without SM-17 gets no upload test");
  assert.equal(plan.entries[0].timeoutSec, TIMEOUT.defaultSec);
  assert.equal(plan.entries.find((e) => e.id === "AT4").module, null);
  // The floor runs whatever the selection, also with nothing selected.
  assert.deepEqual(testPlan({ contractTests: [t("AT1", "F2"), t("AT2", "SM-01")], selected: [] }).entries.map((e) => e.id), ["AT1"]);
  // A duplicate test id, an unknown module id, a functional test with no requirement, an extra key: refused.
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1"), t("AT1", "SM-02")], selected: ["SM-02"] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "SM-99")], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [] }], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), note: "x" }], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), requirementIds: ["FR-1", "FR-1"] }], selected: [] })), "bad_plan");
  // Decision 2a (Codex PR286-r2): the repository's own ids and every id M2.1/M2.2 can produce are accepted.
  for (const r of ["DV-FR-006", "DV-NFR-07", "FR-1234567", `FR-${"1".repeat(200)}`, "NFR-3.1", "FR12", "FR-A001", "FR-1.2.3.4.5.6.7"]) assert.equal(testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [r] }], selected: [] }).entries.length, 1, r);
  for (const r of ["fr-1", "FR-", "FR--1", "-FR-1", "FR 1", "FR-1."]) assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), requirementIds: [r] }], selected: [] })), "bad_plan", r);
  // Pre-review on a1: a getter cannot pass the check with one value and enter the plan with another, and inherited keys are not read.
  let n = 0;
  const flip = { ...t("AT1"), get module() { return n++ === 0 ? "F1" : "SM-17"; } };
  assert.equal(code(() => testPlan({ contractTests: [flip], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [Object.create(t("AT9"))], selected: [] })), "bad_plan");
  // Codex PR289-r1: an own __proto__ key from parsed JSON is an unknown key, never a prototype supplying the fields.
  const proto = JSON.parse(`{"__proto__": ${JSON.stringify(t("AT9"))}}`);
  assert.equal(code(() => testPlan({ contractTests: [proto], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1"), command: new Array(1e9) }], selected: [] })), "bad_plan", "the cap is checked before the array is walked");
  // Codex PR289-r2 (design note "One read per input value"): a selection element getter is refused, never read twice.
  let k = 0;
  const sel = ["SM-03"];
  Object.defineProperty(sel, 0, { get: () => (k++ === 0 ? "SM-02" : "SM-17"), enumerable: true });
  assert.equal(code(() => testPlan({ contractTests: [t("AT2", "SM-02"), t("AT3", "SM-17")], selected: sel })), "bad_input");
  // A custom iterator is never used: the plan carries the indexed argv, whatever the iterator yields.
  const argv = ["pnpm", "test"];
  argv[Symbol.iterator] = function* () { yield "node"; yield "other.js"; };
  const viaIndex = testPlan({ contractTests: [{ ...t("AT1", "F1"), command: argv }], selected: [] });
  assert.deepEqual(viaIndex.entries[0].command, ["pnpm", "test"]);
  const tests = [t("AT1", "F1")];
  tests[Symbol.iterator] = function* () { yield t("AT9", "F2"); };
  assert.deepEqual(testPlan({ contractTests: tests, selected: [] }).entries.map((e) => e.id), ["AT1"]);
  const sel2 = ["SM-02"];
  sel2[Symbol.iterator] = function* () { yield "SM-17"; };
  assert.deepEqual(testPlan({ contractTests: [t("AT2", "SM-02"), t("AT3", "SM-17")], selected: sel2 }).entries.map((e) => e.id), ["AT2"]);
  // Codex PR289-r3: a proxy that reports a shorter length is refused (no declared test is silently left out), and the
  // timeout bounds cannot be moved at run time.
  const two = [t("AT1", "F1"), t("AT2", "F2")];
  const short = new Proxy(two, { get: (o, k) => (k === "length" ? 1 : Reflect.get(o, k)) });
  assert.equal(code(() => testPlan({ contractTests: short, selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [], selected: new Proxy([], {}) })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [new Proxy(t("AT1", "F1"), {})], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan(new Proxy({ contractTests: [], selected: [] }, {}))), "bad_input");
  assert.throws(() => { "use strict"; TIMEOUT.maxSec = 99999; }, TypeError);
  assert.ok(Object.isFrozen(TIMEOUT));
  // Codex PR289-r4 (design note "No exported value is validation state"): the exported patterns are frozen copies, and
  // validation never reads them; a revoked proxy anywhere is a TesterError (or `false`), never a native TypeError.
  for (const re of [MODULE_ID, TEST_ID, REQUIREMENT_ID]) {
    assert.ok(Object.isFrozen(re));
    assert.throws(() => { re.test = () => true; }, TypeError);
  }
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "SM-99")], selected: [] })), "bad_plan", "validation unchanged");
  const { proxy: dead, revoke } = Proxy.revocable([], {});
  revoke();
  assert.equal(validCommand(dead), false);
  assert.equal(code(() => testPlan(dead)), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: dead, selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [], selected: dead })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [dead], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [{ ...t("AT1", "F1"), command: dead }], selected: [] })), "bad_plan");
  // Pre-review: a selection naming a module twice, and test ids that differ only in case, are refused.
  assert.equal(code(() => testPlan({ contractTests: [], selected: ["SM-02", "SM-02"] })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1"), t("at1", "F2")], selected: [] })), "bad_plan");
  // An accessor on the plan input itself is refused.
  assert.equal(code(() => testPlan({ contractTests: [], get selected() { return []; } })), "bad_input");
  // A bad or sparse selection is refused, not skipped.
  assert.equal(code(() => testPlan({ contractTests: [], selected: ["F1"] })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [], selected: new Array(1) })), "bad_input");
  assert.equal(code(() => testPlan({ contractTests: [], selected: new Array(1e9) })), "bad_input", "the length cap is checked before the array is walked");
  assert.equal(code(() => testPlan({ contractTests: new Array(1), selected: [] })), "bad_plan");
  // The input is not mutated by the plan.
  const src = [t("AT1", "F1")];
  const p = testPlan({ contractTests: src, selected: [] });
  p.entries[0].command.push("--x");
  assert.deepEqual(src[0].command, ["pnpm", "--filter", "@app/web", "test"]);
});

test("AT4: a command is an argv array with a bounded timeout and a working directory inside the worktree", () => {
  assert.equal(validCommand(["pnpm", "test"]), true);
  // Decision 3a: only allowlisted programs; an empty later argument is kept (Codex PR286-r3).
  for (const c of [["node", "--test", ""], ["python3", "-m", "pytest"], ["go", "test", "./..."], ["cargo", "test"]]) assert.equal(validCommand(c), true, JSON.stringify(c));
  for (const c of ["pnpm test", [], ["pnpm test && rm -rf x"], ["sh", "-c", "pnpm test"], ["/bin/bash", "-c", "x"], ["env", "sh", "-c", "x"], ["/usr/bin/busybox", "sh"], ["xargs", "rm"], ["csh", "-c", "x"], ["/usr/bin/setsid", "sh"], ["tcsh"], ["find", ".", "-exec", "sh", ";"], [""], ["pnpm", 1], new Array(1), ["flock", "/tmp/x", "sh"], ["./node_modules/.bin/vitest"], ["/usr/bin/node", "t.js"], ["chrt", "1", "x"], ["npx", "x"], ["PNPM", "test"]]) assert.equal(validCommand(c), false, JSON.stringify(c));
  for (const d of [".", "apps/web", "packages/a.b"]) assert.equal(validCwd(d), true, d);
  for (const d of ["/", "/etc", "..", "../x", "a/../../b", "a//b", "./a", "a\\b", "", "a/."]) assert.equal(validCwd(d), false, d);
  for (const timeoutSec of [0, 1801, 1.5, "60"]) assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1", { timeoutSec })], selected: [] })), "bad_plan", String(timeoutSec));
  assert.equal(testPlan({ contractTests: [t("AT1", "F1", { timeoutSec: 1800 })], selected: [] }).entries[0].timeoutSec, 1800);
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1", { command: "pnpm test" })], selected: [] })), "bad_plan");
  assert.equal(code(() => testPlan({ contractTests: [t("AT1", "F1", { cwd: "../other" })], selected: [] })), "bad_plan");
});
