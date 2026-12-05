// DEVOS-288: review-commit.sh runs Codex at a set reasoning effort (KK's Codex budget, 5 Dec 2026) and logs the
// tokens of every run (docs/modules/M0.3.md, "Review cost settings", AT14–AT16).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/review/review-commit.sh");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "rcc-"));

// A fake `codex` on PATH that records each argument on its own line (NUL-free, so one per line is exact here).
function fakeCodex(dir) {
  const bin = path.join(dir, "bin"); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "codex"), '#!/usr/bin/env bash\nfor a in "$@"; do printf "%s\\n--ARG--\\n" "$a"; done >"$CODEX_ARGS"\necho "tokens used: 1,234"\n', { mode: 0o755 });
  return bin;
}
// Sources the script, applies the settings from CONF, runs one Codex call and prints the settings.
function run(confText, { conf = true } = {}) {
  const d = tmp(); const bin = fakeCodex(d);
  const cf = path.join(d, "review.conf");
  if (conf) fs.writeFileSync(cf, confText);
  const argsFile = path.join(d, "args");
  const r = execFileSync("bash", ["-c", 'source "$1"; SCHEMA=/x/schema.json; review_settings "$2"; run_codex "the prompt" "$3/out.json" "$3/codex.log"; echo "effort=$REVIEW_EFFORT model=${REVIEW_MODEL:-default}"', "x", SCRIPT, cf, d],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_ARGS: argsFile } });
  const args = fs.readFileSync(argsFile, "utf8").split("\n--ARG--\n").slice(0, -1);
  return { out: r.trim(), args, d, log: fs.readFileSync(path.join(d, "codex.log"), "utf8") };
}
// Same, but captures stderr (the warnings).
function settings(confText) {
  const d = tmp(); const cf = path.join(d, "review.conf"); fs.writeFileSync(cf, confText);
  const r = execFileSync("bash", ["-c", 'source "$1"; review_settings "$2" 2>"$3"; echo "effort=$REVIEW_EFFORT model=${REVIEW_MODEL:-default}"', "x", SCRIPT, cf, path.join(d, "err")], { encoding: "utf8" });
  return { out: r.trim(), err: fs.readFileSync(path.join(d, "err"), "utf8") };
}

test("AT14: the configured effort (and a model override) is passed to codex exec; the rest of the call is unchanged", () => {
  for (const e of ["low", "medium", "high"]) {
    const { out, args, log } = run(`# review settings\nCODEX_REASONING_EFFORT=${e}\n`);
    assert.equal(out, `effort=${e} model=default`);
    assert.deepEqual(args, ["exec", "--sandbox", "read-only", "-c", `model_reasoning_effort="${e}"`, "--output-schema", "/x/schema.json", "--output-last-message", args[8], "the prompt"]);
    assert.match(args[8], /out\.json$/);
    assert.equal(log, "tokens used: 1,234\n"); // Codex's own output goes to the log codex_tokens reads
  }
  // No file, an empty file, or a file without the key: medium, and no model flag.
  for (const r of [run("", { conf: false }), run(""), run("OTHER=1\n")]) {
    assert.equal(r.out, "effort=medium model=default");
    assert.ok(r.args.includes('model_reasoning_effort="medium"'));
    assert.ok(!r.args.includes("--model"));
  }
  // Quotes and spaces around the value are allowed; the last line for a key wins; a model override adds --model.
  const q = run(" CODEX_REASONING_EFFORT = \"high\"\nCODEX_REASONING_EFFORT='low'\nCODEX_MODEL=gpt-5.1-codex-mini\n");
  assert.equal(q.out, "effort=low model=gpt-5.1-codex-mini");
  assert.deepEqual(q.args.slice(0, 7), ["exec", "--sandbox", "read-only", "-c", 'model_reasoning_effort="low"', "--model", "gpt-5.1-codex-mini"]);
  assert.equal(q.args.at(-1), "the prompt");
});

test("AT15: an effort outside low/medium/high falls back to medium, a bad model name to the default, with a warning", () => {
  for (const v of ["", "minimal", "xhigh", "MEDIUM", "low high", "low medium", "medium high", "low medium high", "low;rm -rf /", '"', "$(id)", "medium\"x"]) {
    const { out, err } = settings(`CODEX_REASONING_EFFORT=${v}\n`);
    assert.equal(out, "effort=medium model=default", v);
    assert.match(err, /CODEX_REASONING_EFFORT .* is not one of low, medium, high; using medium/, v);
    if (v.length > 0) assert.ok(!err.includes(v), `the warning does not echo the value ${v}`);
  }
  for (const m of ["-x", "a b", "a;b", "x".repeat(65), "gpt/5", "$(id)"]) {
    const { out, err } = settings(`CODEX_REASONING_EFFORT=low\nCODEX_MODEL=${m}\n`);
    assert.equal(out, "effort=low model=default", m);
    assert.match(err, /CODEX_MODEL .* is not a valid model name; using Codex's default model/, m);
  }
  // A valid file gives no warning; the file is parsed, never run.
  const d = tmp(); const mark = path.join(d, "ran");
  const ok = settings(`CODEX_REASONING_EFFORT=high\ntouch ${mark}\n$(touch ${mark})\n`);
  assert.equal(ok.out, "effort=high model=default"); assert.equal(ok.err, ""); assert.ok(!fs.existsSync(mark));
});

test("AT16: every Codex run appends a cost line with the tokens Codex reported; the runner wires it to each outcome", () => {
  const d = tmp();
  const tokens = (text) => { const f = path.join(d, `l${Math.random()}`); fs.writeFileSync(f, text);
    return execFileSync("bash", ["-c", 'source "$1"; codex_tokens "$2"', "x", SCRIPT, f], { encoding: "utf8" }).trim(); };
  assert.equal(tokens("thinking\n[2026-12-05T10:00:00] tokens used: 12,345\n"), "12345");
  assert.equal(tokens("codex\n{...}\n\x1b[1mtokens used\x1b[0m\n9,876\n"), "9876"); // newer CLI: label, then the number
  assert.equal(tokens("tokens used: 100\nmore work\ntokens used: 2,500\n"), "2500"); // the last report counts
  assert.equal(tokens("no report here\n"), "unknown");
  assert.equal(tokens('+ echo "tokens used: 999999"\n  evidence: tokens used: 5 in the diff\n'), "unknown"); // quoted text is not a report
  assert.equal(tokens("tokens used: 99999999999999999999\n"), "unknown");
  assert.equal(tokens("codex\n diff context\n tokens used: 999\n\ttokens used\n12\n"), "unknown"); // indented (quoted) lines are not reports
  // Codex PR353-r1 (L): the last report is chosen before it is read, so an unreadable last report never falls back
  // to an earlier one.
  assert.equal(tokens(`tokens used: 500\ntokens used: ${"9".repeat(25)}\n`), "unknown");
  assert.equal(tokens("tokens used: 500\ntokens used\nnot a number\n"), "unknown");
  assert.equal(tokens("tokens used: 500\ntokens used: 1,2x3\n"), "unknown");
  assert.equal(tokens("x\x0ctokens used: 77\n"), "unknown"); // lines break on \n only (a form feed does not start a report)
  assert.equal(tokens("tokens used\r\n1,234\r\n"), "1234");
  assert.equal(tokens("x\rtokens used: 77\n"), "unknown"); // a lone carriage return (progress output) stays inside its line
  // Codex PR353-r1 (M): no log (a failed run) is unknown, whatever a command printed.
  assert.equal(execFileSync("bash", ["-c", 'source "$1"; codex_tokens ""', "x", SCRIPT], { encoding: "utf8" }).trim(), "unknown");
  assert.equal(execFileSync("bash", ["-c", 'source "$1"; codex_tokens /nonexistent/log', "x", SCRIPT], { encoding: "utf8" }).trim(), "unknown");

  const log = path.join(d, "codex.log"); fs.writeFileSync(log, "tokens used: 4,321\n");
  const cost = path.join(d, "sub", "review-cost.log"); fs.mkdirSync(path.dirname(cost));
  const H = "c".repeat(40);
  for (const v of ["PASS", "failed"]) execFileSync("bash", ["-c", 'source "$1"; REVIEW_EFFORT=low; REVIEW_MODEL=""; log_cost "$2" PR9-r1 "$3" "$4" 42 "$5"', "x", SCRIPT, cost, H, v, log]);
  // A failed run passes no Codex log (the runner's tlog is empty until Codex exits 0): its line says tokens=unknown.
  execFileSync("bash", ["-c", 'source "$1"; REVIEW_EFFORT=low; REVIEW_MODEL=""; log_cost "$2" PR9-r1 "$3" failed 7 ""', "x", SCRIPT, cost, H]);
  const lines = fs.readFileSync(cost, "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[2], / verdict=failed effort=low model=default tokens=unknown seconds=7$/);
  assert.match(lines[0], new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ label=PR9-r1 sha=${H} verdict=PASS effort=low model=default tokens=4321 seconds=42$`));
  assert.match(lines[1], / verdict=failed effort=low model=default tokens=4321 seconds=42$/);
  assert.equal(fs.statSync(cost).mode & 0o777, 0o600);

  // The runner's main body (it needs root and Codex, so it is read from the script): one Codex call site, through
  // run_codex; settings read from review.conf first; a cost line on every exit after Codex starts, never changing the code.
  const src = fs.readFileSync(SCRIPT, "utf8");
  assert.equal(src.split(/\bcodex "\$\{args\[@\]\}"/).length - 1, 1);
  assert.deepEqual(src.split("\n").filter((l) => !/^\s*#/.test(l) && /(^|[\s;|&(])codex\s+exec\b/.test(l)), []); // no direct call left
  assert.match(src, /^review_settings "\$DIR\/review\.conf"$/m);
  assert.match(src, /^trap 'log_cost "\$costlog" "\$label" "\$H" "\$costv" .* "\$tlog" 2>\/dev\/null \|\| true' EXIT$/m);
  assert.match(src, /^costv=failed; t1=""; tlog=""$/m);
  assert.match(src, /^run_codex "\$prompt" "\$out" "\$log" \|\| \{/m);
  assert.match(src, /^t1="\$\(date \+%s\)"; costv=rejected; tlog="\$log"$/m);
  assert.match(src, /^cp "\$out" "\$VDIR\/\$H\.json"; costv="\$verdict"$/m);
  const order = ["review_settings \"$DIR/review.conf\"", "trap 'log_cost", "run_codex \"$prompt\"", "costv=rejected", "validate_verdict \"$out\"", "costv=\"$verdict\""].map((s) => src.indexOf(s));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `order ${order}`);
});
