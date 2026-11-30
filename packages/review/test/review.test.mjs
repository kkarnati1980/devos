// M3.4-a1a (docs/modules/M3.4.md): verdict and challenge schemas, verdict per SHA (AT1–AT3; the prompt, AT5–AT6, is a1b; AT4 is a2).
import { test } from "node:test";
import assert from "node:assert/strict";
// AT6 (pre-review): the fake keys are in the env before the module loads, so a module that read env at load is caught.
const KEY = ["sk", "proj", "fakeTESTONLY0000"].join("-");
process.env.OPENAI_API_KEY = KEY;
process.env.ANTHROPIC_API_KEY = KEY;
const { parseVerdict, verdictFor, parseChallenge, ReviewError, CAPS } = await import("../dist/index.js");

const H = "a".repeat(40);
const H2 = "b".repeat(40);
const code = (fn) => { try { fn(); return "ok"; } catch (e) { assert.ok(e instanceof ReviewError, String(e)); return e.code; } };
const F = { severity: "high", file: "discount.py", line: 7, evidence: "price * (1 - pct) drops the /100", consequence: "20% off becomes x(1-20)" };
// M0.3's two sample verdicts (AT2 and AT3 of M0.3), for the reviewed head.
const BUGGY = { verdict: "CHANGES_REQUESTED", sha: H, summary: "The discount drops the percentage scale.", findings: [F] };
const CLEAN = { verdict: "PASS", sha: H, summary: "Meets the spec.", findings: [{ ...F, severity: "low", evidence: "naming", consequence: "none" }] };

test("AT1: parseVerdict accepts M0.3's verdicts and refuses every shape outside the schema", () => {
  assert.deepEqual(parseVerdict(BUGGY, H), BUGGY);
  assert.deepEqual(parseVerdict(JSON.stringify(CLEAN), H), CLEAN);
  assert.deepEqual(parseVerdict({ ...CLEAN, findings: [] }, H).findings, []);
  const bad = [
    { ...BUGGY, extra: 1 },
    (({ summary, ...r }) => r)(BUGGY),
    { ...BUGGY, verdict: "pass" },
    { ...BUGGY, sha: H.toUpperCase() },
    { ...BUGGY, sha: "a".repeat(39) },
    { ...BUGGY, sha: H2 },
    { ...BUGGY, summary: " " },
    { ...BUGGY, summary: "x".repeat(CAPS.summary + 1) },
    { ...BUGGY, findings: {} },
    { ...BUGGY, findings: [{ ...F, line: 1.5 }] },
    { ...BUGGY, findings: [{ ...F, line: -1 }] },
    { ...BUGGY, findings: [{ ...F, line: "7" }] },
    { ...BUGGY, findings: [{ ...F, severity: "critical" }] },
    { ...BUGGY, findings: [{ ...F, extra: 1 }] },
    { ...BUGGY, findings: [{ ...F, file: "" }] },
    { ...BUGGY, findings: [{ ...F, evidence: "x".repeat(CAPS.evidence + 1) }] },
    { ...CLEAN, findings: [F] },
    { ...CLEAN, findings: [{ ...F, severity: "medium" }] },
    { ...BUGGY, findings: [{ ...F, severity: "low" }] },
    { ...BUGGY, findings: [] },
    null, [], "not json", 7,
  ];
  for (const v of bad) assert.equal(code(() => parseVerdict(v, H)), "bad_verdict", JSON.stringify(v)?.slice(0, 80));
  assert.equal(code(() => parseVerdict(BUGGY, "x")), "bad_verdict", "a bad reviewed head");
  // A refusal names the rule only, never the reviewer's text.
  assert.throws(() => parseVerdict({ ...BUGGY, summary: "", findings: [{ ...F, file: "fakeTESTONLYtext" }] }, H), (e) => e.code === "bad_verdict" && !e.message.includes("TESTONLY"));
});

test("AT2: a verdict counts only for its own head", () => {
  const stored = parseVerdict(CLEAN, H);
  assert.equal(verdictFor(stored, H), stored);
  for (const head of [H2, "c".repeat(40), "d".repeat(40)]) assert.equal(verdictFor(stored, head), null, "one more commit, a merge of main, a force-push");
  assert.equal(verdictFor(stored, H.toUpperCase()), null);
  assert.equal(verdictFor(null, H), null);
});

test("AT3: parseChallenge accepts the five verdicts and refuses the floor, unknown or duplicate modules and bad ids", () => {
  const item = (module, verdict, ids = ["FR-1"]) => ({ module, verdict, reason: "A pasted link needs SSRF handling.", requirement_ids: ids });
  const ok = { sha: H, items: [item("SM-15", "add"), item("SM-16", "agree", []), item("SM-17", "drop", []), item("SM-03", "raise_level"), item("SM-C1", "lower_level", [])] };
  const REQS = ["FR-1", "FR-2", "FR-A001", "NFR-3.1", "FR12", "FR-M002", "FR-1234567", "FR-1.2.3.4.5.6.7", "DV-FR-006", `FR-${"1".repeat(62)}`, `FR-${"9".repeat(500)}`];
  // Codex PR284-r2: the ids M2.2 assigns and dotted spec ids are valid, both in the list and in an item.
  assert.equal(parseChallenge({ sha: H, items: [item("SM-15", "add", ["FR-A001", "NFR-3.1"])] }, H, REQS).items.length, 1);
  // Codex PR284-r3: an upstream id with long or many numeric parts neither breaks the list nor the challenge.
  assert.equal(parseChallenge({ sha: H, items: [item("SM-15", "add", ["FR-1234567", "FR-1.2.3.4.5.6.7", "DV-FR-006"])] }, H, REQS).items.length, 1);
  // Codex PR284-r4: a long upstream id in the list neither breaks a challenge that does not use it nor one that does.
  assert.equal(parseChallenge({ sha: H, items: [] }, H, REQS).items.length, 0);
  assert.equal(parseChallenge({ sha: H, items: [item("SM-15", "add", [`FR-${"1".repeat(62)}`])] }, H, REQS).items.length, 1);
  for (const r of ["FR-", "FR--1", "FR 1", "FR-1.", "fr-1"]) assert.equal(code(() => parseChallenge({ sha: H, items: [] }, H, [r])), "bad_input", r);
  assert.deepEqual(parseChallenge(ok, H, REQS), ok);
  assert.deepEqual(parseChallenge(JSON.stringify({ sha: H, items: [] }), H, REQS), { sha: H, items: [] });
  // Codex PR284-r1: a well-formed id the project does not have is refused.
  assert.equal(code(() => parseChallenge({ sha: H, items: [item("SM-15", "add", ["FR-9"])] }, H, REQS)), "bad_challenge");
  assert.equal(code(() => parseChallenge({ sha: H, items: [item("SM-15", "add", ["FR-1", "FR-9"])] }, H, REQS)), "bad_challenge");
  assert.equal(code(() => parseChallenge(ok, H, [])), "bad_challenge");
  // The project's requirement list itself must be well-formed.
  for (const r of [null, "FR-1", ["fr-1"], new Array(1), [1]]) assert.equal(code(() => parseChallenge(ok, H, r)), "bad_input", JSON.stringify(r));
  const bad = [
    { sha: H, items: [item("F2", "drop", [])] },
    { sha: H, items: [item("SM-19", "add")] },
    { sha: H, items: [item("SM-00", "add")] },
    { sha: H, items: [item("sm-15", "add")] },
    { sha: H, items: [item("SM-15", "add"), item("SM-15", "agree", [])] },
    { sha: H, items: [item("SM-15", "add", [])] },
    { sha: H, items: [item("SM-03", "raise_level", [])] },
    { sha: H, items: [item("SM-15", "add", ["fr-1"])] },
    { sha: H, items: [item("SM-15", "add", ["FR-1", "FR-1"])] },
    { sha: H, items: [item("SM-15", "maybe")] },
    { sha: H, items: [{ ...item("SM-15", "add"), extra: 1 }] },
    { sha: H, items: [{ ...item("SM-15", "add"), reason: "" }] },
    { sha: H, items: [], extra: 1 },
    { sha: H2, items: [] },
    null, "nope",
    // Codex PR281-r1: a sparse requirement_ids array (a hole) is refused, not skipped.
    { sha: H, items: [{ ...item("SM-15", "add"), requirement_ids: new Array(1) }] },
    { sha: H, items: [{ ...item("SM-15", "add"), requirement_ids: Object.assign(new Array(2), { 1: "FR-1" }) }] },
  ];
  for (const c of bad) assert.equal(code(() => parseChallenge(c, H, REQS)), "bad_challenge", JSON.stringify(c)?.slice(0, 90));
});

