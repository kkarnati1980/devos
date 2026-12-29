// DEVOS-296 (decision 0042): the watcher carries a PASS over a clean merge of main, proved by git, against a mock
// GitHub API and a local bare repository. Every head that fails a condition gets a normal review instead.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexPass, passVerdictText, namesChange } from "../release/merge.mjs";

const WATCH = path.resolve(import.meta.dirname, "../review/review-watch.sh");
const TOKEN = "ghp_" + "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4";
const SUMMARY = "ok\nFLOOR-GUARD CHANGE scripts/floor-guard/x.mjs";
let srv, port, root, dir, remote, work, M, n = 0;

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rwc-"));
  srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const p = new URL(req.url, "http://x").pathname;
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (p.endsWith("/pulls")) return send(200, M.prs);
      if (p.endsWith("/actions/runs")) {
        const head_sha = new URL(req.url, "http://x").searchParams.get("head_sha");
        if (M.guardRed) return send(200, { total_count: 2, workflow_runs: [
          { id: 401, workflow_id: 1, path: ".github/workflows/ci.yml", head_sha, status: "completed", conclusion: "success" },
          { id: 402, workflow_id: 2, path: ".github/workflows/floor-guard.yml", head_sha, status: "completed", conclusion: "failure" }] });
        return send(200, { total_count: 1, workflow_runs: [{ id: 401, workflow_id: 1, path: ".github/workflows/ci.yml", head_sha, status: "completed", conclusion: "success" }] });
      }
      if (/\/issues\/7\/comments$/.test(p)) {
        if (req.method === "POST") { if (M.failComment) return send(500, {}); M.comments.push(JSON.parse(body).body); return send(201, {}); }
        return send(200, M.comments.map((b) => ({ body: b, user: { login: "kkarnati1980" } })));
      }
      if (/\/issues\/8\/comments$/.test(p)) { if (req.method === "POST") { (M.comments8 ??= []).push(JSON.parse(body).body); return send(201, {}); } return send(200, []); }
      const st = p.match(/\/statuses\/([0-9a-f]{40})$/);
      if (st && req.method === "POST") { const b = JSON.parse(body); M.statuses.push({ sha: st[1], ...b }); if (M.onPending && b.state === "pending") { const f = M.onPending; M.onPending = null; f(); } return send(201, {}); }
      send(404, {});
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  port = srv.address().port;
});
after(() => { srv.close(); fs.rmSync(root, { recursive: true, force: true }); });

const git = (...a) => execFileSync("git", ["-C", work, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const rev = (r) => git("rev-parse", r);
const commit = (file, text, msg = file) => {
  fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  fs.writeFileSync(path.join(work, file), text);
  git("add", "-A"); git("commit", "-qm", msg);
  return rev("HEAD");
};
const lines = (first, last) => [first, "b", "c", "d", "e", "f", "g", last].join("\n") + "\n";

// A fresh remote, work tree and state dir. main has shared.txt; the PR branch `pr` changes its first line and adds own.txt.
function setup() {
  n += 1;
  M = { prs: [], comments: [], statuses: [] };
  remote = path.join(root, `remote${n}.git`); work = path.join(root, `work${n}`); dir = path.join(root, `devos${n}`);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "runner.sh"), `#!/usr/bin/env bash\necho "$2" >> "${dir}/runner.log"\nprintf '{"sha":"%s",%s' "$2" '${JSON.stringify({ verdict: "PASS", summary: SUMMARY, findings: [] }).slice(1)}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  commit("shared.txt", lines("a", "h"));
  git("checkout", "-qb", "pr");
  commit("shared.txt", lines("A-from-pr", "h"));
  return commit("own.txt", "pr\n");
}
const advanceMain = (file = "other.txt", text = "main\n") => { git("checkout", "-q", "main"); const m = commit(file, text); git("checkout", "-q", "pr"); return m; };
const mergeMain = () => { git("merge", "-q", "--no-ff", "-m", "merge main", "main"); return rev("HEAD"); };
const reviewed = () => (fs.existsSync(path.join(dir, "runner.log")) ? fs.readFileSync(path.join(dir, "runner.log"), "utf8").trim().split("\n") : []);
const statusOf = (sha) => M.statuses.filter((s) => s.sha === sha && s.context === "codex-review").at(-1);
async function tick(head, { base = "main", args = [], extra = {} } = {}) {
  git("push", "-qf", remote, "main", "pr", `${head}:refs/pull/7/head`);
  M.prs = [{ number: 7, draft: false, user: { login: "kkarnati1980" }, base: { ref: base }, head: { sha: head, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S1.md" }];
  return new Promise((resolve) => execFile("bash", [WATCH, ...args], {
    env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: path.join(dir, "runner.sh"), CARRY_REMOTE: remote, HEARTBEAT_SECONDS: "3600", ...extra },
  }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr })));
}
async function passed() {
  const h1 = setup();
  const r = await tick(h1);
  assert.deepEqual(reviewed(), [h1], r.out);
  assert.equal(statusOf(h1).state, "success");
  return h1;
}
// The head must be reviewed normally: the runner sees it and no record says it was carried.
async function assertReviewed(h1, head, opts) {
  const r = await tick(head, opts);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [h1, head], r.out);
  assert.doesNotMatch(r.out, /PASS carried/);
  return r;
}

test("a clean merge of main keeps the PASS without a review, and the merge gate's readers accept it", async () => {
  const h1 = await passed();
  const m = advanceMain("shared.txt", lines("a", "H-from-main"));
  const h2 = mergeMain();
  const r = await tick(h2);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [h1], "no second review");
  const s = statusOf(h2);
  assert.equal(s.state, "success");
  assert.equal(s.description, `Codex PASS (PR7-r2) carried from ${h1.slice(0, 7)} (clean merge of main)`);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "verdicts", `${h2}.json`), "utf8"));
  assert.deepEqual([rec.sha, rec.verdict, rec.carriedFrom, rec.mergeParent], [h2, "PASS", h1, m]);
  const { passLabel, reasons } = codexPass([{ ...s, creator: { login: "kkarnati1980" } }], 7);
  assert.deepEqual([passLabel, reasons], ["PR7-r2", []]);
  let page = 0;
  const comments = M.comments.map((body) => ({ body, user: { login: "kkarnati1980" } }));
  const text = await passVerdictText({ get: async () => (page++ ? [] : comments) }, "kkarnati1980/devos", 7, h2, passLabel, "kkarnati1980");
  assert.ok(namesChange(text, "scripts/floor-guard/x.mjs"), "H1's FLOOR-GUARD lines are carried in the Summary");
});

test("a carry is never carried again: the next clean merge is reviewed", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  await tick(h2);
  assert.deepEqual(reviewed(), [h1]);
  advanceMain("third.txt");
  await assertReviewed(h1, mergeMain());
});

test("a conflict-resolved merge is reviewed", async () => {
  const h1 = await passed();
  advanceMain("shared.txt", lines("A-from-main", "h"));
  assert.throws(() => mergeMain());
  fs.writeFileSync(path.join(work, "shared.txt"), lines("resolved", "h"));
  git("add", "-A"); git("commit", "-qm", "resolved");
  await assertReviewed(h1, rev("HEAD"));
});

test("a merge with an extra edit is reviewed", async () => {
  const h1 = await passed();
  advanceMain();
  mergeMain();
  fs.writeFileSync(path.join(work, "own.txt"), "extra\n");
  git("add", "-A"); git("commit", "-q", "--amend", "--no-edit");
  await assertReviewed(h1, rev("HEAD"));
});

test("a merge of a commit that is not on main is reviewed", async () => {
  const h1 = await passed();
  // The side commit edits only a file the PR already changes, so the extra-files condition cannot reject it: only the
  // main-ancestry condition does.
  git("checkout", "-qb", "side", h1);
  commit("own.txt", "unreviewed code\n");
  git("checkout", "-q", "pr");
  git("merge", "-q", "--no-ff", "-m", "merge side", "side");
  await assertReviewed(h1, rev("HEAD"));
});

test("a first parent with no stored PASS is reviewed", async () => {
  const h1 = await passed();
  commit("own.txt", "unreviewed\n");
  advanceMain();
  await assertReviewed(h1, mergeMain());
});

test("a first parent whose review asked for changes is reviewed", async () => {
  const h1 = await passed();
  const f = path.join(dir, "verdicts", `${h1}.json`);
  fs.writeFileSync(f, JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "no", findings: [] }));
  advanceMain();
  await assertReviewed(h1, mergeMain());
});

test("a rebase is reviewed", async () => {
  const h1 = await passed();
  advanceMain();
  git("rebase", "-q", "main");
  await assertReviewed(h1, rev("HEAD"));
});

test("a PR whose base is not main is reviewed", async () => {
  const h1 = await passed();
  advanceMain();
  await assertReviewed(h1, mergeMain(), { base: "other" });
});

// Conditions 3 and 4 already force this in ordinary history; a rename on main is the case they let through: the PR's
// edit moves to a file the passed head never touched.
test("a head that changes a file against main that the passed head did not is reviewed", async () => {
  const h1 = await passed();
  git("checkout", "-q", "main"); git("mv", "shared.txt", "moved.txt"); git("commit", "-qm", "rename"); git("checkout", "-q", "pr");
  await assertReviewed(h1, mergeMain());
});

test("a head with the floor guard red is reviewed, so Codex can judge the hits", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  M.guardRed = true;
  await assertReviewed(h1, h2);
});

test("a spent carry budget means a normal review", async () => {
  const h1 = await passed();
  advanceMain();
  await assertReviewed(h1, mergeMain(), { extra: { CARRY_BUDGET: "0" } });
});

test("a PASS the watcher did not review itself (a manual run's stored verdict) is not carried", async () => {
  const h1 = setup();
  fs.writeFileSync(path.join(dir, "verdicts", `${h1}.json`), JSON.stringify({ sha: h1, verdict: "PASS", summary: "manual", findings: [] }));
  const first = await tick(h1);
  assert.deepEqual(reviewed(), [], first.out);
  assert.equal(statusOf(h1).state, "success", "the manual verdict is still published");
  advanceMain();
  const h2 = mergeMain();
  const r = await tick(h2);
  assert.deepEqual(reviewed(), [h2], r.out);
  assert.doesNotMatch(r.out, /PASS carried/);
});

test("a stored verdict changed after the watcher's review is not carried", async () => {
  const h1 = await passed();
  fs.writeFileSync(path.join(dir, "verdicts", `${h1}.json`), JSON.stringify({ sha: h1, verdict: "PASS", summary: "replaced", findings: [] }));
  advanceMain();
  await assertReviewed(h1, mergeMain());
});

test("a budget spent after the last git command means a normal review", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const bin = path.join(root, `slow${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const sort = execFileSync("bash", ["-c", "command -v sort"], { encoding: "utf8" }).trim();
  // The second sort of a carry orders H1's changed files; no git command follows it.
  fs.writeFileSync(path.join(bin, "sort"), `#!/usr/bin/env bash\nif [[ "$*" == *carry.diff ]]; then\n  echo x >> "${bin}/count"\n  [[ $(wc -l < "${bin}/count") -eq 2 ]] && sleep 6\nfi\nexec ${sort} "$@"\n`, { mode: 0o755 });
  const r = await assertReviewed(h1, h2, { extra: { PATH: `${bin}:${process.env.PATH}`, CARRY_BUDGET: "5" } });
  assert.match(r.out, /carry: budget spent/);
});

// A shim for `cp` ahead of the real one on PATH; `body` runs after the real copy (arguments in "$@", the destination last).
function cpShim(body) {
  const bin = path.join(root, `cp${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const cp = execFileSync("bash", ["-c", "command -v cp"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "cp"), `#!/usr/bin/env bash\n${cp} "$@" || exit $?\ndest="\${@: -1}"\n${body}\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}

test("a verdict rewritten after the watcher copied it carries the copy that was checked (Codex PR520-r2, high)", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const replaced = JSON.stringify({ sha: h1, verdict: "PASS", summary: "replaced by a manual review", findings: [] });
  // A manual review rewrites H1's verdict while the watcher's git commands run, after its checks, before the old code re-read it.
  const bin = path.join(root, `git${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const git0 = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/usr/bin/env bash\nif [[ " $* " == *" merge-tree "* ]]; then printf '%s' '${replaced}' > "${path.join(dir, "verdicts", `${h1}.json`)}"; fi\nexec ${git0} "$@"\n`, { mode: 0o755 });
  const PATH = `${bin}:${process.env.PATH}`;
  const r = await tick(h2, { extra: { PATH } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [h1], r.out);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "verdicts", `${h2}.json`), "utf8"));
  assert.equal(rec.summary, SUMMARY, "the carried summary is the one the watcher reviewed");
  assert.ok(!M.comments.some((c) => c.includes("replaced by a manual review")));
});

test("a budget spent while the carried verdict is written stores no verdict and leaves no record (Codex PR520-r2, medium)", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const PATH = cpShim(`if [[ "$dest" == *.json.tmp ]]; then sleep 6; fi`);
  const r = await assertReviewed(h1, h2, { extra: { PATH, CARRY_BUDGET: "5" } });
  assert.match(r.out, /carry: budget spent/);
  assert.ok(!fs.readdirSync(path.join(dir, "verdicts")).some((f) => f.startsWith(h2) && f.endsWith(".tmp")), "no temporary verdict is left");
  assert.equal(statusOf(h2).description.split(" ")[2], "(PR7-r2)", "the later review is labelled from a clean round count");
});

test("a manual verdict that lands just before the carried one is stored is published as it is, never reviewed over (Codex PR520-r3, medium)", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const manual = JSON.stringify({ sha: h2, verdict: "CHANGES_REQUESTED", summary: "manual", findings: [] });
  const PATH = cpShim(`if [[ "$dest" == *.json.tmp ]]; then printf '%s' '${manual}' > "\${dest%.tmp}"; fi`);
  const r = await tick(h2, { extra: { PATH } });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /PASS carried/);
  assert.deepEqual(reviewed(), [h1], "no review runs over the manual verdict");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "verdicts", `${h2}.json`), "utf8")).verdict, "CHANGES_REQUESTED", "the manual verdict stays");
  const next = await tick(h2);
  assert.equal(next.code, 0, next.out);
  assert.deepEqual(reviewed(), [h1], "still no review");
  const s = statusOf(h2);
  assert.equal(s.state, "failure");
  assert.match(s.description, /\(PR7-manual\)/, "published under its own label, with no stale round count");
});

test("the message and the status come from one copy of the verdict, even if a manual review rewrites it meanwhile (Codex PR520-r3, high)", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const file = path.join(dir, "verdicts", `${h2}.json`);
  const replaced = JSON.stringify({ sha: h2, verdict: "CHANGES_REQUESTED", summary: "rewritten by a manual review", findings: [{ severity: "high", file: "x", line: 1, evidence: "e", consequence: "c" }] });
  // Every jq or cp that reads H2's verdict rewrites it right after the first such read.
  const bin = path.join(root, `rw${n}`);
  fs.mkdirSync(bin, { recursive: true });
  for (const tool of ["jq", "cp"]) {
    const real = execFileSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(bin, tool), `#!/usr/bin/env bash\n${real} "$@"; rc=$?\nif [[ "$*" == *"verdicts/${h2}.json"* && "$*" != *.tmp* && ! -e "${bin}/done" ]]; then : > "${bin}/done"; printf '%s' '${replaced}' > "${file}.new" && mv "${file}.new" "${file}"; fi\nexit $rc\n`, { mode: 0o755 });
  }
  const r = await tick(h2, { extra: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [h1], r.out);
  const s = statusOf(h2);
  assert.equal(s.state, "success", "the status is the PASS the carry stored");
  const comment = M.comments.at(-1);
  assert.match(comment, /\*\*PASS\*\*/);
  assert.doesNotMatch(comment, /rewritten by a manual review/);
  assert.doesNotMatch(comment, /\| high \|/, "no finding of the rewritten verdict is published with the PASS");
});

test("a manual verdict stored while a head waits for its review is published, and no review runs over it (Codex PR520-r3 pre-review, medium)", async () => {
  const h1 = setup();
  const bin = path.join(root, `q${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const sort = execFileSync("bash", ["-c", "command -v sort"], { encoding: "utf8" }).trim();
  const manual = JSON.stringify({ sha: h1, verdict: "CHANGES_REQUESTED", summary: "manual", findings: [] });
  // The queue of heads is ordered by this `sort`; a manual review stores its verdict just after it.
  fs.writeFileSync(path.join(bin, "sort"), `#!/usr/bin/env bash\nif [[ "$*" == *-k1,1n* ]]; then printf '%s' '${manual}' > "${path.join(dir, "verdicts", `${h1}.json`)}"; fi\nexec ${sort} "$@"\n`, { mode: 0o755 });
  const r = await tick(h1, { extra: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [], "the runner never ran");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "verdicts", `${h1}.json`), "utf8")).verdict, "CHANGES_REQUESTED");
  await tick(h1);
  assert.deepEqual(reviewed(), []);
  assert.match(statusOf(h1).description, /\(PR7-manual\)/);
});

test("a manual verdict stored while the pending status is set is published, and no review runs over it (Codex PR529-r1-1, medium)", async () => {
  const h1 = setup();
  const manual = JSON.stringify({ sha: h1, verdict: "CHANGES_REQUESTED", summary: "manual", findings: [] });
  // The status call is a network round trip; a manual review stores its verdict while it runs.
  M.onPending = () => fs.writeFileSync(path.join(dir, "verdicts", `${h1}.json`), manual);
  const r = await tick(h1);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [], "the runner never ran");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "verdicts", `${h1}.json`), "utf8")).verdict, "CHANGES_REQUESTED");
  await tick(h1);
  assert.deepEqual(reviewed(), []);
  assert.match(statusOf(h1).description, /\(PR7-manual\)/);
});

test("a manual verdict that replaces the carried one before it is published is not published under the carry's label (Codex PR529-r1-2, medium)", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const file = path.join(dir, "verdicts", `${h2}.json`);
  const manual = JSON.stringify({ sha: h2, verdict: "PASS", summary: "manual pass", findings: [] });
  // verdict_msg's own copy is the first cp that reads the stored verdict itself (the carry copies from a .tmp file).
  const bin = path.join(root, `vm${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const cp = execFileSync("bash", ["-c", "command -v cp"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "cp"), `#!/usr/bin/env bash\nif [[ "$1" == "${file}" && ! -e "${bin}/done" ]]; then : > "${bin}/done"; printf '%s' '${manual}' > "${file}.new" && mv "${file}.new" "${file}"; fi\nexec ${cp} "$@"\n`, { mode: 0o755 });
  const r = await tick(h2, { extra: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [h1], r.out);
  const s = statusOf(h2);
  assert.equal(s.state, "success");
  assert.match(s.description, /\(PR7-manual\)/, "a verdict the carry did not store has no carry label");
  assert.doesNotMatch(s.description, /carried from/);
  assert.doesNotMatch(M.comments.at(-1), /No new Codex review ran/);
  assert.equal(fs.existsSync(path.join(dir, "watch", `${h2}.label`)), false, "the carry's label record is gone");
});

test("a half-written manual verdict seen by the carry's tick is still published as manual on the next tick (Codex PR529-r1-2 pre-review, medium)", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const file = path.join(dir, "verdicts", `${h2}.json`);
  const manual = JSON.stringify({ sha: h2, verdict: "PASS", summary: "manual pass", findings: [] });
  // The first read of the stored verdict sees a truncated file; the whole manual verdict is there before the next tick.
  const bin = path.join(root, `ht${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const cp = execFileSync("bash", ["-c", "command -v cp"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "cp"), `#!/usr/bin/env bash\nif [[ "$1" == "${file}" && ! -e "${bin}/done" ]]; then : > "${bin}/done"; printf '{"sha":' > "${file}.new" && mv "${file}.new" "${file}"; fi\nexec ${cp} "$@"\n`, { mode: 0o755 });
  const r = await tick(h2, { extra: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.out);
  fs.writeFileSync(file, manual);
  const next = await tick(h2);
  assert.equal(next.code, 0, next.out);
  assert.deepEqual(reviewed(), [h1], "no review runs over the manual verdict");
  const s = statusOf(h2);
  assert.match(s.description, /\(PR7-manual\)/);
  assert.doesNotMatch(s.description, /carried from/);
});

test("a failed read of the stored verdict after the first check makes no message and no status, and the next tick publishes it (Codex PR529-r2, medium)", async () => {
  const h1 = setup();
  const manual = JSON.stringify({ sha: h1, verdict: "PASS", summary: "manual pass", findings: [] });
  fs.writeFileSync(path.join(dir, "verdicts", `${h1}.json`), manual);
  // verdict_msg runs where errexit is off: a jq that fails on the summary read must not turn a stored PASS into a failure status.
  const bin = path.join(root, `jf${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const jq = execFileSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "jq"), `#!/usr/bin/env bash\nif [[ "$*" == *"-r .summary"* && ! -e "${bin}/done" ]]; then : > "${bin}/done"; exit 5; fi\nexec ${jq} "$@"\n`, { mode: 0o755 });
  const r = await tick(h1, { extra: { PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(r.code, 0, r.out);
  assert.equal(statusOf(h1)?.state === "failure", false, "no failure status for a stored PASS");
  assert.ok(!M.comments.some((c) => c.includes("CHANGES_REQUESTED")));
  assert.equal(fs.existsSync(path.join(dir, "watch", `${h1}.msg`)), false, "no message was written");
  const next = await tick(h1);
  assert.equal(next.code, 0, next.out);
  assert.deepEqual(reviewed(), []);
  const s = statusOf(h1);
  assert.equal(s.state, "success");
  assert.match(s.description, /\(PR7-manual\)/);
});

// Codex PR529-r3: verdict_msg fails once (its summary read) after the verdict is stored, so there is no .msg; then the PR moves on.
const failOnce = () => {
  const bin = path.join(root, `once${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const jq = execFileSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "jq"), `#!/usr/bin/env bash\nif [[ "$*" == *"-r .summary"* && ! -e "${bin}/done" ]]; then : > "${bin}/done"; exit 5; fi\nexec ${jq} "$@"\n`, { mode: 0o755 });
  return { extra: { PATH: `${bin}:${process.env.PATH}` } };
};
const about = (sha) => M.comments.filter((c) => c.includes(`- **Commit:** \`${sha}\``));
const finals = (sha) => M.statuses.filter((s) => s.sha === sha && s.context === "codex-review" && s.state !== "pending");
const closedTick = () => new Promise((resolve) => { M.prs = []; execFile("bash", [WATCH], { env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: path.join(dir, "runner.sh"), CARRY_REMOTE: remote } }, (e, o, s) => resolve({ code: e ? e.code : 0, out: o + s })); });
const stored = (sha, verdict = "CHANGES_REQUESTED") => fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), JSON.stringify({ sha, verdict, summary: "manual", findings: [] }));
async function messageFails(head) {
  const r = await tick(head, failOnce());
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /no message could be built/);
  assert.equal(fs.existsSync(path.join(dir, "watch", `${head}.msg`)), false, "no message was built");
  assert.equal(about(head).length + finals(head).length, 0);
}
// Three ticks after the PR advanced to a newer head, or closed: <sha> is published on the first one, and only once.
async function publishedOnceAfter(sha, how, label, state = "success") {
  const newer = how === "advances" ? commit("own.txt", "newer\n") : null;
  for (let i = 0; i < 3; i++) {
    const r = newer ? await tick(newer) : await closedTick();
    assert.equal(r.code, 0, r.out);
    assert.equal(about(sha).length, 1, `one comment after tick ${i + 1}: ${r.out}`);
  }
  assert.ok(about(sha)[0].startsWith(`### Codex review ${label} — `), about(sha)[0]);
  assert.deepEqual(finals(sha).map((s) => s.state), [state], "one final status");
  assert.ok(finals(sha)[0].description.includes(`(${label})`), finals(sha)[0].description);
}

for (const how of ["advances", "closes"]) {
  test(`AT11: a carried verdict whose message failed is published once with its label after the PR ${how} (Codex PR529-r3, medium)`, async () => {
    await passed();
    advanceMain();
    const h2 = mergeMain();
    await messageFails(h2);
    await publishedOnceAfter(h2, how, "PR7-r2");
    assert.ok(about(h2)[0].includes("- **Contract:** `docs/modules/S1.md`"), "the recorded contract is named");
    assert.match(finals(h2)[0].description, /carried from/);
    assert.ok(!reviewed().includes(h2), "never reviewed");
  });

  test(`AT11: a reviewed verdict whose message failed is published once with its label after the PR ${how} (Codex PR529-r3)`, async () => {
    const h1 = setup();
    await messageFails(h1);
    await publishedOnceAfter(h1, how, "PR7-r1");
    assert.equal(reviewed().filter((s) => s === h1).length, 1);
  });

  test(`AT11: a manual verdict whose message failed is published once as manual after the PR ${how} (Codex PR529-r3)`, async () => {
    const h1 = setup();
    stored(h1);
    await messageFails(h1);
    await publishedOnceAfter(h1, how, "PR7-manual", "failure");
  });
}

test("AT11: a verdict found just before the runner starts is published after the PR closes (Codex PR529-r3)", async () => {
  const h1 = setup();
  M.onPending = () => stored(h1);
  await tick(h1);
  assert.deepEqual(reviewed(), []);
  await publishedOnceAfter(h1, "closes", "PR7-manual", "failure");
});

test("AT11: a manual verdict that won against the carry is published after the PR closes (Codex PR529-r3)", async () => {
  await passed();
  advanceMain();
  const h2 = mergeMain();
  const PATH = cpShim(`if [[ "$dest" == *.json.tmp ]]; then printf '%s' '${JSON.stringify({ sha: h2, verdict: "CHANGES_REQUESTED", summary: "manual", findings: [] })}' > "\${dest%.tmp}"; fi`);
  await tick(h2, { extra: { PATH } });
  await publishedOnceAfter(h2, "closes", "PR7-manual", "failure");
});

test("AT11: a tick stopped right after the runner stored its verdict leaves one the drain publishes (Codex PR529-r3)", async () => {
  const h1 = setup();
  // The runner stores its verdict, then its parent (the tick) is killed before it can record anything more.
  fs.appendFileSync(path.join(dir, "runner.sh"), 'kill -9 "$PPID"\n');
  const r = await tick(h1);
  assert.notEqual(r.code, 0);
  assert.equal(about(h1).length, 0);
  // Nothing proves whose verdict it is, so it takes the manual label (and is never carried).
  await publishedOnceAfter(h1, "closes", "PR7-manual");
});

test("AT26: a tick stopped before any verdict was stored uses up no round number and publishes nothing (Codex PR529-r3)", async () => {
  const h1 = setup();
  const runner = path.join(dir, "runner.sh"), real = fs.readFileSync(runner, "utf8");
  fs.writeFileSync(runner, '#!/usr/bin/env bash\nkill -9 "$PPID"\n');
  await tick(h1);
  assert.ok(fs.existsSync(path.join(dir, "watch", `${h1}.pr`)), "the record is left behind");
  fs.writeFileSync(runner, real);
  const h2 = commit("own.txt", "newer\n");
  const r = await tick(h2);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(reviewed(), [h2]);
  assert.equal(about(h1).length + finals(h1).length, 0);
  assert.match(finals(h2)[0].description, /\(PR7-r1\)/);
});

test("AT11: a runner that fails while a verdict is stored publishes that verdict, not a could-not-run report (Codex PR529-r3)", async () => {
  const h1 = setup();
  fs.appendFileSync(path.join(dir, "runner.sh"), "exit 1\n");
  const r = await tick(h1, { extra: { REVIEW_RETRY_MAX: "1" } });
  assert.equal(r.code, 0, r.out);
  await publishedOnceAfter(h1, "closes", "PR7-manual");
});

// Codex PR530-r3 (medium): a file a failed runner leaves that is not a verdict does not pin the head as pending for ever.
// The failure is final at once, even with retries left, and the file is never touched (partial-verdict recovery is a follow-up).
for (const [what, text] of [["an empty", ""], ["a half-written", '{"verdict":"PA']]) {
  test(`AT11: a runner that fails and leaves ${what} verdict is reported as a failed run, and the file is untouched (Codex PR530-r3)`, async () => {
    const h1 = setup();
    const file = path.join(dir, "verdicts", `${h1}.json`);
    fs.writeFileSync(path.join(dir, "runner.sh"), `#!/usr/bin/env bash\necho "$2" >> "${dir}/runner.log"\nprintf '%s' '${text}' > "${file}"\nexit 1\n`, { mode: 0o755 });
    const extra = text ? {} : { REVIEW_RETRY_MAX: "1" };   // an empty file is no verdict, so it keeps the normal retries (AT21)
    for (let i = 0; i < 3; i++) {
      const r = await tick(h1, { extra });
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(finals(h1).map((x) => x.state), ["error"], `one final status after tick ${i + 1}: ${r.out}`);
      assert.equal(about(h1).length, 1, "reported once");
    }
    assert.match(about(h1)[0], /could not run/);
    assert.deepEqual(reviewed(), [h1], "not re-reviewed");
    assert.deepEqual(fs.readdirSync(path.join(dir, "verdicts")), [`${h1}.json`], "no other file is made");
    assert.equal(fs.readFileSync(file, "utf8"), text, "the file is untouched");
  });
}

// Codex PR543-r1 (medium): a runner fails but leaves a whole PASS, and jq then fails reading it. The result is the final
// could-not-run report, never a pending head that a later tick publishes as a PASS.
test("AT11: a runner that fails and leaves a whole PASS, whose read then fails in jq, gets the final error report and is never published as a PASS (Codex PR543-r1)", async () => {
  const h1 = setup();
  const file = path.join(dir, "verdicts", `${h1}.json`);
  const whole = JSON.stringify({ sha: h1, verdict: "PASS", summary: "whole", findings: [] });
  fs.writeFileSync(path.join(dir, "runner.sh"), `#!/usr/bin/env bash\necho "$2" >> "${dir}/runner.log"\nprintf '%s' '${whole}' > "${file}"\nexit 1\n`, { mode: 0o755 });
  const extra = failOnce().extra;   // default retries: the failure is still final at once, since a verdict file is left
  for (let i = 0; i < 3; i++) {
    const r = await tick(h1, { extra });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(finals(h1).map((x) => x.state), ["error"], `one final status after tick ${i + 1}: ${r.out}`);
    assert.equal(about(h1).length, 1, "reported once");
  }
  assert.match(about(h1)[0], /could not run/);
  assert.equal(M.statuses.some((x) => x.sha === h1 && x.state === "success"), false, "never a success status");
  assert.equal(M.comments.some((c) => c.includes("— **PASS**")), false, "never a PASS comment");
  assert.deepEqual(reviewed(), [h1], "not re-reviewed");
  assert.equal(fs.readFileSync(file, "utf8"), whole, "the file is untouched");
});

// Codex-style pre-review of PR543-r3 (medium): the verdict check on verdict_msg's own copy is a jq read too; its failure is final.
test("AT11: a runner that fails and leaves a whole PASS, whose verdict check in the message step then fails in jq, gets the final error report (PR543 pre-review)", async () => {
  const h1 = setup();
  const file = path.join(dir, "verdicts", `${h1}.json`);
  const whole = JSON.stringify({ sha: h1, verdict: "PASS", summary: "whole", findings: [] });
  fs.writeFileSync(path.join(dir, "runner.sh"), `#!/usr/bin/env bash\necho "$2" >> "${dir}/runner.log"\nprintf '%s' '${whole}' > "${file}"\nexit 1\n`, { mode: 0o755 });
  const bin = path.join(root, `jc${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const jq = execFileSync("bash", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "jq"), `#!/usr/bin/env bash\nif [[ "$*" == *"-e "* && "$*" == *"/vm."* && ! -e "${bin}/done" ]]; then : > "${bin}/done"; exit 5; fi\nexec ${jq} "$@"\n`, { mode: 0o755 });
  const extra = { PATH: `${bin}:${process.env.PATH}` };
  for (let i = 0; i < 3; i++) {
    const r = await tick(h1, { extra });
    assert.deepEqual(finals(h1).map((x) => x.state), ["error"], `one final status after tick ${i + 1}: ${r.out}`);
  }
  assert.ok(fs.existsSync(path.join(bin, "done")), "the jq check failed once");
  assert.equal(about(h1).length, 1);
  assert.match(about(h1)[0], /could not run/);
  assert.equal(M.comments.some((c) => c.includes("— **PASS**")), false, "never a PASS comment");
});

// Codex PR543-r2 (medium): only a failed jq read is final. A one-time failure to move the prepared message (every jq read fine)
// leaves the head pending, and the next tick publishes the stored PASS.
test("AT11: a runner that fails and leaves a whole PASS, whose message cannot be moved once, is published as the PASS, not as a could-not-run report (Codex PR543-r2)", async () => {
  const h1 = setup();
  const file = path.join(dir, "verdicts", `${h1}.json`);
  const whole = JSON.stringify({ sha: h1, verdict: "PASS", summary: "whole", findings: [] });
  fs.writeFileSync(path.join(dir, "runner.sh"), `#!/usr/bin/env bash\necho "$2" >> "${dir}/runner.log"\nprintf '%s' '${whole}' > "${file}"\nexit 1\n`, { mode: 0o755 });
  const bin = path.join(root, `mv${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const mv = execFileSync("bash", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "mv"), `#!/usr/bin/env bash\nif [[ "$*" == *".msg.tmp"* && ! -e "${bin}/done" ]]; then : > "${bin}/done"; exit 1; fi\nexec ${mv} "$@"\n`, { mode: 0o755 });
  const extra = { PATH: `${bin}:${process.env.PATH}` };
  const r = await tick(h1, { extra });
  assert.ok(fs.existsSync(path.join(bin, "done")), `the message move failed once: ${r.out}`);
  assert.deepEqual(finals(h1).map((x) => x.state), ["success"], r.out);
  assert.equal(about(h1).length, 1);
  assert.match(about(h1)[0], /\*\*PASS\*\*/);
  assert.doesNotMatch(about(h1)[0], /could not run/);
  assert.deepEqual(reviewed(), [h1], "not re-reviewed");
});

for (const [what, text] of [["missing", null], ["empty", ""], ["unparseable", '{"verdict":"PASS"']]) {
  test(`AT26: a first parent whose stored verdict is ${what} is not carried: the head is reviewed and the file is untouched`, async () => {
    const h1 = await passed();
    const file = path.join(dir, "verdicts", `${h1}.json`);
    if (text === null) fs.rmSync(file); else fs.writeFileSync(file, text);
    advanceMain();
    await assertReviewed(h1, mergeMain());
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, text);
  });
}

test("AT26: an empty verdict file for the head is no verdict: nothing is carried over it and the head is reviewed", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  fs.writeFileSync(path.join(dir, "verdicts", `${h2}.json`), "");
  await assertReviewed(h1, h2);
  assert.match(finals(h2)[0].description, /^Codex PASS \(PR7-r2\)$/);
});

test("AT11: a half-written verdict is left alone while a review holds the runner lock, then published whole (PR530 class)", async () => {
  const h1 = setup();
  const file = path.join(dir, "verdicts", `${h1}.json`);
  fs.writeFileSync(file, '{"sha":');
  const holder = spawn("flock", [path.join(dir, "review.lock"), "sh", "-c", "echo held; exec cat"], { stdio: ["pipe", "pipe", "ignore"] });
  try {
    await new Promise((r) => holder.stdout.once("data", r));
    const r = await tick(h1);
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.readFileSync(file, "utf8"), '{"sha":', "the file being written is not touched");
    assert.equal(finals(h1).length + about(h1).length, 0);
    stored(h1);
  } finally { const gone = new Promise((r) => holder.once("close", r)); holder.stdin.end(); await gone; }
  await publishedOnceAfter(h1, "closes", "PR7-manual", "failure");
});

test("the fetch uses the runner's read-only deploy key", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  const bin = path.join(root, "bin"), seen = path.join(dir, "ssh.log");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "git"), `#!/usr/bin/env bash\necho "$GIT_SSH_COMMAND" >> "${seen}"\nexec ${execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim()} "$@"\n`, { mode: 0o755 });
  await tick(h2, { extra: { PATH: `${bin}:${process.env.PATH}` } });
  assert.deepEqual(reviewed(), [h1]);
  assert.match(fs.readFileSync(seen, "utf8"), /^ssh -i \/root\/\.ssh\/devos_ro -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new$/m);
});

test("a fetch that fails means a normal review", async () => {
  const h1 = await passed();
  advanceMain();
  const h2 = mergeMain();
  git("push", "-qf", remote, "main", "pr", `${h2}:refs/pull/7/head`);
  const keep = `${remote}.away`;
  M.prs = [{ number: 7, draft: false, user: { login: "kkarnati1980" }, base: { ref: "main" }, head: { sha: h2, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S1.md" }];
  const r = await new Promise((resolve) => execFile("bash", [WATCH], { env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: path.join(dir, "runner.sh"), CARRY_REMOTE: keep } }, (e, o, s) => resolve(o + s)));
  assert.match(r, /carry: fetch failed; normal review/);
  assert.deepEqual(reviewed(), [h1, h2]);
});

// Codex PR530-r1 (medium): a pending verdict stays with the PR it was reviewed for (behaviour 13).
test("AT11: a pending verdict is not taken over by another PR with the same head, and is published under its own PR (Codex PR530-r1)", async () => {
  const h1 = setup();
  await messageFails(h1);
  assert.equal(fs.readFileSync(path.join(dir, "watch", `${h1}.pr`), "utf8").trim(), "7");
  git("push", "-qf", remote, "main", "pr", `${h1}:refs/pull/8/head`);
  M.prs = [{ number: 8, draft: false, user: { login: "kkarnati1980" }, base: { ref: "main" }, head: { sha: h1, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S1.md" }];
  const r = await new Promise((resolve) => execFile("bash", [WATCH], { env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: path.join(dir, "runner.sh"), CARRY_REMOTE: remote, HEARTBEAT_SECONDS: "3600" } }, (e, o, s) => resolve({ code: e ? e.code : 0, out: o + s })));
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(dir, "watch", `${h1}.pr`), "utf8").trim(), "7", "the record still names PR 7");
  assert.equal((M.comments8 ?? []).length, 0, "nothing was posted on PR 8");
  assert.equal(about(h1).length, 1, "the drain published it on PR 7 in the same tick: " + r.out);
  assert.ok(about(h1)[0].startsWith("### Codex review PR7-r1 — "), about(h1)[0]);
  assert.deepEqual(finals(h1).map((x) => x.state), ["success"]);
  for (let i = 0; i < 2; i++) await closedTick();
  assert.equal(about(h1).length, 1, "published once");
});

test("AT11: a message whose comment failed is published on its own PR, not on another PR with the same head (Codex PR530-r2-2)", async () => {
  const h1 = setup();
  M.failComment = true;
  await tick(h1);
  assert.ok(fs.existsSync(path.join(dir, "watch", `${h1}.msg`)), "the message is built, the comment failed");
  assert.equal(about(h1).length, 0);
  M.failComment = false;
  M.prs = [{ number: 8, draft: false, user: { login: "kkarnati1980" }, base: { ref: "main" }, head: { sha: h1, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S1.md" }];
  const r = await new Promise((resolve) => execFile("bash", [WATCH], { env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: path.join(dir, "runner.sh"), CARRY_REMOTE: remote, HEARTBEAT_SECONDS: "3600" } }, (e, o, s) => resolve({ code: e ? e.code : 0, out: o + s })));
  assert.equal(r.code, 0, r.out);
  assert.equal((M.comments8 ?? []).length, 0, "nothing was posted on PR 8");
  assert.equal(about(h1).length, 1, "published on PR 7: " + r.out);
  assert.equal(fs.readFileSync(path.join(dir, "watch", `${h1}.pr`), "utf8").trim(), "7");
});

test("AT11: a published PASS whose label names another PR is not carried (Codex PR530-r1)", async () => {
  const h1 = await passed();
  fs.writeFileSync(path.join(dir, "watch", `${h1}.label`), "PR8-r1\n");
  advanceMain();
  const h2 = mergeMain();
  await assertReviewed(h1, h2);
});

// Codex PR543-r3 (medium): a could-not-run report is final. A tick that stopped between its two records must never leave a
// stored whole PASS free to replace it (the state is stored first, the message second, and publish rebuilds whichever record is missing).
const seedReport = (sha, { msg, state, noVerdict }) => {
  const w = path.join(dir, "watch");
  fs.mkdirSync(w, { recursive: true });
  fs.writeFileSync(path.join(w, `${sha}.pr`), "7\n");
  fs.writeFileSync(path.join(w, `${sha}.label`), "PR7-r1\n");
  fs.writeFileSync(path.join(w, `${sha}.contract`), "docs/modules/S1.md\n");
  if (!noVerdict) fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), JSON.stringify({ sha, verdict: "PASS", summary: "ok", findings: [] }));
  if (state) fs.writeFileSync(path.join(w, `${sha}.state`), "error Codex review could not run (PR7-r1)\n");
  if (msg) fs.writeFileSync(path.join(w, `${sha}.msg`), `### Codex review PR7-r1 — could not run (exit 1)\n\n- **Commit:** \`${sha}\`\n\nNo verdict was stored.\n`);
};
for (const how of ["advances", "closes"]) {
  test(`AT11: an error state with no message is never turned into a PASS from a stored verdict (Codex PR543-r3), PR ${how}`, async () => {
    const h1 = setup();
    seedReport(h1, { state: true });
    const newer = how === "advances" ? commit("own.txt", "newer\n") : null;
    for (let i = 0; i < 2; i++) {
      const r = newer ? await tick(newer) : await closedTick();
      assert.equal(r.code, 0, r.out);
    }
    assert.equal(M.statuses.filter((s) => s.sha === h1 && s.state === "success").length, 0, "no PASS status");
    assert.equal(about(h1).filter((c) => /\*\*PASS\*\*/.test(c)).length, 0, "no PASS comment");
    assert.deepEqual(finals(h1).map((s) => s.state), ["error"], "the report is published once, as an error");
    assert.equal(about(h1).length, 1);
    assert.match(about(h1)[0], /could not run/);
  });
}
// The real path: the runner fails and leaves a whole PASS, jq fails once on it, and the report's message rename fails once.
// The state is stored first, so the next tick rebuilds the message and publishes the error, never the PASS.
test("AT11: a failed runner with a whole PASS whose report message could not be stored ends as one error report (Codex PR543-r3)", async () => {
  const h1 = setup();
  fs.appendFileSync(path.join(dir, "runner.sh"), "exit 1\n");
  const bin = path.join(root, `fail${n}`);
  fs.mkdirSync(bin, { recursive: true });
  const real = (c) => execFileSync("bash", ["-c", `command -v ${c}`], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "jq"), `#!/usr/bin/env bash\nif [[ "$*" == *'.verdict == "PASS"'* && ! -e "${bin}/jq-done" ]]; then : > "${bin}/jq-done"; exit 5; fi\nexec ${real("jq")} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "mv"), `#!/usr/bin/env bash\nif [[ "$*" == *'.msg.tmp'* && ! -e "${bin}/mv-done" ]]; then : > "${bin}/mv-done"; exit 1; fi\nexec ${real("mv")} "$@"\n`, { mode: 0o755 });
  const extra = { PATH: `${bin}:${process.env.PATH}`, REVIEW_RETRY_MAX: "1" };
  await tick(h1, { extra });
  for (let i = 0; i < 2; i++) { const r = await closedTick(); assert.equal(r.code, 0, r.out); }
  assert.ok(fs.existsSync(path.join(bin, "mv-done")), "the message rename was made to fail");
  assert.equal(M.statuses.filter((s) => s.sha === h1 && s.state === "success").length, 0, "no PASS status");
  assert.deepEqual(finals(h1).map((s) => s.state), ["error"]);
  assert.equal(about(h1).length, 1);
  assert.match(about(h1)[0], /could not run/);
});
test("AT11: a stored could-not-run message with no state is published as the error report (Codex PR543-r3)", async () => {
  const h1 = setup();
  seedReport(h1, { msg: true });
  const r = await closedTick();
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(finals(h1).map((s) => s.state), ["error"]);
  assert.equal(about(h1).length, 1);
  assert.match(about(h1)[0], /could not run/);
});

// Codex PR543-r3 / Opus pre-review M1: an error state whose message was lost, with no verdict stored, is a pending report on every
// path (loop, drain, retry-close), so the head is never re-reviewed and the report is never overwritten or dropped.
for (const how of ["stays the head", "advances", "closes"]) {
  test(`AT11: a lost report message with no verdict is rebuilt and published once, never re-reviewed, PR ${how}`, async () => {
    const h1 = setup();
    seedReport(h1, { state: true, noVerdict: true });
    const newer = how === "advances" ? commit("own.txt", "newer\n") : null;
    for (let i = 0; i < 2; i++) {
      const r = how === "stays the head" ? await tick(h1) : newer ? await tick(newer) : await closedTick();
      assert.equal(r.code, 0, r.out);
    }
    assert.equal(M.statuses.filter((s) => s.sha === h1 && s.state === "success").length, 0, "no PASS status");
    assert.deepEqual(finals(h1).map((s) => s.state), ["error"], "published once, as an error");
    assert.equal(about(h1).length, 1);
    assert.match(about(h1)[0], /could not run/);
    assert.ok(!fs.existsSync(path.join(dir, "verdicts", `${h1}.json`)), "the head was not re-reviewed");
  });
}

// Opus pre-review (DEVOS-296, low 1): the other pending_report sites. owned_elsewhere, next_round and retry-close.
const pr8 = (h) => { M.prs = [{ number: 8, draft: false, user: { login: "kkarnati1980" }, base: { ref: "main" }, head: { sha: h, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S1.md" }]; };
const raw = (extra = {}) => new Promise((resolve) => execFile("bash", [WATCH], { env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: path.join(dir, "runner.sh"), CARRY_REMOTE: remote, ...extra } }, (e, o, s) => resolve({ code: e ? e.code : 0, out: o + s })));
for (const noVerdict of [true, false]) test(`AT11: an error state without a message stays with its own PR (noVerdict=${noVerdict})`, async () => {
  const h1 = setup(); seedReport(h1, { state: true, noVerdict }); pr8(h1);
  const r = await raw(); assert.equal(r.code, 0, r.out);
  assert.equal((M.comments8 ?? []).length, 0, r.out); assert.equal(about(h1).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, "watch", `${h1}.pr`), "utf8").trim(), "7"); assert.deepEqual(reviewed(), []);
});
test("AT11: a round label is not reused after an error state without a message", async () => {
  const h1 = setup(); seedReport(h1, { state: true, noVerdict: true });
  const h2 = commit("own.txt", "newer\n"); const r = await tick(h2);
  assert.match(finals(h2)[0].description, /PR7-r2/, r.out);
});
test("AT11: a retry whose report message cannot be stored is not closed early", async () => {
  const h1 = setup(); seedReport(h1, { state: true, noVerdict: true });
  fs.writeFileSync(path.join(dir, "watch", `${h1}.retry_at`), "1\n");
  const bin = path.join(root, `xm${n}`); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "mv"), `#!/usr/bin/env bash\n[[ "$*" == *.msg.tmp* ]] && exit 1\nexec /usr/bin/mv "$@"\n`, { mode: 0o755 });
  M.prs = []; const r = await raw({ PATH: `${bin}:${process.env.PATH}` });
  assert.equal(finals(h1).length, 0, r.out); await closedTick(); assert.equal(finals(h1).length, 1); assert.equal(about(h1).length, 1);
});

// Codex PR546-r1 (medium): a failed read of an existing report record defers publication; it never lets a stored whole PASS
// replace the final could-not-run report. The first tick has a command that fails on the record; the second reads it normally.
for (const [name, seed, cmd, pat] of [
  ["the error state", { state: true }, "cat", "*.state"],
  ["the report message", { msg: true }, "head", "*.msg"],
]) {
  test(`AT11: an unreadable ${name} defers publication, then the report is published as the error (Codex PR546-r1)`, async () => {
    const h1 = setup();
    seedReport(h1, seed);
    const bin = path.join(root, `rd${n}`); fs.mkdirSync(bin, { recursive: true });
    const real = execFileSync("bash", ["-c", `command -v ${cmd}`], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(bin, cmd), `#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in ${pat}) exit 1;; esac; done\nexec ${real} "$@"\n`, { mode: 0o755 });
    M.prs = [];
    const r1 = await raw({ PATH: `${bin}:${process.env.PATH}` });
    assert.equal(M.statuses.filter((s) => s.sha === h1 && s.state === "success").length, 0, "no PASS on the failing tick: " + r1.out);
    assert.equal(about(h1).filter((c) => /\*\*PASS\*\*/.test(c)).length, 0, "no PASS comment");
    assert.equal(finals(h1).length, 0, "nothing final was published yet");
    const r2 = await closedTick();
    assert.equal(r2.code, 0, r2.out);
    assert.deepEqual(finals(h1).map((s) => s.state), ["error"]);
    assert.equal(about(h1).length, 1);
    assert.match(about(h1)[0], /could not run/);
  });
}

// Codex PR546-r1 (Opus pre-review, medium): one failed read of the state in pending_report must not make a final error head look
// unreviewed, and a runner that fails but leaves a whole PASS must never replace the stored error.
test("AT11: an unreadable error state with a lost message is never re-reviewed or replaced by a PASS (Codex PR546-r1)", async () => {
  const h1 = setup();
  seedReport(h1, { state: true, noVerdict: true });
  fs.writeFileSync(path.join(dir, "runner.sh"), `#!/usr/bin/env bash\necho "$2" >> "${dir}/runner.log"\nprintf '%s' '{"verdict":"PASS","summary":"w","findings":[]}' > "${dir}/verdicts/$2.json"\nexit 1\n`, { mode: 0o755 });
  const bin = path.join(root, `us${n}`); fs.mkdirSync(bin, { recursive: true });
  const real = execFileSync("bash", ["-c", "command -v cat"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "cat"), `#!/usr/bin/env bash\nfor a in "$@"; do case "$a" in *.state) exit 1;; esac; done\nexec ${real} "$@"\n`, { mode: 0o755 });
  M.prs = [{ number: 7, draft: false, user: { login: "kkarnati1980" }, base: { ref: "main" }, head: { sha: h1, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S1.md" }];
  await raw({ PATH: `${bin}:${process.env.PATH}` });
  assert.equal(M.statuses.filter((s) => s.sha === h1 && s.state === "success").length, 0, "no PASS status");
  assert.equal(about(h1).filter((c) => /\*\*PASS\*\*/.test(c)).length, 0, "no PASS comment");
  assert.deepEqual(reviewed(), [], "the head was not re-reviewed");
  const r2 = await raw();
  assert.equal(r2.code, 0, r2.out);
  assert.deepEqual(finals(h1).map((s) => s.state), ["error"]);
  assert.match(about(h1)[0], /could not run/);
});
