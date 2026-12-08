// GI-1b (DEVOS-149, docs/modules/GI-1b.md): the Release merge path requires the floor guard, accepts a failing
// floor guard only with valid Codex Keeps for that SHA, and refuses guard-path changes the PASS does not name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, githubClient, localGuardReport, namesChange, notKeepable, passVerdictText, release } from "../release/merge.mjs";
import { applyDispositions, run as guardRun } from "../floor-guard/floor-guard.mjs";
import { floorGuardDisposition } from "../ci/ci-gate.mjs";
import { parseKkAnswers } from "../release/kk-answers.mjs";

const REPO = "kkarnati1980/devos";
const HEAD = "a".repeat(40);
const MAIN = "b".repeat(40);
const OTHER = "f".repeat(40);
const WATCHER = { login: "kkarnati1980" };
const passComment = (extraSummary = "", { sha = HEAD, label = "PR7-r2", user = WATCHER, verdict = "PASS", table = "", created_at = "2026-11-13T10:01:00Z", updated_at = created_at } = {}) => ({
  user,
  created_at,
  updated_at,
  body: `### Codex review ${label} — **${verdict}**\n\n- **Commit:** \`${sha}\`\n- **Contract:** \`docs/modules/GI-1.md\`\n- **Summary:** Looks right.${extraSummary}\n\n${table}Merge gate (D1): green CI **and** a PASS on this exact SHA.`,
});

function fake(over = {}) {
  const state = {
    pr: { number: 7, state: "open", draft: false, merged: false, mergeable_state: "clean", changed_files: 1, base: { ref: "main" }, head: { sha: HEAD, repo: { full_name: REPO } } },
    files: [{ filename: "apps/api/src/x.ts", status: "modified" }],
    comments: [passComment()],
    checkRuns: [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "floor-guard", check_suite: { id: 502 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "success" },
      { name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "success" },
    ],
    workflowRuns: [
      { id: 1, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", run_number: 1, status: "completed", conclusion: "success" },
      { id: 2, workflow_id: 2, name: "floor-guard", path: ".github/workflows/floor-guard.yml", check_suite_id: 502, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: "success" },
      { id: 3, workflow_id: 3, name: "ci-gate", path: ".github/workflows/ci-gate.yml", check_suite_id: 503, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: "success" },
    ],
    statuses: [{ context: "codex-review", state: "success", description: "Codex PASS (PR7-r2)", creator: WATCHER, updated_at: "2026-11-13T10:00:00Z" }],
    ...over,
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const p = url.replace("https://api.github.com", "");
    calls.push({ method: init.method, path: p });
    const reply = (status, json) => ({ status, text: async () => JSON.stringify(json) });
    const page = Number(new URL(url).searchParams.get("page") || 1);
    if (p === `/repos/${REPO}/pulls/7` && init.method === "GET") return reply(200, state.pr);
    if (p.startsWith(`/repos/${REPO}/pulls/7/files`)) return reply(200, state.files.slice((page - 1) * 100, page * 100));
    if (p.startsWith(`/repos/${REPO}/issues/7/comments`)) return reply(200, state.comments.slice((page - 1) * 100, page * 100));
    if (p.startsWith(`/repos/${REPO}/commits/${HEAD}/check-runs`)) return reply(200, { total_count: state.checkRuns.length, check_runs: state.checkRuns.slice((page - 1) * 100, page * 100) });
    // DEVOS-212: as the real API: the list endpoint carries `creator`; the combined status does not.
    if (p.startsWith(`/repos/${REPO}/commits/${HEAD}/statuses`)) { const pg = Number(new URL(p, "https://x").searchParams.get("page") ?? 1); return reply(200, state.statuses.slice((pg - 1) * 100, pg * 100)); }
    if (p.startsWith(`/repos/${REPO}/commits/${HEAD}/status`)) return reply(200, { total_count: state.statuses.length, statuses: state.statuses.map(({ creator, ...rest }) => rest) });
    if (p.startsWith(`/repos/${REPO}/actions/runs?head_sha=${HEAD}`)) return reply(200, { total_count: state.workflowRuns.length, workflow_runs: state.workflowRuns });
    if (p === `/repos/${REPO}/git/ref/heads/main`) return reply(200, { object: { sha: MAIN } });
    if (p === `/repos/${REPO}/compare/${MAIN}...${HEAD}`) return reply(200, { status: "ahead" });
    if (p === `/repos/${REPO}/pulls/7/merge` && init.method === "PUT") return reply(200, { merged: true, sha: "c".repeat(40) });
    return reply(404, { message: "not found" });
  };
  return { state, calls, gh: githubClient({ token: "t", fetchImpl, retries: 0, sleep: async () => {} }) };
}
const merges = (f) => f.calls.filter((c) => c.method === "PUT").length;
// Fixture texts are assembled so this file itself holds no skip call or suppression for the floor guard to flag.
const SKIP = ["it", "skip"].join(".");
const HITS = [
  { id: "fg-0123456789", rule: "test-skipped", file: "packages/x/test/a.test.ts", line: 2, text: `${SKIP}("a"` },
  { id: "fg-abcdefabcd", rule: "suppression-added", file: "apps/api/src/x.ts", line: 9, text: ["// @ts", "ignore"].join("-") },
];
const stubGuard = (report) => async ({ mainSha, sha }) => {
  assert.equal(mainSha, MAIN, "the guard runs against main");
  return { report: { sha, base: MAIN, exit: report.hits?.length ? 1 : report.exit ?? 0, hits: [], ...report }, applyDispositions };
};
// A disposed floor guard stays a red non-required check, so GitHub reports the PR "unstable" (GI-3 AT12).
const redGuard = (over = {}) => fake({
  pr: { number: 7, state: "open", draft: false, merged: false, mergeable_state: "unstable", changed_files: 1, base: { ref: "main" }, head: { sha: HEAD, repo: { full_name: REPO } } },
  checkRuns: [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "floor-guard", check_suite: { id: 502 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "failure" },
    { name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "failure" },
  ],
  workflowRuns: [
    { id: 1, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", run_number: 1, status: "completed", conclusion: "success" },
    { id: 2, workflow_id: 2, name: "floor-guard", path: ".github/workflows/floor-guard.yml", check_suite_id: 502, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: "failure" },
    { id: 3, workflow_id: 3, name: "ci-gate", path: ".github/workflows/ci-gate.yml", check_suite_id: 503, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: "failure" },
  ],
  ...over,
});
// GI-3b (Codex PR409-r1): every GI-1b test except B2b judges the floor guard under a config whose ruleset
// does not require the aggregator, so its failure is still set aside as GI-1b specifies; B2b covers the default config.
const UNBOUND = { ...DEFAULT_CONFIG, requiredCheckRuns: ["floor-guard"], rulesetRequiredChecks: [{ context: "codex-review", integrationId: null }] };
const keeps = (hits) => hits.map((h) => ` FLOOR-GUARD KEEP ${h.id} ${h.file}:${h.line} the fixture is intentional`).join("");

test("B1 the floor guard is a required check: missing or failed without Keeps refuses, no merge", async () => {
  let f = fake({ checkRuns: [{ name: "build", status: "completed", conclusion: "success" }] });
  let r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND });
  assert.equal(r.code, 1);
  assert.ok(r.reasons.some((x) => x.includes('required check "floor-guard" has not reported')));
  f = redGuard();
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1);
  assert.equal(merges(f), 0);
  for (const h of HITS) assert.ok(r.reasons.some((x) => x.includes(h.id) && x.includes(`${h.file}:${h.line}`)), `open hit ${h.id} is named`);
});

test("B2 valid Keeps for every hit, from the watcher's PASS comment for this SHA, set aside the floor guard and the aggregator", async () => {
  const f = redGuard({ comments: [passComment(keeps(HITS))] });
  const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 0, r.reasons.join("; "));
  assert.equal(r.disposed, true);
  assert.equal(merges(f), 1);
});

test("B2b GI-3b (Codex PR409-r1): once the ruleset requires ci-gate, Keeps set aside the floor guard but never a red ci-gate", async () => {
  let f = redGuard({ comments: [passComment(keeps(HITS))] });
  let r = await release(f.gh, { repo: REPO, pr: 7, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "a red ci-gate refuses under the default config, Keeps or not");
  assert.equal(r.disposed, true);
  assert.ok(r.reasons.some((x) => x.includes('required check "ci-gate" is failure')), r.reasons.join("; "));
  assert.equal(merges(f), 0);
  // Codex PR409-r2: each half on its own. A red ci-gate check with a green ci-gate.yml run, and a green check with a
  // red run, both refuse despite the Keeps, each for its own reason.
  const runsWith = (gate) => [
    { id: 1, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", run_number: 1, status: "completed", conclusion: "success" },
    { id: 2, workflow_id: 2, name: "floor-guard", path: ".github/workflows/floor-guard.yml", check_suite_id: 502, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: "failure" },
    { id: 3, workflow_id: 3, name: "ci-gate", path: ".github/workflows/ci-gate.yml", check_suite_id: 503, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: gate },
  ];
  const checksWith = (gate) => [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "floor-guard", check_suite: { id: 502 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "failure" },
    { name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: gate },
  ];
  f = redGuard({ comments: [passComment(keeps(HITS))], checkRuns: checksWith("failure"), workflowRuns: runsWith("success") });
  r = await release(f.gh, { repo: REPO, pr: 7, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "red ci-gate check, green ci-gate.yml run");
  // The pinned ci-gate run is judged by the pinned block only (Codex PR416-r1), so its reason is the required-check one.
  assert.ok(r.reasons.includes('required check "ci-gate" is failure, not success'), r.reasons.join("; "));
  assert.equal(merges(f), 0);
  f = redGuard({ comments: [passComment(keeps(HITS))], checkRuns: checksWith("success"), workflowRuns: runsWith("failure") });
  r = await release(f.gh, { repo: REPO, pr: 7, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "green ci-gate check, red ci-gate.yml run");
  assert.ok(r.reasons.some((x) => x.includes('workflow "ci-gate" (run 3) concluded failure')), r.reasons.join("; "));
  assert.equal(merges(f), 0);
  // After the Keeps, ci-gate re-run green (GI-1d reads them): the floor guard's own failure is set aside; one merge.
  f = redGuard({
    comments: [passComment(keeps(HITS))],
    checkRuns: [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "floor-guard", check_suite: { id: 502 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "failure" },
      { name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "success" },
    ],
    workflowRuns: [
      { id: 1, workflow_id: 1, name: "ci", path: ".github/workflows/ci.yml", run_number: 1, status: "completed", conclusion: "success" },
      { id: 2, workflow_id: 2, name: "floor-guard", path: ".github/workflows/floor-guard.yml", check_suite_id: 502, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: "failure" },
      { id: 3, workflow_id: 3, name: "ci-gate", path: ".github/workflows/ci-gate.yml", check_suite_id: 503, updated_at: "2026-11-13T09:05:00Z", run_number: 1, status: "completed", conclusion: "success" },
    ],
  });
  r = await release(f.gh, { repo: REPO, pr: 7, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 0, r.reasons.join("; "));
  assert.equal(merges(f), 1);
});

test("B3 a Keep is void when one hit lacks it, or it comes from another account, another SHA, another label or a non-PASS comment", async () => {
  const variants = [
    [passComment(keeps(HITS.slice(0, 1)))],
    [passComment(keeps(HITS), { user: { login: "someone-else" } })],
    [passComment(keeps(HITS), { sha: OTHER })],
    [passComment(keeps(HITS), { label: "PR7-r1" })],
    [passComment(keeps(HITS), { verdict: "CHANGES_REQUESTED" })],
    [passComment(keeps(HITS).replace(":9 ", ":10 "))],
  ];
  for (const comments of variants) {
    const f = redGuard({ comments });
    const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
    assert.equal(r.code, 1, comments[0].body.slice(0, 60));
    assert.equal(merges(f), 0);
  }
});

test("B4 exit 2, a clean re-run, a report for another SHA, or another red check are never set aside (GC2)", async () => {
  const cases = [
    [stubGuard({ exit: 2, error: "unknown ref" }), /could not run/],
    [stubGuard({ hits: [] }), /finds no hit on a re-run/],
    [async () => ({ report: { sha: OTHER, exit: 1, hits: HITS }, applyDispositions }), /report is for/],
  ];
  for (const [guardReport, why] of cases) {
    const f = redGuard({ comments: [passComment(keeps(HITS))] });
    const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport });
    assert.equal(r.code, 1);
    assert.ok(r.reasons.some((x) => why.test(x)), r.reasons.join("; "));
    assert.equal(merges(f), 0);
  }
  // Keeps clear the floor guard but not a failing build, nor a cancelled floor guard.
  let f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.checkRuns[0].conclusion = "failure";
  let r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1);
  assert.ok(r.reasons.some((x) => x.includes('check "build" concluded failure')));
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.checkRuns[1].conclusion = "cancelled";
  let called = false;
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: async () => { called = true; return {}; } });
  assert.equal(r.code, 1);
  assert.equal(called, false, "a cancelled floor guard is not a stored result to dispose of");
});

test("B5 a PR touching a guard path needs a PASS naming each path and a decision note; renames count", async () => {
  const guardFile = "scripts/floor-guard/floor-guard.mjs";
  const note = { filename: "docs/decisions/0099-guard-change.md", status: "added" };
  const cases = [
    [[{ filename: guardFile, status: "modified" }, note], [passComment()], /no "FLOOR-GUARD CHANGE scripts\/floor-guard\/floor-guard.mjs"/],
    [[{ filename: guardFile, status: "modified" }], [passComment(` FLOOR-GUARD CHANGE ${guardFile}`)], /docs\/decisions/],
    [[{ filename: guardFile, status: "modified" }, note], [], /no Codex PASS comment/],
    [[{ filename: "scripts/tools/fg.mjs", previous_filename: guardFile, status: "renamed" }, note], [passComment()], /FLOOR-GUARD CHANGE scripts\/floor-guard/],
    [[{ filename: ".github/workflows/floor-guard.yml", status: "modified" }, note], [passComment(` FLOOR-GUARD CHANGE ${guardFile}`)], /floor-guard\.yml/],
  ];
  for (const [files, comments, why] of cases) {
    const f = fake({ files, comments, pr: { ...fake().state.pr, changed_files: files.length } });
    const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND });
    assert.equal(r.code, 1);
    assert.ok(r.reasons.some((x) => why.test(x)), r.reasons.join("; "));
    assert.equal(merges(f), 0);
  }
  const f = fake({ files: [{ filename: guardFile, status: "modified" }, note], comments: [passComment(` FLOOR-GUARD CHANGE ${guardFile}`)], pr: { ...fake().state.pr, changed_files: 2 } });
  assert.equal((await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND })).code, 0);
});

test("B6 a file list GitHub cannot give in full is never judged (exit 2)", async () => {
  let f = fake({ pr: { ...fake().state.pr, changed_files: 3001 } });
  await assert.rejects(release(f.gh, { repo: REPO, pr: 7, config: UNBOUND }), /at most 3,000/);
  f = fake({ pr: { ...fake().state.pr, changed_files: 2 } });
  await assert.rejects(release(f.gh, { repo: REPO, pr: 7, config: UNBOUND }), /listed 1 of 2/);
});

test("B7 marker parsing: KEEP and CHANGE markers inline in the one-line summary are matched exactly", async () => {
  const f = fake({ comments: [passComment(" FLOOR-GUARD CHANGE scripts/floor-guard/floor-guard.mjs FLOOR-GUARD KEEP fg-0123456789 a b.ts:2 ok")] });
  const text = await passVerdictText(f.gh, REPO, 7, HEAD, "PR7-r2", "kkarnati1980");
  assert.ok(namesChange(text, "scripts/floor-guard/floor-guard.mjs"));
  assert.ok(!namesChange(text, "scripts/floor-guard/floor"), "a prefix is not a match");
  // Codex PR96-r1: a path with a space never covers its shorter prefix path; only the whole path matches.
  const spaced = "FLOOR-GUARD CHANGE scripts/floor-guard/a b.mjs";
  assert.ok(namesChange(spaced, "scripts/floor-guard/a b.mjs"));
  assert.ok(namesChange(spaced + "  ", "scripts/floor-guard/a b.mjs"), "trailing whitespace is ignored");
  assert.ok(!namesChange(spaced, "scripts/floor-guard/a"), "a prefix up to a space is not a match");
  assert.ok(!namesChange("FLOOR-GUARD CHANGE scripts/floor-guard/a trailing words", "scripts/floor-guard/a"), "text after the path fails closed");
  assert.match(text, /^FLOOR-GUARD KEEP fg-0123456789 a b\.ts:2 ok/m);
  const kept = applyDispositions({ sha: HEAD, exit: 1, hits: [{ id: "fg-0123456789", file: "a b.ts", line: 2 }] }, { sha: HEAD, source: "codex", text });
  assert.equal(kept.exit, 0, "a file name with a space still matches");
});

test("B7b (DEVOS-223): a summary over several lines counts every marker line up to the blank line; the table never counts", async () => {
  const multi = "\nFLOOR-GUARD KEEP fg-0123456789 a.yml:0 checkout pin\nFLOOR-GUARD KEEP fg-abcdef0123 b.yml:0 setup-node pin\nFLOOR-GUARD CHANGE scripts/floor-guard/floor-guard.mjs";
  const table = "| medium | x | FLOOR-GUARD KEEP fg-9999999999 c.yml:0 quoted | y |\nFLOOR-GUARD KEEP fg-8888888888 d.yml:0 after the blank line\n\n";
  const f = fake({ comments: [passComment(multi, { table })] });
  const text = await passVerdictText(f.gh, REPO, 7, HEAD, "PR7-r2", "kkarnati1980");
  const hits = ["fg-0123456789 a.yml", "fg-abcdef0123 b.yml", "fg-9999999999 c.yml", "fg-8888888888 d.yml"].map((x) => { const [id, file] = x.split(" "); return { id, file, line: 0 }; });
  const d = applyDispositions({ sha: HEAD, exit: 1, hits }, { sha: HEAD, source: "codex", text });
  assert.deepEqual(d.open.map((h) => h.id), ["fg-9999999999", "fg-8888888888"], "only the summary's two Keeps clear hits");
  assert.ok(namesChange(text, "scripts/floor-guard/floor-guard.mjs"));
  // The one-line layout is unchanged.
  const one = await passVerdictText(fake({ comments: [passComment(" FLOOR-GUARD KEEP fg-0123456789 a.yml:0 ok")] }).gh, REPO, 7, HEAD, "PR7-r2", "kkarnati1980");
  assert.equal(applyDispositions({ sha: HEAD, exit: 1, hits: [hits[0]] }, { sha: HEAD, source: "codex", text: one }).exit, 0);
});

test("B8 GC1 (local): a real .skip added to a test is a floor-guard hit the Release path refuses without a Keep", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "devos-gi1b-"));
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.invalid"); g("config", "user.name", "t");
  const T = "packages/x/test/a.test.ts";
  fs.mkdirSync(path.join(dir, "packages/x/test"), { recursive: true });
  fs.writeFileSync(path.join(dir, T), 'import { it, expect } from "vitest";\nit("a", () => {\nexpect(1).toBe(1);\n});\n');
  g("add", "-A"); g("commit", "-qm", "base");
  g("switch", "-qc", "pr");
  fs.writeFileSync(path.join(dir, T), `import { it, expect } from "vitest";\n${SKIP}("a", () => {\nexpect(1).toBe(1);\n});\n`);
  g("commit", "-qam", "skip");
  const base = g("rev-parse", "main").trim();
  const head = g("rev-parse", "pr").trim();
  const report = guardRun({ cwd: dir, base, head });
  assert.equal(report.exit, 1);
  assert.deepEqual(report.hits.map((h) => h.rule), ["test-skipped"]);
  const f = redGuard();
  f.state.pr.head.sha = HEAD;
  const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: async () => ({ report: { ...report, sha: HEAD }, applyDispositions }) });
  assert.equal(r.code, 1);
  assert.ok(r.reasons.some((x) => x.includes("test-skipped") && x.includes(T)));
  assert.equal(merges(f), 0);
  // localGuardReport refuses bad SHAs before running anything.
  await assert.rejects(localGuardReport({ mainSha: "main", sha: head, cwd: dir }), /bad SHA/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("B9 (pre-review) markers count only on the Summary line of the earliest unedited PASS comment", async () => {
  const row = `| low | x.ts:1 | quotes${keeps(HITS)} | none |\n\n`;
  const cases = [
    [passComment("", { table: row })],
    [{ ...passComment(keeps(HITS)), updated_at: "2026-11-13T10:30:00Z" }],
    [passComment(), passComment(keeps(HITS), { created_at: "2026-11-13T10:40:00Z" })],
  ];
  for (const comments of cases) {
    const f = redGuard({ comments });
    const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
    assert.equal(r.code, 1, JSON.stringify(comments).slice(0, 80));
    assert.equal(merges(f), 0);
  }
});

test("B10 (pre-review) hits spec §4.4/§4.5 keep from Codex are never set aside by a Keep", async () => {
  const kkHits = [
    { id: "fg-1111111111", rule: "gitleaksignore-added", file: ".gitleaksignore", line: 1, text: "abc:rule:1" },
    { id: "fg-2222222222", rule: "guard-change-not-isolated", file: "scripts/floor-guard/floor-guard.mjs", line: 1, text: "x" },
    { id: "fg-3333333333", rule: "ci-step-removed", file: ".github/workflows/ci.yml", line: 4, text: "Lint" },
    { id: "fg-4444444444", rule: "suppression-added", file: "apps/api/src/x.ts", line: 3, text: ["// ", "no", "sec"].join("") },
    { id: "fg-5555555555", rule: "test-skipped", file: "apps/api/src/security/a.test.ts", line: 3, text: `${SKIP}("a"` },
    { id: "fg-6666666666", rule: "policy-weakened", file: "packages/policy/src/a.ts", line: 3, text: "deny" },
  ];
  for (const h of kkHits) {
    assert.equal(notKeepable(h), true, h.rule);
    const f = redGuard({ comments: [passComment(keeps([h]))] });
    const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [h] }) });
    assert.equal(r.code, 1, h.rule);
    assert.ok(r.reasons.some((x) => x.includes(h.id) && x.includes("escalate to KK")), r.reasons.join("; "));
    assert.equal(merges(f), 0);
  }
  for (const h of HITS) assert.equal(notKeepable(h), false, `${h.rule} is keepable`);
});

test("B11 (pre-review) a red workflow named floor-guard from another file is never set aside", async () => {
  const f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.workflowRuns.push({ id: 9, workflow_id: 9, name: "floor-guard", path: ".github/workflows/sneaky.yml", run_number: 1, status: "completed", conclusion: "failure" });
  const r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1);
  assert.ok(r.reasons.some((x) => x.includes("run 9")));
});

test("B11b GI-3b (Codex PR409-r3) a red check run is set aside only through its own workflow run's check suite", async () => {
  // A second red "floor-guard" check from another real workflow's suite (ci.yml, suite 909) is never set aside.
  let f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.workflowRuns = f.state.workflowRuns.map((w) => (w.path === ".github/workflows/ci.yml" ? { ...w, check_suite_id: 909 } : w));
  f.state.checkRuns.push({ name: "floor-guard", check_suite: { id: 909 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "failure" }); // finished in time: only the suite refuses
  let r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "a same-named red check from another suite refuses");
  assert.ok(r.reasons.some((x) => x.includes('check "floor-guard" concluded failure')), r.reasons.join("; "));
  assert.equal(merges(f), 0);
  // With no floor-guard.yml run on the head at all, a red floor-guard check has no run to belong to: not set aside.
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.workflowRuns = f.state.workflowRuns.filter((w) => w.path !== ".github/workflows/floor-guard.yml");
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "no floor-guard.yml run: the red floor-guard check is not set aside");
  assert.ok(r.reasons.some((x) => x.includes('check "floor-guard" concluded failure')), r.reasons.join("; "));
  assert.equal(merges(f), 0);
  // While unbound, a red ci-gate check with no suite id is not the aggregator's own and is never set aside.
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.checkRuns = f.state.checkRuns.map((c) => (c.name === "ci-gate" ? { name: c.name, app: c.app, completed_at: c.completed_at, status: c.status, conclusion: c.conclusion } : c));
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "a red ci-gate check outside ci-gate.yml's suite is not set aside");
  assert.ok(r.reasons.some((x) => x.includes('check "ci-gate" concluded failure')), r.reasons.join("; "));
  assert.equal(merges(f), 0);
  // Design note after Codex PR412-r3: Release never reads a run by id. While the index does not list floor-guard.yml's run,
  // the red floor-guard check has no run to belong to and is not set aside (fail closed until the index catches up), and
  // no direct read is made.
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.workflowRuns = f.state.workflowRuns.filter((w) => w.path !== ".github/workflows/floor-guard.yml");
  f.state.checkRuns = f.state.checkRuns.map((c) => (c.name === "floor-guard" ? { ...c, details_url: `https://github.com/${REPO}/actions/runs/2/job/1` } : c));
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "an index lag refuses");
  assert.ok(r.reasons.some((x) => x.includes('check "floor-guard" concluded failure')), r.reasons.join("; "));
  assert.ok(!f.calls.some((c) => /\/actions\/runs\/\d+$/.test(c.path)), "no run is read by id");
  // A floor-guard.yml run path with an @refs suffix is the same file; a file named floor-guard.yml@x.yml is not.
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.workflowRuns = f.state.workflowRuns.map((w) => (w.path === ".github/workflows/floor-guard.yml" ? { ...w, path: `${w.path}@refs/pull/7/merge` } : w));
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 0, `an @refs suffix is ignored: ${r.reasons.join("; ")}`);
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.workflowRuns = f.state.workflowRuns.map((w) => (w.path === ".github/workflows/floor-guard.yml" ? { ...w, path: `${w.path}@x.yml` } : w));
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "floor-guard.yml@x.yml is another file");
  // Pre-review: an unfinished floor-guard.yml run with an @refs suffix blocks the disposal, as without the suffix.
  for (const [status, conclusion] of [["in_progress", null], ["queued", null], ["completed", "cancelled"], ["completed", "timed_out"]]) {
    f = redGuard({ comments: [passComment(keeps(HITS))] });
    f.state.workflowRuns = f.state.workflowRuns.map((w) => (w.path === ".github/workflows/floor-guard.yml" ? { ...w, path: `${w.path}@refs/pull/7/merge`, status, conclusion } : w));
    r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
    assert.equal(r.code, 1, `a suffixed floor-guard.yml run ${status}/${conclusion} is never set aside`);
    assert.equal(r.disposed, false, `${status}/${conclusion}: no disposal while the guard's own run is unfinished`);
    assert.equal(merges(f), 0);
  }
  // A missing suite id on both sides never matches: the red floor-guard check is not set aside.
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.checkRuns = f.state.checkRuns.map((c) => (c.name === "floor-guard" ? { name: c.name, completed_at: c.completed_at, status: c.status, conclusion: c.conclusion } : c));
  f.state.workflowRuns = f.state.workflowRuns.map((w) => (w.path === ".github/workflows/floor-guard.yml" ? { ...w, check_suite_id: undefined } : w));
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 1, "no suite id on either side: not set aside");
  assert.ok(r.reasons.some((x) => x.includes('check "floor-guard" concluded failure')), r.reasons.join("; "));
  // Codex PR414-r2: a re-run attempt reuses its suite. A stale index row (attempt 1 completed, even green) beside a red
  // floor-guard check that attempt 2 finished after that row was last updated refuses; so does a check with no completed_at.
  for (const [row, check, why] of [
    [{ conclusion: "success", run_attempt: 1 }, { completed_at: "2026-11-13T09:10:00Z" }, "attempt 2's red check finished after the green attempt-1 row"],
    [{ conclusion: "failure", run_attempt: 1 }, { completed_at: "2026-11-13T09:10:00Z" }, "attempt 2's red check finished after the red attempt-1 row"],
    [{}, { completed_at: undefined }, "a red check with no completed_at"],
    [{ updated_at: undefined }, {}, "an indexed row with no updated_at"],
  ]) {
    f = redGuard({ comments: [passComment(keeps(HITS))] });
    f.state.workflowRuns = f.state.workflowRuns.map((w) => (w.path === ".github/workflows/floor-guard.yml" ? { ...w, ...row } : w));
    f.state.checkRuns = f.state.checkRuns.map((c) => (c.name === "floor-guard" ? { ...c, ...check } : c));
    r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
    assert.equal(r.code, 1, `${why}: not set aside`);
    assert.ok(r.reasons.some((x) => x.includes('check "floor-guard" concluded failure')), r.reasons.join("; "));
    assert.equal(merges(f), 0);
  }
  // The boundary: a check that finished exactly when the indexed run was last updated belongs to that attempt.
  f = redGuard({ comments: [passComment(keeps(HITS))] });
  f.state.checkRuns = f.state.checkRuns.map((c) => (c.name === "floor-guard" ? { ...c, completed_at: "2026-11-13T09:05:00Z" } : c));
  r = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: HITS }) });
  assert.equal(r.code, 0, `completed_at equal to the row's updated_at is set aside: ${r.reasons.join("; ")}`);
});

test("B12 (DEVOS-181) a ci-step hit with a plain stored body is cleared by a Keep, as in the gate; without a Keep, or with an unknown body, it refuses", async () => {
  // The guard's own text for a removed step (GI-4c): "job <id>: step <name> removed; ran: <body>".
  const plain = { id: "fg-7777777777", rule: "ci-step-removed", file: ".github/workflows/ci.yml", line: 12, text: "job ci: step Build removed; ran: run: pnpm build" };
  const kept = redGuard({ comments: [passComment(keeps([plain]))] });
  const r1 = await release(kept.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [plain] }) });
  assert.equal(r1.code, 0, r1.reasons.join("; "));
  assert.equal(r1.disposed, true);
  assert.equal(merges(kept), 1);

  const none = redGuard({ comments: [passComment()] });
  const r2 = await release(none.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [plain] }) });
  assert.equal(r2.code, 1);
  assert.equal(merges(none), 0);

  const script = { ...plain, id: "fg-8888888888", text: "job ci: step Checks removed; ran: run: bash scripts/check.sh" };
  const unknown = redGuard({ comments: [passComment(keeps([script]))] });
  const r3 = await release(unknown.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [script] }) });
  assert.equal(r3.code, 1);
  assert.ok(r3.reasons.some((x) => x.includes(script.id) && x.includes("escalate to KK")), r3.reasons.join("; "));
  assert.equal(merges(unknown), 0);
});

// DEVOS-239 (GI-1e): KK's recorded answer for a KK-only hit. The record shape is the gate evaluator's kkResolutions.
const KKH = { id: "fg-9a5389ff38", rule: "ci-step-changed", file: ".github/workflows/release-images.yml", line: 0, text: "job scan: step gitleaks changed" };
const kkRec = (over = {}) => ({ hit: KKH.id, file: KKH.file, line: KKH.line, sha: HEAD, decision: "keep", link: "https://linear.app/kishoremb/issue/DEVOS-200#comment-1", ...over });

test("B13 (DEVOS-239) a KK-only hit merges with exactly one KK keep for that occurrence and SHA; any other answer refuses", async () => {
  assert.equal(notKeepable(KKH), true);
  const ok = redGuard({ comments: [passComment()] });
  const r = await release(ok.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [KKH] }), kkAnswers: [kkRec()] });
  assert.equal(r.code, 0, r.reasons.join("; "));
  assert.equal(r.disposed, true);
  assert.equal(merges(ok), 1);
  // The same answer as KK writes it (line 0, as every ci-step hit), through the parser.
  const parsed = parseKkAnswers([{ body: `Keep it.\nFLOOR-GUARD KK KEEP ${KKH.id} ${KKH.file}:${KKH.line} ${HEAD}`, link: "https://linear.app/kishoremb/issue/DEVOS-200#comment-2" }]).records;
  const viaText = redGuard({ comments: [passComment()] });
  const rp = await release(viaText.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [KKH] }), kkAnswers: parsed });
  assert.equal(rp.code, 0, rp.reasons.join("; "));
  assert.equal(merges(viaText), 1);
  const refused = [
    [[], /no KK answer/],
    [[kkRec({ sha: OTHER })], /no KK answer/],
    [[kkRec({ line: 1 })], /no KK answer/],
    [[kkRec({ file: ".github/workflows/ci.yml" })], /no KK answer/],
    [[kkRec({ hit: "fg-0000000000" })], /no KK answer/],
    [[kkRec({ decision: "restore" })], /answer is restore, not keep/],
    [[kkRec({ decision: "escalated" })], /answer is escalated, not keep/],
    [[kkRec(), kkRec({ decision: "restore" })], /2 answers .*keep, restore.*exactly one keep/],
    [[kkRec(), kkRec()], /2 answers .*exactly one keep/],
    [[kkRec({ link: "http://x" })], /no link/],
    [[kkRec({ link: undefined })], /no link/],
  ];
  for (const [answers, re] of refused) {
    const f = redGuard({ comments: [passComment()] });
    const v = await release(f.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [KKH] }), kkAnswers: answers });
    assert.equal(v.code, 1, JSON.stringify(answers));
    assert.ok(v.reasons.some((x) => x.includes(KKH.id) && re.test(x) && x.includes("escalate to KK")), `${re}: ${v.reasons.join("; ")}`);
    assert.equal(merges(f), 0);
  }
  // A Codex Keep for a KK-only hit is still void, with or without a KK record for another SHA.
  const codex = redGuard({ comments: [passComment(keeps([KKH]))] });
  const c = await release(codex.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [KKH] }), kkAnswers: [kkRec({ sha: OTHER })] });
  assert.equal(c.code, 1);
  assert.equal(merges(codex), 0);
});

test("B14 (DEVOS-239) KK answers never stand in for other gate conditions: a mixed report needs a Codex Keep for each ordinary hit, a KK restore overrides one, and no PASS still refuses", async () => {
  const [ordinary] = HITS;
  const both = redGuard({ comments: [passComment(keeps([ordinary]))] });
  const r1 = await release(both.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [ordinary, KKH] }), kkAnswers: [kkRec()] });
  assert.equal(r1.code, 0, r1.reasons.join("; "));
  assert.equal(merges(both), 1);
  const noCodex = redGuard({ comments: [passComment()] });
  const r2 = await release(noCodex.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [ordinary, KKH] }), kkAnswers: [kkRec()] });
  assert.equal(r2.code, 1);
  assert.ok(r2.reasons.some((x) => x.includes(ordinary.id) && x.includes("has no \"FLOOR-GUARD KEEP")), r2.reasons.join("; "));
  // A KK keep does not clear an ordinary hit (only Codex does, as in the gate evaluator); a KK restore voids a Codex Keep.
  const kkOnly = redGuard({ comments: [passComment()] });
  const r3 = await release(kkOnly.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [ordinary] }), kkAnswers: [kkRec({ hit: ordinary.id, file: ordinary.file, line: ordinary.line })] });
  assert.equal(r3.code, 1);
  const restore = redGuard({ comments: [passComment(keeps([ordinary]))] });
  const r4 = await release(restore.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [ordinary] }), kkAnswers: [kkRec({ hit: ordinary.id, file: ordinary.file, line: ordinary.line, decision: "restore" })] });
  assert.equal(r4.code, 1);
  assert.ok(r4.reasons.some((x) => x.includes(ordinary.id) && x.includes("overrides a Codex Keep")), r4.reasons.join("; "));
  // No Codex PASS comment at all: a KK keep alone never merges (the PASS is still required, D1).
  const noPass = redGuard({ comments: [] });
  const r5 = await release(noPass.gh, { repo: REPO, pr: 7, config: UNBOUND, guardReport: stubGuard({ hits: [KKH] }), kkAnswers: [kkRec()] });
  assert.equal(r5.code, 1);
  assert.equal(merges(noPass), 0);
});

test("B15 (DEVOS-239) ci-gate judges KK answers with the same rule: one keep for this SHA passes, another SHA or none fails", async () => {
  const v = { state: "failure", pending: [], failed: ["floor-guard=failure"] };
  const run = async (kkAnswers) => {
    const f = redGuard({ comments: [passComment()] });
    return floorGuardDisposition(v, { gh: f.gh, repo: REPO, pr: 7, sha: HEAD, baseSha: MAIN, guardReport: stubGuard({ hits: [KKH] }), kkAnswers });
  };
  assert.equal((await run([kkRec()])).disposed, true);
  assert.equal((await run([kkRec({ sha: OTHER })])).disposed, false);
  assert.equal((await run([])).disposed, false);
  assert.equal((await run(undefined)).disposed, false);
});
