// DEVOS-105 review watcher heartbeat (docs/modules/review-watch.md v1.2.0) against a mock GitHub API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = path.resolve(import.meta.dirname, "../..");
const WATCH = path.join(ROOT, "scripts/review/review-watch.sh");
const TOKEN = "ghp_" + "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4";
const MAIN = "c".repeat(40);
const PR_SHA = "d".repeat(40);

let srv, port, dir;
let M;
const reset = () => (M = { reqs: [], statuses: [], failStatus: false, failMain: false, hangMain: false, prs: [], green: false, comments: [], runsDelayMs: 0, hangComment: false, failCommentsGet: false, manyComments: false, runs: null, reruns: [], failedOnlyReruns: [], failRerun: false, runState: null });

before(async () => {
  reset();
  srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      M.reqs.push(`${req.method} ${url.pathname}`);  // DEVOS-280: every request, before the auth check
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "bad credentials" });
      const p = url.pathname;
      if (p === "/repos/kkarnati1980/devos/pulls") return send(200, M.prs);
      if (p === "/repos/kkarnati1980/devos/commits/main" && M.hangMain) return; // never answers
      if (p === "/repos/kkarnati1980/devos/commits/main") return M.failMain ? send(502, {}) : send(200, { sha: MAIN });
      if (p === "/repos/kkarnati1980/devos/actions/runs") {
        if (M.runsDelayMs) { const d = M.runsDelayMs; return void setTimeout(() => send(200, { workflow_runs: [{ workflow_id: 1, created_at: "2026-11-11T00:00:00Z", status: "completed", conclusion: "success" }] }), d); }
        if (M.runs) return send(200, { workflow_runs: M.runs });
        return send(200, { workflow_runs: [M.green
          ? { workflow_id: 1, created_at: "2026-11-11T00:00:00Z", status: "completed", conclusion: "success" }
          : { workflow_id: 1, created_at: "2026-11-11T00:00:00Z", status: "in_progress", conclusion: null }] });
      }
      const rr = p.match(/^\/repos\/kkarnati1980\/devos\/actions\/runs\/(\d+)\/rerun$/);
      const rf = p.match(/^\/repos\/kkarnati1980\/devos\/actions\/runs\/(\d+)\/rerun-failed-jobs$/);
      // DEVOS-243: a failed-jobs-only re-run would reuse kk-answers' old output; record it so a test can refuse it.
      if (rf && req.method === "POST") { M.failedOnlyReruns.push(Number(rf[1])); return send(201, {}); }
      const rg = p.match(/^\/repos\/kkarnati1980\/devos\/actions\/runs\/(\d+)$/);
      if (rg && req.method === "GET") {
        const id = Number(rg[1]);
        const st = (M.runState && M.runState[id]) || (M.reruns.includes(id) ? ["in_progress", null] : ["completed", "failure"]);
        return send(200, { id, status: st[0], conclusion: st[1] });
      }
      if (rr && req.method === "POST") {
        if (M.failRerun) return send(403, { message: "Resource not accessible by personal access token" });
        M.reruns.push(Number(rr[1]));
        return send(201, {});
      }
      const cm = p.match(/^\/repos\/kkarnati1980\/devos\/issues\/(\d+)\/comments$/);
      if (cm && req.method === "POST") {
        M.comments.push({ pr: Number(cm[1]), user: { login: "kkarnati1980" }, ...JSON.parse(body) });
        if (M.hangComment) return; // GitHub stored it, but the answer never arrives
        return send(201, {});
      }
      if (cm && req.method === "GET") {
        if (M.failCommentsGet) return send(502, {});
        if (M.manyComments) return send(200, Array.from({ length: 100 }, () => ({ body: "x", user: { login: "someone" } }))); // every page full
        return send(200, M.comments.filter((c) => c.pr === Number(cm[1])).map((c) => ({ body: c.body, user: c.user })));
      }
      const st = p.match(/^\/repos\/kkarnati1980\/devos\/statuses\/([0-9a-f]{40})$/);
      if (st && req.method === "POST") {
        if (M.failStatus) return send(500, {});
        M.statuses.push({ sha: st[1], ...JSON.parse(body) });
        return send(201, {});
      }
      send(404, {});
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  port = srv.address().port;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-"));
  fs.writeFileSync(path.join(dir, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n`, { mode: 0o600 });
});
after(() => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function tick(args = [], env = {}) {
  return new Promise((resolve) => {
    execFile("bash", [WATCH, ...args], {
      env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: "/bin/false", ...env },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}
const beats = () => M.statuses.filter((s) => s.context === "codex-review-watch");
const LAST = () => path.join(dir, "watch", "heartbeat.last");
const FLYMARK = () => path.join(dir, "watch", "heartbeat.inflight");
const clear = () => { fs.rmSync(LAST(), { force: true }); fs.rmSync(FLYMARK(), { force: true }); };  // each case starts clean
// PR313-r3-1: age an unconfirmed attempt's mark past the default 600 s retry gap.
const ageMark = () => fs.writeFileSync(FLYMARK(), `${Math.floor(Date.now() / 1000) - 700}\n`);

test("HB1 a tick posts one heartbeat on main with counts; the next tick within the interval posts none", async () => {
  reset(); clear();
  M.prs = [{ number: 7, draft: false, user: { login: "kkarnati1980" }, head: { sha: PR_SHA, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M2.3.md" }];
  const r1 = await tick();
  assert.equal(r1.code, 0, r1.out);
  assert.equal(beats().length, 1);
  assert.equal(beats()[0].sha, MAIN);
  assert.equal(beats()[0].state, "success");
  assert.match(beats()[0].description, /^alive at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ, 1 open PRs, 1 waiting for green CI$/);
  assert.ok(!r1.out.includes(TOKEN));
  const r2 = await tick();
  assert.equal(r2.code, 0, r2.out);
  assert.equal(beats().length, 1, "no second heartbeat inside the interval");
  fs.writeFileSync(LAST(), String(Math.floor(Date.now() / 1000) - 3601));
  const r3 = await tick();
  assert.equal(r3.code, 0);
  assert.equal(beats().length, 2, "a new heartbeat once the default interval has passed");
  fs.writeFileSync(LAST(), "9999999999");
  await tick();
  assert.equal(beats().length, 3, "a future timestamp never silences the heartbeat");
});

test("HB2 a failed heartbeat never fails the tick and is retried on the next one", async () => {
  reset(); clear();
  M.failStatus = true;
  const r1 = await tick();
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /heartbeat: post failed; will retry/);
  assert.equal(fs.existsSync(LAST()), false);
  assert.ok(!r1.out.includes(TOKEN));
  M.failStatus = false; M.failMain = true;
  const r2 = await tick();
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /heartbeat: cannot read main/);
  assert.equal(fs.existsSync(LAST()), false);
  M.failMain = false; M.hangMain = true;
  const t0 = Date.now();
  const r3 = await tick([], { GH_TIMEOUT: "2" });
  assert.equal(r3.code, 0, r3.out);
  assert.ok(Date.now() - t0 < 15000, "a GitHub call that never answers is cut off");
  assert.match(r3.out, /heartbeat: cannot read main/);
  M.hangMain = false;
  await tick();
  assert.equal(beats().length, 1);
});

test("HB3 --dry-run posts nothing and writes no heartbeat state; the token never appears in output", async () => {
  reset(); clear();
  const r = await tick(["--dry-run"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /WOULD post heartbeat/);
  assert.equal(M.statuses.length, 0);
  assert.equal(fs.existsSync(path.join(dir, "watch", "heartbeat.last")), false);
  assert.ok(!r.out.includes(TOKEN));
});

test("HB4 (Codex PR309-r1-2, rule 12): a directory heartbeat state stops the post, so ticks never flood", async () => {
  reset(); clear();
  fs.mkdirSync(LAST());
  try {
    // PR313-r3-1: the first tick tries and cannot record; inside the retry gap later ticks do not try again.
    for (let i = 0; i < 3; i++) {
      const r = await tick();
      assert.equal(r.code, 0, r.out);
      if (i === 0) assert.match(r.out, /heartbeat: cannot record state; not posting/);
      else assert.doesNotMatch(r.out, /heartbeat: cannot record state/, `tick ${i + 1} waits for the retry gap`);
    }
    ageMark();  // once the gap has passed, it tries again (and still cannot record)
    const r0 = await tick();
    assert.match(r0.out, /heartbeat: cannot record state; not posting/);
    assert.equal(beats().length, 0, "no heartbeat is posted while its state cannot be recorded");
    assert.deepEqual(fs.readdirSync(path.join(dir, "watch")).filter((f) => f.startsWith(".heartbeat.")), [], "no temp file is left behind");
  } finally { fs.rmSync(LAST(), { recursive: true, force: true }); }
  ageMark();
  const r = await tick();
  assert.equal(r.code, 0, r.out);
  assert.equal(beats().length, 1, "once the slot is clear the heartbeat posts again");
  assert.ok(fs.statSync(LAST()).isFile());
  await tick();
  assert.equal(beats().length, 1, "and the interval holds");
});

test("HB5 (Codex PR309-r2-1, rule 12): a state that cannot be renamed into place (immutable file, any reason) posts nothing", async () => {
  reset(); clear();
  fs.mkdirSync(path.dirname(LAST()), { recursive: true, mode: 0o700 });
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-mv-"));
  try {
    // A regular, due timestamp whose rename always fails, as with an immutable file (chattr +i needs root).
    const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "mv"), `#!/bin/sh\ncase "$*" in *heartbeat.last*) exit 1 ;; esac\nexec ${realMv} "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(LAST(), String(Math.floor(Date.now() / 1000) - 7200));
    for (let i = 0; i < 3; i++) {
      if (i === 2) ageMark();  // PR313-r3-1: a new attempt only after the retry gap
      const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
      assert.equal(r.code, 0, r.out);
      if (i !== 1) assert.match(r.out, /heartbeat: cannot record state; not posting/);
      else assert.doesNotMatch(r.out, /heartbeat: cannot record state/, "inside the retry gap it does not try again");
    }
    assert.equal(beats().length, 0, "no heartbeat while the record cannot be put in place");
    assert.deepEqual(fs.readdirSync(path.join(dir, "watch")).filter((f) => f.startsWith(".heartbeat.")), [], "no temp file is left behind");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
});

test("HB6 (rule 12): a failed post rolls the record back to its earlier value, so the next tick retries", async () => {
  reset(); clear();
  fs.mkdirSync(path.dirname(LAST()), { recursive: true, mode: 0o700 });
  const old = String(Math.floor(Date.now() / 1000) - 7200);
  fs.writeFileSync(LAST(), old);
  M.failStatus = true;
  const r1 = await tick();
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /heartbeat: post failed; will retry/);
  assert.equal(fs.readFileSync(LAST(), "utf8").trim(), old, "the earlier timestamp is restored");
  M.failStatus = false;
  await tick();
  assert.equal(beats().length, 1, "the next tick retries and posts");
  assert.notEqual(fs.readFileSync(LAST(), "utf8").trim(), old);
});

test("HB7 (Codex PR309-r2-2): a timestamp too long for 64-bit arithmetic is invalid and never silences the heartbeat", async () => {
  const now = BigInt(Math.floor(Date.now() / 1000));
  for (const v of ["18446744073709551615", String((1n << 64n) + now - 10n), "999999999999"]) {
    reset(); clear();
    fs.mkdirSync(path.dirname(LAST()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(LAST(), v);
    const r = await tick();
    assert.equal(r.code, 0, r.out);
    assert.equal(beats().length, 1, `${v}: posted at once`);
  }
});

test("HB8 (Codex PR312-r2-2): a recent timestamp followed by a NUL or extra newlines is invalid and never silences the heartbeat", async () => {
  const recent = String(Math.floor(Date.now() / 1000) - 10);
  for (const [label, v] of [["NUL", recent + "\0"], ["NUL then newline", recent + "\0\n"], ["two newlines", recent + "\n\n"]]) {
    reset(); clear();
    fs.mkdirSync(path.dirname(LAST()), { recursive: true, mode: 0o700 });
    fs.writeFileSync(LAST(), v);
    const r = await tick();
    assert.equal(r.code, 0, r.out);
    assert.equal(beats().length, 1, `${label}: posted at once`);
  }
  reset(); clear();
  fs.mkdirSync(path.dirname(LAST()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(LAST(), recent + "\n");
  await tick();
  assert.equal(beats().length, 0, "a valid recent record (one newline) still holds the interval");
});

// DEVOS-113 (review-watch v1.1.3, AT14): a page bigger than the kernel's 128 KiB per-argument limit is listed in full.
const AT14_HARNESS = `set -euo pipefail
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
log(){ echo "$*" >&2; }
gh_api(){ case "$2" in
  *pulls*page=1) jq -nc '[range(100) | {number: ., body: ("x" * 3000)}]';;
  *pulls*page=2) jq -nc '[range(5) | {number: (. + 100), body: "short"}]';;
  *runs*page=1) jq -nc '{workflow_runs: [range(100) | {id: ., pad: ("y" * 2000)}]}';;
  *runs*page=2) jq -nc '{workflow_runs: [range(3) | {id: (. + 100)}]}';;
  esac; }
eval "$(sed -n '/^gh_all() {/,/^}/p' scripts/review/review-watch.sh)"
p="$(gh_all "/repos/x/pulls?state=open" '')"
r="$(gh_all "/repos/x/actions/runs?head_sha=abc" workflow_runs)"
printf '%s %s %s\\n' "$(jq length <<<"$p")" "$(jq length <<<"$r")" "\${#p}"
`;

test("AT14: gh_all lists a page larger than 128 KiB in full (two pages, top-level and keyed)", () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rw-"));
  const f = path.join(d, "h.sh");
  fs.writeFileSync(f, AT14_HARNESS);
  const [prs, runs, bytes] = execFileSync("bash", [f], { cwd: ROOT, encoding: "utf8" }).trim().split(" ").map(Number);
  fs.rmSync(d, { recursive: true, force: true });
  assert.equal(prs, 105);
  assert.equal(runs, 103);
  assert.ok(bytes > 131072, `first page must exceed 128 KiB, was ${bytes}`);
});

test("AT14: gh_all never passes page data as a jq argument", () => {
  const src = execFileSync("sed", ["-n", "/^gh_all() {/,/^}/p", "scripts/review/review-watch.sh"], { cwd: ROOT, encoding: "utf8" });
  assert.doesNotMatch(src, /--argjson|--arg /);
});

// DEVOS-115 (review-watch v1.2.0): the repo is public; only own-repo PRs by an allowed author are reviewed.
const trustHarness = (authors) => `set -euo pipefail
REPO="kkarnati1980/devos"
${authors === undefined ? "" : `REVIEW_AUTHORS="${authors}"`}
log(){ echo "$*" >&2; }
eval "$(sed -n '/^REVIEW_AUTHORS=/p; /^trusted_pr() {/,/^}/p' scripts/review/review-watch.sh)"
while IFS= read -r pr; do if printf '%s' "$pr" | trusted_pr; then echo yes; else echo no; fi; done
`;
const pr = (login, repo) => JSON.stringify({ number: 1, user: login === null ? null : { login }, head: { sha: "a".repeat(40), repo: repo === null ? null : { full_name: repo } } });
const trust = (authors, prs) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rw-"));
  const f = path.join(d, "t.sh");
  fs.writeFileSync(f, trustHarness(authors));
  return execFileSync("bash", [f], { cwd: ROOT, encoding: "utf8", input: prs.join("\n") + "\n" }).trim().split("\n");
};

test("HB9 (Codex PR313-r1-1, rule 12): a tick stopped between the record and the post does not silence the heartbeat for the interval", async () => {
  const FLY = FLYMARK;
  const now = () => Math.floor(Date.now() / 1000);
  for (const [label, age, flyMatches, want] of [["stopped 700 s ago", 700, true, 1], ["stopped 100 s ago", 100, true, 0],
    ["an inflight mark older than the record", 700, false, 0], ["a mark newer than the record (its record write failed)", 700, "newer", 1],
    // Codex PR313-r3-1: a fresh unconfirmed mark holds the retry gap even when the record itself is already due.
    ["a fresh mark newer than a due record", 100, "newer", 0], ["a fresh mark with no record", 100, "norecord", 0]]) {
    reset(); clear(); fs.rmSync(FLY(), { force: true });
    fs.mkdirSync(path.dirname(LAST()), { recursive: true, mode: 0o700 });
    const t = now() - age;
    fs.writeFileSync(LAST(), `${t}\n`); fs.writeFileSync(FLY(), `${flyMatches ? t : t - 5}\n`);
    if (flyMatches === "newer") fs.writeFileSync(LAST(), `${t - 4000}\n`);
    if (flyMatches === "norecord") fs.rmSync(LAST(), { force: true });
    const r = await tick();
    assert.equal(r.code, 0, r.out);
    assert.equal(beats().length, want, label);
    if (want) assert.ok(!fs.existsSync(FLY()), `${label}: a confirmed post clears the inflight mark`);
  }
  // Codex PR313-r4-2: an expired unconfirmed mark is due on its own, whatever HEARTBEAT_SECONDS is.
  reset(); clear();
  { const t = now() - 700; fs.writeFileSync(LAST(), `${t}\n`); fs.writeFileSync(FLY(), `${t}\n`); }
  { const r = await tick([], { HEARTBEAT_SECONDS: "99999999999" }); assert.equal(r.code, 0, r.out); }
  assert.equal(beats().length, 1, "a 700 s old mark posts even with the largest interval");
  // Codex PR313-r4-1: a failed post whose roll-back also fails keeps the mark, so the retry comes after the gap.
  reset(); clear(); M.failStatus = true;
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-mv-"));
  try {
    const realMv = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
    const n = path.join(shim, "n");
    // The first rename onto heartbeat.last (the record) works; the next one (the roll-back) fails.
    fs.writeFileSync(path.join(shim, "mv"), `#!/bin/sh\ncase "$*" in *heartbeat.last*) if [ -e "${n}" ]; then exit 1; fi; : > "${n}" ;; esac\nexec ${realMv} "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(LAST(), `${now() - 7200}\n`);
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.match(r.out, /heartbeat: cannot roll back state; the next post waits for the retry gap/);
    assert.ok(fs.existsSync(FLY()), "the mark stays when the roll-back fails");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  M.failStatus = false;
  await tick();
  assert.equal(beats().length, 0, "inside the retry gap the fresh record is not trusted, and nothing is posted yet");
  assert.equal(fs.readFileSync(FLY(), "utf8"), fs.readFileSync(LAST(), "utf8"), "the mark and the record hold the same attempt");
  { const t = `${now() - 700}\n`; fs.writeFileSync(LAST(), t); fs.writeFileSync(FLY(), t); }  // both age together
  await tick();
  assert.equal(beats().length, 1, "once the gap has passed it retries and posts");
  assert.ok(!fs.existsSync(FLY()));
  // Codex PR313-r3-1: a record that can never be written causes one attempt per retry gap, not one per tick.
  reset(); clear(); fs.rmSync(FLY(), { force: true }); fs.rmSync(LAST(), { force: true, recursive: true });
  fs.mkdirSync(path.join(LAST(), "x"), { recursive: true });
  let r = await tick();
  assert.match(r.out, /heartbeat: cannot record state; not posting/, "the first tick tries and cannot record");
  assert.ok(fs.existsSync(FLY()), "the failed record write keeps the mark");
  r = await tick();
  assert.doesNotMatch(r.out, /heartbeat: cannot record state/, "the next tick inside the retry gap does not try again");
  assert.equal(beats().length, 0);
  fs.rmSync(LAST(), { force: true, recursive: true }); fs.rmSync(FLY(), { force: true });
  // A normal post leaves no inflight mark, and the interval then holds.
  reset(); clear(); fs.rmSync(FLY(), { force: true });
  await tick();
  assert.equal(beats().length, 1);
  assert.ok(!fs.existsSync(FLY()), "no inflight mark after a successful post");
  await tick();
  assert.equal(beats().length, 1, "the interval holds");
  // A failed post clears the mark as well, so the next tick retries at once (AT16).
  reset(); clear(); M.failStatus = true;
  await tick();
  assert.ok(!fs.existsSync(FLY()), "a failed post leaves no inflight mark");
  M.failStatus = false;
  await tick();
  assert.equal(beats().length, 1, "the next tick retries");
});

test("AT18: only PRs whose head is in kkarnati1980/devos and whose author is allowed are trusted", () => {
  const got = trust(undefined, [
    pr("kkarnati1980", "kkarnati1980/devos"),       // own PR: reviewed
    pr("kkarnati1980", "kkarnati1980/devos-fork"),  // own fork: not
    pr("mallory", "mallory/devos"),                 // stranger's fork
    pr("mallory", "kkarnati1980/devos"),            // stranger with push access: not on the list
    pr("kkarnati1980", null),                       // deleted head repo
    pr(null, "kkarnati1980/devos"),                 // no author
    pr("kkarnati19800", "kkarnati1980/devos"),      // prefix/suffix of an allowed login
    pr("kkarnati", "kkarnati1980/devos"),
  ]);
  assert.deepEqual(got, ["yes", "no", "no", "no", "no", "no", "no", "no"]);
});

test("AT18: REVIEW_AUTHORS extends the allow-list; a login with spaces or symbols never matches", () => {
  const got = trust("kkarnati1980 helper-bot", [pr("helper-bot", "kkarnati1980/devos"), pr("kkarnati1980 helper-bot", "kkarnati1980/devos"), pr("helper", "kkarnati1980/devos")]);
  assert.deepEqual(got, ["yes", "no", "no"]);
});

test("AT18: the main loop checks trust before draft, publication, stored-verdict and review steps", () => {
  const src = execFileSync("sed", ["-n", '/^for i in /,/^done/p', "scripts/review/review-watch.sh"], { cwd: ROOT, encoding: "utf8" });
  const at = (s) => { const i = src.indexOf(s); assert.ok(i > 0, s); return i; };
  const t = at("trusted_pr");
  // v1.4.0 (DEVOS-116): the loop queues review candidates (`cands+=`); the runner runs only on a queued candidate.
  for (const later of ['"$draft" == "true"', "published \"$sha\"", '"$STATE/$sha.msg"', '"$VDIR/$sha.json"', "cands+="]) assert.ok(t < at(later), later);
  assert.ok(!src.includes("$RUNNER"), "the runner is never called inside the PR loop");
  const all = fs.readFileSync(WATCH, "utf8");
  assert.equal((all.match(/"\$RUNNER"/g) || []).length, 1, "one runner call site");
  assert.match(all, /review_one "\$pr" "\$sha" "\$contract" <\/dev\/null\n[\s\S]*done < <\(printf '%s\\n' "\$\{cands\[@\]\}"/);
  assert.match(src, /external PR, not reviewed/);
});

// DEVOS-116 (review-watch v1.4.0, AT19): the longest-waiting green head is reviewed first, not the newest PR.
test("AT19: with three green waiting heads, the one green longest is reviewed first, then the next", async () => {
  reset();
  M.green = true;
  const sha = (c) => c.repeat(40);
  const pr = (n, c) => ({ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha(c), repo: { full_name: "kkarnati1980/devos" } }, body: `Review-Contract: docs/modules/M${n}.md` });
  M.prs = [pr(9, "a"), pr(8, "b"), pr(7, "e")]; // GitHub's order: newest PR first
  const ws = path.join(dir, "watch");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(ws, `${sha("b")}.green`), String(now - 3000)); // #8 waited longest
  fs.writeFileSync(path.join(ws, `${sha("e")}.green`), String(now - 2000));
  // #9 has no stored time: first seen green now.
  const log = path.join(dir, "runner.log");
  const runner = path.join(dir, "runner.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$2" >> "${log}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const order = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []);
  const r1 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r1.code, 0, r1.out);
  assert.deepEqual(order(), [sha("b")], "one review per tick, the oldest green head first");
  assert.match(r1.out, /PR #7 eeeeeee: queued for the next tick/);
  assert.match(r1.out, /PR #9 aaaaaaa: queued for the next tick/);
  assert.ok(fs.existsSync(path.join(ws, `${sha("a")}.green`)), "first-green time stored for the new head");
  await tick([], { REVIEW_RUNNER: runner });
  await tick([], { REVIEW_RUNNER: runner });
  assert.deepEqual(order(), [sha("b"), sha("e"), sha("a")]);
  assert.ok(M.statuses.some((x) => x.sha === sha("b") && x.context === "codex-review" && x.state === "success"));
  // --dry-run names the same choice and stores nothing.
  reset(); M.green = true; M.prs = [pr(12, "1"), pr(11, "2")];
  const r = await tick(["--dry-run"], { REVIEW_RUNNER: runner });
  assert.match(r.out, /PR #11 2222222: WOULD review/, "a tie on the first-green time goes to the lower PR number");
  assert.match(r.out, /PR #12 1111111: queued/);
  assert.equal(fs.existsSync(path.join(ws, `${sha("1")}.green`)), false);
  // Pre-review 1: heads first seen green in one slow tick (each CI read takes > 1 s) all get the tick's time, so
  // the lower PR number still wins; a future first-green time (clock stepped back) is reset to now.
  reset(); M.green = true; M.runsDelayMs = 1100; M.prs = [pr(22, "3"), pr(21, "4")];
  fs.writeFileSync(path.join(ws, `${sha("3")}.green`), String(now + 86400));
  const r5 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r5.code, 0, r5.out);
  assert.equal(order().at(-1), sha("4"), "PR #21 (lower number) first despite being listed and timed second");
  assert.equal(fs.readFileSync(path.join(ws, `${sha("3")}.green`), "utf8").trim(), fs.readFileSync(path.join(ws, `${sha("4")}.green`), "utf8").trim());
});

// DEVOS-106 (review-watch v1.4.1, AT20): a comment POST that GitHub completes after our timeout is not posted again.
test("AT20: a timed-out verdict comment that GitHub stored is found on the next tick and not posted twice", async () => {
  reset();
  M.green = true; M.hangComment = true;
  const sha = "f".repeat(40);
  M.prs = [{ number: 31, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M31.md" }];
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const runner = path.join(dir, "runner20.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const r1 = await tick([], { REVIEW_RUNNER: runner, GH_TIMEOUT: "2" });
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /comment failed; will retry/);
  assert.equal(M.comments.length, 1);
  M.hangComment = false;
  // The comment read fails: no POST this tick (that would risk the duplicate), and nothing marked posted.
  M.failCommentsGet = true;
  const rf = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(rf.code, 0, rf.out);
  assert.match(rf.out, /cannot check the PR's comments/);
  assert.equal(M.comments.length, 1);
  assert.equal(fs.existsSync(path.join(dir, "watch", `${sha}.commented`)), false);
  M.failCommentsGet = false;
  const r2 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /verdict comment already on the PR/);
  assert.equal(M.comments.length, 1, "no duplicate verdict comment");
  assert.ok(M.statuses.some((x) => x.sha === sha && x.context === "codex-review" && x.state === "success"));
  assert.ok(fs.existsSync(path.join(dir, "watch", `${sha}.published`)));
  // A comment that never reached GitHub is still retried.
  reset(); M.green = true;
  const sha2 = "9".repeat(40);
  M.prs = [{ number: 32, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha2, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M32.md" }];
  fs.writeFileSync(path.join(dir, "watch", `${sha2}.msg`), "### Codex review PR32-r1 — **PASS**\n\n- **Commit:** `" + sha2 + "`\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha2}.state`), "success Codex PASS (PR32-r1)\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha2}.comment-tried`), "");
  // A forged copy by another user, and our own comment for a different SHA, do not count.
  M.comments.push({ pr: 32, user: { login: "mallory" }, body: "### Codex review PR32-r1 — **PASS**\n\n- **Commit:** `" + sha2 + "`\n" });
  M.comments.push({ pr: 32, user: { login: "kkarnati1980" }, body: "### Codex review PR32-r1 — **PASS**\n\n- **Commit:** `" + "8".repeat(40) + "`\n" });
  const r3 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r3.code, 0, r3.out);
  assert.equal(M.comments.length, 3, "posted once: the forged and other-SHA comments did not count");
  assert.equal(M.comments.at(-1).user.login, "kkarnati1980");
});

test("AT20 (Codex PR52-r2): a runner-failure report carries the commit line and is not posted twice after a timed-out POST", async () => {
  reset();
  M.green = true; M.hangComment = true;
  const sha = "7".repeat(40);
  M.prs = [{ number: 33, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M33.md" }];
  const failing = path.join(dir, "runner-fail.sh");
  fs.writeFileSync(failing, "#!/usr/bin/env bash\necho 'ERROR: Quota exceeded.'\nexit 1\n", { mode: 0o755 });
  // DEVOS-172: one attempt, so this run is the final one and posts the report (the retry cycle is AT21).
  const r1 = await tick([], { REVIEW_RUNNER: failing, GH_TIMEOUT: "2", REVIEW_RETRY_MAX: "1" });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(M.comments.length, 1);
  assert.match(M.comments[0].body, /could not run \(exit 1\)/);
  assert.ok(M.comments[0].body.includes("- **Commit:** `" + sha + "`"));
  M.hangComment = false;
  const r2 = await tick([], { REVIEW_RUNNER: failing, REVIEW_RETRY_MAX: "1" });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /verdict comment already on the PR/);
  assert.equal(M.comments.length, 1, "the failure report is not duplicated");
  assert.ok(M.statuses.some((x) => x.sha === sha && x.context === "codex-review" && x.state === "error"));
});

test("AT20 (Codex PR52-r5): a comment list that hits the 30-page cap is indeterminate, so the POST waits", async () => {
  reset();
  M.green = true; M.manyComments = true;
  const sha = "6".repeat(40);
  M.prs = [{ number: 34, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M34.md" }];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), "### Codex review PR34-r1 — **PASS**\n\n- **Commit:** `" + sha + "`\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR34-r1)\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.comment-tried`), "");
  const r = await tick();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot check the PR's comments/);
  assert.equal(M.comments.length, 0, "no POST on a truncated list");
  assert.equal(fs.existsSync(path.join(dir, "watch", `${sha}.commented`)), false);
});

// DEVOS-172 (review-watch v1.5.0, AT21): a review that could not run is retried with a bounded back-off.
test("AT21: a head whose review could not run is retried after a growing back-off; only the last attempt posts the report", async () => {
  reset();
  M.green = true;
  const sha = "5".repeat(40);
  M.prs = [{ number: 41, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M41.md" }];
  const calls = path.join(dir, "calls41.log");
  const failing = path.join(dir, "runner-fail41.sh");
  fs.writeFileSync(failing, `#!/usr/bin/env bash\necho "$4" >> "${calls}"\necho 'ERROR: Quota exceeded.'\nexit 1\n`, { mode: 0o755 });
  const runs = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : []);
  const ws = path.join(dir, "watch");
  const RA = path.join(ws, `${sha}.retry_at`);
  const st = () => M.statuses.filter((x) => x.sha === sha && x.context === "codex-review");
  const now = () => Math.floor(Date.now() / 1000);

  const t1 = now();
  const r1 = await tick([], { REVIEW_RUNNER: failing });
  assert.equal(r1.code, 0, r1.out);
  assert.deepEqual(runs(), ["PR41-r1"]);
  assert.equal(M.comments.length, 0, "no report after a non-final attempt");
  assert.equal(st().at(-1).state, "pending");
  assert.match(st().at(-1).description, /could not run \(attempt 1 of 3\); retry in 10 min/);
  assert.equal(fs.readFileSync(path.join(ws, `${sha}.fails`), "utf8").trim(), "1");
  const ra1 = Number(fs.readFileSync(RA, "utf8"));
  assert.ok(ra1 >= t1 + 600 && ra1 <= now() + 600, "first back-off is 600 s");
  assert.equal(fs.existsSync(path.join(ws, `${sha}.pr`)), false, "the round number is not used up");
  assert.equal(fs.existsSync(path.join(ws, `${sha}.msg`)), false);

  const r2 = await tick([], { REVIEW_RUNNER: failing });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /PR #41 5555555: review could not run earlier; retry after/);
  assert.equal(runs().length, 1, "no retry before the back-off has passed");

  fs.writeFileSync(RA, String(now() - 1));
  const t3 = now();
  await tick([], { REVIEW_RUNNER: failing });
  assert.deepEqual(runs(), ["PR41-r1", "PR41-r1"], "the retry keeps the label");
  const ra2 = Number(fs.readFileSync(RA, "utf8"));
  assert.ok(ra2 >= t3 + 1200 && ra2 <= now() + 1200, "the back-off doubles");
  assert.match(st().at(-1).description, /attempt 2 of 3/);

  fs.writeFileSync(RA, String(now() - 1));
  await tick([], { REVIEW_RUNNER: failing });
  assert.equal(runs().length, 3);
  assert.equal(M.comments.length, 1, "the last attempt posts the report");
  assert.match(M.comments[0].body, /PR41-r1 — could not run \(exit 1\)/);
  assert.match(M.comments[0].body, /- \*\*Attempts:\*\* 3 of 3/);
  assert.equal(st().at(-1).state, "error");
  await tick([], { REVIEW_RUNNER: failing });
  assert.equal(runs().length, 3, "never retried after the last attempt");
  assert.equal(M.comments.length, 1);
});

test("AT21: a retry that succeeds publishes the verdict with the first attempt's label; a retry time beyond the cap never blocks", async () => {
  reset();
  M.green = true;
  const sha = "0".repeat(40);
  M.prs = [{ number: 42, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M42.md" }];
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const flag = path.join(dir, "fail-once42");
  fs.writeFileSync(flag, "");
  const runner = path.join(dir, "runner42.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nif [[ -e "${flag}" ]]; then rm -f "${flag}"; echo 'ERROR: Quota exceeded.'; exit 1; fi\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const ws = path.join(dir, "watch");
  const t0 = Math.floor(Date.now() / 1000);
  await tick([], { REVIEW_RUNNER: runner, REVIEW_RETRY_BASE: "60" });
  const ra = Number(fs.readFileSync(path.join(ws, `${sha}.retry_at`), "utf8"));
  assert.ok(ra >= t0 + 60 && ra <= Math.floor(Date.now() / 1000) + 60, "REVIEW_RETRY_BASE sets the first back-off");
  // A value far beyond the cap (clock stepped back, or a bad file) is treated as due.
  fs.writeFileSync(path.join(ws, `${sha}.retry_at`), String(Math.floor(Date.now() / 1000) + 99999));
  const r = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r.code, 0, r.out);
  assert.equal(M.comments.length, 1);
  assert.match(M.comments[0].body, /^### Codex review PR42-r1 — \*\*PASS\*\*/);
  assert.ok(M.statuses.some((x) => x.sha === sha && x.context === "codex-review" && x.state === "success"));
  assert.ok(fs.existsSync(path.join(ws, `${sha}.published`)));
});

test("AT21 (pre-review 1): a slow failure (Codex may have run) is final at once; rc 0 without a verdict is a failure", async () => {
  reset();
  M.green = true;
  const sha = "2".repeat(40);
  M.prs = [{ number: 43, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M43.md" }];
  const slow = path.join(dir, "runner-slow43.sh");
  fs.writeFileSync(slow, "#!/usr/bin/env bash\nsleep 2\necho 'codex exec failed (timeout)'\nexit 1\n", { mode: 0o755 });
  const r = await tick([], { REVIEW_RUNNER: slow, REVIEW_RETRY_FAST: "1" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Codex may have run\): final, not retried/);
  assert.equal(M.comments.length, 1, "reported at once, no retry of a paid run");
  assert.match(M.comments[0].body, /- \*\*Attempts:\*\* 1 of 3/);
  assert.ok(M.statuses.some((x) => x.sha === sha && x.context === "codex-review" && x.state === "error"));
  assert.equal(fs.existsSync(path.join(dir, "watch", `${sha}.retry_at`)), false);
  // rc 0 with no verdict file is a failure (a fast one, so it is retried, not published as a verdict).
  reset(); M.green = true;
  const sha2 = "1".repeat(40);
  M.prs = [{ number: 44, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha2, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M44.md" }];
  const r2 = await tick([], { REVIEW_RUNNER: "/bin/true" });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(M.comments.length, 0);
  assert.ok(M.statuses.some((x) => x.sha === sha2 && x.state === "pending" && /attempt 1 of 3/.test(x.description)));
  assert.ok(!M.statuses.some((x) => x.sha === sha2 && x.state === "success"), "never a PASS without a verdict (D1)");
});

test("AT21 (pre-review L2): a pending retry whose SHA is no longer a PR head is closed once; --dry-run writes nothing", async () => {
  reset();
  M.green = true;
  const old = "e".repeat(39) + "1";
  const ws = path.join(dir, "watch");
  M.prs = [{ number: 45, draft: false, user: { login: "kkarnati1980" }, head: { sha: old, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M45.md" }];
  await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.ok(fs.existsSync(path.join(ws, `${old}.retry_at`)));
  // --dry-run while the retry waits: no state written, no status posted.
  const before = M.statuses.length;
  const files = fs.readdirSync(ws).filter((f) => f.startsWith(old)).sort();
  const rd = await tick(["--dry-run"], { REVIEW_RUNNER: "/bin/false" });
  assert.match(rd.out, /retry after/);
  M.prs = [];
  const rd2 = await tick(["--dry-run"], { REVIEW_RUNNER: "/bin/false" });
  assert.match(rd2.out, /WOULD close the pending retry/);
  assert.deepEqual(fs.readdirSync(ws).filter((f) => f.startsWith(old)).sort(), files);
  assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, M.statuses.slice(0, before).filter((x) => x.context === "codex-review").length);
  // The PR moved on: the old SHA's pending status is closed with an error, exactly once.
  const r = await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.equal(r.code, 0, r.out);
  const closes = () => M.statuses.filter((x) => x.sha === old && x.state === "error" && /no longer a PR head/.test(x.description));
  assert.equal(closes().length, 1);
  await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.equal(closes().length, 1, "closed once");
  assert.equal(M.comments.length, 0);
  // Codex PR94-r2: the PR reopens on the same SHA, the due retry fails again (a new pending status), and the PR
  // closes again: that new pending retry is closed too, once.
  M.prs = [{ number: 45, draft: false, user: { login: "kkarnati1980" }, head: { sha: old, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M45.md" }];
  fs.writeFileSync(path.join(ws, `${old}.retry_at`), "0\n");
  const pend = () => M.statuses.filter((x) => x.sha === old && x.state === "pending" && /attempt 2 of/.test(x.description));
  await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.equal(pend().length, 1, "attempt 2 failed and posted a pending retry");
  assert.ok(!fs.existsSync(path.join(ws, `${old}.retry-closed`)), "the old close marker is cleared by the new pending retry");
  M.prs = [];
  await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.equal(closes().length, 2, "the second pending retry is closed as well");
  await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.equal(closes().length, 2, "and only once");
});

// DEVOS-195 (review-watch v1.6.0, AT22): a head held only by the floor guard (and ci-gate) is reviewed, so Codex can
// write FLOOR-GUARD KEEP lines; after such a PASS the failed ci-gate run is re-run once. Any other red still waits.
test("AT22: only floor-guard/ci-gate red is reviewed; any other red or unfinished run waits; workflows matched by path", async () => {
  const run = (id, wf, path, conclusion, status = "completed", name = path) => ({ id, workflow_id: wf, path, name, created_at: "2026-11-14T00:00:00Z", status, conclusion });
  const FG = ".github/workflows/floor-guard.yml", CG = ".github/workflows/ci-gate.yml", CI = ".github/workflows/ci.yml";
  const cases = [
    { runs: [run(1, 1, CI, "success"), run(2, 2, FG, "failure"), run(3, 3, CG, "failure")], review: true, why: "floor-guard + ci-gate red" },
    { runs: [run(1, 1, CI, "success"), run(2, 2, FG, "failure"), run(3, 3, CG, "success")], review: true, why: "floor-guard red alone" },
    { runs: [run(1, 1, CI, "failure"), run(2, 2, FG, "failure"), run(3, 3, CG, "failure")], review: false, why: "another workflow red" },
    { runs: [run(1, 1, CI, "success"), run(2, 2, FG, "success"), run(3, 3, CG, "failure")], review: false, why: "ci-gate red without floor-guard" },
    { runs: [run(1, 1, CI, null, "in_progress"), run(2, 2, FG, "failure"), run(3, 3, CG, "failure")], review: false, why: "a run not finished" },
    { runs: [run(1, 1, CI, "success"), run(2, 2, FG, "cancelled"), run(3, 3, CG, "failure")], review: false, why: "floor-guard cancelled, not failure" },
    { runs: [run(1, 1, CI, "success"), run(2, 2, ".github/workflows/other.yml", "failure", "completed", "floor-guard"), run(3, 3, CG, "failure", "completed", "ci-gate")], review: false, why: "named floor-guard but another file" },
  ];
  let n = 60;
  for (const c of cases) {
    reset();
    const sha = (n++).toString(16).padStart(40, "a");
    M.runs = c.runs;
    M.prs = [{ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
    const r = await tick(["--dry-run"]);
    assert.equal(r.code, 0, r.out);
    if (c.review) assert.match(r.out, /WOULD review/, c.why);
    else { assert.doesNotMatch(r.out, /WOULD review/, c.why); assert.match(r.out, /CI not green yet/, c.why); }
  }
});

test("AT22: a PASS with FLOOR-GUARD KEEP re-runs the failed ci-gate run once; a failed re-run is retried; no Keep, no re-run", async () => {
  const FG = ".github/workflows/floor-guard.yml", CG = ".github/workflows/ci-gate.yml";
  const runs = [{ id: 501, workflow_id: 2, path: FG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" },
    { id: 777, workflow_id: 3, path: CG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" }];
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const mk = (name, summary) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary, findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
    return f;
  };
  // With Keeps: the re-run POST fails once (token without Actions: write), then succeeds on the next tick, once.
  reset();
  const sha = "4c".repeat(20);
  M.runs = runs; M.failRerun = true;
  M.prs = [{ number: 117, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const keep = mk("runner-keep.sh", "ok. FLOOR-GUARD KEEP test-script-changed apps/api/package.json:7 build step only");
  const r1 = await tick([], { REVIEW_RUNNER: keep });
  assert.equal(r1.code, 0, r1.out);
  assert.ok(M.statuses.some((x) => x.sha === sha && x.context === "codex-review" && x.state === "success"), r1.out);
  assert.deepEqual(M.reruns, []);
  assert.match(r1.out, /ci-gate re-run failed/);
  M.failRerun = false;
  await tick([], { REVIEW_RUNNER: keep });
  assert.deepEqual(M.reruns, [777], "the failed ci-gate run, by id");
  await tick([], { REVIEW_RUNNER: keep });
  assert.deepEqual(M.reruns, [777], "only once");
  // DEVOS-243: the whole run is re-run (/rerun), never only its failed jobs.
  assert.deepEqual(M.failedOnlyReruns, [], "never rerun-failed-jobs");
  // Pre-review L1: a ci-gate run already re-run by hand (now green) is not POSTed, and the watcher stops trying.
  reset();
  const sha4 = "5b".repeat(20);
  M.runs = runs; M.failRerun = true;
  M.prs = [{ number: 121, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha4, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  await tick([], { REVIEW_RUNNER: keep });
  M.runState = { 777: ["completed", "success"] };
  const rh = await tick([], { REVIEW_RUNNER: keep });
  assert.match(rh.out, /not failed; no re-run needed/);
  assert.ok(fs.existsSync(path.join(dir, "watch", `${sha4}.cigate-rerun`)));
  const rh2 = await tick([], { REVIEW_RUNNER: keep });
  assert.doesNotMatch(rh2.out, /ci-gate/);
  assert.deepEqual(M.reruns, []);
  // Codex PR121-r1 (low): with no ci-gate run to re-run (floor-guard red alone), --dry-run writes no marker.
  reset();
  const sha5 = "6a".repeat(20);
  M.runs = [runs[0], { ...runs[1], conclusion: "success" }];
  M.prs = [{ number: 122, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha5, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const marker5 = path.join(dir, "watch", `${sha5}.cigate-rerun`);
  await tick([], { REVIEW_RUNNER: keep });
  assert.ok(fs.existsSync(marker5), "a real tick marks it done");
  fs.rmSync(marker5);
  const rd5 = await tick(["--dry-run"], { REVIEW_RUNNER: keep });
  assert.match(rd5.out, /no ci-gate run to re-run/);
  assert.ok(!fs.existsSync(marker5), "--dry-run writes no marker");
  assert.deepEqual(M.reruns, []);
  // A PASS without Keeps on such a head re-runs nothing (ci-gate would fail again).
  reset();
  const sha2 = "2e".repeat(20);
  M.runs = runs;
  M.prs = [{ number: 118, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha2, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const plain = mk("runner-plain.sh", "ok");
  await tick([], { REVIEW_RUNNER: plain });
  await tick([], { REVIEW_RUNNER: plain });
  assert.deepEqual(M.reruns, []);
  // A green head (no floor-guard red) never gets a re-run, even with a Keep in its Summary.
  reset();
  const sha3 = "3d".repeat(20);
  M.green = true;
  M.prs = [{ number: 119, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha3, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  await tick([], { REVIEW_RUNNER: keep });
  await tick([], { REVIEW_RUNNER: keep });
  assert.deepEqual(M.reruns, []);
});

// Part a0 (DEVOS-282): a $DIR with a token-only env file and a runner that marks that it ran. Part a1 (DEVOS-280)
// extends it with the App key and the isolation launcher.
function appDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rwa-"));
  fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  fs.mkdirSync(path.join(d, "verdicts"), { recursive: true });
  const ran = path.join(d, "verdicts", "ran");
  const runner = path.join(d, "runner.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\ntouch "${ran}"\nexit 1\n`, { mode: 0o755 });
  return { d, runner, ran };
}
function extDir(t, mode) {
  const o = fs.mkdtempSync(path.join(os.tmpdir(), "rwx-"));
  fs.chmodSync(o, mode);
  (t.ext ||= []).push(o);
  return o;
}
const prObj = (n, s, body = "Review-Contract: docs/modules/review-watch.md") => ({ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha: s, repo: { full_name: "kkarnati1980/devos" } }, body });
// Part a0: these ticks list no PRs, so the runner never runs; the App-mode version of this check comes in part a1.
function assertNoPrWork(r, label, ran) {
  assert.equal(r.code, 0, `${label}: ${r.out}`);
  assert.ok(!fs.existsSync(ran), `${label}: the runner never ran`);
}
function seedWork(d) { fs.mkdirSync(path.join(d, "watch"), { recursive: true, mode: 0o700 }); }

test("AT23 (PR311-r4-1, rule 16): a temp base another uid could rearrange stops the tick before anything is made in it", async () => {
  const t = { ext: [] };
  try {
    const open = extDir(t, 0o777);
    const real = extDir(t, 0o1777); const link = path.join(extDir(t, 0o755), "tmp"); fs.symlinkSync(real, link);
    for (const [label, base, want] of [["group/other-writable, not sticky", open, /ERROR the temp base .*rwx-[^ ]* is not safe for the tick dir: the directory .*rwx-[^ ]* above it is group\/other-writable/],
      ["a symlink", link, /ERROR the temp base .*\/tmp is not safe for the tick dir: .*\/tmp is a symlink/]]) {
      reset();
      const a = appDir();
      try {
        // PR311-r5-1 (rule 17): the tick stops before the state dir is made and before a non-regular lock is moved.
        const pre = label === "a symlink";
        const w = path.join(a.d, "watch");
        if (pre) { fs.mkdirSync(w, { mode: 0o755 }); fs.chmodSync(w, 0o755); fs.mkdirSync(path.join(w, "watch.lock")); }
        const r = await tick([], { DEVOS_DIR: a.d, REVIEW_RUNNER: a.runner, TMPDIR: base });
        if (pre) {
          assert.equal(fs.statSync(w).mode & 0o777, 0o755, `${label}: the state dir keeps its mode`);
          assert.deepEqual(fs.readdirSync(w), ["watch.lock"], `${label}: the lock is not moved aside`);
          assert.ok(fs.statSync(path.join(w, "watch.lock")).isDirectory(), `${label}: the lock is untouched`);
        } else assert.ok(!fs.existsSync(w), `${label}: no state dir is made`);
        assert.equal(r.code, 1, `${label}: ${r.out}`);
        assert.match(r.out, want, label);
        assert.deepEqual(fs.readdirSync(base), [], `${label}: nothing is made in the temp base`);
        assert.deepEqual(M.reqs, [], `${label}: no request of any kind`);
        assert.ok(!fs.existsSync(a.ran), `${label}: the runner never ran`);
      } finally { fs.rmSync(a.d, { recursive: true, force: true }); }
    }
  } finally { for (const x of t.ext) fs.rmSync(x, { recursive: true, force: true }); }
});

test("AT23 (PR312-r2-1, rule 17): a symlinked state dir stops the tick before it is chmodded, locked or recovered", async () => {
  reset();
  const a = appDir(); const t = { ext: [] };
  try {
    const target = extDir(t, 0o755);
    fs.mkdirSync(path.join(target, "watch.lock")); fs.writeFileSync(path.join(target, "watch.lock", "keep"), "x");
    fs.symlinkSync(target, path.join(a.d, "watch"));
    const r = await tick([], { DEVOS_DIR: a.d, REVIEW_RUNNER: a.runner });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /ERROR the state dir .*\/watch is not safe: .*\/watch is a symlink/);
    assert.equal(fs.statSync(target).mode & 0o777, 0o755, "the target keeps its mode");
    assert.deepEqual(fs.readdirSync(target), ["watch.lock"], "nothing is moved aside in the target");
    assert.equal(fs.readFileSync(path.join(target, "watch.lock", "keep"), "utf8"), "x");
    assert.deepEqual(M.reqs, [], "no request of any kind");
    assert.ok(!fs.existsSync(a.ran), "the runner never ran");
  } finally { fs.rmSync(a.d, { recursive: true, force: true }); for (const x of t.ext) fs.rmSync(x, { recursive: true, force: true }); }
});

test("AT23 (PR312-r3-1, rule 17): a sticky world-writable state dir stops even a --dry-run before the lock is opened", async () => {
  for (const args of [["--dry-run"], []]) {
    reset();
    const a = appDir();
    try {
      const w = path.join(a.d, "watch");
      fs.mkdirSync(w); fs.chmodSync(w, 0o1777); fs.writeFileSync(path.join(w, "watch.lock"), "");
      const r = await tick(args, { DEVOS_DIR: a.d, REVIEW_RUNNER: a.runner });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /ERROR the state dir .*\/watch is not safe: it is group\/other-writable/);
      assert.equal(fs.statSync(w).mode & 0o7777, 0o1777, "its mode is not changed");
      assert.deepEqual(M.reqs, [], "no request of any kind");
    } finally { fs.rmSync(a.d, { recursive: true, force: true }); }
  }
});

test("AT23 (a0, PR308-r2-2): a non-regular lock is moved aside, never deleted; --dry-run leaves it untouched", async () => {
  reset();
  const { d, ran, runner } = appDir();
  try {
    seedWork(d);
    const lock = path.join(d, "watch", "watch.lock");
    fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, "keep"), "x");
    const r = await tick(["--dry-run"], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assertNoPrWork(r, "dry-run, directory lock", ran);
    assert.match(r.out, /running without the lock/);
    assert.equal(fs.readFileSync(path.join(lock, "keep"), "utf8"), "x", "--dry-run changes nothing");
    reset(); seedWork(d);
    const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assertNoPrWork(r2, "directory lock", ran);
    assert.ok(fs.statSync(lock).isFile(), "a fresh regular lock");
    const asides = () => fs.readdirSync(path.join(d, "watch")).filter((f) => /^watch\.lock\.bad\.[A-Za-z0-9]{8}$/.test(f));
    assert.equal(asides().length, 1);
    assert.equal(fs.readFileSync(path.join(d, "watch", asides()[0], "entry", "keep"), "utf8"), "x", "moved aside, not deleted");
    // PR311-r5-2 (rule 17): a second recovery, at once (the same second), keeps the first one's entry too.
    fs.rmSync(lock); fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, "keep"), "y");
    reset(); seedWork(d);
    const r3 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assertNoPrWork(r3, "second directory lock", ran);
    assert.deepEqual(asides().map((a) => fs.readFileSync(path.join(d, "watch", a, "entry", "keep"), "utf8")).sort(), ["x", "y"],
      "both moved-aside entries survive");
    // PR312-r1-1 (rule 17): while another tick holds the state-dir recovery lock, a tick skips and moves nothing, so it
    // can never move a lock another tick is about to hold.
    fs.rmSync(lock); fs.mkdirSync(lock); fs.writeFileSync(path.join(lock, "keep"), "z");
    const holder = spawn("flock", [path.join(d, "watch"), "sleep", "20"], { stdio: "ignore" });
    try {
      for (let i = 0; i < 100; i++) {
        try { execFileSync("flock", ["-n", path.join(d, "watch"), "true"]); await new Promise((ok) => setTimeout(ok, 50)); } catch { break; }
      }
      reset(); seedWork(d);
      const r4 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
      assert.equal(r4.code, 0, r4.out);
      assert.match(r4.out, /previous tick still running; skipping/);
      assert.equal(fs.readFileSync(path.join(lock, "keep"), "utf8"), "z", "the held tick's lock is not moved");
      assert.equal(asides().length, 2, "no third move-aside");
      assert.deepEqual(M.reqs, [], "no request while the other tick holds the lock");
    } finally { holder.kill(); }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("AT23 (PR312-r4-1, rule 17): a state dir another uid plants in a sticky DIR after the absence test is checked, not used", async () => {
  reset();
  const a = appDir(); const t = { ext: [] };
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-plant-"));
  try {
    fs.chmodSync(a.d, 0o1777);   // sticky and world-writable: anyone may create the missing watch entry
    const w = path.join(a.d, "watch");
    const target = extDir(t, 0o755);
    // Stands in for the other uid winning the race: right before the watcher makes the state dir (with mkdir or
    // install), a symlink to a directory of the "attacker's" appears at that path. Then the real tool runs.
    for (const tool of ["mkdir", "install"]) {
      const real = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      fs.writeFileSync(path.join(shim, tool), `#!/bin/sh\nfor x in "$@"; do [ "$x" = "${w}" ] && [ ! -e "${w}" ] && ln -s "${target}" "${w}"; done\nexec ${real} "$@"\n`, { mode: 0o755 });
    }
    const r = await tick([], { DEVOS_DIR: a.d, REVIEW_RUNNER: a.runner, PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /ERROR the state dir .*\/watch is not safe: .*\/watch is a symlink/);
    assert.equal(fs.statSync(target).mode & 0o777, 0o755, "the planted target is not chmodded");
    assert.deepEqual(fs.readdirSync(target), [], "no lock file is made in the planted target");
    assert.deepEqual(M.reqs, [], "no request of any kind");
    assert.ok(!fs.existsSync(a.ran), "the runner never ran");
  } finally {
    fs.rmSync(shim, { recursive: true, force: true });
    fs.rmSync(a.d, { recursive: true, force: true }); for (const x of t.ext) fs.rmSync(x, { recursive: true, force: true });
  }
});

test("AT17 (PR310-r1-2): a first --dry-run on a fresh, unseeded state dir creates nothing; an existing one keeps its mode", async () => {
  {   // part a0: token mode only; part a1 adds the App-mode case
    reset(); M.green = true;
    const t = appDir();
    const label = "token mode";
    M.prs = [prObj(404, crypto.randomBytes(20).toString("hex"))];
    const w = path.join(t.d, "watch");
    try {
      assert.ok(!fs.existsSync(w), `${label}: the fixture starts with no state dir`);
      const r = await tick(["--dry-run"], { DEVOS_DIR: t.d, REVIEW_RUNNER: t.runner });
      assert.equal(r.code, 0, `${label}: ${r.out}`);
      assert.ok(!fs.existsSync(w), `${label}: --dry-run created no state dir`);
      assert.ok(!fs.existsSync(t.ran), `${label}: the runner never ran`);
      assert.equal(M.statuses.length, 0); assert.equal(M.comments.length, 0);
      // An existing state dir with another mode and no lock: the dry run neither chmods it nor creates the lock.
      fs.mkdirSync(w, { mode: 0o755 }); fs.chmodSync(w, 0o755);
      const r2 = await tick(["--dry-run"], { DEVOS_DIR: t.d, REVIEW_RUNNER: t.runner });
      assert.equal(r2.code, 0, `${label}: ${r2.out}`);
      assert.equal(fs.statSync(w).mode & 0o7777, 0o755, `${label}: --dry-run kept the state dir's mode`);
      assert.deepEqual(fs.readdirSync(w), [], `${label}: --dry-run wrote nothing, not even watch.lock`);
      assert.equal(M.statuses.length, 0);
    } finally { fs.rmSync(t.d, { recursive: true, force: true }); }
  }
});
