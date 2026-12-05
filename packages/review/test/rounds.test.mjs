// M3.4-a2 (docs/modules/M3.4.md, design note "Per-finding tie-break outcome"): the review-round state machine (AT4).
import { test } from "node:test";
import assert from "node:assert/strict";
const { nextStep, parseHistory, tieBreakOutcome, ReviewError } = await import("../dist/index.js");

const H = "a".repeat(40);
const H2 = "b".repeat(40);
const H3 = "c".repeat(40);
const code = (fn) => { try { fn(); return "ok"; } catch (e) { assert.ok(e instanceof ReviewError, String(e)); return e.code; } };
const cr = (sha, ...responses) => ({ sha, verdict: "CHANGES_REQUESTED", findings: responses.map((response, i) => ({ id: `f${i + 1}`, response })) });
const pass = (sha) => ({ sha, verdict: "PASS", findings: [] });
const hist = (head, rounds, extra = {}) => ({ head, ci: null, rounds, ...extra });

test("AT4: nextStep follows D1's dispute rule, the 5-round limit and the per-finding tie-break outcome", () => {
  // A new head is reviewed; a head with CHANGES_REQUESTED or an error is fixed.
  assert.equal(nextStep(hist(H, [])), "review");
  assert.equal(nextStep(hist(H, [cr(H, "accepted")])), "fix");
  assert.equal(nextStep(hist(H, [{ sha: H, verdict: "error", findings: [] }])), "fix");
  assert.equal(nextStep(hist(H2, [cr(H, "accepted")])), "review");
  // Accepted-and-fixed rounds never lead to a tie-break.
  assert.equal(nextStep(hist(H3, [cr(H, "accepted"), cr(H2, "accepted", "accepted")])), "review");
  // The 3rd round after 2 disputed rounds is a tie-break, not a review.
  assert.equal(nextStep(hist(H3, [cr(H, "disputed"), cr(H2, "accepted", "disputed")])), "tie-break");
  // Codex PR344-r5: that tie-break rules on H2's round; an upheld finding still disputed is a KK card although the head
  // (H3) has moved, and any other ruling reviews H3. Once H3 has a round of its own, the old ruling decides nothing.
  const moved = [cr(H, "disputed"), cr(H2, "accepted", "disputed")];
  assert.equal(nextStep(hist(H3, moved, { tieBreak: { round: 1, rulings: [{ finding: "f2", outcome: "upheld", builder: "disputing" }] } })), "kk-card");
  assert.equal(nextStep(hist(H3, moved, { tieBreak: { round: 1, rulings: [{ finding: "f2", outcome: "upheld", builder: "fixing" }] } })), "review");
  assert.equal(nextStep(hist(H3, moved, { tieBreak: { round: 1, rulings: [{ finding: "f2", outcome: "dismissed" }] } })), "review");
  assert.equal(nextStep(hist(H3, [...moved, cr(H3, "accepted")], { tieBreak: { round: 1, rulings: [{ finding: "f2", outcome: "upheld", builder: "disputing" }] } })), "fix");
  // A PASS with green CI on the same head is merge-ready; green CI on another head, or red, is wait-ci.
  assert.equal(nextStep(hist(H, [cr(H2, "accepted"), pass(H)], { ci: { sha: H, green: true } })), "merge-ready");
  assert.equal(nextStep(hist(H, [pass(H)], { ci: { sha: H2, green: true } })), "wait-ci");
  assert.equal(nextStep(hist(H, [pass(H)], { ci: { sha: H, green: false } })), "wait-ci");
  // Pre-review (5 Dec): an error round after a PASS on the same head never ran, so the PASS still stands.
  assert.equal(nextStep(hist(H, [pass(H), { sha: H, verdict: "error", findings: [] }], { ci: { sha: H, green: true } })), "merge-ready");
  // 5 rounds without a PASS is split, whatever the dispute count; error rounds do not count; a PASS resets the window.
  const five = ["1", "2", "3", "4", "5"].map((c) => cr(c.repeat(40), "accepted"));
  assert.equal(nextStep(hist(H, five)), "split");
  assert.equal(nextStep(hist(H, [...five.slice(0, 4), { sha: H2, verdict: "error", findings: [] }])), "review");
  assert.equal(nextStep(hist(H, [...five.slice(0, 4), pass(H2), cr(H3, "accepted")])), "review");
  // Pre-PASS disputes do not count: 2 disputed rounds before a PASS, then one after, is no tie-break.
  assert.equal(nextStep(hist(H, [cr(H2, "disputed"), cr(H3, "disputed"), pass(H3), cr(H, "disputed")])), "fix");
});

test("AT4: after a tie-break on the current head, the per-finding outcome decides", () => {
  const rounds = [cr(H2, "disputed"), cr(H, "disputed", "disputed")];
  const tb = (rulings) => hist(H, rounds, { tieBreak: { round: 1, rulings } });
  // Every finding dismissed and none accepted: review the same head (no new SHA is demanded).
  assert.equal(nextStep(tb([{ finding: "f1", outcome: "dismissed" }, { finding: "f2", outcome: "dismissed" }])), "review");
  // An upheld finding the Builder is fixing: fix.
  assert.equal(nextStep(tb([{ finding: "f1", outcome: "upheld", builder: "fixing" }, { finding: "f2", outcome: "dismissed" }])), "fix");
  // An upheld finding still disputed: KK card.
  assert.equal(nextStep(tb([{ finding: "f1", outcome: "upheld", builder: "disputing" }, { finding: "f2", outcome: "dismissed" }])), "kk-card");
  // All disputed findings dismissed, but the round also had an accepted finding: fix.
  const mixed = [cr(H2, "disputed"), cr(H, "disputed", "accepted")];
  assert.equal(nextStep(hist(H, mixed, { tieBreak: { round: 1, rulings: [{ finding: "f1", outcome: "dismissed" }] } })), "fix");
  // PR344-r3: the same-head re-review after an all-dismissed tie-break started and errored: never a second paid review
  // (decision 8, no automatic retry); it is the error path, `fix`, also after two failed re-reviews.
  const err = { sha: H, verdict: "error", findings: [] };
  const allDismissed = { tieBreak: { round: 1, rulings: [{ finding: "f1", outcome: "dismissed" }, { finding: "f2", outcome: "dismissed" }] } };
  assert.equal(nextStep(hist(H, [...rounds, err], allDismissed)), "fix");
  assert.equal(nextStep(hist(H, [...rounds, err, err], allDismissed)), "fix");
  // The error round still keeps the tie-break deciding: an upheld finding still disputed after a failed review is a KK card.
  assert.equal(nextStep(hist(H, [...rounds, err], { tieBreak: { round: 1, rulings: [{ finding: "f1", outcome: "upheld", builder: "disputing" }, { finding: "f2", outcome: "dismissed" }] } })), "kk-card");
  assert.deepEqual(tieBreakOutcome(hist(H, rounds, { tieBreak: { round: 1, rulings: [{ finding: "f1", outcome: "dismissed" }, { finding: "f2", outcome: "upheld", builder: "fixing" }] } })), { upheld: 1, dismissed: 1, stillDisputed: 0, accepted: 0, settled: ["f1"] });
  assert.equal(tieBreakOutcome(hist(H, rounds)), null);
  // Pre-review r2: a tie-break that no longer decides (the head moved) gives no outcome, so nothing is settled.
  assert.equal(tieBreakOutcome(hist(H3, rounds, { tieBreak: { round: 1, rulings: [{ finding: "f1", outcome: "dismissed" }, { finding: "f2", outcome: "dismissed" }] } })), null);
  // A KK card beats the 5-round split.
  const four = ["1", "2", "3", "4"].map((c) => cr(c.repeat(40), "accepted"));
  assert.equal(nextStep(hist(H, [...four, cr(H, "disputed")], { tieBreak: { round: 4, rulings: [{ finding: "f1", outcome: "upheld", builder: "disputing" }] } })), "kk-card");
  // Split beats a tie-break request: 5 disputed rounds and no tie-break is split.
  assert.equal(nextStep(hist(H, ["1", "2", "3", "4", "5"].map((c) => cr(c.repeat(40), "disputed")))), "split");
  // A tie-break older than the head's newest round decides nothing (and no second tie-break is asked for).
  const later = [...rounds, cr(H, "accepted")];
  assert.equal(nextStep(hist(H, later, { tieBreak: { round: 1, rulings: [{ finding: "f1", outcome: "upheld", builder: "disputing" }, { finding: "f2", outcome: "dismissed" }] } })), "fix");
  // A tie-break on a round of an older head decides nothing either: the new head is reviewed.
  assert.equal(nextStep(hist(H3, rounds, { tieBreak: { round: 1, rulings: [{ finding: "f1", outcome: "dismissed" }, { finding: "f2", outcome: "dismissed" }] } })), "review");
  // The 5-round limit wins over a tie-break's review.
  const five = ["1", "2", "3", "4"].map((c) => cr(c.repeat(40), "disputed"));
  assert.equal(nextStep(hist(H, [...five, cr(H, "disputed")], { tieBreak: { round: 4, rulings: [{ finding: "f1", outcome: "dismissed" }] } })), "split");
  // A tie-break before the last PASS is outside the window: 2 new disputed rounds ask for a new tie-break.
  assert.equal(nextStep(hist(H, [cr(H2, "disputed"), pass(H2), cr(H3, "disputed"), cr(H, "disputed")], { tieBreak: { round: 0, rulings: [{ finding: "f1", outcome: "dismissed" }] } })), "tie-break");
});

test("AT4: a malformed history is refused, and every input value is read once", () => {
  const rounds = [cr(H, "disputed", "disputed")];
  // Pre-review (5 Dec): an inherited tieBreak is refused, never read as absent.
  const inherited = Object.assign(Object.create({ tieBreak: { round: 0, rulings: [] } }), hist(H, rounds));
  assert.equal(code(() => nextStep(inherited)), "bad_input");
  // A ruling for every disputed finding, exactly once; none for an accepted or unknown finding; dismissed has no Builder side.
  assert.equal(code(() => nextStep(hist(H, rounds, { tieBreak: { round: 0, rulings: [{ finding: "f1", outcome: "dismissed" }] } }))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, rounds, { tieBreak: { round: 0, rulings: [{ finding: "f1", outcome: "dismissed" }, { finding: "f1", outcome: "dismissed" }] } }))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, rounds, { tieBreak: { round: 0, rulings: [{ finding: "f1", outcome: "dismissed", builder: "fixing" }, { finding: "f2", outcome: "dismissed" }] } }))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, rounds, { tieBreak: { round: 0, rulings: [{ finding: "f1", outcome: "upheld" }, { finding: "f2", outcome: "dismissed" }] } }))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, [cr(H, "accepted")], { tieBreak: { round: 0, rulings: [] } }))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, rounds, { tieBreak: { round: 3, rulings: [] } }))), "bad_input");
  // Shape: bad head, bad CI, extra key, CHANGES_REQUESTED with no finding, an error round with findings, a hole.
  assert.equal(code(() => nextStep(hist("x", []))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, [], { ci: { sha: H, green: "yes" } }))), "bad_input");
  assert.equal(code(() => nextStep({ ...hist(H, []), extra: 1 })), "bad_input");
  assert.equal(code(() => nextStep(hist(H, [{ sha: H, verdict: "CHANGES_REQUESTED", findings: [] }]))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, [{ sha: H, verdict: "error", findings: [{ id: "f1", response: "accepted" }] }]))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, new Array(1)))), "bad_input");
  assert.equal(code(() => nextStep(hist(H, new Array(1e9)))), "bad_input", "the cap is checked before the array is walked");
  // A getter is refused, never read twice; a custom iterator is never used.
  let n = 0;
  const flip = { sha: H, findings: [{ id: "f1", response: "accepted" }], get verdict() { return n++ === 0 ? "CHANGES_REQUESTED" : "PASS"; } };
  assert.equal(code(() => nextStep(hist(H, [flip]))), "bad_input");
  const viaIndex = [cr(H, "accepted")];
  viaIndex[Symbol.iterator] = function* () { yield pass(H); };
  // Codex PR344-r1: an own key on a list other than its indices (a symbol, an extra name, an accessor) is bad_input.
  assert.equal(code(() => nextStep(hist(H, viaIndex, { ci: { sha: H, green: true } }))), "bad_input");
  const extra = [cr(H, "accepted")];
  Object.defineProperty(extra, "extra", { get: () => 1, enumerable: true });
  assert.equal(code(() => nextStep(hist(H, extra))), "bad_input");
  const named = [cr(H, "accepted")];
  named.note = "x";
  assert.equal(code(() => nextStep(hist(H, named))), "bad_input");
  const findingsExtra = cr(H, "accepted");
  findingsExtra.findings.extra = 1;
  assert.equal(code(() => nextStep(hist(H, [findingsExtra]))), "bad_input");
  // A plain list still reads by index.
  assert.equal(nextStep(hist(H, [cr(H, "accepted")])), "fix");
  assert.equal(code(() => nextStep(Object.create(hist(H, [])))), "bad_input", "inherited fields are not read");
  // Reading that throws (a revoked proxy) is bad_input, not another error.
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(code(() => nextStep(hist(H, proxy))), "bad_input");
  // A proxy that reports a shorter length (hiding a round) is refused, as is any proxy object.
  const shortRounds = new Proxy([cr(H, "accepted"), pass(H)], { get: (o, k) => (k === "length" ? 1 : Reflect.get(o, k)) });
  assert.equal(code(() => nextStep(hist(H, shortRounds))), "bad_input");
  assert.equal(code(() => nextStep(new Proxy(hist(H, []), {}))), "bad_input");
  // parseHistory returns our own copy.
  const src = hist(H, [cr(H, "accepted")]);
  parseHistory(src).rounds[0].findings.push({ id: "x", response: "accepted" });
  assert.equal(src.rounds[0].findings.length, 1);
});
