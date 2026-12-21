// S6-a acceptance tests AT1-AT5 (docs/modules/S6.md), on the real catalogue.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { contractTests, requireSelection } from "@devos/build-loop";
import { EDITED_CHECKS, FLOOR_CHECKS, HALF_LIVE_CHECKS, LIVE_CHECKS, MAX_REPORT, provenBy, readinessReport, SCAN_CHECKS, reportText, ReadinessError } from "../dist/index.js";

const catalogue = parse(fs.readFileSync(new URL("../../../docs/standards/build-standard.yaml", import.meta.url), "utf8"));
const SHA = "a".repeat(40), OLD = "b".repeat(40);

/** The list M3.2's `contractTests` gives for a selection, and the rest of the catalogue as not selected. */
function input(selection = { "SM-02": "full", "SM-03": "full", "SM-06": "lite" }) {
  const checks = [], unselected = [];
  for (const m of catalogue.modules) {
    const add = (level, list) => { for (const c of list) checks.push({ id: c.id, module: m.id, level, how: c.how, check: c.check }); };
    const level = selection[m.id];
    if (m.kind === "floor") add("floor", m.checks);
    else if (!level) unselected.push({ module: m.id, reason: `${m.id} is not needed` });
    else if (m.kind === "opt_in") add("opt_in", m.checks);
    else { add("lite", m.lite.checks); if (level === "full") add("full", m.full.checks); }
  }
  return { sha: SHA, standard: catalogue.version, checks, unselected, results: [] };
}
const passes = (i) => i.checks.filter((c) => c.how !== "review" && !LIVE_CHECKS.includes(c.id)).map((c) => ({ check: c.id, sha: SHA, ok: true, evidence: `artifact:${c.id}` }));
const state = (r, id) => r.checks.find((c) => c.id === id).state;

test("AT1: the report lists the floor and the selected checks only, and every other module with its reason", () => {
  const r = readinessReport(input());
  assert.deepEqual(r.checks.map((c) => c.id), ["F1-1", "F1-2", "F1-3", "F1-4", "F2-1", "F2-2", "F3-1", "F3-2",
    "SM-02-L1", "SM-02-L2", "SM-02-F1", "SM-02-F2", "SM-03-L1", "SM-03-L2", "SM-03-F1", "SM-03-F2", "SM-06-L1", "SM-06-L2"]);
  assert.equal(r.notRun.length, 18);
  assert.deepEqual(r.notRun[0], { module: "SM-01", reason: "SM-01 is not needed" });
  assert.equal(r.notRun.some((n) => ["SM-02", "SM-03", "SM-06"].includes(n.module)), false);
});

test("AT2: green needs every automatic check passed on this very commit", () => {
  const i = input();
  const all = passes(i);
  const green = readinessReport({ ...i, results: all });
  assert.equal(green.result, "green");
  assert.deepEqual([state(green, "F1-1"), green.checks[0].evidence], ["pass", "artifact:F1-1"]);
  for (const one of all) {
    const others = all.filter((r) => r !== one);
    for (const [results, want] of [[[...others, { ...one, ok: false }], "fail"], [others, "missing"], [[...others, { ...one, sha: OLD }], "missing"]]) {
      const r = readinessReport({ ...i, results });
      assert.equal(r.result, want === "fail" ? "red" : "incomplete");
      assert.deepEqual(r.checks.filter((c) => c.state === "fail" || c.state === "missing").map((c) => [c.id, c.state]), [[one.check, want]]);
    }
  }
});

test("AT2: a failure is red at once, whatever has not run yet", () => {
  const r = readinessReport({ ...input(), results: [{ check: "F1-1", sha: SHA, ok: false, evidence: "x" }] });
  assert.deepEqual([r.result, state(r, "F1-1"), state(r, "F1-2")], ["red", "fail", "missing"]);
});

test("AT3: what only Codex or a deployed stack can show is named as that, never as passed", () => {
  const i = input();
  const all = passes(i);
  const r = readinessReport({ ...i, results: all });
  for (const id of ["F3-1", "F3-2", "SM-03-F1"]) assert.equal(state(r, id), "live");
  for (const id of ["F1-4", "SM-06-L1"]) assert.equal(state(r, id), "review");
  const add = (check, ok) => readinessReport({ ...i, results: [...all, { check, sha: SHA, ok, evidence: "x" }] });
  assert.deepEqual([state(add("F1-4", true), "F1-4"), add("F1-4", true).result], ["review", "green"]); // Codex's to judge
  assert.deepEqual([state(add("F1-4", false), "F1-4"), add("F1-4", false).result], ["fail", "red"]);
  for (const ok of [true, false]) assert.throws(() => add("F3-1", ok), ReadinessError); // it belongs to the deploy
  // A pass says who has still to speak.
  const open = (rep, id) => rep.checks.find((c) => c.id === id).open;
  assert.deepEqual(["F1-1", "F1-4", "F3-1", "SM-02-L1"].map((id) => [state(r, id), open(r, id)]), [["pass", []], ["review", ["codex"]], ["live", ["live"]], ["pass", ["codex"]]]);
  const j = input({ "SM-08": "full" });
  const purge = readinessReport({ ...j, results: passes(j) });
  assert.deepEqual([state(purge, "SM-08-F1"), open(purge, "SM-08-F1"), purge.result], ["pass", ["live"], "green"]);
  assert.equal(readinessReport({ ...j, results: passes(j).filter((x) => x.check !== "SM-08-F1") }).result, "incomplete");
  const e = input({ "SM-11": "full" }); // the journey test is the app's own: Codex says whether it is one
  const journey = readinessReport({ ...e, results: passes(e) });
  assert.deepEqual([state(journey, "SM-11-L1"), open(journey, "SM-11-L1"), open(journey, "SM-11-F2")], ["pass", ["codex"], []]);
  // Only these belong in the Tester's plan.
  assert.deepEqual(i.checks.filter((c) => provenBy(c) === "test").map((c) => c.id), ["F2-2", "SM-02-L1", "SM-02-L2", "SM-02-F1", "SM-02-F2", "SM-03-L1", "SM-03-L2", "SM-03-F2"]);
});

test("AT4: a failure wins over a pass in either order, and a result nobody asked for is refused", () => {
  const i = input();
  const all = passes(i);
  const fail = { check: "F1-1", sha: SHA, ok: false, evidence: "scan:1" };
  for (const results of [[fail, ...all], [...all, fail]]) {
    const r = readinessReport({ ...i, results });
    assert.deepEqual([r.result, state(r, "F1-1"), r.checks[0].evidence], ["red", "fail", "scan:1"]);
  }
  const refused = (o) => assert.throws(() => readinessReport({ ...i, ...o }), (e) => e instanceof ReadinessError && e.code === "bad_input");
  refused({ results: [{ check: "SM-17-L1", sha: SHA, ok: true, evidence: "x" }] });
  refused({ results: [{ check: "F1-1", sha: SHA, ok: "true", evidence: "x" }] });
  for (const evidence of ["", "a b", "x".repeat(501), "é", undefined, 5]) refused({ results: [{ check: "F1-1", sha: SHA, ok: true, evidence }] });
  refused({ sha: "main" });
  refused({ standard: "latest" });
  refused({ checks: [] });
  refused({ checks: i.checks.filter((c) => c.module !== "F2") });
  refused({ checks: [...i.checks, i.checks[0]] });
  refused({ unselected: [...i.unselected, { module: "SM-02", reason: "x" }] });
});

test("AT5: the same facts give the same bytes, the live list is the catalogue's, and the largest report fits", () => {
  const i = input();
  const results = [...passes(i), { check: "F1-1", sha: SHA, ok: true, evidence: "artifact:0" }, { check: "F1-2", sha: SHA, ok: true, evidence: null }, { check: "F2-1", sha: SHA, ok: false, evidence: "b" }, { check: "F2-1", sha: SHA, ok: false, evidence: "a" }];
  const text = reportText(readinessReport({ ...i, results }));
  assert.equal(reportText(readinessReport({ ...i, results: [...results].reverse() })), text);
  assert.deepEqual(JSON.parse(text), readinessReport({ ...i, results }));

  const full = input(Object.fromEntries(catalogue.modules.map((m) => [m.id, "full"])));
  const ids = full.checks.map((c) => c.id);
  for (const id of [...LIVE_CHECKS, ...HALF_LIVE_CHECKS, ...EDITED_CHECKS, ...SCAN_CHECKS]) assert.ok(ids.includes(id), id);
  const big = readinessReport({ ...full, results: ids.filter((id) => !LIVE_CHECKS.includes(id)).map((check) => ({ check, sha: SHA, ok: true, evidence: "x".repeat(500) })) });
  assert.ok(reportText(big).length < MAX_REPORT);
  const long = readinessReport({ ...i, unselected: [{ module: "SM-01", reason: "x".repeat(MAX_REPORT) }] });
  assert.throws(() => reportText(long), ReadinessError);
});

test("AT16: the report joins M3.2's own list as it comes, and no check of the floor can be left out of it", () => {
  const checks = contractTests(catalogue, requireSelection({ kind: "app", selection: [{ module: "SM-02", level: "full" }, { module: "SM-06", level: "lite" }, { module: "SM-C1", level: "lite" }] }));
  const taken = new Set(checks.map((c) => c.module));
  const i = { sha: SHA, standard: catalogue.version, checks, unselected: catalogue.modules.filter((m) => !taken.has(m.id)).map((m) => ({ module: m.id, reason: "not needed" })), results: [] };
  const r = readinessReport({ ...i, results: passes(i) });
  assert.deepEqual([r.result, r.checks.map((c) => [c.id, c.level])], ["green", checks.map((c) => [c.id, c.level])]);
  assert.deepEqual(checks.filter((c) => c.level === "floor").map((c) => c.id), FLOOR_CHECKS);
  assert.equal(r.notRun.length, catalogue.modules.length - taken.size);
  for (const id of FLOOR_CHECKS) assert.throws(() => readinessReport({ ...i, checks: checks.filter((c) => c.id !== id) }), (e) => e.code === "bad_input" && e.message.includes(id), id);
});
