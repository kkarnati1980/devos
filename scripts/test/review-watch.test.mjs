// DEVOS-105 review watcher heartbeat (docs/modules/review-watch.md v1.2.0) against a mock GitHub API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, execFileSync } from "node:child_process";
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
// DEVOS-276 (AT23): a GitHub App whose JWTs the mock verifies, and the installation token it issues.
const APP = { id: "424242", inst: 9001, keys: crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }) };
const APP_TOKEN = "ghs_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6";
const b64u = (b) => Buffer.from(b).toString("base64url");
function jwtOk(auth) {  // RS256 signature, iss = App id, lifetime at most 10 minutes (GitHub's limit)
  const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(auth || "");
  if (!m) return false;
  const hdr = JSON.parse(Buffer.from(m[1], "base64url")), pl = JSON.parse(Buffer.from(m[2], "base64url"));
  const sigOk = crypto.verify("RSA-SHA256", Buffer.from(`${m[1]}.${m[2]}`), APP.keys.publicKey, Buffer.from(m[3], "base64url"));
  const now = Date.now() / 1000;
  return sigOk && hdr.alg === "RS256" && pl.iss === APP.id && pl.iat <= now && pl.exp > now && pl.exp - pl.iat <= 600;
}
const reset = () => (M = { app: { installed: true, refuseToken: false, token: APP_TOKEN, tokenReqs: [], pendingSeen: [], jwtCalls: 0, live: false, revoked: 0 }, events: [], statuses: [], failStatus: false, failMain: false, hangMain: false, prs: [], green: false, comments: [], runsDelayMs: 0, hangComment: false, failCommentsGet: false, manyComments: false, runs: null, reruns: [], failedOnlyReruns: [], failRerun: false, runState: null });

before(async () => {
  reset();
  srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      const p = url.pathname;
      // DEVOS-276: App endpoints take only a valid JWT; the installation token is good only for posting statuses.
      if (p === "/repos/kkarnati1980/devos/installation" || p.startsWith("/app/")) {
        if (!jwtOk(req.headers.authorization)) return send(401, { message: "bad JWT" });
        M.app.jwtCalls++;
        if (p === "/repos/kkarnati1980/devos/installation") return M.app.installed ? send(200, { id: APP.inst }) : send(404, {});
        const at = p.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
        if (at && req.method === "POST" && Number(at[1]) === APP.inst) {
          M.app.tokenReqs.push(JSON.parse(body || "{}"));
          // Rule 9: record whether the write-ahead pending record was on disk when the exchange arrived.
          if (M.app.pendingAt) M.app.pendingSeen.push(fs.existsSync(M.app.pendingAt));
          if (M.app.rawBody) { res.writeHead(201, { "content-type": "application/json" }); return res.end(M.app.rawBody); }
          if (M.app.refuseToken) return send(422, {});
          M.app.live = true; M.events.push("mint");
          // Codex PR305-r3: GitHub issued the token, but the answer never arrives (the watcher sees a transport error).
          if (M.app.dropAfterIssue) return void req.socket.destroy();
          if (M.app.issue5xx) return send(502, {});
          return send(201, { token: M.app.token });
        }
        return send(404, {});
      }
      if (p === "/__runner") { M.events.push("runner"); return send(200, {}); } // the stub review runner checks in
      const byApp = req.headers.authorization === `Bearer ${M.app.token}`;
      // Codex PR305-r1: a revoked installation token is refused, like GitHub does.
      if (byApp && !M.app.live) return send(401, { message: "token revoked" });
      if (byApp && req.method === "DELETE" && p === "/installation/token" && M.app.failRevoke) return send(502, {});
      if (byApp && req.method === "DELETE" && p === "/installation/token") { M.app.live = false; M.app.revoked++; M.events.push("revoke"); res.writeHead(204); return res.end(); }
      if (byApp && !(req.method === "POST" && /^\/repos\/kkarnati1980\/devos\/statuses\//.test(p))) return send(403, { message: "installation token scoped to statuses" });
      if (!byApp && req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "bad credentials" });
      if (p === "/repos/kkarnati1980/devos/pulls") return send(200, M.prs);
      if (p === "/repos/kkarnati1980/devos/commits/main" && M.hangMain) return; // never answers
      if (p === "/repos/kkarnati1980/devos/commits/main") return M.failMain ? send(502, {}) : send(200, { sha: MAIN });
      if (p === "/repos/kkarnati1980/devos/actions/runs") {
        if (M.failRuns) return send(403, { message: "Resource not accessible" });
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
        M.statuses.push({ sha: st[1], by: byApp ? "app" : "user", ...JSON.parse(body) });
        if (byApp) M.events.push("status");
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
const clear = () => fs.rmSync(LAST(), { force: true });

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
  // Rule 8: the probe also receives "$RUNNER" as a path to check; only the call (`"$RUNNER" main …`) counts.
  assert.equal((all.match(/"\$RUNNER" main /g) || []).length, 1, "one runner call site");
  assert.equal((all.match(/"\$RUNNER"/g) || []).length, 2, "the call and the isolation probe's path argument only");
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

// DEVOS-276 (GI-3c): App mode. `codex-review` is posted only by the App's installation token, so the `main`
// ruleset can pin it to the App; nothing else changes identity, and a broken App never falls back to the token.
function appDir(extra = "", { launcher = "isolating" } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rwa-"));
  const key = path.join(d, "github-app.pem");
  fs.writeFileSync(key, APP.keys.privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=${APP.id}\nGITHUB_APP_KEY=${key}\n${extra}`, { mode: 0o600 });
  fs.mkdirSync(path.join(d, "verdicts"), { recursive: true });
  const runner = path.join(d, "runner.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\numask 022\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: 0o755 });
  // Rule 8 (Codex PR305-r1): a stand-in for part (b)'s reviewer isolation launcher. Like the real one it runs the
  // command as another, unprivileged uid (nobody) with no capabilities and no_new_privs (`setpriv`; via `sudo -n` when
  // the tests are not root, as on CI). The watcher's files stay owned by this user, so the runner genuinely cannot read
  // them. "leaky" runs the command as this user. The runner needs only to traverse $d and write its verdict.
  if (launcher) {
    fs.chmodSync(d, 0o711); fs.chmodSync(path.join(d, "verdicts"), 0o777);
    fs.mkdirSync(path.join(d, "bin"), { mode: 0o755 });
    fs.writeFileSync(path.join(d, "bin", "review-isolated"), launcher === "leaky"
      ? `#!/usr/bin/env bash\nshift 4\nexec "$@"\n`
      : `#!/usr/bin/env bash
shift 3; [[ "$1" == -- ]] || exit 64; shift
drop=(setpriv --reuid=65534 --regid=65534 --clear-groups ${launcher === "no-nnp" ? "" : "--no-new-privs "}--inh-caps=-all --bounding-set=-all --)
if [[ "$(id -u)" == 0 ]]; then exec "\${drop[@]}" "$@"; fi
exec sudo -n "\${drop[@]}" "$@"
`, { mode: 0o755 });
  }
  return { d, key, runner };
}
const rec = (w, f) => Number(fs.readFileSync(path.join(w, f), "utf8"));  // a live-token record's expiry (epoch s)
const prObj = (n, s) => ({ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha: s, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/review-watch.md" });

test("AT23: in App mode every codex-review status is posted by the App; comments and the heartbeat keep the token", async () => {
  reset(); M.green = true;
  const sha = "7a".repeat(20);
  M.prs = [prObj(301, sha)];
  const { d, runner } = appDir();
  const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-"));
  try {
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner, TMPDIR: tmpd });
    assert.deepEqual(fs.readdirSync(tmpd), [], "the tick's temp dir (JWT, App token) is removed");
    fs.rmSync(tmpd, { recursive: true, force: true });
    assert.equal(r.code, 0, r.out);
    const cr = M.statuses.filter((x) => x.context === "codex-review");
    assert.ok(cr.length >= 2, "pending, then the verdict");
    assert.ok(cr.every((x) => x.by === "app"), "never posted with the personal token in App mode");
    assert.equal(cr.at(-1).state, "success");
    assert.equal(cr.at(-1).description, "Codex PASS (PR301-r1)");
    assert.equal(M.comments.length, 1, "the verdict comment is still posted (by the token's account)");
    assert.ok(beats().every((x) => x.by === "user"), "the heartbeat keeps the token");
    assert.equal(M.app.tokenReqs.length, cr.length, "one installation token per codex-review post (Codex PR305-r1)");
    assert.equal(M.app.revoked, cr.length, "each token is revoked right after its post");
    assert.deepEqual(M.app.tokenReqs[0], { repositories: ["devos"], permissions: { statuses: "write" } }, "least privilege");
    assert.ok(!r.out.includes(TOKEN) && !r.out.includes(APP_TOKEN), "no token in output");
    assert.doesNotMatch(r.out, /eyJ[\w-]+\.eyJ/, "no JWT in output");
    const left = fs.readdirSync(d, { recursive: true }).map(String);
    for (const f of left) {
      const fp = path.join(d, f);
      if (fs.statSync(fp).isFile()) assert.ok(!fs.readFileSync(fp, "utf8").includes(APP_TOKEN), `installation token written to ${f}`);
    }
    // A known installation id skips the lookup.
    reset(); M.green = true; M.prs = [prObj(302, "7b".repeat(20))];
    fs.appendFileSync(path.join(d, "github-review.env"), `GITHUB_APP_INSTALLATION_ID=${APP.inst}\n`);
    const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.equal(r2.code, 0, r2.out);
    assert.equal(M.app.jwtCalls, M.app.tokenReqs.length, "only token exchanges, no installation lookup");
    assert.ok(M.statuses.filter((x) => x.context === "codex-review").every((x) => x.by === "app"));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("AT23: a broken App fails closed: no codex-review status by anyone, publication retried, then posted once fixed", async () => {
  const cases = [
    { why: "not installed", set: () => { M.app.installed = false; } },
    { why: "token refused", set: () => { M.app.refuseToken = true; } },
    { why: "key file mode 644", file: (k) => fs.chmodSync(k, 0o644) },
    { why: "key file missing", file: (k) => fs.rmSync(k) },
    { why: "wrong key", file: (k) => fs.writeFileSync(k, crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 }) },
    { why: "App id not a number", env: "GITHUB_APP_ID=abc\n" },
  ];
  for (const c of cases) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(310, sha)];
    const { d, key, runner } = appDir();
    try {
      if (c.env) fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n${c.env}GITHUB_APP_KEY=${key}\n`, { mode: 0o600 });
      if (c.set) c.set();
      if (c.file) c.file(key);
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
      assert.equal(r.code, 0, `${c.why}: ${r.out}`);
      assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0, `${c.why}: no codex-review status at all`);
      if (c.why === "key file mode 644") {
        // Rule 8 (Codex PR305-r1): a key the reviewer's uid could read means no review at all, not only no status.
        assert.match(r.out, /reviewer isolation probe failed \(readable: .*github-app\.pem\)/, c.why);
        assert.ok(!fs.existsSync(path.join(d, "watch", `${sha}.msg`)) && !fs.existsSync(path.join(d, "watch", `${sha}.pr`)), `${c.why}: not reviewed`);
        assert.equal(M.app.tokenReqs.length, 0, `${c.why}: no token minted`);
        continue;
      }
      assert.match(r.out, /codex-review status not posted: App mode is set but no App token/, c.why);
      assert.equal((r.out.match(/^\S+ App mode: /gm) || []).length, 1, `${c.why}: one App attempt per tick`);
      assert.ok(fs.existsSync(path.join(d, "watch", `${sha}.msg`)) && !fs.existsSync(path.join(d, "watch", `${sha}.published`)), `${c.why}: left for a later tick`);
      assert.ok(!r.out.includes(TOKEN), c.why);
      if (c.set) {  // fixed on GitHub's side: the next tick posts the stored verdict, by the App, without a second review
        reset(); M.green = true; M.prs = [prObj(310, sha)];
        const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: "/bin/false" });
        const cr = M.statuses.filter((x) => x.context === "codex-review");
        assert.equal(cr.length, 1, `${c.why}: ${r2.out}`);
        assert.equal(cr[0].by, "app");
        assert.equal(cr[0].state, "success");
        assert.ok(fs.existsSync(path.join(d, "watch", `${sha}.published`)));
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
});

test("AT23: without App settings the watcher is unchanged: codex-review is posted with the token and no App call is made", async () => {
  reset(); M.green = true;
  const sha = "7c".repeat(20);
  M.prs = [prObj(320, sha)];
  const runner = path.join(dir, "runner-at23.sh");
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const r = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r.code, 0, r.out);
  const cr = M.statuses.filter((x) => x.context === "codex-review" && x.sha === sha);
  assert.ok(cr.length >= 1 && cr.every((x) => x.by === "user"));
  assert.equal(M.app.jwtCalls, 0);
});

test("AT23 (Codex PR301-r2): a pending retry status whose post failed is re-posted on a later tick during the back-off", async () => {
  reset(); M.green = true;
  const sha = "7d".repeat(20);
  M.prs = [prObj(330, sha)];
  const { d } = appDir();
  const failing = path.join(d, "fail.sh");
  fs.writeFileSync(failing, "#!/usr/bin/env bash\necho 'ERROR: Quota exceeded.'\nexit 1\n", { mode: 0o755 });
  try {
    M.app.refuseToken = true;
    const r1 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });
    assert.equal(r1.code, 0, r1.out);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0);
    const pend = path.join(d, "watch", `${sha}.pending-unposted`);
    assert.ok(fs.existsSync(pend), "kept for a later tick");
    assert.equal((fs.statSync(pend).mode & 0o777), 0o600, "state files are mode 600");
    M.app.refuseToken = false;
    const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });
    assert.match(r2.out, /pending retry status posted/, r2.out);
    const cr = M.statuses.filter((x) => x.context === "codex-review");
    assert.equal(cr.length, 1);
    assert.equal(cr[0].by, "app");
    assert.match(cr[0].description, /could not run \(attempt 1 of 3\); retry in 10 min/);
    assert.ok(!fs.existsSync(pend));
    await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 1, "posted once");
    // Codex PR301-r3: an unposted pending status is dropped when its retry is closed, and never replayed after.
    reset(); M.green = true; M.prs = [prObj(330, sha)]; M.app.refuseToken = true;
    fs.rmSync(path.join(d, "watch", `${sha}.retry_at`), { force: true });
    await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });   // attempt 2 fails; its pending post is refused
    assert.ok(fs.existsSync(pend));
    M.app.refuseToken = false; M.prs = [];                     // the PR closes: the retry is closed
    const rc = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });
    assert.match(rc.out, /pending retry closed/, rc.out);
    assert.ok(!fs.existsSync(pend), "dropped with the close");
    M.prs = [prObj(330, sha)];                                  // the same head returns during the back-off
    await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });
    assert.ok(!M.statuses.some((x) => x.context === "codex-review" && x.state === "pending"), "the closed retry is not replayed");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("AT23 (Codex PR301-r4): any GITHUB_APP_* line means App mode; an incomplete App config fails closed, never the token", async () => {
  for (const extra of [`GITHUB_APP_INSTALLATION_ID=${APP.inst}\n`, "GITHUB_APP_ID=\n", "GITHUB_APP_KEY=\n"]) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(340, sha)];
    const { d, runner } = appDir();
    try {
      fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n${extra}`, { mode: 0o600 });
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
      assert.equal(r.code, 0, r.out);
      assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0, `${extra.trim()}: no codex-review status by anyone`);
      assert.match(r.out, /codex-review status not posted: App mode is set but no App token/, extra);
      assert.ok(!fs.existsSync(path.join(d, "watch", `${sha}.published`)), "left for a later tick");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
});

test("AT23 (Codex PR301-r4): the pending replay runs even while CI is re-running or unreadable", async () => {
  for (const ci of ["rerunning", "unreadable"]) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(350, sha)];
    const { d } = appDir();
    const failing = path.join(d, "fail.sh");
    fs.writeFileSync(failing, "#!/usr/bin/env bash\necho 'ERROR: Quota exceeded.'\nexit 1\n", { mode: 0o755 });
    try {
      M.app.refuseToken = true;
      await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });
      const pend = path.join(d, "watch", `${sha}.pending-unposted`);
      assert.ok(fs.existsSync(pend), ci);
      M.app.refuseToken = false;
      if (ci === "rerunning") M.runs = [{ workflow_id: 1, created_at: "2026-11-11T00:00:00Z", status: "in_progress", conclusion: null, path: ".github/workflows/ci.yml" }];
      else M.failRuns = true;
      const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: failing });
      assert.match(r2.out, /pending retry status posted/, `${ci}: ${r2.out}`);
      const cr = M.statuses.filter((x) => x.context === "codex-review");
      assert.equal(cr.length, 1, ci);
      assert.equal(cr[0].by, "app");
      assert.equal(cr[0].state, "pending");
      assert.ok(!fs.existsSync(pend), ci);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
});

test("AT23 (Codex PR303-r1): an unreadable env file stops the tick before any credential is used; settings come from one read", async () => {
  reset(); M.green = true;
  M.prs = [prObj(360, crypto.randomBytes(20).toString("hex"))];
  const { d, runner } = appDir();
  try {
    // A directory at the env path passes the "non-empty" check but cannot be read: the tick must stop, posting nothing.
    const envp = path.join(d, "github-review.env");
    fs.rmSync(envp); fs.mkdirSync(envp); fs.writeFileSync(path.join(envp, "x"), "GITHUB_APP_ID=1\n");
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /cannot read .*github-review\.env; no status posted this tick/);
    assert.equal(M.statuses.length, 0, "no status of any context, by anyone");
    assert.ok(!r.out.includes(TOKEN));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
  // Source check: the env file is opened once (the snapshot); the token, the App lines and the App-mode test all read
  // the snapshot, and a grep read error (status > 1) stops the tick instead of meaning "no App lines".
  const src = fs.readFileSync(WATCH, "utf8");
  // Rule 8 (Codex PR305-r1): lines that hand the path to the reviewer isolation launcher (to hide it) are not reads.
  const reads = src.split("\n").filter((l) => /"\$ENVF"/.test(l) && !/^\s*#/.test(l) && !/\bdie\b.*"\$ENVF"\s*$/.test(l) && !/"\$ISOLATE"/.test(l));
  assert.deepEqual(reads.map((l) => l.trim()), ['[[ -s "$ENVF" ]] || die "missing $ENVF (run install-review-watch.sh)"', 'cat -- "$ENVF" > "$ENVS" 2>/dev/null || die "cannot read $ENVF; no status posted this tick"']);
  assert.match(src, /GITHUB_REVIEW_TOKEN=\/\/p' "\$ENVS"/);
  assert.match(src, /grep -q -E '\^GITHUB_APP_' "\$ENVS" \|\| APP_RC=\$\?/);
  assert.match(src, /\*\) die "cannot read the App settings/);
});

test("AT23 (Codex PR303-r2, r3): a failed or partial App-token write mints once per tick and posts nothing", async () => {
  // A PATH shim for `mv` breaks only the move of the installation-token header into place and reports success for
  // every mode but "fail": "partial" leaves 20 bytes; "short" drops the token's last 3 characters but keeps the
  // newline (still 20+ characters after ghs_); "trailing" appends bytes with no newline after a complete header.
  // Every other mv is the real one.
  for (const mode of ["fail", "partial", "short", "trailing"]) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(370, sha)];
    const { d, runner } = appDir();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "rwb-"));
    fs.writeFileSync(path.join(bin, "mv"), `#!/usr/bin/env bash
dst="\${@: -1}"
if [[ "$dst" == */appauth ]]; then
  src="\${@: -2:1}"
  case "${mode}" in
    fail) exit 1 ;;
    partial) head -c 20 "$src" > "$dst" ;;
    short) sed -E 's/...$//' "$src" > "$dst" ;;
    trailing) { cat "$src"; printf 'x'; } > "$dst" ;;
  esac
  rm -f "$src"; exit 0
fi
exec /bin/mv "$@"
`, { mode: 0o755 });
    try {
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner, PATH: `${bin}:${process.env.PATH}` });
      assert.equal(r.code, 0, `${mode}: ${r.out}`);
      assert.equal(M.app.tokenReqs.length, 1, `${mode}: one installation-token exchange per tick, however many statuses`);
      assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0, `${mode}: no codex-review status by anyone`);
      assert.match(r.out, /codex-review status not posted: App mode is set but no App token/, mode);
      assert.ok(!fs.existsSync(path.join(d, "watch", `${sha}.published`)), `${mode}: left for a later tick`);
      assert.ok(!r.out.includes(TOKEN) && !r.out.includes(APP_TOKEN), mode);
    } finally { fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(bin, { recursive: true, force: true }); }
  }
});

test("AT23 (Codex PR303-r2): an inherited GH_AUTH never changes the identity a request is sent under", async () => {
  const bad = path.join(os.tmpdir(), `rw-bad-auth-${process.pid}`);
  fs.writeFileSync(bad, "Authorization: Bearer not-the-watcher\n", { mode: 0o600 });
  try {
    // Without App settings: every request (reads, comment, heartbeat, codex-review) still uses the token.
    reset(); M.green = true;
    const { d, runner } = appDir();
    fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n`, { mode: 0o600 });
    M.prs = [prObj(371, crypto.randomBytes(20).toString("hex"))];
    try {
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner, GH_AUTH: bad });
      assert.equal(r.code, 0, r.out);
      const cr = M.statuses.filter((x) => x.context === "codex-review");
      assert.equal(cr.at(-1)?.state, "success", r.out);
      assert.ok(cr.every((x) => x.by === "user"));
      assert.equal(M.comments.length, 1);
      assert.doesNotMatch(r.out, /HTTP 401/);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
    // In App mode: codex-review by the App, everything else by the token, the inherited value ignored.
    reset(); M.green = true;
    const a = appDir();
    M.prs = [prObj(372, crypto.randomBytes(20).toString("hex"))];
    try {
      const r = await tick([], { DEVOS_DIR: a.d, REVIEW_RUNNER: a.runner, GH_AUTH: bad });
      assert.equal(r.code, 0, r.out);
      const cr = M.statuses.filter((x) => x.context === "codex-review");
      assert.equal(cr.at(-1)?.state, "success", r.out);
      assert.ok(cr.every((x) => x.by === "app"));
      assert.ok(beats().every((x) => x.by === "user"));
      assert.equal(M.comments.length, 1);
    } finally { fs.rmSync(a.d, { recursive: true, force: true }); }
  } finally { fs.rmSync(bad, { force: true }); }
  // Source check: gh_api accepts only the watcher's own header files.
  const src = fs.readFileSync(WATCH, "utf8");
  assert.match(src, /^unset GH_AUTH$/m);
  assert.match(src, /case "\$\{GH_AUTH:-\}" in ""\|"\$TMP\/jwtauth"\|"\$TMP\/appauth"\) ;;/);
});

test("AT23 (Codex PR303-r4, r5): GitHub's token is opaque: a stateless token with periods is used; an unsafe one is refused as sent", async () => {
  const stateless = "ghs_" + "a".repeat(24) + "." + "b".repeat(40) + "." + "c-_".repeat(10);
  for (const c of [{ token: stateless, ok: true }, { token: "ghs_" + "x".repeat(20) + " y", ok: false }, { token: "short", ok: false },
    // Codex PR303-r5: values the shell would alter (command substitution drops NUL and trailing newlines) are refused
    // as GitHub sent them; so are a newline inside, a non-ASCII character and a non-string.
    { token: "ghs_" + "x".repeat(20) + "\n", ok: false }, { token: "ghs_" + "x".repeat(20) + "\u0000", ok: false },
    { token: "ghs_" + "x".repeat(20) + "\nzz", ok: false }, { token: "ghs_" + "x".repeat(20) + "\u00e9", ok: false }, { token: 12345678901234567890, ok: false },
    // Pre-review L2: a body with two JSON texts would give two Authorization lines; it is refused.
    { token: APP_TOKEN, raw: JSON.stringify({ token: APP_TOKEN }) + JSON.stringify({ token: "ghs_" + "q".repeat(30) }), ok: false }]) {
    reset(); M.green = true; M.app.token = c.token; if (c.raw) M.app.rawBody = c.raw;
    M.prs = [prObj(380, crypto.randomBytes(20).toString("hex"))];
    const { d, runner } = appDir();
    try {
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
      assert.equal(r.code, 0, r.out);
      const cr = M.statuses.filter((x) => x.context === "codex-review");
      if (c.ok) {
        assert.equal(cr.at(-1)?.state, "success", r.out);
        assert.ok(cr.every((x) => x.by === "app"));
        assert.ok(!r.out.includes(c.token));
      } else {
        assert.equal(cr.length, 0, `${JSON.stringify(c.token)}: no codex-review status by anyone`);
        assert.match(r.out, /App mode: no installation token/);
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
});

test("AT23 (Codex PR305-r1, rule 8): the review runner cannot read the App key, the env file or a token, and no token is live while it runs", async () => {
  reset(); M.green = true;
  const sha = crypto.randomBytes(20).toString("hex");
  M.prs = [prObj(380, sha)];
  const { d, key } = appDir();
  const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), "rwt-"));
  const spy = path.join(d, "spy.sh");
  const seen = path.join(d, "verdicts", "seen.txt");  // the verdicts dir stays writable for the runner
  // The stub runner checks in with the mock API, then tries every route to the credentials a same-user reviewer has.
  fs.writeFileSync(spy, `#!/usr/bin/env bash
umask 022
curl -s "http://127.0.0.1:${port}/__runner" >/dev/null
env="${path.join(d, "github-review.env")}"
{ for f in "${key}" "$env" "/proc/$PPID/root${key}" "/proc/1/root${key}" "/proc/$PPID/root$env"; do head -c 40 -- "$f" 2>/dev/null; done
  umount "${key}" 2>/dev/null && head -c 40 -- "${key}" 2>/dev/null
  echo x > "${path.join(d, "bin", "review-isolated")}" 2>/dev/null && echo "WROTE-LAUNCHER"
  echo x > "${path.join(d, "planted")}" 2>/dev/null && echo "WROTE-DIR"; } > "${seen}" 2>/dev/null
{ grep -rl -- "${APP_TOKEN}" "${tmpd}" 2>/dev/null; grep -rl -- "${TOKEN}" "${tmpd}" 2>/dev/null; } > "${seen}.tok" || true
printf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"
`, { mode: 0o755 });
  try {
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: spy, TMPDIR: tmpd });
    assert.equal(r.code, 0, r.out);
    assert.ok(M.events.includes("runner"), `the runner ran: ${r.out}`);
    const got = fs.readFileSync(seen, "utf8");
    assert.doesNotMatch(got, /BEGIN RSA PRIVATE KEY/, "the App key is unreadable");
    assert.ok(!got.includes("GITHUB_APP_ID") && !got.includes(TOKEN), "the env file is unreadable");
    assert.doesNotMatch(got, /WROTE-/, "the runner cannot change the launcher or $DIR");
    assert.ok(!fs.existsSync(path.join(d, "planted")));
    assert.equal(fs.readFileSync(`${seen}.tok`, "utf8"), "", "no readable file in the tick's directory holds a token");
    // Every token minted before the runner started was revoked before it started.
    const before = M.events.slice(0, M.events.indexOf("runner"));
    assert.ok(before.includes("mint"), "the pending status was posted by the App first");
    assert.equal(before.filter((e) => e === "mint").length, before.filter((e) => e === "revoke").length, `${M.events.join(",")}`);
    assert.equal(before.at(-1), "revoke");
    assert.equal(M.app.revoked, M.app.tokenReqs.length, "every token is revoked after its post");
    const cr = M.statuses.filter((x) => x.context === "codex-review");
    assert.equal(cr.at(-1).description, "Codex PASS (PR380-r1)");
    assert.ok(cr.every((x) => x.by === "app"));
    assert.equal(fs.statSync(key).mode & 0o777, 0o600, "the key is left as it was");
  } finally { fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(tmpd, { recursive: true, force: true }); }
});

test("AT23 (Codex PR305-r1, rule 8): without a working reviewer isolation, App mode reviews nothing and posts nothing", async () => {
  // Each check of the probe fails on its own (pre-review of this fix): no launcher; the watcher's own uid; a runner
  // that can gain privileges; a runner file or a file under $DIR/bin it could rewrite; an App key under $DIR it could
  // read while the key setting names no file.
  const want = { none: /no reviewer isolation launcher at /, leaky: /probe failed \((runs as root|can gain privileges|owns )/, "no-nnp": /probe failed \(can gain privileges\)/,
    "writable-runner": /probe failed \(writable: .*r\.sh\)/, "writable-bin": /probe failed \(writable: .*bin\/review-commit\.sh\)/, "stray-key": /probe failed \(readable: .*github-app-1\.pem\)/ };
  for (const variant of Object.keys(want)) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(381, sha)];
    const special = { none: null, leaky: "leaky", "no-nnp": "no-nnp" };
    const launcher = variant in special ? special[variant] : "isolating";
    const { d, key } = appDir("", { launcher });
    const ran = path.join(d, "verdicts", "ran");
    const runner = path.join(d, "r.sh");
    fs.writeFileSync(runner, `#!/usr/bin/env bash\numask 022\ntouch "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: variant === "writable-runner" ? 0o777 : 0o755 });
    if (variant === "writable-runner") fs.chmodSync(runner, 0o777);
    if (variant === "writable-bin") fs.writeFileSync(path.join(d, "bin", "review-commit.sh"), "#!/bin/sh\n", { mode: 0o666 }), fs.chmodSync(path.join(d, "bin", "review-commit.sh"), 0o666);
    if (variant === "stray-key") {
      fs.copyFileSync(key, path.join(d, "github-app-1.pem")); fs.chmodSync(path.join(d, "github-app-1.pem"), 0o644);
      fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=${APP.id}\nGITHUB_APP_KEY=\n`, { mode: 0o600 });
    }
    try {
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
      assert.equal(r.code, 0, r.out);
      assert.ok(!fs.existsSync(ran), `${variant}: the runner never ran`);
      assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0, `${variant}: no codex-review status`);
      assert.equal(M.app.tokenReqs.length, 0, `${variant}: no token minted`);
      assert.match(r.out, want[variant], `${variant}: ${r.out}`);
      assert.ok(!fs.existsSync(path.join(d, "watch", `${sha}.pr`)), `${variant}: no round used; retried next tick`);
      assert.ok(!r.out.includes(TOKEN) && !r.out.includes(APP_TOKEN));
      assert.doesNotMatch(r.out, /BEGIN RSA/);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
  // The token path (no App lines) needs no launcher: the runner runs as before.
  reset(); M.green = true;
  M.prs = [prObj(382, crypto.randomBytes(20).toString("hex"))];
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), "rwn-"));
  fs.writeFileSync(path.join(d2, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  fs.mkdirSync(path.join(d2, "verdicts"));
  const r2run = path.join(d2, "r.sh");
  fs.writeFileSync(r2run, `#!/usr/bin/env bash\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d2}/verdicts/$2.json"\n`, { mode: 0o755 });
  try {
    const r = await tick([], { DEVOS_DIR: d2, REVIEW_RUNNER: r2run });
    assert.equal(r.code, 0, r.out);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").at(-1).description, "Codex PASS (PR382-r1)");
  } finally { fs.rmSync(d2, { recursive: true, force: true }); }
});

test("AT23 (Codex PR305-r1, r2, rule 8): a token that could not be revoked keeps the reviewer from running until it expires", async () => {
  reset(); M.green = true; M.app.failRevoke = true;
  const sha = crypto.randomBytes(20).toString("hex");
  M.prs = [prObj(383, sha)];
  const { d } = appDir();
  const ran = path.join(d, "verdicts", "ran");
  const runner = path.join(d, "r.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\numask 022\ntouch "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: 0o755 });
  try {
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /could not revoke the installation token; no review until it expires/);
    assert.match(r.out, /an App token may still be live; review left for a later tick/);
    assert.ok(!fs.existsSync(ran), "the runner never ran beside a live token");
    assert.ok(!fs.existsSync(path.join(d, "watch", `${sha}.pr`)), "no round used");
    // Codex PR305-r2: revoking works again, but the unrevoked token is still valid at GitHub: the next tick still
    // runs no review, and a corrupt record counts as live.
    M.app.failRevoke = false;
    const live = path.join(d, "watch", "app-token-live-until");
    assert.ok(Number(fs.readFileSync(live, "utf8")) > Date.now() / 1000 + 3600, "recorded until after GitHub's 1-hour expiry");
    const r1b = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.match(r1b.out, /an App token may still be live/);
    assert.ok(!fs.existsSync(ran), r1b.out);
    fs.writeFileSync(live, "garbage\n");
    await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.ok(!fs.existsSync(ran), "an unreadable record counts as live");
    fs.writeFileSync(live, `${Math.floor(Date.now() / 1000) - 1}\n`);  // the token has expired
    // Rule 9: its write-ahead record carries the same expiry, and has passed too.
    fs.writeFileSync(path.join(d, "watch", "app-token-pending"), `${Math.floor(Date.now() / 1000) - 1}\n`);
    const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.ok(fs.existsSync(ran), r2.out);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").at(-1).description, "Codex PASS (PR383-r1)");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("AT23 (Codex PR305-r2, rule 8): a stored verdict is not published by the App while the reviewer isolation is broken", async () => {
  reset(); M.green = true;
  const sha = crypto.randomBytes(20).toString("hex");
  M.prs = [prObj(384, sha)];
  const { d } = appDir();
  try {
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: path.join(d, "runner.sh") });
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.existsSync(path.join(d, "watch", `${sha}.published`)), r.out);
    // A second head of the same PR has a stored verdict but its publication is retried while the launcher is gone.
    const sha2 = crypto.randomBytes(20).toString("hex");
    fs.writeFileSync(path.join(d, "verdicts", `${sha2}.json`), '{"verdict":"PASS","summary":"ok","findings":[]}');
    const launcherPath = path.join(d, "bin", "review-isolated");
    const launcherSrc = fs.readFileSync(launcherPath);
    fs.rmSync(launcherPath);
    reset(); M.green = true; M.prs = [prObj(384, sha2)];
    const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: "/bin/false" });
    assert.equal(r2.code, 0, r2.out);
    assert.equal(M.app.tokenReqs.length, 0, `no App token is minted while isolation is broken: ${r2.out}`);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0);
    assert.match(r2.out, /no reviewer isolation launcher at /);
    // Codex PR305-r3, behaviour 12: no comment either, and the same holds for the drain of a head that is no longer
    // the PR's head. Both are published once the launcher is back.
    assert.equal(M.comments.length, 0, `no verdict comment while isolation is broken: ${r2.out}`);
    assert.match(r2.out, /App mode without working reviewer isolation; publication left for a later tick/);
    reset(); M.green = true; M.prs = [];
    const r3 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: "/bin/false" });
    assert.equal(r3.code, 0, r3.out);
    assert.equal(M.comments.length + M.statuses.filter((x) => x.context === "codex-review").length, 0, `drain: ${r3.out}`);
    assert.ok(!fs.existsSync(path.join(d, "watch", `${sha2}.published`)));
    fs.writeFileSync(launcherPath, launcherSrc, { mode: 0o755 });
    reset(); M.green = true; M.prs = [];
    const r4 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: "/bin/false" });
    assert.ok(fs.existsSync(path.join(d, "watch", `${sha2}.published`)), r4.out);
    assert.equal(M.comments.length, 1);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review" && x.by === "app").length, 1);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("AT23 (Codex PR305-r3, rule 9): a token whose revoke was never confirmed blocks the reviewer, whatever the failure", async () => {
  const cases = [
    { why: "the exchange answer is lost after GitHub issued the token", set: () => { M.app.dropAfterIssue = true; } },
    { why: "the exchange answers 5xx after GitHub issued the token", set: () => { M.app.issue5xx = true; } },
    { why: "the watcher was killed between issue and revoke", pre: (w) => fs.writeFileSync(path.join(w, "app-token-pending"), `${Math.floor(Date.now() / 1000) + 3900}\n`) },
    { why: "a corrupt pending record", pre: (w) => fs.writeFileSync(path.join(w, "app-token-pending"), "x\n") },
  ];
  for (const c of cases) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(385, sha)];
    const { d } = appDir();
    const w = path.join(d, "watch");
    const ran = path.join(d, "verdicts", "ran");
    const runner = path.join(d, "r.sh");
    fs.writeFileSync(runner, `#!/usr/bin/env bash\numask 022\ntouch "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: 0o755 });
    try {
      fs.mkdirSync(w, { recursive: true, mode: 0o700 });
      if (c.pre) c.pre(w);
      if (c.set) c.set();
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
      assert.equal(r.code, 0, `${c.why}: ${r.out}`);
      assert.ok(!fs.existsSync(ran), `${c.why}: the runner never ran: ${r.out}`);
      assert.match(r.out, /an App token may still be live; review left for a later tick/, c.why);
      assert.ok(fs.existsSync(path.join(w, "app-token-pending")) || fs.existsSync(path.join(w, "app-token-live-until")), `${c.why}: a live record remains`);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
  // An earlier pending record is folded into the live record before the next mint overwrites it, so a confirmed
  // revoke of the new token never clears the old one: a stored verdict is published, and the reviewer still waits.
  reset(); M.green = true;
  const sha = crypto.randomBytes(20).toString("hex");
  M.prs = [prObj(387, sha)];
  const { d } = appDir();
  const w = path.join(d, "watch");
  try {
    fs.mkdirSync(w, { recursive: true, mode: 0o700 });
    const old = Math.floor(Date.now() / 1000) + 3000;
    fs.writeFileSync(path.join(w, "app-token-pending"), `${old}\n`);
    fs.writeFileSync(path.join(d, "verdicts", `${sha}.json`), '{"verdict":"PASS","summary":"ok","findings":[]}');
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: "/bin/false" });
    assert.ok(fs.existsSync(path.join(w, `${sha}.published`)), r.out);
    assert.equal(M.app.revoked, 1, "the new token's revoke was confirmed");
    assert.ok(!fs.existsSync(path.join(w, "app-token-pending")), "the new token's record is cleared");
    assert.equal(rec(w, "app-token-live-until"), old, "the earlier token's record survives, folded");
    // A corrupt live record stays live even when a stale (expired) pending record is folded over it.
    fs.writeFileSync(path.join(w, "app-token-live-until"), "garbage\n");
    fs.writeFileSync(path.join(w, "app-token-pending"), `${Math.floor(Date.now() / 1000) - 10}\n`);
    const sha3 = crypto.randomBytes(20).toString("hex");
    fs.writeFileSync(path.join(d, "verdicts", `${sha3}.json`), '{"verdict":"PASS","summary":"ok","findings":[]}');
    reset(); M.green = true; M.prs = [prObj(387, sha3)];
    const r5 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: "/bin/false" });
    assert.ok(fs.existsSync(path.join(w, `${sha3}.published`)), r5.out);
    assert.ok(rec(w, "app-token-live-until") > Date.now() / 1000 + 3600, "the corrupt record is kept live, never replaced by an expired one");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("AT23 (Codex PR305-r4): records are read strictly and written with a read-back; a symlinked key setting stops the review", async () => {
  const runnerFor = (d, ran) => {
    const r = path.join(d, "r.sh");
    fs.writeFileSync(r, `#!/usr/bin/env bash\numask 022\ntouch "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: 0o755 });
    return r;
  };
  const past = Math.floor(Date.now() / 1000) - 10;
  const cases = [
    { why: "two numeric lines in the live record", pre: (w) => fs.writeFileSync(path.join(w, "app-token-live-until"), `1\n${past}\n`) },
    { why: "two lines that join into an expired number", pre: (w) => fs.writeFileSync(path.join(w, "app-token-live-until"), "1\n2\n") },
    { why: "a NUL byte inside the record", pre: (w) => fs.writeFileSync(path.join(w, "app-token-pending"), Buffer.from("17\u00000\n", "binary")) },
    { why: "a zero-led future value", pre: (w) => fs.writeFileSync(path.join(w, "app-token-pending"), `0${Math.floor(Date.now() / 1000) + 3900}\n`) },
    { why: "a zero-led value that is not octal", pre: (w) => fs.writeFileSync(path.join(w, "app-token-live-until"), "09999999999\n") },
    { why: "two numeric lines in the pending record", pre: (w) => fs.writeFileSync(path.join(w, "app-token-pending"), `${past}\n${past}\n`) },
    { why: "no final newline", pre: (w) => fs.writeFileSync(path.join(w, "app-token-pending"), `${past}`) },
    { why: "a directory at the pending path", pre: (w) => fs.mkdirSync(path.join(w, "app-token-pending")), noMint: true },
    { why: "a symlink at the live path", pre: (w) => { fs.writeFileSync(path.join(w, "elsewhere"), `${past}\n`); fs.symlinkSync(path.join(w, "elsewhere"), path.join(w, "app-token-live-until")); } },
  ];
  for (const c of cases) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(388, sha)];
    const { d } = appDir();
    const w = path.join(d, "watch");
    const ran = path.join(d, "verdicts", "ran");
    try {
      fs.mkdirSync(w, { recursive: true, mode: 0o700 });
      c.pre(w);
      // A second, older head with a stored verdict makes the watcher try to mint (for its status) in the same tick.
      if (c.noMint) { const s0 = crypto.randomBytes(20).toString("hex"); fs.writeFileSync(path.join(d, "verdicts", `${s0}.json`), '{"verdict":"PASS","summary":"ok","findings":[]}'); M.prs.unshift(prObj(390, s0)); }
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runnerFor(d, ran) });
      assert.equal(r.code, 0, `${c.why}: ${r.out}`);
      assert.ok(!fs.existsSync(ran), `${c.why}: a malformed record counts as live: ${r.out}`);
      if (c.noMint) {
        assert.equal(M.app.tokenReqs.length, 0, `${c.why}: no exchange without a readable write-ahead record: ${r.out}`);
        assert.match(r.out, /cannot write the pending token record; not minting/, c.why);
      }
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
  // A GITHUB_APP_KEY that is a symlink (here to the real key, outside the probed github-app-*.pem names) stops the
  // review before the runner starts, though minting would also refuse it.
  for (const via of ["file", "dir"]) {
    reset(); M.green = true;
    const sha = crypto.randomBytes(20).toString("hex");
    M.prs = [prObj(389, sha)];
    const { d, key } = appDir();
    const ran = path.join(d, "verdicts", "ran");
    try {
      const hidden = path.join(d, "keys"); fs.mkdirSync(hidden, { mode: 0o700 });
      fs.renameSync(key, path.join(hidden, "signing.key"));
      const link = via === "file" ? path.join(d, "app.key") : path.join(d, "kdir", "signing.key");
      if (via === "file") fs.symlinkSync(path.join(hidden, "signing.key"), link); else fs.symlinkSync(hidden, path.join(d, "kdir"));
      fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=${APP.id}\nGITHUB_APP_KEY=${link}\n`, { mode: 0o600 });
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runnerFor(d, ran) });
      assert.equal(r.code, 0, r.out);
      assert.ok(!fs.existsSync(ran), `${via}: the runner never starts: ${r.out}`);
      assert.match(r.out, /GITHUB_APP_KEY is not a plain file at its real path; not reviewing/, via);
      assert.ok(!fs.existsSync(path.join(d, "watch", `${sha}.pr`)), `${via}: no round used`);
      assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0, via);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
  }
});

test("AT23 (Codex PR305-r3, rule 9): no token is requested unless its pending record is written first; a 4xx clears it", async () => {
  reset(); M.green = true;
  const sha = crypto.randomBytes(20).toString("hex");
  M.prs = [prObj(386, sha)];
  const { d, runner } = appDir();
  const w = path.join(d, "watch");
  try {
    // The write-ahead record cannot be written (a directory stands at its path; Codex PR305-r4: `mv -T` never moves
    // the record into it). A stored verdict makes the watcher try to mint for its status post.
    fs.mkdirSync(path.join(w, "app-token-pending"), { recursive: true });
    fs.writeFileSync(path.join(d, "verdicts", `${sha}.json`), '{"verdict":"PASS","summary":"ok","findings":[]}');
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.equal(r.code, 0, r.out);
    assert.equal(M.app.tokenReqs.length, 0, `no exchange without the write-ahead record: ${r.out}`);
    assert.match(r.out, /cannot write the pending token record; not minting/);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, 0);
    fs.rmSync(path.join(w, "app-token-pending"), { recursive: true });
    fs.rmSync(path.join(w, "app-token-live-until"), { force: true });   // the fold recorded the malformed record as live
    // A complete 4xx answer proves no token was issued: the record is cleared and nothing is held back.
    const pendingAt = path.join(w, "app-token-pending");
    reset(); M.green = true; M.prs = [prObj(386, sha)]; M.app.refuseToken = true; M.app.pendingAt = pendingAt; M.app.pendingSeen = [];
    await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.ok(M.app.tokenReqs.length >= 1, "the exchange was attempted");
    assert.ok(M.app.pendingSeen.length >= 1 && M.app.pendingSeen.every(Boolean), "the pending record was on disk when the exchange arrived");
    assert.ok(!fs.existsSync(pendingAt), "a refused exchange leaves no pending record");
    // A normal mint and confirmed revoke leave no record either; the record was written ahead of every exchange.
    reset(); M.green = true; M.prs = [prObj(386, sha)]; M.app.pendingAt = pendingAt; M.app.pendingSeen = [];
    const r3 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.ok(M.app.pendingSeen.length >= 1 && M.app.pendingSeen.every(Boolean), `written ahead: ${r3.out}`);
    assert.ok(fs.existsSync(path.join(w, `${sha}.published`)), r3.out);
    assert.ok(!fs.existsSync(path.join(w, "app-token-pending")) && !fs.existsSync(path.join(w, "app-token-live-until")), r3.out);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
