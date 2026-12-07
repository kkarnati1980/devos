// M3.4-c2-b-2b-1 (docs/modules/M3.4.md, design note "The PR's review history is an append-only log"): the history
// fold and the run-state rule, without a database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "@devos/review";
import { historyFromLog, runStateOf, verdictKey, ReviewLogError } from "../dist/review-log.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const round = (r, head, runId = `run${r}`) => ({ kind: "round", round: r, head, runId, jobKey: `k${r}` });
const fold = ({ head = A, ci = null, entries, verdicts = {}, runs = {} }) =>
  historyFromLog({ head, ci, entries, verdicts: new Map(Object.entries(verdicts)), runs: new Map(Object.entries(runs)) });
const inconsistent = (fn) => assert.throws(fn, (e) => e instanceof ReviewLogError && e.code === "review-log-inconsistent");

test("a round with a stored verdict is that verdict's round; findings are F1..Fn and default to accepted", () => {
  const h = fold({
    head: B,
    entries: [round(0, A), round(1, B), { kind: "response", round: 0, finding: "F2", response: "disputed" }],
    verdicts: { [verdictKey(A, 0)]: { verdict: "CHANGES_REQUESTED", findings: 2 }, [verdictKey(B, 1)]: { verdict: "PASS", findings: 0 } },
    runs: { run0: "succeeded", run1: "succeeded" },
  });
  assert.deepEqual(h.rounds, [
    { sha: A, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "accepted" }, { id: "F2", response: "disputed" }] },
    { sha: B, verdict: "PASS", findings: [] },
  ]);
  assert.equal(h.tieBreak, null);
});

test("a round whose run ended without a verdict is an error round, so the step is fix (never a second paid call)", () => {
  for (const status of ["failed", "cancelled", "limit_hit", "succeeded", undefined]) {
    const runs = status ? { run0: status } : {};
    const h = fold({ entries: [round(0, A)], runs });
    assert.deepEqual(h.rounds, [{ sha: A, verdict: "error", findings: [] }], String(status));
    assert.equal(nextStep(h), "fix");
  }
});

test("a round whose run is still open is not a round yet, and must be the newest", () => {
  for (const status of ["queued", "running"]) {
    assert.deepEqual(fold({ entries: [round(0, A)], runs: { run0: status } }).rounds, []);
  }
  inconsistent(() => fold({ head: B, entries: [round(0, A), round(1, B)], runs: { run0: "running", run1: "failed" } }));
});

test("rounds must be 0..n-1 with no gap or repeat, and responses must name a finding that exists", () => {
  inconsistent(() => fold({ entries: [round(1, A)], runs: { run1: "failed" } }));
  inconsistent(() => fold({ entries: [round(0, A), round(0, A, "x")], runs: { run0: "failed", x: "failed" } }));
  const v = { [verdictKey(A, 0)]: { verdict: "CHANGES_REQUESTED", findings: 1 } };
  inconsistent(() => fold({ entries: [round(0, A), { kind: "response", round: 0, finding: "F2", response: "disputed" }], verdicts: v }));
  inconsistent(() => fold({ entries: [round(0, A), { kind: "response", round: 1, finding: "F1", response: "disputed" }], verdicts: v }));
  inconsistent(() => fold({
    entries: [round(0, A), { kind: "response", round: 0, finding: "F1", response: "disputed" }, { kind: "response", round: 0, finding: "F1", response: "accepted" }],
    verdicts: v,
  }));
});

test("a verdict stored for another head's key is not this round's (the verdict is read per (head, round))", () => {
  const h = fold({ entries: [round(0, A)], verdicts: { [verdictKey(B, 0)]: { verdict: "PASS", findings: 0 } }, runs: { run0: "failed" } });
  assert.equal(h.rounds[0].verdict, "error");
});

function disputedTwice() {
  return {
    head: B,
    entries: [
      round(0, A), round(1, B),
      { kind: "response", round: 0, finding: "F1", response: "disputed" },
      { kind: "response", round: 1, finding: "F1", response: "disputed" },
      { kind: "response", round: 1, finding: "F2", response: "disputed" },
    ],
    verdicts: { [verdictKey(A, 0)]: { verdict: "CHANGES_REQUESTED", findings: 1 }, [verdictKey(B, 1)]: { verdict: "CHANGES_REQUESTED", findings: 2 } },
    runs: { run0: "succeeded", run1: "succeeded" },
  };
}

test("two disputed rounds fold into a history whose next step is the tie-break", () => {
  assert.equal(nextStep(fold(disputedTwice())), "tie-break");
});

test("the newest ruling is the tie-break; an upheld finding's side defaults to fixing and KK's decision overrides it", () => {
  const base = disputedTwice();
  const ruling = { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F2", outcome: "dismissed" }] };
  let h = fold({ ...base, entries: [...base.entries, ruling] });
  assert.deepEqual(h.tieBreak, { round: 1, rulings: [{ finding: "F1", outcome: "upheld", builder: "fixing" }, { finding: "F2", outcome: "dismissed" }] });
  assert.equal(nextStep(h), "fix");

  const disputing = { kind: "ruling_response", round: 1, finding: "F1", builder: "disputing" };
  h = fold({ ...base, entries: [...base.entries, ruling, disputing] });
  assert.equal(nextStep(h), "kk-card");

  h = fold({ ...base, entries: [...base.entries, ruling, disputing, { kind: "kk_decision", round: 1, finding: "F1", decision: "fix" }] });
  assert.equal(h.tieBreak.rulings[0].builder, "fixing");
  assert.equal(nextStep(h), "fix");

  h = fold({ ...base, entries: [...base.entries, ruling, disputing, { kind: "kk_decision", round: 1, finding: "F1", decision: "dismiss" }] });
  assert.deepEqual(h.tieBreak.rulings, [{ finding: "F1", outcome: "dismissed" }, { finding: "F2", outcome: "dismissed" }]);
  assert.equal(nextStep(h), "review");
});

test("a ruling the history cannot hold (a finding that was not disputed) is refused, never guessed", () => {
  const base = disputedTwice();
  inconsistent(() => fold({ ...base, entries: [...base.entries, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }] }] }));
  inconsistent(() => fold({ ...base, head: C, entries: [...base.entries, { kind: "ruling", round: 0, rulings: [{ finding: "F9", outcome: "upheld" }] }] }));
});

test("runStateOf: stored wins over the row, open is active, anything else is ended, no entry is null", () => {
  const e = round(0, A);
  assert.equal(runStateOf(null, false, undefined), null);
  assert.equal(runStateOf(e, true, "running"), "stored");
  assert.equal(runStateOf(e, false, "queued"), "active");
  assert.equal(runStateOf(e, false, "running"), "active");
  for (const s of ["succeeded", "failed", "cancelled", "limit_hit", undefined]) assert.equal(runStateOf(e, false, s), "ended");
});

test("a Builder side or KK decision for a finding no stored ruling holds is refused, never dropped (pre-review L2)", () => {
  const base = disputedTwice();
  const ruling = { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F2", outcome: "dismissed" }] };
  inconsistent(() => fold({ ...base, entries: [...base.entries, ruling, { kind: "kk_decision", round: 1, finding: "F7", decision: "fix" }] }));
  inconsistent(() => fold({ ...base, entries: [...base.entries, ruling, { kind: "ruling_response", round: 0, finding: "F1", builder: "disputing" }] }));
  inconsistent(() => fold({ ...base, entries: [...base.entries, ruling, { kind: "kk_decision", round: 1, finding: "F2", decision: "fix" }] }));
});
