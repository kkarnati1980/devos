// M3.5-d1 (docs/modules/M3.5.md, decision 5; AT12b): joined plans, judged by the real `testPlan` and `moduleStatus`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { evidenceFor, moduleStatus, testPlan, MAX_CONTRACT_TEXT, TIMEOUT } from "@devos/tester";
import { joinTests } from "../dist/preview-plan.js";

const t = (id, reqs, o = {}) => ({ id, requirementIds: reqs, command: ["node", "--test", `${id}.mjs`], cwd: ".", ...o });
const check = (id, reqs, o = {}) => t(id, reqs, { module: id.slice(0, id.lastIndexOf("-")), ...o });
const mod = (id, ...tests) => ({ id, tests: JSON.stringify(tests) });
const planOf = (j, selected = []) => { assert.ok("tests" in j, JSON.stringify(j)); return testPlan({ contractTests: j.tests, selected }); };
const DUE = ["F2-2"];

test("AT12b: two modules with the same floor check and an AT1 each join into one plan testPlan accepts", () => {
  const a = mod("login", t("AT1", ["FR-1"]), check("F2-2", ["FR-1"]));
  const b = mod("report", t("AT1", ["FR-7"]), check("F2-2", ["FR-7", "FR-1"], { timeoutSec: TIMEOUT.defaultSec }));
  const p = planOf(joinTests([a], b, DUE));
  assert.deepEqual(p.dropped, []);
  assert.deepEqual(p.entries.map((e) => [e.module, e.requirementIds]), [[null, ["FR-1"]], ["F2", ["FR-7", "FR-1"]], [null, ["FR-7"]]], "the candidate's ids come first; a default timeout is the same as none");
  assert.deepEqual(p.entries.map((e) => e.id.replace(/^m[0-9a-f]{8}\./, "m.")), ["m.AT1", "F2-2", "m.AT1"]);
  assert.notEqual(p.entries[0].id, p.entries[2].id);
  assert.equal(planOf(joinTests([], a, DUE)).entries[0].id, p.entries[0].id, "a module's mark is its own, whatever stands beside it");
});

test("AT12b: only the due checks go in; a due one that no contract lists is a gap", () => {
  const a = mod("login", t("AT1", ["FR-1"]), check("F1-1", []), check("F2-2", []), check("SM-02-L2", ["FR-1"]), check("SM-17-L1", []));
  assert.deepEqual(planOf(joinTests([], a, ["F2-2", "SM-02-L2"]), ["SM-02"]).entries.slice(1).map((e) => e.id), ["F2-2", "SM-02-L2"], "no scan, and nothing that is not due");
  assert.deepEqual(joinTests([a], mod("x", t("AT1", ["FR-2"])), ["F2-2", "SM-05-L1"]), { fix: "plan_gap", test: "SM-05-L1" });
  // Found in a merged module's contract only: enough.
  planOf(joinTests([a], mod("x", t("AT1", ["FR-2"])), DUE));
});

test("AT12b: the same check in another shape, a repeated or an over-long id is the candidate's plan_conflict", () => {
  const a = mod("login", check("F2-2", ["FR-1"]));
  for (const o of [{ command: ["node", "other.mjs"] }, { cwd: "web" }, { timeoutSec: 30 }, { module: "F3" }]) {
    assert.deepEqual(joinTests([a], mod("b", check("F2-2", ["FR-2"], o)), DUE), { fix: "plan_conflict", test: "F2-2" }, JSON.stringify(o));
  }
  assert.deepEqual(joinTests([a], mod("b", t("AT1", ["FR-1"]), t("at1", ["FR-1"])), DUE), { fix: "plan_conflict", test: "at1" });
  assert.deepEqual(joinTests([], mod("b", check("SM-02-L2", ["FR-1"], { module: "SM-05" })), ["SM-02-L2"]), { fix: "plan_conflict", test: "SM-02-L2" }, "testPlan would leave it out without an error");
  const long = `A${"x".repeat(30)}`;
  assert.deepEqual(joinTests([a], mod("b", t(long, ["FR-1"])), DUE), { fix: "plan_conflict", test: long });
  planOf(joinTests([a], mod("b", t(long.slice(0, 30), ["FR-1"])), DUE));
});

test("AT12b: M3.3's limits: 20 requirement ids on a check, 500 tests, 2 Mi characters", () => {
  const ids = (n, p) => Array.from({ length: n }, (_, i) => `${p}-${i}`);
  const p = planOf(joinTests([mod("a", check("F2-2", ids(20, "FR")))], mod("b", check("F2-2", ids(3, "NFR"))), DUE));
  assert.deepEqual(p.entries[0].requirementIds, [...ids(3, "NFR"), ...ids(17, "FR")]);
  const many = (id, n, o) => mod(id, ...Array.from({ length: n }, (_, i) => t(`AT${i}`, ["FR-1"], o)));
  planOf(joinTests([many("a", 250)], many("b", 250), []));
  assert.deepEqual(joinTests([many("a", 250)], many("b", 251), []), { fix: "plan_too_large", test: null });
  const big = { command: ["node", ...Array(63).fill("x".repeat(1000))] };
  assert.deepEqual(joinTests([many("a", 20, big)], many("b", 20, big), []), { fix: "plan_too_large", test: null });
  assert.equal(MAX_CONTRACT_TEXT, 2 * 2 ** 20);
});

test("a plan built again after a module was reopened would not read the old results, which is why it is stored", () => {
  const sha = "a".repeat(40);
  const a = mod("login", check("F2-2", ["FR-1"])), b = mod("report", check("F2-2", ["FR-7"]));
  const stored = JSON.stringify(planOf(joinTests([a], b, DUE)));
  const results = JSON.stringify(JSON.parse(stored).entries.map((e) => evidenceFor(sha, JSON.stringify(e), JSON.stringify({ exitCode: 0, timedOut: false, signal: null, error: null, outputRef: null }))));
  assert.equal(moduleStatus(sha, stored, results).status, "green");
  const again = JSON.stringify(planOf(joinTests([b], a, DUE)));
  assert.notEqual(moduleStatus(sha, again, results).status, "green");
});

test("a contract that is not a list of tests is an error of ours, not the candidate's", () => {
  for (const tests of ["", "{}", "[null]", '[{"id":1}]', '[{"id":"AT1"}]']) assert.throws(() => joinTests([{ id: "a", tests }], mod("b"), []), { message: "preview-plan-contract-unreadable" }, tests);
});
