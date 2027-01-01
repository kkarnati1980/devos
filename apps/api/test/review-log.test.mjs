// M3.4-c2-b-2b-1 (docs/modules/M3.4.md, design note "The PR's review history is an append-only log"): the history
// fold and the run-state rule, without a database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { nextStep } from "@devos/review";
import { advance } from "../dist/review-driver.js";
import { accepts, historyFromLog, runStateOf, verdictKey, ReviewLogError } from "../dist/review-log.js";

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

const acc = (base, entry, runs = {}) =>
  accepts(entry, base.entries, new Map(Object.entries(base.verdicts)), new Map(Object.entries({ ...base.runs, ...runs })));
const tb = (round, attempt, ...findings) => ({ kind: "tiebreak", round, attempt, findings, runId: `tb${attempt}`, jobKey: `t${attempt}` });

test("c2-b-2b-2: a review round joins the log only when the history, read now, asks for a review of its head", () => {
  const base = disputedTwice();
  assert.equal(acc(base, round(2, C)), false, "two disputed rounds: it is the tie-break's turn (AT10)");
  const once = { ...base, entries: base.entries.filter((e) => !(e.kind === "response" && e.round === 1)) };
  assert.equal(acc(once, round(2, C)), true);
  assert.equal(acc(once, round(2, B)), false, "the same head is never reviewed twice");
  assert.equal(acc(once, round(3, C)), false, "a gap");
  // After a tie-break that dismissed everything, the same head is reviewed once more.
  const dismissed = { ...base, entries: [...base.entries, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "dismissed" }, { finding: "F2", outcome: "dismissed" }] }] };
  assert.equal(acc(dismissed, round(2, B)), true);
});

test("c2-b-2b-2: an answer or a side is taken only while its round is the newest; an answer also needs no tie-break or ruling", () => {
  const base = disputedTwice();
  const entries = base.entries.filter((e) => e.kind === "round");
  const answer = (r) => ({ kind: "response", round: r, finding: "F1", response: "disputed" });
  assert.equal(acc({ ...base, entries }, answer(1)), true);
  assert.equal(acc({ ...base, entries }, answer(0)), false, "the next round is logged");
  const asked = { ...base, entries: [...entries, { ...answer(1), finding: "F2" }, tb(1, 1, "F2")] };
  assert.equal(acc(asked, answer(1)), false, "Opus was already asked");
  // The Builder's side on a ruling is frozen by the next round too; KK's decision is always taken.
  const ruled = { ...base, entries: [...base.entries, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F2", outcome: "dismissed" }] }] };
  const side = { kind: "ruling_response", round: 1, finding: "F1", builder: "disputing" };
  const kk = { kind: "kk_decision", round: 1, finding: "F1", decision: "dismiss" };
  assert.deepEqual([acc(ruled, side), acc(ruled, kk)], [true, true]);
  const moved = { ...ruled, entries: [...ruled.entries, round(2, C)], runs: { ...ruled.runs, run2: "running" } };
  assert.deepEqual([acc(moved, side), acc(moved, kk)], [false, true]);
});

test("c2-b-2b-2: tie-break attempt n needs attempt n-1 logged and ended, the same findings and no ruling yet", () => {
  const base = disputedTwice();
  assert.equal(acc(base, tb(1, 1, "F1", "F2")), true);
  assert.equal(acc(base, tb(1, 1, "F1")), false, "not every disputed finding");
  assert.equal(acc(base, tb(1, 2, "F1", "F2")), false, "no attempt 1");
  const one = { ...base, entries: [...base.entries, tb(1, 1, "F1", "F2")] };
  assert.equal(acc(one, tb(1, 2, "F1", "F2"), { tb1: "running" }), false, "attempt 1 is still open");
  assert.equal(acc(one, tb(1, 2, "F1", "F2"), { tb1: "failed" }), true);
  assert.equal(acc(one, tb(1, 3, "F1", "F2"), { tb1: "failed" }), false, "no attempt 2");
  const ruled = { ...one, entries: [...one.entries, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F2", outcome: "dismissed" }] }] };
  assert.equal(acc(ruled, tb(1, 2, "F1", "F2"), { tb1: "failed" }), false, "already ruled");
});

test("c2-b-2b-2: whatever order answers, pushes, results and KK's decisions land in, no paid call is wasted", async () => {
  // A small seeded generator, so a failure names the seed that reproduces it.
  const rng = (seed) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const reached = new Set();
  for (let seed = 1; seed <= 400; seed++) {
    const rand = rng(seed);
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const entries = [], verdicts = new Map(), runs = new Map(), jobs = [], cards = [], paid = [];
    let heads = 1;
    const sha = (n) => n.toString(16).padStart(40, "0");
    const write = (list) => {
      const log = [...entries];
      for (const e of list) { if (!accepts(e, log, verdicts, runs)) return false; log.push(e); }
      entries.push(...log.slice(entries.length));
      return true;
    };
    const answer = () => {
      const r = entries.filter((e) => e.kind === "round").length - 1 - Math.floor(rand() * 2);
      const v = entries.find((e) => e.kind === "round" && e.round === r) && [...verdicts].find(([k]) => k.endsWith(`#${r}`))?.[1];
      if (!v) return;
      const ids = Array.from({ length: v.findings }, (_, i) => `F${i + 1}`);
      write(ids.map((finding) => ({ kind: "response", round: r, finding, response: pick(["accepted", "disputed", "disputed"]) })));
      const ruled = entries.filter((e) => e.kind === "ruling").at(-1);
      const up = ruled?.rulings.find((x) => x.outcome === "upheld");
      if (up) write([{ kind: "ruling_response", round: ruled.round, finding: up.finding, builder: pick(["fixing", "disputing"]) }]);
    };
    const finish = () => {
      const job = jobs.shift();
      if (!job) return;
      const ok = rand() < 0.7;
      if (ok && job.kind === "round") {
        const pass = rand() < 0.15;
        verdicts.set(verdictKey(job.head, job.round), { verdict: pass ? "PASS" : "CHANGES_REQUESTED", findings: pass ? 0 : 1 + Math.floor(rand() * 3) });
      }
      // A paid ruling can always be stored.
      if (ok && job.kind === "tiebreak") assert.ok(write([{ kind: "ruling", round: job.round, rulings: job.findings.map((finding) => ({ finding, outcome: pick(["upheld", "dismissed"]) })) }]), `seed ${seed}`);
      runs.set(job.runId, ok ? "succeeded" : "failed");
    };
    const decide = () => { const c = cards.find((x) => x.status === "pending"); if (c) Object.assign(c, { status: pick(["approved", "rejected"]), decidedAt: new Date(cards.length) }); };
    const push = () => { heads++; };
    const other = () => pick([answer, answer, push, finish, decide])();
    const deps = {
      prBusy: async () => jobs.length > 0,
      history: async () => {
        const h = historyFromLog({ head: sha(heads), ci: null, entries, verdicts, runs });
        if (rand() < 0.5) other(); // something lands after the driver read the history
        return h;
      },
      runState: async (key) => {
        const e = entries.find((x) => x.jobKey === key);
        const stored = e && (e.kind === "round" ? verdicts.has(verdictKey(e.head, e.round)) : entries.some((x) => x.kind === "ruling" && x.round === e.round));
        return runStateOf(e ?? null, Boolean(stored), runs.get(e?.runId));
      },
      // c2-b-2b-3's order: the entry first; refused means no call.
      enqueue: async (req, jobKey) => {
        const runId = `run${seed}-${paid.length}`;
        const e = req.kind === "review"
          ? { kind: "round", round: req.round, head: req.head, runId, jobKey }
          : { kind: "tiebreak", round: req.tieBreak.round, attempt: req.tieBreak.attempt ?? 1, findings: req.tieBreak.findings, runId, jobKey };
        runs.set(runId, "queued");
        if (!write([e])) { runs.delete(runId); reached.add("refused"); return; }
        jobs.push(e); paid.push(jobKey);
      },
      recordKkDecision: async (_pr, d) => { assert.ok(write([{ kind: "kk_decision", ...d }]), `seed ${seed}`); },
      cards: {
        list: async (f) => cards.filter((c) => c.action === f.action && c.target === f.target),
        raiseCard: async (c) => { cards.push({ ...c, status: "pending", createdAt: new Date(0), decidedAt: null }); },
      },
    };
    for (let i = 0; i < 60; i++) {
      const out = await advance(deps, { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7 });
      reached.add(out.blocked ?? out.step);
      assert.notEqual(out.blocked, "ruling_cannot_decide", `seed ${seed}`);
      other();
    }
    assert.equal(new Set(paid).size, paid.length, `seed ${seed}: one paid call per decision`);
  }
  for (const s of ["review", "fix", "tie-break", "kk-card", "split", "refused", "kk_rejected", "attempts_exhausted", "run_ended", "pr_busy"]) assert.ok(reached.has(s), s);
});

test("Codex PR556-r1: no review round starts while the newest ruling has an upheld finding with no side; a later round frees it", async () => {
  const { sidesPending } = await import("../dist/review-log.js");
  const ruling = { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "dismissed" }, { finding: "F2", outcome: "upheld" }] };
  assert.equal(sidesPending([]), false);
  assert.equal(sidesPending([{ ...ruling, rulings: [{ finding: "F1", outcome: "dismissed" }] }]), false, "nothing upheld");
  assert.equal(sidesPending([ruling]), true);
  assert.equal(sidesPending([ruling, { kind: "ruling_response", round: 1, finding: "F2", builder: "fixing" }]), false);
  assert.equal(sidesPending([ruling, { kind: "kk_decision", round: 1, finding: "F2", decision: "dismiss" }]), false);
  assert.equal(sidesPending([ruling, { kind: "ruling_response", round: 0, finding: "F2", builder: "fixing" }]), true, "an answer to another round");
  assert.equal(sidesPending([ruling, { kind: "round", round: 2, head: "c".repeat(40), runId: "r", jobKey: "k" }]), false, "a later round froze the sides");
  assert.equal(sidesPending([{ ...ruling, round: 0 }, { ...ruling, rulings: [{ finding: "F1", outcome: "dismissed" }] }]), false, "only the newest ruling");
});

test("Codex PR556-r1 (pre-review L1): the log refuses a review round while an upheld finding has no side, under its own rule", () => {
  const base = disputedTwice();
  base.entries.push(tb(1, 1, "F1", "F2"), { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "dismissed" }, { finding: "F2", outcome: "upheld" }] });
  base.runs.tb1 = "succeeded";
  const next = { kind: "round", round: 2, head: C, runId: "run2", jobKey: "k2" };
  assert.equal(acc(base, next), false, "the Builder has not answered F2");
  for (const side of [{ kind: "ruling_response", round: 1, finding: "F2", builder: "fixing" }, { kind: "kk_decision", round: 1, finding: "F2", decision: "fix" }]) {
    assert.equal(acc({ ...base, entries: [...base.entries, side] }, next), true);
  }
});
