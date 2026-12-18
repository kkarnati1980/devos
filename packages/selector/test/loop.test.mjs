// S5-b (docs/modules/S5.md): AT3, AT6 and AT7 (core halves), AT-b1 … AT-b3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CAP, OPT_IN, SELECTABLE, autoAdd, challenged, charge, evaluated, needsReselection, next, parseSelection, renderSelection, responded, startLoop } from "../dist/index.js";

const REQ = "b".repeat(64);
const refuses = (fn, code = "bad_input") => assert.throws(fn, (e) => e.name === "SelectorError" && e.code === code);
const input = (over = {}) => ({ catalogue: "1.0.0", requirements: REQ, requirementIds: ["FR-1", "FR-2"], previous: null, mode: "intake", kk: [], cap: DEFAULT_CAP, costs: { evaluate: 50_000, challenge: 50_000, respond: 50_000 }, ...over });
const evaluation = (on = { "SM-01": "lite", "SM-02": "full" }) => ({ rows: SELECTABLE.map((module) => (on[module] ? { module, level: on[module], requirements: ["FR-1"], reason: `${module} is needed.` } : { module, level: null, requirements: [], reason: `${module} is not needed.` })) });
const object = (module, verdict = "add") => ({ module, verdict, reason: `Codex on ${module}.`, requirement_ids: ["FR-2"] });
const decline = (o, cannotArise) => ({ module: o.module, accept: false, reason: "No.", ...(cannotArise ? { cannotArise } : {}) });
const accept = (o) => ({ module: o.module, accept: true, reason: "Agreed." });
/** Runs the loop with the given models; each call costs `usd`. */
const run = (over = {}, { claude = evaluation(), codex = () => [], answer = accept, usd = 10_000 } = {}) => {
  let l = startLoop(input(over));
  const calls = [];
  for (;;) {
    const n = next(l);
    calls.push(n.do);
    if (n.do === "evaluate") l = evaluated(l, claude, usd);
    else if (n.do === "challenge") l = challenged(l, codex(n), usd);
    else if (n.do === "respond") l = responded(l, n.objections.map(answer), usd);
    else return { ...n, calls };
  }
};
const row = (out, module) => out.selection.selected.find((r) => r.module === module);

test("AT3: a Codex that always objects gets exactly 3 challenges; one with no objection gets 1", () => {
  const always = run({}, { codex: () => [object("SM-16")], answer: (o) => decline(o, "No model is called.") });
  assert.equal(always.challenges, 3);
  assert.equal(always.ended, "rounds");
  assert.deepEqual(always.calls, ["evaluate", "challenge", "respond", "challenge", "respond", "challenge", "respond", "done"]);
  for (const items of [[], SELECTABLE.map((m) => object(m, "agree"))]) {
    const once = run({}, { codex: () => items });
    assert.deepEqual([once.challenges, once.ended, once.calls], [1, "agreed", ["evaluate", "challenge", "done"]]);
  }
  // An objection that would change nothing is none: SM-01 is and SM-02 are already in, SM-05 is already out.
  assert.equal(run({}, { codex: () => [object("SM-01", "add"), object("SM-02", "add")] }).challenges, 1);
  assert.equal(run({}, { codex: () => [object("SM-05", "drop"), object("SM-02", "raise_level"), object("SM-01", "lower_level")] }).challenges, 1);
});

test("AT-b1: each accepted verdict is applied; a declined add stays out only when Claude names why the risk cannot arise", () => {
  let n = 0;
  const once = (items) => () => (n++ ? [] : items);
  const all = [object("SM-15"), object("SM-01", "raise_level"), object("SM-02", "lower_level")];
  const out = run({}, { codex: once(all) });
  assert.deepEqual(row(out, "SM-15"), { module: "SM-15", level: "lite", by: "spec", requirements: ["FR-2"], reason: "Codex on SM-15." });
  assert.deepEqual([row(out, "SM-01").level, row(out, "SM-02").level], ["full", "lite"]);
  // PR511-r1: a level change carries its own reason, and a raise the requirement ids that justify it, also in the dispute.
  assert.deepEqual(row(out, "SM-01"), { module: "SM-01", level: "full", by: "spec", requirements: ["FR-2", "FR-1"], reason: "Codex on SM-01." });
  assert.deepEqual(row(out, "SM-02"), { module: "SM-02", level: "lite", by: "spec", requirements: ["FR-1"], reason: "Codex on SM-02." });
  assert.deepEqual(out.disputes.find((d) => d.module === "SM-01").requirements, ["FR-2"]);
  n = 0;
  const dropped = run({}, { codex: once([object("SM-01", "drop")]) });
  assert.deepEqual(dropped.selection.unselected.find((r) => r.module === "SM-01"), { module: "SM-01", by: "spec", reason: "Codex on SM-01." });
  for (const why of [undefined, " "]) {
    n = 0;
    const tie = run({}, { codex: once([object("SM-15")]), answer: (o) => decline(o, why) });
    assert.equal(row(tie, "SM-15").level, "lite");
    assert.deepEqual(tie.disputes, [{ round: 1, module: "SM-15", verdict: "add", codex: "Codex on SM-15.", requirements: ["FR-2"], claude: "No.", outcome: "tie_break" }]);
  }
  n = 0;
  const named = run({}, { codex: once([object("SM-15"), object("SM-01", "drop")]), answer: (o) => decline(o, "The app fetches nothing.") });
  assert.equal(row(named, "SM-15"), undefined);
  assert.equal(row(named, "SM-01").level, "lite");
  assert.deepEqual(named.disputes.map((d) => [d.outcome, d.claude]), [["declined", "The app fetches nothing."], ["declined", "The app fetches nothing."]]);
  parseSelection(renderSelection(named.selection));
});

test("AT6 (core half): KK's add and drop re-run the selection and stand in the result, whatever either model says, and in every later run", () => {
  const claude = evaluation({ "SM-01": "lite", "SM-02": "full", "SM-13": "lite" });
  const first = run({}, { claude });
  assert.equal(row(first, "SM-13").level, "lite", "SM-13 is in before KK drops it");
  const kk = [{ module: "SM-10", do: "add", level: "full", reason: "KK wants flags." }, { module: "SM-13", do: "drop", reason: "KK: not here." }, { module: "SM-C3", do: "add", level: "lite", reason: "KK wants a public URL." }];
  const fight = { claude, codex: () => [object("SM-10", "drop"), object("SM-13", "add"), object("SM-C3", "drop"), object("SM-C1", "add")] };
  const stands = (out) => {
    assert.deepEqual([row(out, "SM-10").by, row(out, "SM-10").level, row(out, "SM-C3").by], ["kk", "full", "kk"]);
    assert.equal(out.selection.unselected.find((r) => r.module === "SM-13").by, "kk");
    assert.equal(row(out, "SM-C1"), undefined);
    assert.equal(out.challenges, 1, "an objection to what KK fixed is no objection");
  };
  const over = run({ previous: first.selection, mode: "override", kk }, fight);
  stands(over);
  stands(run({ previous: over.selection, mode: "milestone" }, fight));
  // A newer word of KK's replaces his older one.
  assert.equal(row(run({ previous: over.selection, mode: "override", kk: [{ module: "SM-10", do: "drop", reason: "KK: no." }] }, { claude }), "SM-10"), undefined);
});

test("AT-b2: an override keeps auto-added modules unless KK drops them; a milestone start may leave them out", () => {
  const hit = { module: "SM-17", signal: "Upload middleware or object storage", file: "a.ts", sha: "a".repeat(40), dropped: false };
  const previous = autoAdd(run().selection, [hit]).selection;
  const codex = () => [object("SM-17", "drop")];
  const over = run({ previous, mode: "override", kk: [{ module: "SM-10", do: "add", level: "lite", reason: "KK." }] }, { codex });
  assert.equal(row(over, "SM-17").by, "auto");
  assert.deepEqual(over.selection.autoAdded, previous.autoAdded);
  const gone = run({ previous, mode: "override", kk: [{ module: "SM-17", do: "drop", reason: "KK." }] });
  assert.deepEqual([row(gone, "SM-17"), gone.selection.autoAdded], [undefined, []]);
  assert.equal(row(run({ previous, mode: "milestone" }), "SM-17"), undefined);
  assert.equal(needsReselection(previous, REQ), false);
  assert.equal(needsReselection(previous, "c".repeat(64)), true);
  // AT-b2: true only for another requirements hash; something that is no hash is refused, never read as "changed".
  for (const h of [undefined, "", "C".repeat(64), "c".repeat(63)]) refuses(() => needsReselection(previous, h));
});

test("AT7 (core half): a call that could pass the cap is never asked for, and the loop still ends with a decided selection", () => {
  const codex = () => [object("SM-15"), object("SM-01", "drop")];
  const answer = (o) => decline(o, "It cannot.");
  // Every cap from nothing to enough for the whole loop: the worst case never passes it.
  for (let cap = 0; cap <= 400_000; cap += 10_000) {
    const out = run({ cap }, { codex, answer, usd: 50_000 });
    assert.ok(out.spent <= cap, String(cap));
    if (cap < 50_000) { assert.deepEqual([out.do, out.reason], ["no_selection", "budget"]); continue; }
    assert.equal(out.do, "done");
    assert.equal(out.ended, cap < 350_000 ? "budget" : "rounds");
    parseSelection(renderSelection(out.selection));
  }
  // Stopped before Claude could answer: Codex's add goes in at Lite, its drop does not happen.
  const cut = run({ cap: 100_000 }, { codex, answer, usd: 50_000 });
  assert.equal(row(cut, "SM-15").level, "lite");
  assert.equal(row(cut, "SM-01").level, "lite");
  assert.deepEqual(cut.disputes.map((d) => [d.verdict, d.outcome, d.claude]), [["add", "tie_break", null], ["drop", "unanswered", null]]);
  // A refused answer is still paid for, so retries end at the cap too.
  let l = startLoop(input({ cap: 120_000 }));
  let asked = 0;
  while (next(l).do === "evaluate") { asked++; l = charge(l, 50_000); }
  assert.equal(asked, 2);
  assert.equal(next(l).do, "no_selection");
});

test("AT-b3: an answer out of shape or out of turn is refused and leaves the loop as it was", () => {
  const l0 = startLoop(input());
  const ev = (f) => { const e = evaluation(); f(e.rows); return e; };
  const ids = (id) => ev((r) => { r[0].requirements = [id]; });
  for (const e of [null, {}, ev((r) => r.pop()), ev((r) => r.push(r[0])), ev((r) => { r[0].module = "SM-C1"; }), ids("FR-9")]) refuses(() => evaluated(l0, e, 1));
  for (const f of [(r) => { r[0].requirements = []; }, (r) => { delete r[0].requirements; }, (r) => { r[0].requirements = "FR-1"; }, (r) => { r[0].requirements = ["FR-1", "FR-1"]; }, (r) => { r[0].reason = "\u200B\n"; }, (r) => { delete r[5].reason; }, (r) => { r[0].level = "max"; }, (r) => { r[0] = null; }]) refuses(() => evaluated(l0, ev(f), 1));
  // The ids of a row that leaves its module out, or that KK's instruction replaces, are checked too.
  for (const bad of [["FR-9"], undefined]) refuses(() => evaluated(l0, ev((r) => { const x = r.find((y) => y.module === "SM-05"); assert.equal(x.level, null); x.requirements = bad; }), 1));
  for (const kk of [{ module: "SM-01", do: "drop", reason: "x" }, { module: "SM-01", do: "add", level: "lite", reason: "x" }]) refuses(() => evaluated(startLoop(input({ kk: [kk] })), ids("FR-9"), 1));
  // Rule 12: a row's reason is checked also where KK's instruction or a kept auto row replaces the row.
  for (const kk of [{ module: "SM-01", do: "drop", reason: "x" }, { module: "SM-01", do: "add", level: "lite", reason: "x" }]) for (const f of [(x) => { delete x.reason; }, (x) => { x.reason = 7; }]) refuses(() => evaluated(startLoop(input({ kk: [kk] })), ev((r) => f(r.find((y) => y.module === "SM-01"))), 1));
  // PR509-r3 (shape before state): a lite or full row with no requirement is refused also where KK's instruction or a kept auto row replaces it.
  for (const kk of [{ module: "SM-01", do: "drop", reason: "x" }, { module: "SM-01", do: "add", level: "lite", reason: "x" }]) refuses(() => evaluated(startLoop(input({ kk: [kk] })), ev((r) => { r.find((y) => y.module === "SM-01").requirements = []; }), 1));
  refuses(() => responded(l0, [], 1));
  refuses(() => charge(l0, 0));
  for (const usd of [-1, 0.5, NaN, undefined, "1"]) refuses(() => evaluated(l0, evaluation(), usd));
  refuses(() => challenged(l0, [], 1));
  const l1 = evaluated(l0, evaluation(), 1);
  refuses(() => evaluated(l1, evaluation(), 1));
  for (const c of [null, [object("SM-15"), object("SM-15")], [object("SM-15", "remove")], [{ ...object("SM-15"), requirement_ids: ["FR-9"] }], [{ ...object("SM-15"), reason: " " }], [null], [{ ...object("SM-15"), requirement_ids: undefined }], [{ ...object("SM-15"), requirement_ids: [] }], [object("SM-19")]]) refuses(() => challenged(l1, c, 1));
  // PR509-r3: raise_level needs a requirement id like add (M3.4 decision 4), also on a module the models may not move.
  for (const m of ["SM-01", OPT_IN[0]]) refuses(() => challenged(l1, [{ ...object(m, "raise_level"), requirement_ids: [] }], 1));
  // Rules 12 and 18: an item that agrees, or names a module the models may not move, is checked too.
  for (const c of [[{ ...object("SM-15", "agree"), reason: "\u200B" }], [{ ...object("SM-15", "agree"), requirement_ids: ["FR-9"] }], [{ ...object(OPT_IN[0], "drop"), reason: 7 }]]) refuses(() => challenged(l1, c, 1));
  refuses(() => challenged(evaluated(startLoop(input({ kk: [{ module: "SM-01", do: "drop", reason: "x" }] })), evaluation(), 1), [{ ...object("SM-01", "add"), reason: " " }], 1));
  // Rules 12 and 15: once the budget has stopped a step, its answer is out of turn.
  const poor = startLoop(input({ cap: 40_000 }));
  assert.equal(next(poor).do, "no_selection");
  refuses(() => evaluated(poor, evaluation(), 1));
  const short = challenged(evaluated(startLoop(input({ cap: 100_000 })), evaluation(), 50_000), [object("SM-15")], 50_000);
  assert.equal(next(short).do, "done");
  refuses(() => responded(short, [decline(object("SM-15"), "It cannot arise.")], 1));
  const tight = evaluated(startLoop(input({ cap: 60_000 })), evaluation(), 50_000);
  assert.equal(next(tight).do, "done");
  refuses(() => challenged(tight, [object("SM-15")], 1));
  for (const ended of [poor, short, tight]) refuses(() => charge(ended, 1));
  const l2 = challenged(l1, [object("SM-15"), object("SM-16")], 1);
  const good = [accept(object("SM-15")), accept(object("SM-16"))];
  for (const a of [null, [], good.slice(1), [good[0], good[0]], [...good, accept(object("SM-17"))], [good[0], { ...good[1], accept: "yes" }], [good[0], { ...good[1], reason: "" }], [good[0], { ...good[1], accept: false, cannotArise: 7 }], [good[0], { ...good[1], accept: false, cannotArise: {} }]]) refuses(() => responded(l2, a, 1));
  // An absent cannotArise, as undefined or null, is not out of shape.
  for (const c of [undefined, null]) assert.equal(next(responded(l2, [good[0], { ...good[1], accept: false, cannotArise: c }], 1)).do, "challenge");
  assert.equal(next(responded(l2, good, 1)).do, "challenge");
  assert.deepEqual([next(l0).do, next(l1).do, next(l2).do], ["evaluate", "challenge", "respond"]);
  for (const over of [{ cap: 0.5 }, { cap: -1 }, { costs: { evaluate: 0, challenge: 1, respond: 1 } }, { mode: "override" }, { mode: "other" }, { previous: run().selection }, { kk: [{ module: "F1", do: "drop", reason: "x" }] }, { kk: [{ module: "SM-01", do: "raise", reason: "x" }] }, { kk: Array(2).fill({ module: "SM-01", do: "drop", reason: "x" }) }]) refuses(() => startLoop(input(over)));
  for (const over of [{ catalogue: "v1" }, { requirements: "x" }]) refuses(() => startLoop(input(over)), "bad_selection");
  for (const over of [{ costs: { evaluate: 1, challenge: 0, respond: 1 } }, { requirementIds: ["fr 1"] }, { kk: [null] }, { kk: undefined }, { kk: [{ module: "SM-01", do: "add", level: "max", reason: "x" }] }, { kk: [{ module: "SM-01", do: "drop", reason: "\n" }] }]) refuses(() => startLoop(input(over)));
  // One over-long id is not usable, and does not stop the others.
  assert.equal(run({ requirementIds: ["FR-1", `FR-${"1".repeat(70)}`] }).do, "done");
  assert.equal(OPT_IN.length, 3);
  assert.equal(DEFAULT_CAP, 500_000);
});

test("AT-b4: any reason M3.4's parseChallenge accepts becomes one valid line, so the loop can always finish", () => {
  for (const reason of ["x".repeat(2_000), "a\nb", " a. ", "warn \u26A0\uFE0F now", `${"y".repeat(498)}\u{1F600}\u{1F600}`, "no\u00A0break"]) {
    for (const answer of [accept, (o) => decline(o), (o) => decline(o, reason)]) {
      const out = run({ kk: [{ module: "SM-10", do: "add", level: "lite", reason }] }, { codex: () => [{ ...object("SM-15"), reason }, object("SM-01", "drop")], answer: (o) => ({ ...answer(o), reason }) });
      assert.equal(out.do, "done");
      parseSelection(renderSelection(out.selection));
    }
    const cut = run({ cap: 100_000 }, { codex: () => [{ ...object("SM-15"), reason }], usd: 50_000 });
    assert.equal(row(cut, "SM-15").level, "lite");
  }
  // A reason nobody can see names nothing.
  assert.equal(row(run({}, { codex: () => [object("SM-15")], answer: (o) => decline(o, "\u200B") }), "SM-15").level, "lite");
});

test("AT-b5: the summary keeps every round's disputes, and neither a step nor the caller changes an earlier state", () => {
  let round = 0;
  const out = run({}, { codex: (n) => { assert.equal(n.round, ++round); return [object(["SM-15", "SM-16", "SM-17"][round - 1])]; }, answer: accept });
  assert.deepEqual(out.disputes.map((d) => [d.round, d.module, d.outcome]), [[1, "SM-15", "accepted"], [2, "SM-16", "accepted"], [3, "SM-17", "accepted"]]);
  const l1 = evaluated(startLoop(input()), evaluation(), 1);
  const l2 = challenged(l1, [object("SM-15"), object("SM-01", "raise_level")], 1);
  const before = JSON.stringify([l1, l2]);
  const n = next(l2);
  assert.equal(n.round, 1);
  n.selection.selected.length = 0;
  n.objections.length = 0;
  const l3 = responded(l2, [accept(object("SM-15")), accept(object("SM-01"))], 1);
  next(l3).selection.unselected.length = 0;
  assert.equal(JSON.stringify([l1, l2]), before);
  assert.equal(next(l3).selection.selected.length, 3);
});
