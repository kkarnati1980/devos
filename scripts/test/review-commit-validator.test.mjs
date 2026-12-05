// DEVOS-53: review-commit.sh's verdict validator and label check
// (docs/modules/M0.3.md, "Validator and label hardening", AT12–AT13).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/review/review-commit.sh");

const H40 = "a".repeat(40);
const verdict = (o = {}) => ({ verdict: "PASS", sha: H40, summary: "ok", findings: [], ...o });
const finding = (severity) => ({ severity, file: "a.sh", line: 1, evidence: "e", consequence: "c" });
function validate(v, env = {}) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rcv-")), "v.json");
  fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v));
  try {
    execFileSync("bash", ["-c", 'source "$1"; validate_verdict "$2" "$3"', "x", SCRIPT, f, H40], { encoding: "utf8", stdio: "pipe", env: { ...process.env, ...env } });
    return 0;
  } catch (e) { return e.status; }
}

test("AT12: the validator accepts only a consistent verdict of the exact schema, also under PYTHONOPTIMIZE", () => {
  const good = [verdict(), verdict({ findings: [finding("low")] }), verdict({ verdict: "CHANGES_REQUESTED", findings: [finding("medium"), finding("low")] })];
  const bad = [
    verdict({ verdict: "MAYBE" }), verdict({ sha: "b".repeat(40) }), verdict({ summary: " " }), verdict({ findings: {} }),
    verdict({ extra: 1 }), verdict({ findings: [finding("high")] }), verdict({ verdict: "CHANGES_REQUESTED", findings: [finding("low")] }),
    verdict({ verdict: "CHANGES_REQUESTED" }), verdict({ findings: [{ ...finding("low"), line: true }] }),
    verdict({ findings: [{ ...finding("low"), line: -1 }] }), verdict({ findings: [{ ...finding("info") }] }), "not json", "[]",
    // Pre-review L2: every branch of the exact schema.
    (({ summary, ...v }) => v)(verdict()), verdict({ findings: ["x"] }), verdict({ findings: [(({ file, ...f }) => f)(finding("low"))] }),
    verdict({ findings: [{ ...finding("low"), file: "" }] }), verdict({ findings: [{ ...finding("low"), evidence: " " }] }),
    verdict({ findings: [{ ...finding("low"), consequence: 1 }] }), verdict({ findings: [{ ...finding("low"), line: 1.5 }] }), verdict({ sha: 1 }),
    // Codex PR292-r4: an unpaired surrogate escape anywhere (Python loads it, jq refuses it).
    verdict({ summary: "\ud800" }), verdict({ summary: "ok \udc00" }), verdict({ findings: [{ ...finding("low"), evidence: "e\ud800" }] }),
    // Codex PR292-r6: a document with more than one reading (a repeated member at any depth, NaN/Infinity, a line
    // number jq would round) is rejected.
    `{"verdict":"CHANGES_REQUESTED","verdict":"PASS","sha":"${H40}","summary":"ok","findings":[]}`,
    `{"verdict":"PASS","sha":"${H40}","summary":"ok","summary":"x","findings":[]}`,
    `{"verdict":"PASS","sha":"${H40}","summary":"ok","findings":[{"severity":"low","severity":"high","file":"a","line":1,"evidence":"e","consequence":"c"}]}`,
    `{"verdict":"PASS","sha":"${H40}","summary":"ok","findings":[{"severity":"low","file":"a","line":NaN,"evidence":"e","consequence":"c"}]}`,
    verdict({ findings: [{ ...finding("low"), line: 2 ** 53 }] }),
  ];
  for (const env of [{}, { PYTHONOPTIMIZE: "2" }]) {
    for (const v of good) assert.equal(validate(v, env), 0, JSON.stringify(v));
    for (const v of bad) assert.equal(validate(v, env), 1, `${JSON.stringify(v)} ${JSON.stringify(env)}`);
  }
  // The validator holds no assert (which PYTHONOPTIMIZE drops) and runs isolated.
  const src = fs.readFileSync(SCRIPT, "utf8");
  const py = src.split("validate_verdict() {")[1].split("\nPY\n")[0];
  assert.ok(!/^\s*assert\b/m.test(py)); assert.match(py, /python3 -I - "\$1" "\$2" <<'PY'/);
  assert.equal((src.match(/validate_verdict "\$out" "\$H" \|\| fail/g) ?? []).length, 1, "the runner uses the validator");
  assert.match(src, /CHANGES_REQUESTED needs at least one high or medium finding/);
  // Codex PR292-r4: jq reads the verdict, and must succeed, before it replaces the per-SHA verdict.
  const jqAt = src.indexOf('verdict="$(jq -er .verdict "$out")" || fail'), cpAt = src.indexOf('cp "$out" "$VDIR/$H.json"');
  assert.ok(jqAt > 0 && cpAt > jqAt, "jq read precedes storage");
  // A valid surrogate pair (a real non-BMP character) is still accepted.
  assert.equal(validate(verdict({ summary: "ok \ud83d\ude00" })), 0);
});

test("AT13: a label is 1-64 of [A-Za-z0-9._-] and never . or ..; the runner refuses any other", () => {
  const ok = (l) => { try { execFileSync("bash", ["-c", 'source "$1"; valid_label "$2"', "x", SCRIPT, l], { stdio: "pipe" }); return true; } catch { return false; } };
  for (const l of ["review", "M0.3", "PR291-r2", "a_b-c.d", "x".repeat(64)]) assert.ok(ok(l), l);
  for (const l of ["", ".", "..", "../x", "a/b", "a b", "a\nb", "x".repeat(65), "é", "$(id)"]) assert.equal(ok(l), false, JSON.stringify(l));
  for (const loc of ["C.UTF-8", "en_US.UTF-8"]) {
    const r = (() => { try { execFileSync("bash", ["-c", 'source "$1"; valid_label "$2"', "x", SCRIPT, "é"], { stdio: "pipe", env: { ...process.env, LC_ALL: loc } }); return true; } catch { return false; } })();
    assert.equal(r, false, `é refused under ${loc}`);
  }
  // Codex PR292-r1: the runner's own argument line defaults only an absent label; an explicit empty one is refused.
  const argLabel = (...args) => { try { return execFileSync("bash", ["-c", 'src="$1"; shift; source "$src"; eval "$(grep -E "^base=" "$src")"; valid_label "$label" && printf %s "$label"', "x", SCRIPT, ...args], { encoding: "utf8", stdio: "pipe" }); } catch { return null; } };
  assert.equal(argLabel("main", "pr", "c.md"), "review");
  assert.equal(argLabel("main", "pr", "c.md", "PR1-r1"), "PR1-r1");
  assert.equal(argLabel("main", "pr", "c.md", ""), null);
  assert.equal(argLabel("main", "pr", "c.md", "../x"), null);
  // Pre-review L1: the label is checked before any work (schema check, directory, lock, clone, label paths).
  const src = fs.readFileSync(SCRIPT, "utf8");
  const at = src.indexOf('\nvalid_label "$label" || fail ');
  assert.ok(at > 0);
  for (const later of ['[[ -s "$SCHEMA" ]]', 'install -d -m 700 "$VDIR"', 'exec 9>"$DIR/review.lock"', 'git clone -q', 'last-${label}.json']) assert.ok(src.indexOf(later) > at, later);
});
