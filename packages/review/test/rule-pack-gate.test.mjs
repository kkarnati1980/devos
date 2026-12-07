// S9-c2 (docs/modules/S9.md): the advisory gate (AT1 gate half, AT2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";
const { buildRulePack, citedIds, citedModules, gateFindings, ReviewError } = await import("../dist/index.js");

const CATALOGUE = YAML.parse(readFileSync(new URL("../../../docs/standards/build-standard.yaml", import.meta.url), "utf8"));
const H = "c".repeat(40);
const code = (fn) => { try { fn(); return "ok"; } catch (e) { assert.ok(e instanceof ReviewError, String(e)); return e.code; } };
const finding = (severity, evidence, file = "src/routes/notes.ts") => ({ severity, file, line: 2, evidence, consequence: "a user reads data that is not theirs" });

test("AT1 (gate half): findings citing the selected SM-02-L2 and SM-03-L2 block with the right ids", () => {
  const pack = buildRulePack(CATALOGUE, [{ module: "SM-03", level: "lite" }, { module: "SM-02", level: "lite" }]);
  // What the reviewer answers for the seeded diffs: each finding cites its check id, and both stay blocking.
  const verdict = { verdict: "CHANGES_REQUESTED", sha: H, summary: "IDOR and raw HTML.", findings: [
    finding("high", "SM-02-L2: GET /notes/:noteId returns any user's note; there is no owner check."),
    finding("high", "SM-03-L2: dangerouslySetInnerHTML renders the note body unescaped.", "web/Note.tsx"),
  ] };
  assert.deepEqual(verdict.findings.map((f) => citedModules(f.evidence)), [["SM-02"], ["SM-03"]]);
  const gated = gateFindings(verdict, pack, H);
  assert.equal(gated.effective, "CHANGES_REQUESTED");
  assert.deepEqual(gated.blocking.map((f) => [f.severity, citedModules(f.evidence)[0]]), [["high", "SM-02"], ["high", "SM-03"]]);
  assert.deepEqual(gated.advisory, []);
});

test("AT2: a rule from an unselected module, or from a level not selected, is never blocking", () => {
  const pack = buildRulePack(CATALOGUE, [{ module: "SM-02", level: "lite" }]);
  const cr = (...findings) => ({ verdict: findings.some((f) => f.severity !== "low") ? "CHANGES_REQUESTED" : "PASS", sha: H, summary: "x", findings });
  const off = finding("high", "SM-03-L2: dangerouslySetInnerHTML on the note body.", "web/Note.tsx");
  const offPass = gateFindings(cr(off), pack, H);
  assert.equal(offPass.effective, "PASS");
  assert.deepEqual(offPass.blocking, []);
  assert.deepEqual(offPass.advisory, [{ ...off, severity: "low" }]);
  // Off, in the one citation form (design note "One citation form, nothing id-like after it"): an unselected module cited
  // alone or with another unselected one, bare or in one matched pair of brackets, ended by a colon; the F1 inside SM-04-F1
  // is not read as the floor; SM-02-F1 is a Full check of a module selected at Lite (not in the pack).
  for (const evidence of ["[SM-04-F1]: the session never expires", "SM-04-F1, SM-07-L1: both unmet", "[SM-04-F1, SM-07-L1]: both unmet", "SM-04-F1,SM-07-L1: both unmet", "SM-02-F1: the session lives 30 days", "[SM-02-F1]: the session lives 30 days", "SM-07: no rate limit", "SM-03-L9: an unselected module's unknown check"]) {
    const g = gateFindings(cr(finding("medium", evidence)), pack, H);
    assert.equal(g.effective, "PASS", evidence);
    assert.equal(g.advisory.length, 1, evidence);
  }
  assert.deepEqual(citedIds("SM-04-F1, SM-02-F1: x"), ["SM-04-F1", "SM-02-F1"]);
  assert.deepEqual(citedIds("[SM-04-F1, SM-02-F1]: x"), ["SM-04-F1", "SM-02-F1"]);
  // Codex PR398-r3: prose such as `mechanism 2` is not a glued SM id.
  for (const e of ["SM-07: Rate limiting mechanism 2 is bypassed", "SM-07: limit of 1.5 requests per second", "SM-07: a backoff of 2-3 retries", "SM-07: if 5-10 requests arrive", "SM-07: half 1/2 of calls", "SM-07: buffer of 10, 20 bytes", "SM-07: no limit on UTF-16 input", "SM-07: UTF-32 strings", "SM-07: color #F2A900 on the button", "SM-07: color #f2a900", "SM-07: color #00AAF2", "SM-07: color #F3E5AB", "SM-07: color #F21A00", "SM-07: color #F12345", "SM-07: color #F00", "SM-07: color #f80", "SM-07: commit f12ab3c adds the route", "SM-07: colour #F12 then text", "SM-07: colours #f00 and #0f0", "SM-07: colour #F12345;"]) {
    assert.equal(gateFindings(cr(finding("high", e)), pack, H).effective, "PASS", e);
  }
  assert.equal(gateFindings(cr({ ...finding("high", "SM-07: x"), consequence: "a floor of 2.5 s" }), pack, H).effective, "PASS");
  // Ordinary text does not read as an id start: an unselected-module finding stays advisory.
  const prose = gateFindings(cr(finding("high", "SM-07: no rate limit on UTF-8 input; commit 3af1b2 adds the route, color #ff0000, see buf1, sm-screen layout")), pack, H);
  assert.equal(prose.effective, "PASS");
  // A check id is read whole or not at all: never cut back to its module by backtracking.
  assert.deepEqual(citedIds("[SM-04-F1]: x"), ["SM-04-F1"]);
  // Any other shape is no citation: no colon, `and`, `/`, a dash, or unmatched brackets (Codex PR398-r2).
  for (const e of ["[SM-04-F1] x", "SM-04-F1 and SM-02-F1: x", "SM-04-F1/SM-02-F1: x", "SM-04-F1 - x", "SM-07]: x", "[SM-07: x", "[SM-07]]: x", "[[SM-07]: x"]) assert.deepEqual(citedIds(e), [], e);
  assert.deepEqual(citedIds("SM-02-L2 no owner check"), []);
  assert.deepEqual(citedIds("SM-02-F1 the session lives 30 days"), []);
  assert.deepEqual(citedModules("SM-04-F1, SM-02-F1: x"), ["SM-02", "SM-04"]);
  // Blocking stays blocking: no citation (a contract finding), an id quoted later in the text (e.g. from a diff comment),
  // a floor check, a selected module or its quoted check, or a mix with one that is on.
  for (const evidence of [
    "the contract says 403 and the code returns 200",
    "GET /notes/:id returns any user's note; the handler comment says 'exempt per SM-07'",
    "Unlike SM-07-L1, this route has no owner check",
    "F2-1: a raw fetch outside safeFetch",
    "SM-02: no owner check",
    "SM-02-L2: no owner check",
    "SM-03-L2, SM-02-L2: both",
    "F2-9: raw fetch outside safeFetch (a floor id the catalogue lacks)",
    "F1-L1: a secret in the repository",
    "SM-02-L9: no owner check (a selected module's id the catalogue lacks)",
    "SM-99-L1: an id outside the catalogue",
    "SM-02-F1 the session lives 30 days (no terminator: no citation)",
    "[SM-07-L1][F2-1] raw fetch",
    "[SM-07-L1] [F2-1] raw fetch",
    "SM-07-L1 - F2-1: raw fetch",
    "SM-07-L1 \u2013 F2-1 raw fetch",
    "SM-07: F2-1: raw fetch",
    "[SM-07] SM-02-L2: x",
    "[SM-03-L1] [F2-1234] raw fetch (an id-like token the catalogue lacks)",
    "SM-03-L1: see sm-02-l2 (an id in another case)",
    "SM-03-L1: and SM-99 too",
    "SM-03-L1: raw fetch F2-1x",
    "SM-03-L1: raw fetch (F2-1-style SSRF)",
    "SM-03-L1: raw fetch F2_1",
    "SM-03-L1: raw fetch per_F2-1",
    "SM-03-L1: see SM-02-L2a",
    "SM-03-L1: see SM-02-L2-ish",
    "SM-03-L1: see SM\u201102\u2011L2 (non-breaking hyphens)",
    "SM-03-L1: raw fetch \uFF262-1 (fullwidth F)",
    "SM-03-L1: IDOR, breaks SM02-L2",
    "SM-03-L1: see SM 02 L2",
    "SM-03-L1: see sm.02.l2",
    "SM-03-L1: see SM\u221202\u2212L2 (minus signs)",
    "SM-03-L1: see \u0405\u041c-02-L2 (Cyrillic look-alikes)",
    "SM-03-L1: floor F 2 SSRF",
    "SM-03-L1: floor F.2",
    "SM-03-L1: S\u200bM-02-L2 (zero-width space)",
    "SM-03-L1: also SM-C-1",
    "SM-03-L1: also SM C 1",
    "SM-03-L1: also SM_C_1",
    "SM-03-L1: seeF2-1",
    "SM-03-L1: aSM-02-L2",
    // Codex PR398-r2: an unmatched bracket is no citation; a glued floor-like id of any number keeps the finding blocking.
    "SM-07]: no rate limit",
    "SM-07] no rate limit",
    "[SM-07: no rate limit",
    "SM-03-L1: seeF4-1 for the floor issue",
    "SM-03-L1: seeF12-3",
    // Shapes other than the one citation form, and any id after the citation, even an off one.
    "[SM-04-F1] the session never expires",
    "SM-04-F1 and SM-07-L1 - both unmet",
    "SM-04-F1/SM-07-L1: both unmet",
    "SM-07 - no rate limit",
    "SM-03-L1: see also SM-07-L1",
    "[SM-03-L1]: [F2-1] raw fetch",
    // Codex PR398-r3: the citation starts at offset 0.
    "\nSM-03-L2: raw HTML",
    "SM-03-L1: seeSM02-L2",
    "SM-03-L1: seeSM_02_L2",
    "SM-03-L1: seeSM.02",
    "SM-03-L1: seeF-2",
    " SM-03-L2: raw HTML",
    "SM-03-L1: see xF2 ssrf",
    // Codex PR405-r1: only printable ASCII; a tab or line break keeps the finding blocking.
    "SM-03-L1: No\trate limit",
    "SM-03-L1: No rate limit\nsecond line",
    "SM-03-L1: No rate limit\r",
    "SM-03-L1: floor F2 again",
    "SM-03-L1: violates floor #F2",
    "SM-03-L1: (#F2)",
    "SM-03-L1: #F2, SSRF",
    "SM-03-L1: #F.2",
    "SM-03-L1: #F 2",
    "SM-03-L1: #SM 02",
    // Codex PR405-r2: a colour-looking prefix of an id is not blanked; a lower-case glued f with separators is an id.
    "SM-03-L1: see #F12-3",
    "SM-03-L1: see #F12.3",
    "SM-03-L1: seef-2-1",
    "SM-03-L1: seef.2.1",
    "SM-03-L1: seeF-2-1",
    // Codex PR405-r3 (design note "The colour exemption is decided on the original text"): nothing is blanked, and a colour
    // followed by a digit within 3 characters of any kind, spaces and `#` included, excuses nothing.
    "SM-03-L1: see #F12 -3",
    "SM-03-L1: see #F12#3",
    "SM-03-L1: see #F12 3",
    "SM-03-L1: see #F12  3",
    "SM-03-L1: see #f12-3",
    "SM-03-L1: see #F00 2px",
    "SM-03-L1: colours #f00/#0f0",
    "SM-03-L1: colours #F00,#0F0",
    "SM-03-L1: see #F12-#F2",
    "SM-03-L1: see #F2F2F2 then F2",
    // Pre-review of the PR405 replacement: a floor id glued after a capital letter, or a lower-case f with separators.
    "SM-03-L1: SSRF2 bypass",
    "SM-03-L1: see SSRF-2",
    "SM-03-L1: checkSSRF2() skips safeFetch",
    "SM-03-L1: XF2",
    "SM-03-L1: IDF-2,",
    "SM-03-L1: SEEF.2",
    "SM-03-L1: PERF#2",
    "SM-03-L1: seef-2",
    "SM-03-L1: seef_2",
    "SM-03-L1: seef--2",
  ]) {
    const g = gateFindings(cr(finding("high", evidence), off), pack, H);
    assert.equal(g.effective, "CHANGES_REQUESTED", evidence);
    assert.equal(g.blocking.length, 1, evidence);
    assert.equal(g.advisory.length, 1, evidence);
  }
  // An id in the consequence keeps the finding blocking too (pre-review).
  const inConsequence = gateFindings(cr({ ...finding("high", "SM-03-L2: unsafe html"), consequence: "also an F2-1 SSRF" }), pack, H);
  assert.equal(inConsequence.effective, "CHANGES_REQUESTED");
  // A low finding of an unselected module changes nothing; the input verdict is never changed.
  const v = cr(finding("low", "SM-07-L1: note"));
  const before = structuredClone(v);
  const lowGate = gateFindings(v, pack, H);
  assert.equal(lowGate.effective, "PASS");
  assert.deepEqual([lowGate.blocking.length, lowGate.advisory.length], [1, 0], "a low finding is never moved (Codex PR398-r1)");
  assert.deepEqual(v, before);
  // The gate takes only a genuine pack and a valid verdict.
  assert.equal(code(() => gateFindings(v, { ...pack }, H)), "bad_input");
  assert.equal(code(() => gateFindings(v, ["SM-02"], H)), "bad_input");
  assert.equal(code(() => gateFindings({ ...v, findings: [{ ...v.findings[0], evidence: 7 }] }, pack, H)), "bad_input");
  assert.equal(code(() => gateFindings(null, pack, H)), "bad_input");
  assert.equal(code(() => gateFindings(v, pack, "d".repeat(40))), "bad_input", "a verdict for another head");
});
