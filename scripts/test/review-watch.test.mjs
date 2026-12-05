// DEVOS-105 review watcher heartbeat (docs/modules/review-watch.md v1.2.0) against a mock GitHub API.
import net from "node:net";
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
const reset = () => (M = { reqs: [], runDrop: null, runRewrite: null, statuses: [], failStatus: false, failMain: false, hangMain: false, prs: [], green: false, comments: [], runsDelayMs: 0, hangComment: false, failCommentsGet: false, manyComments: false, runs: null, reruns: [], failedOnlyReruns: [], failRerun: false, runState: null, runsTotal: null, runsOnePage: false, runsRewrite: null, clock: null, failStatusStored: false, hangStatusStored: false, refuseStatus: false, hide: 0, failCombined: false, combinedBody: null, noDate: false, dateHeader: null, truncStatus: false });

before(async () => {
  reset();
  srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      // a0b-3 (rule 23): GitHub's clock is M.clock (epoch seconds) when set; every answer carries it as its Date header.
      const now = () => (M.clock ?? Math.floor(Date.now() / 1000));
      const hdr = () => (M.noDate ? {} : { date: M.dateHeader ?? new Date(now() * 1000).toUTCString() });
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json", ...hdr() }); res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };  // rule 47: a Buffer is sent as raw bytes
      if (M.noDate) res.sendDate = false;
      M.reqs.push(`${req.method} ${url.pathname}`);  // DEVOS-280: every request, before the auth check
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "bad credentials" });
      const p = url.pathname;
      if (p === "/repos/kkarnati1980/devos/pulls") return send(200, M.prs);
      if (p === "/repos/kkarnati1980/devos/commits/main" && M.hangMain) return; // never answers
      if (p === "/repos/kkarnati1980/devos/commits/main") return M.failMain ? send(502, {}) : send(200, { sha: M.mainSha ?? MAIN });
      if (p === "/repos/kkarnati1980/devos/actions/runs") {
        // PR331-r4-1: every run carries the head_sha it was asked for, as GitHub's filter does, unless the test sets the key.
        const hs = url.searchParams.get("head_sha");
        if (M.runsDelayMs) { const d = M.runsDelayMs; return void setTimeout(() => send(200, { total_count: 1, workflow_runs: [{ id: 401, workflow_id: 1, path: ".github/workflows/ci.yml", head_sha: hs, created_at: "2026-11-11T00:00:00Z", status: "completed", conclusion: "success" }] }), d); }
        const runsFor = () => M.runs.map((r) => ("head_sha" in r ? r : { ...r, head_sha: hs }));  // per answer; M.runs is shared
        if (M.runs) {   // paginated as GitHub does, with total_count (PR331-r1-1); M.runsTotal overrides the total
          const per = Number(url.searchParams.get("per_page") || 30), page = Number(url.searchParams.get("page") || 1);
          // A2 pre-review: M.runsRewrite edits the raw JSON text, so a test can send a number GitHub could write as 100E1.
          const raw = (o) => send(200, M.runsRewrite ? M.runsRewrite(JSON.stringify(o)) : o);
          if (M.runsOnePage) return raw({ total_count: M.runsTotal ?? M.runs.length, workflow_runs: runsFor() }); // PR331-r3-1: ignores per_page
          return raw({ total_count: M.runsTotal ?? M.runs.length, workflow_runs: runsFor().slice((page - 1) * per, page * per) });
        }
        return send(200, { total_count: 1, workflow_runs: [M.green
          ? { id: 401, workflow_id: 1, path: ".github/workflows/ci.yml", head_sha: hs, created_at: "2026-11-11T00:00:00Z", status: "completed", conclusion: "success" }
          : { id: 401, workflow_id: 1, path: ".github/workflows/ci.yml", head_sha: hs, created_at: "2026-11-11T00:00:00Z", status: "in_progress", conclusion: null }] });
      }
      const rr = p.match(/^\/repos\/kkarnati1980\/devos\/actions\/runs\/(\d+)\/rerun$/);
      const rf = p.match(/^\/repos\/kkarnati1980\/devos\/actions\/runs\/(\d+)\/rerun-failed-jobs$/);
      // DEVOS-243: a failed-jobs-only re-run would reuse kk-answers' old output; record it so a test can refuse it.
      if (rf && req.method === "POST") { M.failedOnlyReruns.push(Number(rf[1])); return send(201, {}); }
      const rg = p.match(/^\/repos\/kkarnati1980\/devos\/actions\/runs\/(\d+)$/);
      if (rg && req.method === "GET") {
        const id = Number(rg[1]);
        const st = (M.runState && M.runState[id]) || (M.reruns.includes(id) ? ["in_progress", null] : ["completed", "failure"]);
        // Rule 37 (B2b): run_attempt goes up by one with every accepted re-run, as on GitHub.
        const run = { id, status: st[0], conclusion: st[1], run_attempt: 1 + M.reruns.filter((x) => x === id).length };
        if (M.runDrop) { delete run[M.runDrop]; M.runDrop = null; } // a1-1a-i-B1 (rule 41): one incomplete answer
        return send(200, M.runRewrite ? M.runRewrite(JSON.stringify(run)) : run);   // rules 43, 45, 47: raw answer text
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
        if (M.refuseStatus) return send(422, { message: "refused" });
        M.statuses.push({ sha: st[1], creator: { login: "kkarnati1980" }, ...JSON.parse(body), created_at: new Date(now() * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") });
        if (M.hangStatusStored) return; // stored, but the answer never arrives (PR319-r1, r4)
        // PR338-r4-1: stored and answered 201, but the body is cut short (curl exits 18).
        if (M.truncStatus) { res.writeHead(201, { "content-type": "application/json", "content-length": "100", ...hdr() }); res.write("{}"); return void setTimeout(() => res.destroy(), 50); }
        if (M.failStatusStored) return send(502, {}); // stored, then a gateway error (PR319-r2, r5)
        return send(201, {});
      }
      // Rule 37 (B2b, PR326-r2-1): the commit's status list, newest first, with each status's creator, paged as on
      // GitHub (per_page/page), so a read must go past page 1 (rule 40 b).
      const sl = p.match(/^\/repos\/kkarnati1980\/devos\/commits\/([0-9a-f]{40})\/statuses$/);
      if (sl && req.method === "GET") {
        if (M.failCombined) return send(502, {});
        const pg = Number(url.searchParams.get("page") || 1), pp = Number(url.searchParams.get("per_page") || 30);
        return send(200, M.statuses.filter((x) => x.sha === sl[1]).reverse().slice((pg - 1) * pp, pg * pp)
          .map((x) => x.__raw ?? ({ context: x.context, state: x.state, description: x.description, creator: x.creator, created_at: x.created_at })));
      }
      const cs = p.match(/^\/repos\/kkarnati1980\/devos\/commits\/([0-9a-f]{40})\/status$/);
      if (cs && req.method === "GET") {
        if (M.failCombined) return send(502, {});
        // The newest status per context; a stored write GitHub still hides (M.hide reads left) is not shown (PR319-r5).
        const vis = M.statuses.filter((x) => x.sha === cs[1]).slice(0, M.hide > 0 ? -1 : undefined);
        const newest = new Map(); for (const x of vis) newest.set(x.context, x);
        const list = [...newest.values()].reverse().map((x) => ({ context: x.context, state: x.state, description: x.description, created_at: x.created_at }));
        const per = Number(url.searchParams.get("per_page") || 30), page = Number(url.searchParams.get("page") || 1);
        if (M.combinedBody !== null) return send(200, M.combinedBody);
        if (M.hide > 0 && vis.length < M.statuses.filter((x) => x.sha === cs[1]).length) M.hide--; // one tick's read
        return send(200, { state: "success", total_count: list.length, statuses: list.slice((page - 1) * per, page * per) });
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

function tick(args = [], env = {}, timeout = 0) {
  return new Promise((resolve) => {
    execFile("bash", [WATCH, ...args], {
      timeout, killSignal: "SIGKILL",
      env: { ...process.env, GITHUB_API: `http://127.0.0.1:${port}`, DEVOS_DIR: dir, REVIEW_RUNNER: "/bin/false", ...env },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
  });
}
const beats = () => M.statuses.filter((s) => s.context === "codex-review-watch");
const W = () => path.join(dir, "watch");
const OLDSTATE = ["heartbeat.last", "heartbeat.state"];
const clear = () => { for (const f of OLDSTATE) fs.rmSync(path.join(W(), f), { recursive: true, force: true }); };
const noHbFiles = (label) => { for (const f of OLDSTATE) assert.equal(fs.existsSync(path.join(W(), f)), false, `${label}: ${f} is never written (rule 23)`); };
const T0 = 1796000000; // a fixed GitHub time (epoch seconds) for the rule 23 cases

test("HB1 a tick posts one heartbeat on main with counts; the next tick within the interval posts none", async () => {
  reset(); clear(); M.clock = T0;
  M.prs = [{ number: 7, draft: false, user: { login: "kkarnati1980" }, head: { sha: PR_SHA, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/M2.3.md" }];
  const r1 = await tick();
  assert.equal(r1.code, 0, r1.out);
  assert.equal(beats().length, 1);
  assert.equal(beats()[0].sha, MAIN);
  assert.equal(beats()[0].state, "success");
  assert.match(beats()[0].description, /^alive at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ, 1 open PRs, 1 waiting for green CI$/);
  assert.ok(!r1.out.includes(TOKEN));
  M.clock = T0 + 3599;
  const r2 = await tick();
  assert.equal(r2.code, 0, r2.out);
  assert.equal(beats().length, 1, "no second heartbeat inside the interval (GitHub's clock)");
  M.clock = T0 + 3600;
  const r3 = await tick();
  assert.equal(r3.code, 0);
  assert.equal(beats().length, 2, "a new heartbeat once the default interval has passed");
  noHbFiles("HB1");
});

test("HB2 a failed heartbeat never fails the tick and is retried on the next one", async () => {
  reset(); clear(); M.clock = T0;
  M.failStatus = true;
  const r1 = await tick();
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /heartbeat: post failed/);
  assert.ok(!r1.out.includes(TOKEN));
  M.failStatus = false; M.failMain = true;
  const r2 = await tick();
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /heartbeat: cannot read main/);
  M.failMain = false; M.hangMain = true;
  const t0 = Date.now();
  const r3 = await tick([], { GH_TIMEOUT: "2" });
  assert.equal(r3.code, 0, r3.out);
  assert.ok(Date.now() - t0 < 15000, "a GitHub call that never answers is cut off");
  assert.match(r3.out, /heartbeat: cannot read main/);
  M.hangMain = false; M.failCombined = true;
  const r4 = await tick();
  assert.equal(r4.code, 0, r4.out);
  assert.match(r4.out, /cannot read main's heartbeat statuses; not posting/);
  assert.equal(M.statuses.length, 0, "a failed read posts nothing");
  M.failCombined = false;
  await tick();
  assert.equal(beats().length, 1, "retried on the next tick (AT16)");
  noHbFiles("HB2");
});

test("HB3 --dry-run posts nothing and writes no heartbeat state; the token never appears in output", async () => {
  reset(); clear();
  const r = await tick(["--dry-run"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /WOULD post heartbeat/);
  assert.equal(M.statuses.length, 0);
  assert.ok(!M.reqs.some((q) => /\/commits\//.test(q)), "a --dry-run heartbeat reads nothing (rule 23)");
  noHbFiles("HB3");
  assert.ok(!r.out.includes(TOKEN));
});

test("HB4 (rule 23, AT16) a refused (4xx) or 500 post leaves nothing on main, so the very next tick posts again", async () => {
  reset(); clear(); M.clock = T0;
  M.refuseStatus = true;
  const r1 = await tick();
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /heartbeat: post failed/);
  M.refuseStatus = false; M.clock = T0 + 180;
  await tick();
  assert.equal(beats().length, 1, "retried on the next tick");
});

test("HB5 (rule 23; PR319-r1, r4) a post GitHub stored whose answer never came is found by the next read: one beat per interval", async () => {
  reset(); clear(); M.clock = T0;
  M.hangStatusStored = true;
  const r1 = await tick([], { GH_TIMEOUT: "2" });
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /heartbeat: post failed/);
  M.hangStatusStored = false;
  for (const dt of [180, 360, 3599]) { M.clock = T0 + dt; await tick(); }
  assert.equal(beats().length, 1, "the stored post counts; nothing more inside the interval");
});

test("HB6 (rule 23; PR319-r2, r5) a stored post answered by a gateway 502 is found by the next read: one beat per interval", async () => {
  reset(); clear(); M.clock = T0;
  M.failStatusStored = true;
  const r1 = await tick();
  assert.equal(r1.code, 0, r1.out);
  M.failStatusStored = false;
  for (const dt of [180, 360]) { M.clock = T0 + dt; await tick(); }
  assert.equal(beats().length, 1);
});

test("HB7 (rule 23's stated bound; PR319-r5) a stored write GitHub shows late gives at most one extra beat", async () => {
  reset(); clear(); M.clock = T0;
  M.failStatusStored = true; M.hide = 1;   // stored, answered 502, and hidden from the next tick's read
  await tick();
  M.failStatusStored = false;
  for (const dt of [180, 360, 540]) { M.clock = T0 + dt; await tick(); }
  assert.equal(beats().length, 2, "one extra beat while GitHub hid the stored write, then none");
});

test("HB8 (rule 23; PR319-r3, r4, r5, the v1.6.0 upgrade) old or broken heartbeat files are ignored and never written", async () => {
  for (const seed of [
    () => fs.writeFileSync(path.join(W(), "heartbeat.last"), "9999999999"),          // v1.6.0 file, time in the future
    () => fs.writeFileSync(path.join(W(), "heartbeat.last"), String(T0)),            // v1.6.0 file, "just posted"
    () => fs.writeFileSync(path.join(W(), "heartbeat.state"), "7 pending 1\n"),      // a #319 record
    () => fs.mkdirSync(path.join(W(), "heartbeat.state")),                            // a directory record
  ]) {
    reset(); clear(); M.clock = T0;
    fs.mkdirSync(W(), { recursive: true, mode: 0o700 });
    seed();
    const snap = OLDSTATE.map((f) => { const q = path.join(W(), f); return fs.existsSync(q) ? fs.statSync(q).mtimeMs + ":" + (fs.statSync(q).isFile() ? fs.readFileSync(q, "utf8") : "dir") : null; });
    await tick();
    assert.equal(beats().length, 1, "due by GitHub alone: nothing on main");
    M.clock = T0 + 180; await tick();
    assert.equal(beats().length, 1, "not due by GitHub alone: one inside the interval");
    const after = OLDSTATE.map((f) => { const q = path.join(W(), f); return fs.existsSync(q) ? fs.statSync(q).mtimeMs + ":" + (fs.statSync(q).isFile() ? fs.readFileSync(q, "utf8") : "dir") : null; });
    assert.deepEqual(after, snap, "old heartbeat files are left exactly as they were");
  }
  clear();
});

test("HB9 (rule 23) a local clock step either way changes nothing: the interval and the published time are GitHub's", async () => {
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-date-"));
  const real = execFileSync("bash", ["-c", "command -v date"]).toString().trim();
  fs.writeFileSync(path.join(shim, "date"), `#!/bin/bash
for a in "$@"; do case "$a" in -d|-d*|--date*) exec ${real} "$@";; esac; done
exec ${real} -d "@$(( $(${real} +%s) + \${DATE_SHIFT:-0} ))" "$@"
`, { mode: 0o755 });
  try {
    for (const shift of ["-86400", "86400"]) {
      reset(); clear(); M.clock = T0;
      const env = { PATH: `${shim}:${process.env.PATH}`, DATE_SHIFT: shift };
      await tick([], env);
      assert.equal(beats().length, 1, `shift ${shift}: first beat`);
      // PR321-r2-1: the published "alive at" is GitHub's time, not the stepped local clock.
      const iso = (t) => new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
      assert.match(beats()[0].description, new RegExp(`^alive at ${iso(T0)}, `), `shift ${shift}: published time`);
      M.clock = T0 + 180; await tick([], env);
      assert.equal(beats().length, 1, `shift ${shift}: none inside GitHub's interval`);
      M.clock = T0 + 3600; await tick([], env);
      assert.equal(beats().length, 2, `shift ${shift}: one after GitHub's interval`);
    }
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
});

test("HB10 (rule 20/23/25) an unprovable read posts nothing: a total the same answer contradicts, over 100 contexts, malformed list, bad created_at, no Date", async () => {
  const ok = (st) => ({ state: "success", total_count: st.length, statuses: st });
  const ours = (o) => ({ context: "codex-review-watch", description: "alive at 2026-12-01T00:00:00Z, 0 open PRs, 0 waiting for green CI", created_at: "2026-12-01T00:00:00Z", ...o });
  const cases = [
    ["total not a number", { combinedBody: { total_count: "1", statuses: [ours({})] } }],
    ["two JSON values", { combinedBody: '{"total_count":0,"statuses":[]}{"total_count":0,"statuses":[]}' }],
    ["list short of its own total", { combinedBody: { total_count: 2, statuses: [ours({})] } }],
    ["a total of 1 with an empty list (PR321-r1-1)", { combinedBody: { total_count: 1, statuses: [] } }],
    ["a list longer than its own total", { combinedBody: { total_count: 0, statuses: [ours({})] } }],
    ["more than 100 contexts: a second page would be needed (rule 25)", { combinedBody: { total_count: 101, statuses: Array.from({ length: 101 }, (_, i) => ({ context: `ci/${i}`, created_at: "2026-12-01T00:00:00Z" })) } }],
    ["statuses null", { combinedBody: { total_count: 0, statuses: null } }],
    ["no statuses field", { combinedBody: { total_count: 0 } }],
    ["entry not an object", { combinedBody: ok(["x"]) }],
    ["ours without created_at", { combinedBody: ok([ours({ created_at: null })]) }],
    ["ours with a non-ISO created_at", { combinedBody: ok([ours({ created_at: "yesterday" })]) }],
    ["ours with a created_at ending in a newline (PR320-r1-1)", { combinedBody: ok([ours({ created_at: "2026-12-01T00:00:00Z\n" })]) }],
    ["ours with a created_at holding a control character", { combinedBody: ok([ours({ created_at: "2026-12-01T00:00:00Z\r" })]) }],
    ["ours with another description", { combinedBody: ok([ours({ description: "alive" })]) }],
    ["ours with a two-line description", { combinedBody: ok([ours({ description: "alive at 2026-12-01T00:00:00Z, 0 open PRs, 0 waiting for green CI\nx" })]) }],
    ["a context twice", { combinedBody: ok([ours({}), ours({})]) }],
    ["two contexts equal but for case (PR320-r5-1)", { combinedBody: ok([ours({}), ours({ context: "Codex-Review-Watch" })]) }],
    ["a case variant of ours is ours, and is checked (PR320-r5-1)", { combinedBody: ok([ours({ context: "Codex-Review-Watch", created_at: null })]) }],
    ["no Date header", { noDate: true }],
    ["a Date header of another shape", { dateHeader: "2026-12-01 00:00:00" }],
    ["a Date header with the wrong weekday (PR320-r2-1)", { dateHeader: "Mon, 04 Dec 2026 12:00:00 GMT" }],
    ["a Date header on 31 Feb", { dateHeader: "Tue, 31 Feb 2026 12:00:00 GMT" }],
    ["ours with a created_at on 31 Feb", { combinedBody: ok([ours({ created_at: "2026-02-31T00:00:00Z" })]) }],
    ["ours with a created_at at 24:00", { combinedBody: ok([ours({ created_at: "2026-12-01T24:00:00Z" })]) }],
  ];
  for (const [label, set] of cases) {
    reset(); clear(); M.clock = T0; Object.assign(M, set);
    const r = await tick();
    assert.equal(r.code, 0, `${label}: ${r.out}`);
    assert.equal(M.statuses.length, 0, `${label}: nothing posted`);
    assert.match(r.out, /not posting/, label);
  }
  reset(); clear(); M.clock = T0; M.mainSha = MAIN + "\n";   // PR320-r1-1 applied to main's sha
  const rm = await tick();
  assert.match(rm.out, /heartbeat: (cannot read main|bad main sha)/);
  assert.equal(M.statuses.length, 0, "a main sha ending in a newline is not proved");
  reset(); clear(); M.clock = T0 + 60;   // PR320-r5-1: a fresh heartbeat under a case variant is ours, so none is due
  M.combinedBody = ok([ours({ context: "CODEX-REVIEW-WATCH", created_at: new Date(T0 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") })]);
  await tick();
  assert.equal(beats().length, 0, "a case-variant heartbeat 60 s old is not missing");
  reset(); clear(); M.clock = T0;
  M.combinedBody = ok([]);
  await tick();
  assert.equal(beats().length, 1, "a real empty list is a success: due");
});

test("HB12 (pre-review 1, rule 25) HEARTBEAT_SECONDS below 600 counts as 600; ours is found among 99 other contexts (one read of 100)", async () => {
  for (const v of ["0", "1", "599", "0600"]) {
    reset(); clear(); M.clock = T0;
    for (let i = 0; i < 99; i++) M.statuses.push({ sha: MAIN, context: `ci/${i}`, state: "success", description: null, created_at: "2026-12-01T00:00:00Z" });
    const env = { HEARTBEAT_SECONDS: v };
    await tick([], env);
    assert.equal(beats().length, 1, `${v}: first beat`);
    M.clock = T0 + 599; await tick([], env);
    assert.equal(beats().length, 1, `${v}: none before 600 s`);
    M.clock = T0 + 600; await tick([], env);
    assert.equal(beats().length, 2, `${v}: one at 600 s`);
  }
  // Rule 25: 150 contexts need a second page, so the read is unprovable and nothing is posted.
  reset(); clear(); M.clock = T0;
  for (let i = 0; i < 150; i++) M.statuses.push({ sha: MAIN, context: `ci/${i}`, state: "success", description: null, created_at: "2026-12-01T00:00:00Z" });
  const r = await tick();
  assert.equal(beats().length, 0, "over 100 contexts: not posted");
  assert.match(r.out, /not posting/);
});

test("HB13 (rule 24 a; PR320-r3-1, r4-1) curl parses GitHub's headers: an earlier block, a trailer, two Dates or none give no time", async () => {
  // A raw HTTP/1.1 server, so the answer's exact bytes are under test. gh_api and hb_gh_now are the script's own.
  const raw = (reply) => new Promise((resolve) => {
    const s = net.createServer((c) => { c.once("data", () => { c.end(reply); }); });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const run = async (reply) => {
    const s = await raw(reply);
    const h = `set -uo pipefail
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
log(){ :; }; GH_TIMEOUT=5; API="http://127.0.0.1:${s.address().port}"; : > "$TMP/auth"
eval "$(sed -n '/^cap() {/,/^}/p; /^gh_api() {/,/^}/p; /^hb_gh_now() {/,/^}/p' scripts/review/review-watch.sh)"
gh_api GET /x >/dev/null || { echo "fail-call"; exit 0; }
if hb_gh_now; then echo "ok $HB_NOW"; else echo fail; fi
`;
    // execFile, not execFileSync: the raw server answers on this process's event loop.
    try { return await new Promise((ok, no) => execFile("bash", ["-c", h], { cwd: ROOT, timeout: 15000 }, (e, out) => (e ? no(e) : ok(out.toString().trim())))); }
    finally { s.close(); }
  };
  const D = "Fri, 04 Dec 2026 12:00:00 GMT", E = String(Date.UTC(2026, 11, 4, 12) / 1000);
  const body = "Content-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
  assert.equal(await run(`HTTP/1.1 200 OK\r\ndate: ${D}\r\n${body}`), `ok ${E}`, "one Date, lower-case name");
  assert.equal(await run(`HTTP/1.1 100 Continue\r\nDate: ${D}\r\n\r\nHTTP/1.1 200 OK\r\n${body}`), "fail", "an earlier block's Date is never used");
  assert.equal(await run(`HTTP/1.1 200 OK\r\nDate: ${D}\r\nDate: ${D}\r\n${body}`), "fail", "two Dates");
  assert.equal(await run(`HTTP/1.1 200 OK\r\nDate: Fri, 04 Dec 2026\r\n 12:00:00 GMT\r\n${body}`), `ok ${E}`, "a folded Date is joined by curl into its real value (PR320-r3-1)");
  assert.equal(await run(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nTrailer: Date\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\nDate: ${D}\r\n\r\n`), "fail", "a trailer's Date (PR320-r4-1)");
  assert.equal(await run(`HTTP/1.1 200 OK\r\n${body}`), "fail", "no Date");
  // Pre-review 1: a 2xx answer cut short (Content-Length overstated) is a failed call, whatever its code says.
  assert.equal(await run(`HTTP/1.1 200 OK\r\nDate: ${D}\r\nContent-Length: 50\r\nConnection: close\r\n\r\n[]`), "fail-call", "a cut-short 2xx body");
});

test("HB11 (rule 23) the heartbeat POST's time limit is at most 60 s, whatever GH_TIMEOUT is", () => {
  const src = fs.readFileSync(WATCH, "utf8");
  const hb = src.slice(src.indexOf("\nheartbeat() {"), src.indexOf("\nheartbeat || true"));
  const cap = hb.indexOf('local GH_TIMEOUT=$(( GH_TIMEOUT < 60 ? GH_TIMEOUT : 60 ))');
  assert.ok(cap > 0 && cap < hb.indexOf('gh_api POST'), "the cap is set before the POST");
  assert.ok(!/heartbeat\.(last|state)/.test(hb.replace(/^\s*#.*$/gm, "")), "heartbeat() names no state file");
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
eval "$(sed -n '/^cap() {/,/^}/p; /^gh_all() {/,/^}/p' scripts/review/review-watch.sh)"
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


// Rule 20 (Codex PR314-r5-1): a 2xx page whose list is missing, null or not an array is a failed read, for every caller.
const RULE20_HARNESS = (body) => `set -euo pipefail
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
log(){ echo "$*" >&2; }
gh_api(){ printf '%s' '${body}'; }
eval "$(sed -n '/^cap() {/,/^}/p; /^gh_all() {/,/^}/p' scripts/review/review-watch.sh)"
if out="$(gh_all "/repos/x/commits/abc/status?x=1" statuses)"; then echo "ok $out"; else echo "failed"; fi
if out="$(gh_all "/repos/x/pulls?state=open" '')"; then echo "ok $out"; else echo "failed"; fi
`;
test("AT14 (rule 20, Codex PR314-r5-1): gh_all fails a page whose list is missing, null or not an array; a real empty list is fine", () => {
  const run = (body) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "rw-"));
    const f = path.join(d, "r.sh");
    fs.writeFileSync(f, RULE20_HARNESS(body));
    try { return execFileSync("bash", [f], { cwd: ROOT, encoding: "utf8" }).trim().split("\n"); } finally { fs.rmSync(d, { recursive: true, force: true }); }
  };
  for (const body of ['{"sha":"abc"}', '{"statuses":null}', '{"statuses":{"n":1}}', '{"statuses":"x"}', '{"statuses":[1]} {"statuses":[2]}']) {
    assert.equal(run(body)[0], "failed", `keyed ${body}`);
  }
  assert.equal(run('{"statuses":[]}')[0], "ok []", "a real empty keyed list is a success");
  for (const body of ['null', '{"a":1}', '"x"', '[1] [2]']) assert.equal(run(body)[1], "failed", `top-level ${body}`);
  assert.equal(run('[]')[1], "ok []", "a real empty top-level list is a success");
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
  for (const later of ['"$draft" == "true"', "published \"$sha\"", 'msg_ok "$sha"', '"$VDIR/$sha.json"', "cands+="]) assert.ok(t < at(later), later);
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
  fs.writeFileSync(path.join(ws, `${sha("b")}.green`), String(now - 3000) + "\n"); // #8 waited longest
  fs.writeFileSync(path.join(ws, `${sha("e")}.green`), String(now - 2000) + "\n");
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
  fs.writeFileSync(path.join(ws, `${sha("3")}.green`), String(now + 86400) + "\n");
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

  fs.writeFileSync(RA, String(now() - 1) + "\n");
  const t3 = now();
  await tick([], { REVIEW_RUNNER: failing });
  assert.deepEqual(runs(), ["PR41-r1", "PR41-r1"], "the retry keeps the label");
  const ra2 = Number(fs.readFileSync(RA, "utf8"));
  assert.ok(ra2 >= t3 + 1200 && ra2 <= now() + 1200, "the back-off doubles");
  assert.match(st().at(-1).description, /attempt 2 of 3/);

  fs.writeFileSync(RA, String(now() - 1) + "\n");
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
  fs.writeFileSync(path.join(ws, `${sha}.retry_at`), String(Math.floor(Date.now() / 1000) + 99999) + "\n");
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

// a1-1a-i-B1 (DEVOS-280, the rerun_cigate half of rules 41, 43, 45 and 47; first part of the #335 split): the ci-gate
// run read before a re-run is a proof only when it is read whole. Every case below fails on main 57653014.
test("AT22 (a1-1a-i-B1, rules 41, 43, 45 and 47): the ci-gate re-run reads back the run it asked for, whole; anything else is read again", async () => {
  const FG = ".github/workflows/floor-guard.yml", CG = ".github/workflows/ci-gate.yml";
  const keep = path.join(dir, "runner-b1.sh");
  fs.writeFileSync(keep, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "ok. FLOOR-GUARD KEEP fg-0123456789 a.js:7 build step only", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const setup = (s, n) => {
    reset(); clear(); fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
    M.runs = [{ id: 501, workflow_id: 2, path: FG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" },
      { id: 777, workflow_id: 3, path: CG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" }];
    M.prs = [{ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha: s, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  };
  const done = (s) => fs.existsSync(path.join(W(), `${s}.cigate-rerun`));
  // Each refused answer: no POST and not marked done; the complete answer on the next tick re-runs run 777 once.
  const cases = [
    ["no status key", () => { M.runDrop = "status"; }, /not a complete answer/],
    ["no conclusion key", () => { M.runDrop = "conclusion"; }, /not a complete answer/],
    ["an empty conclusion", () => { M.runState = { 777: ["completed", ""] }; }, /not a complete answer/],
    ["an undocumented status", () => { M.runState = { 777: ["done", "failure"] }; }, /not a complete answer/],
    ["another run's answer (rule 43)", () => { M.runRewrite = (t) => t.replace('"id":777', '"id":778'); }, /not a complete answer/],
    ["the id written 777.0 (rule 45)", () => { M.runRewrite = (t) => t.replace('"id":777', '"id":777.0'); }, /not a complete answer/],
    ["a list instead of one run", () => { M.runRewrite = (t) => `[${t}]`; }, /not a complete answer/],
    ["a repeated conclusion (rule 47)", () => { M.runRewrite = (t) => t.replace('"conclusion":"failure"', '"conclusion":"success","conclusion":"failure"'); }, /ci-gate run 777 is not strict JSON \(rule 47\)/],
    ["an integer literal beyond IEEE double (rule 47)", () => { M.runRewrite = (t) => t.replace('"id":777', '"x":1' + "0".repeat(400) + ',"id":777'); }, /ci-gate run 777 is not strict JSON \(rule 47\)/],
    ["an unfinished run (rule 41, PR330-r4-1)", () => { M.runState = { 777: ["in_progress", null] }; }, /ci-gate run 777 is 'in_progress null' \(not finished\); read again next tick/],
  ];
  for (const [i, [label, arm, why]] of cases.entries()) {
    const s = ("b1" + i.toString(16).padStart(2, "0")).repeat(10); setup(s, 600 + i);
    arm();
    const r1 = await tick([], { REVIEW_RUNNER: keep });
    assert.equal(r1.code, 0, `${label}: ${r1.out}`);
    assert.match(r1.out, why, `${label}: ${r1.out.slice(-600)}`);
    assert.deepEqual(M.reruns, [], `${label}: no re-run`);
    assert.equal(done(s), false, `${label}: not marked done`);
    M.runRewrite = null; M.runState = null; M.runDrop = null;
    const r2 = await tick([], { REVIEW_RUNNER: "/bin/false" });
    assert.equal(r2.code, 0, `${label}: ${r2.out}`);
    assert.deepEqual(M.reruns, [777], `${label}: the complete answer re-runs once: ${r2.out.slice(-600)}`);
    assert.equal(done(s), true, `${label}: marked done after the POST`);
  }
});

// a1-1a-i-B2a (DEVOS-280, rules 30 and 32-34; first part of the B2 split): checked reads and writes.
test("AT23 (PR323-r3-1, rule 30): a token read that fails after printing the whole token stops the tick before any request", async () => {
  reset(); clear();
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-tr-"));
  try {
    // Stands in for a read error that is reported only after the full value was emitted: the env-value `tr` copies
    // its input and then exits 1. Every other `tr` call runs unchanged.
    const real = execFileSync("sh", ["-c", "command -v tr"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "tr"), `#!/bin/sh\nif [ "$1" = "-d" ] && [ "$2" = '\\r\\n' ]; then ${real} "$@"; exit 1; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /cannot read .*github-review\.env; no status posted this tick/);
    assert.deepEqual(M.reqs, [], "no request of any kind");
    assert.ok(!r.out.includes(TOKEN));
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
});

test("AT23 (rule 30, pre-review a1-1a-i-B M1): a long body of Review-Contract lines never stops the tick; no first match by head -n1", async () => {
  const src = fs.readFileSync(WATCH, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(src, /\|\s*head -n ?1/, "first matches are taken by sed's own q");
  reset(); clear(); fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const runner = path.join(dir, "runner-m1.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  M.green = true;
  const body = "Review-Contract: docs/modules/S4.md\n".repeat(1700);   // about 60 KB, under GitHub's 65,536 limit
  const s1 = "c30d".repeat(10), s2 = "c30e".repeat(10);
  M.prs = [{ number: 601, draft: false, user: { login: "someone-else" }, head: { sha: s1, repo: { full_name: "kkarnati1980/devos" } }, body },
    { number: 602, draft: false, user: { login: "kkarnati1980" }, head: { sha: s2, repo: { full_name: "kkarnati1980/devos" } }, body }];
  const r = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r.code, 0, r.out.slice(-400));
  assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s2}.json`)), true, `the trusted PR is still reviewed: ${r.out.slice(-400)}`);
});

test("AT23 (PR323-r5-1, rule 32): no command substitution is tested inside [[ ]] or (( )); a failing uid read stops the tick", async () => {
  const src = fs.readFileSync(WATCH, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  // a1-1a pre-review 2: any `$(` between `[[` and its `]]` (whatever brackets come between), inside `(( ))`, or as a case word.
  const bad = src.filter((l) => /\[\[(?:(?!\]\]).)*\$\(/.test(l) || /\(\((?:(?!\)\)).)*\$\(/.test(l.replace(/\$\(\(/g, "")) || /\bcase\s+"?\$\(/.test(l));
  assert.deepEqual(bad, [], "every proof value is captured by cap or a checked assignment first");
  assert.ok(!/id -u\)/.test(src.join("\n")), "the uid is read once, by cap");
  // cap never drops the caller's local (a1-1a pre-review 1): a failed capture leaves an outer variable untouched.
  const h = `eval "$(sed -n '/^cap() {/,/^}/p' scripts/review/review-watch.sh)"
v=OUTER; g() { local v=x; cap v false; printf '%s|' "$?" "$v"; cap v echo hi; printf '%s|' "$v"; }; g; printf '%s' "$v"`;
  assert.equal(execFileSync("bash", ["-c", h], { cwd: ROOT, encoding: "utf8" }), "1||hi|OUTER");
  reset(); clear();
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-id-"));
  try {
    // `id -u` prints the right uid and then exits 1: the tick must stop, never compare the printed value.
    const real = execFileSync("sh", ["-c", "command -v id"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "id"), `#!/bin/sh\nif [ "$1" = "-u" ]; then ${real} -u; exit 1; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /cannot read the watcher's uid; no status posted this tick/);
    assert.deepEqual(M.reqs, [], "no request of any kind");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
});

test("AT23 (PR324-r2, rule 33): no proof by grep -q or by a command embedded in a larger string; a failing heartbeat date posts nothing", async () => {
  const src = fs.readFileSync(WATCH, "utf8").split("\n").filter((l) => !/^\s*#/.test(l));
  assert.deepEqual(src.filter((l) => /grep -[A-Za-z]*q/.test(l)).map((l) => l.trim()),
    ['if grep -q "another review is running" "$TMP/run.safe"; then'], "the only grep -q holds a review back");
  // An assignment whose value has text before a command substitution (log() aside) discards that command's status.
  const emb = src.filter((l) => !/^\s*log\(\)/.test(l) && /\b[A-Za-z_][A-Za-z0-9_]*="(?:[^"$]|\$[A-Za-z_{])+\$\(/.test(l));
  assert.deepEqual(emb, []);
  reset(); clear();
  const control = await tick([]);
  assert.equal(control.code, 0, control.out);
  assert.equal(beats().length, 1, "control: the heartbeat is due and posts");
  reset(); clear();
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-date-"));
  try {
    const real = execFileSync("sh", ["-c", "command -v date"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "date"), `#!/bin/sh\ncase "$*" in *"+%FT%TZ"*@*|*@*"+%FT%TZ"*) ${real} "$@"; exit 1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.match(r.out, /heartbeat: cannot format GitHub's time; not posting/, r.out);
    assert.equal(beats().length, 0, "no heartbeat from a failed date");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
});

test("AT23 (PR324-r3-1, rule 34): a page-length read that prints a short count and fails never ends the PR list early", async () => {
  reset(); clear();
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-jq-"));
  try {
    const real = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "jq"), `#!/bin/sh\nif [ "$1" = "length" ]; then case "$2" in */page.*) echo 50; exit 1;; esac; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /cannot list PRs/, r.out);
    assert.deepEqual(M.reqs.filter((q) => !q.startsWith("GET ")), [], "no write of any kind");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  const src = fs.readFileSync(WATCH, "utf8");
  const body = src.slice(src.indexOf("gh_all() {"), src.indexOf("\n}\n", src.indexOf("gh_all() {")));
  assert.match(body, /local rc=0; cat "\$acc" \|\| rc=\$\?\n  rm -f "\$acc" "\$chunk"; return "\$rc"/, "the result's status is cat's");
});

test("AT23 (PR324-r4 sweep, rule 34): a verdict message that cannot be built publishes nothing, and the next tick rebuilds and publishes it once", async () => {
  reset(); clear();
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const sha = "7e".repeat(20);
  M.green = true;
  M.prs = [{ number: 140, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const runner = path.join(dir, "runner-vm.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-vm-"));
  try {
    const real = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "jq"), `#!/bin/sh\nif [ "$1" = "-r" ] && [ "$2" = ".summary" ]; then printf 'fine'; exit 1; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r1 = await tick([], { REVIEW_RUNNER: runner, PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r1.code, 0, r1.out);
    assert.match(r1.out, /cannot read the stored summary/, r1.out);
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.state === "success"), "no PASS status from a message that was not built");
    assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.msg`)), "no partial message is left");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  const r2 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /stored verdict published/, r2.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "success").length, 1);
  assert.equal(M.comments.filter((c) => String(c.body ?? c).includes(sha)).length, 1, "one verdict comment");
});

test("AT23 (Codex PR338-r1-1, rule 36 listing): a stored verdict whose message failed is published by the drain after its PR closed", async () => {
  reset(); clear();
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const sha = "3c".repeat(20);
  M.green = true;
  M.prs = [{ number: 141, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const runner = path.join(dir, "runner-dr.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-dr-"));
  try {
    const real = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "jq"), `#!/bin/sh\nif [ "$1" = "-r" ] && [ "$2" = ".summary" ]; then exit 1; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r1 = await tick([], { REVIEW_RUNNER: runner, PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r1.code, 0, r1.out);
    assert.match(r1.out, /verdict stored; publication retried next tick/, r1.out);
    assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.msg`)), "no message was written");
    assert.ok(fs.existsSync(path.join(dir, "watch", `${sha}.pr`)), "the PR number is recorded");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  M.prs = [];   // the PR closed before the next tick: only the drain can reach this SHA
  const r2 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /publication completed \(no longer the PR head\)/, r2.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "success").length, 1);
  const posted = M.comments.filter((c) => c.pr === 141 && String(c.body).includes(sha));
  assert.equal(posted.length, 1, "one verdict comment, on the recorded PR");
  assert.match(posted[0].body, /Codex review PR141-r1/, "the recorded label is used");
  const r3 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r3.code, 0, r3.out);
  assert.equal(M.comments.filter((c) => String(c.body).includes(sha)).length, 1, "published once");
});

test("AT23 (Codex PR338-r1-2, rule 34): a comment lookup whose jq fails is unreadable (2), never 'not posted', so nothing is posted twice", async () => {
  reset(); clear();
  M.green = true;
  const sha = "4d".repeat(20);
  M.prs = [{ number: 142, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const msg = "### Codex review PR142-r1 — **PASS**\n\n- **Commit:** `" + sha + "`\n";
  fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), msg);
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR142-r1)\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.comment-tried`), "");
  M.comments.push({ pr: 142, user: { login: "kkarnati1980" }, body: msg });   // the timed-out POST that landed
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-ac-"));
  try {
    const real = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "jq"), `#!/bin/sh\nif [ "$1" = "-e" ]; then for a in "$@"; do [ "$a" = "bot" ] && exit 5; done; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /cannot check the PR's comments/, r.out);
    assert.equal(M.comments.length, 1, "no second POST from a failed lookup");
    assert.equal(fs.existsSync(path.join(dir, "watch", `${sha}.commented`)), false);
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /verdict comment already on the PR/, r2.out);
  assert.equal(M.comments.length, 1);
});

test("AT23 (Codex PR338-r1-3, rule 34): a heartbeat whose body write fails posts nothing", async () => {
  reset(); clear();
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-hb-"));
  try {
    const real = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
    // jq prints a complete body and then fails: the write is not proven, so no POST.
    fs.writeFileSync(path.join(shim, "jq"), `#!/bin/sh\nif [ "$1" = "-n" ]; then case "$*" in *codex-review-watch*) ${real} "$@"; exit 1;; esac; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /heartbeat: cannot write the request body; not posting/, r.out);
    assert.equal(beats().length, 0, "no heartbeat from an unproven body");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  assert.equal(beats().length, 1, "the next tick posts");
});

test("AT23 (Codex PR338-r2-1, AT9): a 2xx answer is never turned into a failure by the header store; a failed store leaves no header file", () => {
  const src = fs.readFileSync(WATCH, "utf8");
  const body = src.slice(src.indexOf("gh_api() {"), src.indexOf("\n}\n", src.indexOf("gh_api() {")));
  const code = body.split("\n").filter((l) => !/^\s*#/.test(l));
  const iCode = code.findIndex((l) => /\[\[ "\$code" =~ \^2 \]\] \|\| \{/.test(l));
  const iStore = code.findIndex((l) => /printf '%s' .*> "\$TMP\/resp\.hdr\.json" \|\|/.test(l));
  assert.ok(iCode >= 0 && iStore > iCode, "the headers are stored only after the 2xx check");
  assert.doesNotMatch(code[iStore], /return/, "a failed header store does not fail the request");
  assert.match(code[iStore], /rm -f -- "\$TMP\/resp\.hdr\.json"/, "a failed store removes the file");
});

test("AT23 (Codex PR338-r3-1, rule 50, AT9): a POST GitHub accepted counts as done even when its answer cannot be read locally", async () => {
  reset(); clear();
  M.green = true;
  const sha = "5e".repeat(20);
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [{ number: 143, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), "### Codex review PR143-r1 — **PASS**\n\n- **Commit:** `" + sha + "`\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR143-r1)\n");
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-cat-"));
  try {
    const real = execFileSync("sh", ["-c", "command -v cat"], { encoding: "utf8" }).trim();
    // Only the answers to our POSTs are "{}" in the mock: reading one of them fails.
    fs.writeFileSync(path.join(shim, "cat"), `#!/bin/sh\nif [ "$#" = 1 ] && [ "\${1##*/}" = resp ] && [ "$(${real} "$1")" = "{}" ]; then exit 1; fi\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /cannot read the answer \(accepted by GitHub, kept\)/, r.out);
    assert.ok(fs.existsSync(path.join(dir, "watch", `${sha}.statused`)), "the accepted status is recorded");
    assert.ok(fs.existsSync(path.join(dir, "watch", `${sha}.published`)), "publication is complete");
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review").length, 1, "the status is posted once");
  assert.equal(M.comments.filter((c) => String(c.body).includes(sha)).length, 1, "the comment is posted once");
});

test("AT23 (Codex PR338-r4-1, rule 50, AT9): a status POST answered 2xx whose body is cut short (curl exit 18) is done, never re-posted", async () => {
  reset(); clear();
  M.green = true; M.truncStatus = true;
  const sha = "6f".repeat(20);
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [{ number: 144, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), "### Codex review PR144-r1 — **PASS**\n\n- **Commit:** `" + sha + "`\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR144-r1)\n");
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /curl failed after GitHub answered 201 \(accepted, kept\)/, r.out);
  assert.ok(fs.existsSync(path.join(dir, "watch", `${sha}.statused`)), "the accepted status is recorded");
  M.truncStatus = false;
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review").length, 1, "the status is posted once");
});

test("AT23 (Codex PR338-r3-2 rule 51, PR339-r5-1 rule 53): verdict_msg installs its pair only through rec_pair", () => {
  const src = fs.readFileSync(WATCH, "utf8");
  const body = src.slice(src.indexOf("verdict_msg() {"), src.indexOf("\n}\n", src.indexOf("verdict_msg() {")));
  const code = body.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.match(code, /rec_pair "\$sha" "\$sline" "\$out\.safe"/);
  assert.doesNotMatch(code, /\bmv\b/, "no rename of its own");
  assert.doesNotMatch(code, /\.stage/, "no fixed staging name");
  assert.doesNotMatch(code, /> "\$STATE\//, "no direct write into the state dir");
});

// Rule 52 (design note after PR338-r5): every read of a watcher record is a whole, checked read through rec_line.
function recLine(content) {
  const src = fs.readFileSync(WATCH, "utf8");
  const s = src.indexOf("rec_line() {"), fn = src.slice(s, src.indexOf("\n}\n", s) + 3);
  const f = path.join(dir, "rec-probe");
  fs.rmSync(f, { recursive: true, force: true });
  if (content === "DIR") fs.mkdirSync(f); else if (content !== null) fs.writeFileSync(f, content);
  return execFileSync("bash", ["-c", `${fn}\nrc=0; rec_line v "$1" || rc=$?; printf '%s|%s' "$rc" "$v"`, "_", f], { encoding: "utf8" });
}

test("AT23 (rule 52): rec_line returns a record only when it is one whole newline-terminated line", () => {
  assert.equal(recLine("success Codex PASS (PR1-r1)\n"), "0|success Codex PASS (PR1-r1)");
  assert.equal(recLine("success Codex PASS (PR1-r1)"), "3|", "an unterminated record is refused");
  assert.equal(recLine("a\nb\n"), "3|", "two lines are refused");
  assert.equal(recLine("\n"), "3|", "an empty line is refused");
  assert.equal(recLine("a\tb\n"), "3|", "a control character is refused");
  assert.equal(recLine(""), "3|", "an empty file is refused");
  assert.equal(recLine("DIR"), "1|", "an unreadable record is refused");
  assert.equal(recLine("succ\0ess Codex PASS (x)\n"), "3|", "a NUL byte is refused, never dropped (pre-review L3)");
  assert.equal(recLine(null), "1|", "an absent record is refused (callers test -e first)");
});

test("AT23 (Codex PR338-r5-1, rule 52): an unterminated state record posts no status and is never marked posted", async () => {
  reset(); clear();
  M.green = true;
  const sha = "5c".repeat(20);
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [{ number: 145, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), "### Codex review PR145-r1 — **PASS**\n\n- **Commit:** `" + sha + "`\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR145-r1)");
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot read a whole status record/, r.out);
  assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "no status from a partial record");
  assert.ok(!M.comments.some((c) => String(c.body ?? c).includes(sha)), "no verdict comment either (PR339-r1-1)");
  assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.statused`)), "never marked posted");
  assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.published`)), "never marked published");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR145-r1)\n");
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "success").length, 1, "posted once the record is whole");
  assert.equal(M.comments.filter((c) => String(c.body ?? c).includes(sha)).length, 1, "one verdict comment once the record is whole");
});

test("AT23 (Codex PR338-r5-2, rule 52): a label record that exists but cannot be read defers the stored verdict, never the fallback label", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const sha = "5d".repeat(20);
  M.prs = [{ number: 146, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] }));
  fs.mkdirSync(path.join(dir, "watch", `${sha}.label`)); // exists, but cat fails on it
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot read its review label; retry next tick/, r.out);
  assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "nothing published");
  assert.ok(!M.comments.some((c) => String(c.body ?? c).includes("PR146-manual")), "no fallback label");
  fs.rmdirSync(path.join(dir, "watch", `${sha}.label`));
  fs.writeFileSync(path.join(dir, "watch", `${sha}.label`), "PR146-r2\n");
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /stored verdict published/, r2.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.description.includes("PR146-r2")).length, 1, "published under its own label");
});

test("AT23 (rule 52, pre-review M1): a failed-attempt count that is not whole makes this attempt final; no further paid retry", async () => {
  reset(); clear();
  M.green = true;
  const sha = "a7".repeat(20);
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [{ number: 147, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const calls = path.join(dir, "calls147.log");
  const failing = path.join(dir, "runner-fail147.sh");
  fs.writeFileSync(failing, `#!/usr/bin/env bash\necho "$4" >> "${calls}"\necho 'ERROR: Quota exceeded.'\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "watch", `${sha}.fails`), "1"); // unterminated
  const r = await tick([], { REVIEW_RUNNER: failing });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot read its failed-attempt count; this attempt is final/, r.out);
  assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.retry_at`)), "no back-off is scheduled");
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "error").length, 1, "the error status is published once");
  assert.equal(M.comments.filter((c) => String(c.body ?? c).includes("PR147-r1 — could not run")).length, 1, "the could-not-run report is published once");
  const r2 = await tick([], { REVIEW_RUNNER: failing });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(fs.readFileSync(calls, "utf8").trim().split("\n").length, 1, "the runner is not run again");
});

test("AT23 (Codex PR339-r1-2, rule 52): a label record that is not whole holds a cached message on the open head and in the drain", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const head = "a8".repeat(20), old = "a9".repeat(20);
  M.prs = [{ number: 148, draft: false, user: { login: "kkarnati1980" }, head: { sha: head, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  for (const [sha, n] of [[head, 148], [old, 149]]) {
    fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), `### Codex review PR${n}-r1 — **PASS**\n\n- **Commit:** \`${sha}\`\n`);
    fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), `success Codex PASS (PR${n}-r1)\n`);
    fs.writeFileSync(path.join(dir, "watch", `${sha}.pr`), `${n}\n`);
    fs.writeFileSync(path.join(dir, "watch", `${sha}.label`), `PR${n}-r1`); // unterminated
  }
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.equal((r.out.match(/cannot read its review label; publication deferred/g) || []).length, 2, r.out);
  for (const sha of [head, old]) {
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "no status");
    assert.ok(!M.comments.some((c) => String(c.body ?? c).includes(sha)), "no comment");
  }
  for (const [sha, n] of [[head, 148], [old, 149]]) fs.writeFileSync(path.join(dir, "watch", `${sha}.label`), `PR${n}-r1\n`);
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  for (const sha of [head, old]) assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review").length, 1, "published once the label is whole");
});

test("AT23 (Codex PR339-r2-1, rule 52): a dangling-symlink label record defers publication on the open head, a stored verdict and the drain", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const head = "b1".repeat(20), stored = "b2".repeat(20), old = "b3".repeat(20);
  M.prs = [
    { number: 150, draft: false, user: { login: "kkarnati1980" }, head: { sha: head, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" },
    { number: 151, draft: false, user: { login: "kkarnati1980" }, head: { sha: stored, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" },
  ];
  for (const [sha, n] of [[head, 150], [old, 152]]) {
    fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), `### Codex review PR${n}-r1 — **PASS**\n\n- **Commit:** \`${sha}\`\n`);
    fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), `success Codex PASS (PR${n}-r1)\n`);
    fs.writeFileSync(path.join(dir, "watch", `${sha}.pr`), `${n}\n`);
  }
  fs.writeFileSync(path.join(dir, "verdicts", `${stored}.json`), JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] }));
  for (const sha of [head, stored, old]) fs.symlinkSync(path.join(dir, "no-such-target"), path.join(dir, "watch", `${sha}.label`));
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.equal((r.out.match(/cannot read its review label/g) || []).length, 3, r.out);
  for (const sha of [head, stored, old]) {
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "no status");
    assert.ok(!M.comments.some((c) => String(c.body ?? c).includes(sha)), "no comment");
  }
  assert.ok(!M.comments.some((c) => String(c.body ?? c).includes("-manual")), "no fallback label");
});

test("AT23 (Codex PR339-r2-2, rule 52): a failed-attempt count with a leading zero (08) is malformed: the attempt is final, the tick does not abort", async () => {
  reset(); clear();
  M.green = true;
  const sha = "b4".repeat(20);
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [{ number: 153, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const calls = path.join(dir, "calls153.log");
  const failing = path.join(dir, "runner-fail153.sh");
  fs.writeFileSync(failing, `#!/usr/bin/env bash\necho "$4" >> "${calls}"\necho 'ERROR: Quota exceeded.'\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, "watch", `${sha}.fails`), "08\n");
  const r = await tick([], { REVIEW_RUNNER: failing });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot read its failed-attempt count; this attempt is final/, r.out);
  assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.retry_at`)), "no back-off is scheduled");
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "error").length, 1, "the error status is published once");
  const r2 = await tick([], { REVIEW_RUNNER: failing });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(fs.readFileSync(calls, "utf8").trim().split("\n").length, 1, "the runner is not run again");
});

test("AT23 (Codex PR339-r2-2, rule 52): back-off and green-since records with a leading zero never abort the tick", async () => {
  reset(); clear();
  M.green = true;
  const sha = "b5".repeat(20);
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [{ number: 154, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.retry_at`), "09\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.green`), "08\n");
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /value too great for base/, r.out);
  assert.match(fs.readFileSync(path.join(dir, "watch", `${sha}.green`), "utf8"), /^[1-9][0-9]*\n$/, "green-since replaced by this tick's time");
});

test("AT23 (Codex PR339-r3-1, rule 52): a malformed status record is never overwritten by a stored-verdict rebuild, on the open head or in the drain", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const head = "c1".repeat(20), old = "c2".repeat(20);
  M.prs = [{ number: 160, draft: false, user: { login: "kkarnati1980" }, head: { sha: head, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  for (const sha of [head, old]) {
    fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] }));
    fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS"); // unterminated
  }
  fs.writeFileSync(path.join(dir, "watch", `${old}.pr`), "161\n");
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.equal((r.out.match(/cannot read a whole status record; publication deferred/g) || []).length, 2, r.out);
  for (const sha of [head, old]) {
    assert.equal(fs.readFileSync(path.join(dir, "watch", `${sha}.state`), "utf8"), "success Codex PASS", "the record is kept as it was");
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "no status");
    assert.ok(!M.comments.some((c) => String(c.body ?? c).includes(sha)), "no comment");
  }
  for (const sha of [head, old]) fs.rmSync(path.join(dir, "watch", `${sha}.state`));
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  for (const sha of [head, old]) assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review").length, 1, "rebuilt and published once the record is removed");
});

test("AT23 (Codex PR339-r3-2, rule 52): a FIFO at a label record never blocks the tick; that SHA's publication is deferred", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const sha = "c3".repeat(20);
  M.prs = [{ number: 162, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), `### Codex review PR162-r1 — **PASS**\n\n- **Commit:** \`${sha}\`\n`);
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR162-r1)\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.pr`), "162\n");
  execFileSync("mkfifo", [path.join(dir, "watch", `${sha}.label`)]);
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot read its review label; publication deferred/, r.out);
  assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "no status");
  assert.ok(!M.comments.some((c) => String(c.body ?? c).includes(sha)), "no comment");
});

test("AT23 (Codex PR339-r4-1, rule 52): a FIFO at a green-since record is replaced, never opened; the tick ends", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const sha = "d1".repeat(20);
  M.prs = [{ number: 170, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  execFileSync("mkfifo", [path.join(dir, "watch", `${sha}.green`)]);
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  const st = fs.lstatSync(path.join(dir, "watch", `${sha}.green`));
  assert.ok(st.isFile(), "replaced by a regular record");
  assert.match(fs.readFileSync(path.join(dir, "watch", `${sha}.green`), "utf8"), /^[1-9][0-9]*\n$/);
});

test("AT23 (Codex PR339-r4-2, rule 52): a FIFO at a failed-attempt count makes the attempt final and the final report is published", async () => {
  reset(); clear();
  M.green = true;
  const sha = "d2".repeat(20);
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [{ number: 171, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const failing = path.join(dir, "runner-fail171.sh");
  fs.writeFileSync(failing, `#!/usr/bin/env bash\necho 'ERROR: Quota exceeded.'\nexit 1\n`, { mode: 0o755 });
  execFileSync("mkfifo", [path.join(dir, "watch", `${sha}.fails`)]);
  const r = await tick([], { REVIEW_RUNNER: failing });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot read its failed-attempt count; this attempt is final/, r.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "error").length, 1, "the error status is published once");
  assert.ok(fs.lstatSync(path.join(dir, "watch", `${sha}.fails`)).isFile(), "the count is rewritten as a regular record");
});

test("AT23 (Codex PR339-r4-3, rule 52): a FIFO at a drain PR record is skipped; other pending SHAs still publish", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const bad = "d3".repeat(20), good = "d4".repeat(20);
  M.prs = [];
  for (const sha of [bad, good]) fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] }));
  execFileSync("mkfifo", [path.join(dir, "watch", `${bad}.pr`)]);
  fs.writeFileSync(path.join(dir, "watch", `${good}.pr`), "173\n");
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /cannot read its PR number; retry next tick/, r.out);
  assert.equal(M.statuses.filter((x) => x.sha === good && x.context === "codex-review").length, 1, "the other SHA publishes");
  assert.ok(!M.statuses.some((x) => x.sha === bad), "nothing for the FIFO's SHA");
  fs.rmSync(path.join(dir, "watch", `${bad}.pr`), { force: true });   // rule 53 a: it would hold every later review
});

test("AT23 (PR339-r4, rule 52): every write of a line record goes through rec_write", () => {
  const code = fs.readFileSync(WATCH, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(code, />\s*"\$STATE\/\$sha\.(state|label|retry_at|green|fails|pr|msg)"/, "no direct redirect onto a record");
});

test("AT23 (PR339-r2-1, rule 52): every existence test of a line record also sees a dangling symlink", () => {
  const code = fs.readFileSync(WATCH, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(code, /-e "\$STATE\/\$sha\.(label|retry_at|green|fails)"/, "line records are tested with rec_exists");
});

test("AT23 (rule 52): no watcher record is read except through rec_line or a checked cap", () => {
  const code = fs.readFileSync(WATCH, "utf8").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(code, /\$\(cat [^)]*\$(STATE|VDIR)/, "no $(cat …) of a record");
  assert.doesNotMatch(code, /\bread\b[^\n]*<\s*"?\$(STATE|VDIR)\//, "no bare read from a record");
  assert.doesNotMatch(code, /cat [^\n]*\$(STATE|VDIR)[^\n]*2>\/dev\/null\s*\|\|/, "no read with a fallback on failure");
  assert.doesNotMatch(code, /cap \w+ cat -- "\$STATE\/\$sha\.(state|label|retry_at|green|fails)"/, "line records go through rec_line");
});

// Rule 53 (design note after PR339-r5): the record layer.
const RECS = ["state", "label", "retry_at", "green", "fails", "pr", "fgred", "msg"];
function layerFree() {  // the script without comments and without the record-layer functions themselves
  const src = fs.readFileSync(WATCH, "utf8");
  let out = src;
  for (const fn of ["rec_line", "rec_write", "rec_put", "rec_pair", "rec_pr"]) {
    const s = out.indexOf(`${fn}() {`); assert.ok(s >= 0, fn);
    out = out.slice(0, s) + out.slice(out.indexOf("\n}\n", s) + 3);
  }
  return out.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
}

test("AT23 (rule 53 a): no record is read outside rec_line (no cat, cap cat, read < or $(<) of a record path)", () => {
  const code = layerFree();
  const rec = `\\$STATE/\\$\\{?sha\\}?\\.(${RECS.filter((r) => r !== "msg").join("|")})"`;
  for (const re of [`cat -- "${rec}`, `cat "${rec}`, `<\\s*"${rec}`, `\\$\\(<\\s*"${rec}`]) {
    assert.doesNotMatch(code, new RegExp(re), `no read matching ${re}`);
  }
  assert.doesNotMatch(code, /cap \w+ cat -- "\$f"/, "round counting reads .pr through rec_pr");
});

test("AT23 (rule 53 b): no redirection or rename onto a state-dir path outside rec_write, rec_put and rec_pair", () => {
  const code = layerFree();
  assert.doesNotMatch(code, />>?\s*"\$STATE\//, "no > \"$STATE/…\" redirection");
  assert.doesNotMatch(code, /\bmv\b[^\n]*"\$STATE\/\$\{?sha/, "no mv onto a record");
  assert.doesNotMatch(code, /\bcp\b[^\n]*"\$STATE\//, "no cp into the state dir");
  assert.doesNotMatch(code, /\$\{?sha\}?\.(state|msg)\.stage/, "no fixed staging name is used");
});

test("AT23 (Codex PR339-r5-1, rule 53 b): FIFOs at the old fixed staging names and at every record name never block the tick", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const a = "e1".repeat(20), b = "e2".repeat(20);
  M.prs = [prObj(181, a)];
  fs.writeFileSync(path.join(dir, "verdicts", `${a}.json`), JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] }));
  for (const n of [`${a}.state.stage`, `${a}.msg.stage`]) execFileSync("mkfifo", [path.join(dir, "watch", n)]);
  for (const r of RECS) execFileSync("mkfifo", [path.join(dir, "watch", `${b}.${r}`)]);
  const r = await tick([], {}, 30000);
  assert.equal(r.code, 0, r.out);
  assert.equal(M.statuses.filter((x) => x.sha === a && x.context === "codex-review" && x.state === "success").length, 1, "the stored verdict publishes once");
  assert.ok(fs.lstatSync(path.join(dir, "watch", `${a}.msg`)).isFile() && fs.lstatSync(path.join(dir, "watch", `${a}.state`)).isFile());
  // Its .retry_at FIFO is only listed, never opened: the pending-retry close may post its one error status.
  assert.ok(!M.statuses.some((x) => x.sha === b && x.state !== "error"), "no verdict status for the SHA whose records are all FIFOs");
  assert.ok(!M.comments.some((c) => String(c.body ?? c).includes(b)), "no comment for it");
  for (const r of RECS) fs.rmSync(path.join(dir, "watch", `${b}.${r}`), { force: true });
});

test("AT23 (Codex PR339-r5-2, rule 53 a): a malformed .pr record has one outcome in round counting and in the drain", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const bad = "e3".repeat(20), head = "e4".repeat(20);
  fs.writeFileSync(path.join(dir, "verdicts", `${bad}.json`), JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] }));
  fs.writeFileSync(path.join(dir, "watch", `${bad}.pr`), "182");   // unterminated: not a whole record
  M.prs = [prObj(182, head)];
  const ran = path.join(dir, "ran182");
  const runner = path.join(dir, "runner182.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$4" >> "${ran}"\nexit 1\n`, { mode: 0o755 });
  const r = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`cannot read ${bad}\\.pr; no review this tick`), "round counting: unreadable");
  assert.match(r.out, new RegExp(`${bad.slice(0, 7)}: cannot read its PR number; retry next tick`), "drain: unreadable");
  assert.equal(fs.existsSync(ran), false, "no paid review on an uncountable round");
  assert.ok(!M.statuses.some((x) => x.sha === bad && x.context === "codex-review"), "the drain publishes nothing for it");
  fs.rmSync(path.join(dir, "watch", `${bad}.pr`));
});

test("AT23 (Codex PR339-r5-3, rule 53 c): a could-not-run pair cut after the .state rename or after the .msg rename is finished once, next tick", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const w = (n, v) => fs.writeFileSync(path.join(dir, "watch", n), v);
  // Killed after the .state rename: .state, .label, .fails and .pr are in place, no .msg, no stored verdict.
  const s1 = "e5".repeat(20);
  w(`${s1}.pr`, "183\n"); w(`${s1}.label`, "PR183-r1\n"); w(`${s1}.fails`, "3\n"); w(`${s1}.state`, "error Codex review could not run (PR183-r1)\n");
  // An older install order, killed after the .msg rename: .msg without .state.
  const s2 = "e6".repeat(20);
  w(`${s2}.pr`, "184\n"); w(`${s2}.label`, "PR184-r1\n");
  w(`${s2}.msg`, "### Codex review PR184-r1 — could not run (exit 1)\n\n- **Commit:** `" + s2 + "`\n");
  M.prs = [prObj(183, s1)];   // s1 is still a head; s2's PR moved on (drain)
  for (let i = 0; i < 2; i++) { const r = await tick([]); assert.equal(r.code, 0, r.out); }
  for (const [sha, pr, lab] of [[s1, 183, "PR183-r1"], [s2, 184, "PR184-r1"]]) {
    const st = M.statuses.filter((x) => x.sha === sha && x.context === "codex-review");
    assert.equal(st.length, 1, `${lab}: one status`);
    assert.equal(st[0].state, "error"); assert.equal(st[0].description, `Codex review could not run (${lab})`);
    const cs = M.comments.filter((c) => c.pr === pr && String(c.body).includes(sha));
    assert.equal(cs.length, 1, `${lab}: one comment`);
    assert.ok(fs.existsSync(path.join(dir, "watch", `${sha}.published`)));
  }
  assert.match(M.comments.find((c) => c.pr === 183).body, /- \*\*Attempts:\*\* 3 of 3/);
});

test("AT23 (rule 53 b, B2a3 pre-review M1): a record that cannot be written never aborts the tick or re-runs a final review", async () => {
  // B2b-2 (rules 36 and 38): every record is written before the runner, so a record that cannot be written then
  // means no paid review at all (pr, label, contract); one broken while the runner ran (label-late) is the case where
  // the paid runner ran once and its publication is held, never re-run.
  for (const [n, rec] of [[201, "label-late"], [202, "pr"], [204, "label"], [205, "contract"]]) {
    reset(); clear();
    M.green = true;
    fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
    const sha = ({ 201: "f1", 202: "f2", 204: "f6", 205: "f7" })[n].repeat(20);
    M.prs = [prObj(n, sha)];
    const ran = path.join(dir, `ran${n}`);
    const runner = path.join(dir, `runner${n}.sh`);
    const lab = path.join(dir, "watch", `${sha}.label`);
    if (rec === "label-late") {
      // The runner replaces the label record written before it with a directory: mv -T cannot replace it afterwards.
      fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$4" >> "${ran}"\nrm -f "${lab}"; mkdir -p "${lab}"\nexit 1\n`, { mode: 0o755 });
    } else {
      fs.mkdirSync(path.join(dir, "watch", `${sha}.${rec}`));   // mv -T cannot replace a directory
      fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$4" >> "${ran}"\nexit 1\n`, { mode: 0o755 });
    }
    let last;
    for (let i = 0; i < 3; i++) {
      last = await tick([], { REVIEW_RUNNER: runner, REVIEW_RETRY_FAST: "0" });
      assert.equal(last.code, 0, `${rec} tick ${i}: ${last.out}`);
    }
    if (rec !== "label-late") {
      // Rule 36: no record, no review. Nothing is published for the SHA and the tick names the cause.
      assert.equal(fs.existsSync(ran), false, `${rec}: no paid review while a record cannot be written`);
      assert.match(last.out, /cannot record the review \(PR, label, contract\); no review this tick/, `${rec}: ${last.out}`);
      assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review" && x.state !== "pending"), `${rec}: no verdict status`);
      for (const f of fs.readdirSync(path.join(dir, "watch"))) if (f.startsWith(sha)) fs.rmSync(path.join(dir, "watch", f), { recursive: true, force: true });
      continue;
    }
    assert.equal(fs.readFileSync(ran, "utf8").trim().split("\n").length, 1, `${rec}: the paid runner ran once`);
    const st = M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "error");
    if (rec === "label-late") {
      // Rule 52: a label record that exists but cannot be read holds publication (logged) until it is removed.
      assert.equal(st.length, 0, "label: publication is held, never published under another label");
      const r = await tick([], { REVIEW_RUNNER: runner, REVIEW_RETRY_FAST: "0" });
      assert.match(r.out, /cannot read its review label; publication deferred/, r.out);
    } else {
      assert.equal(st.length, 1, `${rec}: the final error status is published once`);
      assert.equal(M.comments.filter((c) => String(c.body).includes(sha)).length, 1, `${rec}: one report`);
    }
    for (const f of fs.readdirSync(path.join(dir, "watch"))) if (f.startsWith(sha)) fs.rmSync(path.join(dir, "watch", f), { recursive: true, force: true });
  }
});

test("AT23 (rule 53 a, B2a3 pre-review M2): a FIFO or a dangling symlink at a .pr record holds round counting, as the drain does", async () => {
  for (const kind of ["fifo", "link"]) {
    reset(); clear();
    M.green = true;
    fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
    const bad = (kind === "fifo" ? "f3" : "f4").repeat(20), head = "f5".repeat(20);
    const p = path.join(dir, "watch", `${bad}.pr`);
    if (kind === "fifo") execFileSync("mkfifo", [p]); else fs.symlinkSync(path.join(dir, "nowhere"), p);
    // Rule 38 (B2b-2): only a reviewed SHA's .pr is a round, so the bad record sits beside a stored verdict.
    fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "verdicts", `${bad}.json`), JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] }));
    M.prs = [prObj(203, head)];
    const ran = path.join(dir, "ran203");
    fs.rmSync(ran, { force: true });
    const runner = path.join(dir, "runner203.sh");
    fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$4" >> "${ran}"\nexit 1\n`, { mode: 0o755 });
    const r = await tick([], { REVIEW_RUNNER: runner }, 30000);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, new RegExp(`cannot read ${bad}\\.pr; no review this tick`), `${kind}: round counting holds`);
    assert.equal(fs.existsSync(ran), false, `${kind}: no paid review`);
    fs.rmSync(p, { force: true });
    fs.rmSync(path.join(dir, "verdicts", `${bad}.json`), { force: true });
  }
});

test("AT23 (rule 36, B2b-2): the drain and the head loop name the contract recorded at review time; an unreadable record defers", async () => {
  reset(); clear();
  M.green = true;
  const w = path.join(dir, "watch");
  fs.mkdirSync(w, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const v = JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] });
  // d1: its PR moved on (drain). d2: still the head, its PR body now names another contract (head loop).
  // d3: moved on, its contract record is a directory (cannot be read): publication waits, nothing is guessed.
  const d1 = "fb".repeat(20), d2 = "fc".repeat(20), d3 = "fd".repeat(20), head = "fe".repeat(20);
  for (const [sha, pr] of [[d1, 207], [d2, 208], [d3, 209]]) {
    fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), v);
    fs.writeFileSync(path.join(w, `${sha}.pr`), `${pr}\n`);
    fs.writeFileSync(path.join(w, `${sha}.label`), `PR${pr}-r1\n`);
  }
  fs.writeFileSync(path.join(w, `${d1}.contract`), "docs/modules/recorded-one.md\n");
  fs.writeFileSync(path.join(w, `${d2}.contract`), "docs/modules/recorded-two.md\n");
  fs.mkdirSync(path.join(w, `${d3}.contract`));
  M.prs = [prObj(207, head), prObj(208, d2, "Review-Contract: docs/modules/changed-since.md"), prObj(209, "ff".repeat(20))];
  const ran = path.join(dir, "ran207");
  const runner = path.join(dir, "runner207.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$4" >> "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const r = await tick([], { REVIEW_RUNNER: runner }, 30000);
  assert.equal(r.code, 0, r.out);
  const body = (sha) => M.comments.filter((c) => String(c.body).includes(sha)).map((c) => String(c.body)).join("\n");
  assert.match(body(d1), /- \*\*Contract:\*\* `docs\/modules\/recorded-one\.md`/, "drain: the recorded contract");
  assert.match(body(d2), /- \*\*Contract:\*\* `docs\/modules\/recorded-two\.md`/, "head loop: the recorded contract, not the PR body's");
  assert.equal(body(d3), "", "an unreadable contract record publishes nothing");
  assert.ok(!M.statuses.some((x) => x.sha === d3 && x.context === "codex-review"), "no status for it either");
  assert.match(r.out, new RegExp(`${d3.slice(0, 7)}: cannot read its recorded contract; retry next tick`));
  for (const s of [d1, d2, d3, head, "ff".repeat(20)]) {
    for (const f of fs.readdirSync(w)) if (f.startsWith(s)) fs.rmSync(path.join(w, f), { recursive: true, force: true });
    fs.rmSync(path.join(dir, "verdicts", `${s}.json`), { force: true });
  }
});

test("AT23 (rule 38, pre-review B2b-2 M1/L1): a .state-only could-not-run SHA is a round; a kept retry label never goes below the count", async () => {
  reset(); clear();
  M.green = true;
  const w = path.join(dir, "watch");
  fs.mkdirSync(w, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  // g1: its final attempt ran as PR210-r1; .state landed, .msg did not (rule 53 c). The PR moved on to g2, whose
  // non-final retry kept the label PR210-r1 from before g1 was counted.
  const g1 = "a1".repeat(20), g2 = "a2".repeat(20);
  fs.writeFileSync(path.join(w, `${g1}.pr`), "210\n"); fs.writeFileSync(path.join(w, `${g1}.label`), "PR210-r1\n");
  fs.writeFileSync(path.join(w, `${g1}.fails`), "3\n"); fs.writeFileSync(path.join(w, `${g1}.state`), "error Codex review could not run (PR210-r1)\n");
  fs.writeFileSync(path.join(w, `${g2}.label`), "PR210-r1\n");
  M.prs = [prObj(210, g2)];
  const ran = path.join(dir, "ran210");
  const runner = path.join(dir, "runner210.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$4" >> "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const r = await tick([], { REVIEW_RUNNER: runner }, 30000);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readFileSync(ran, "utf8").trim().split("\n"), ["PR210-r2"], "g1 is a round, and g2's stored r1 is below it");
  const labels = M.statuses.filter((x) => x.context === "codex-review" && x.state !== "pending").map((x) => x.description);
  assert.equal(new Set(labels.map((d) => d.match(/PR210-r\d+/)?.[0])).size, labels.length, `no label published twice: ${labels}`);
  for (const s of [g1, g2]) {
    for (const f of fs.readdirSync(w)) if (f.startsWith(s)) fs.rmSync(path.join(w, f), { recursive: true, force: true });
    fs.rmSync(path.join(dir, "verdicts", `${s}.json`), { force: true });
  }
});

test("AT23 (rule 38, second pre-review B2b-2 M1/L1): a final attempt that ran but stored nothing is a round; a busy runner leaves no records", async () => {
  reset(); clear();
  M.green = true;
  const w = path.join(dir, "watch");
  // A fresh state dir: records other tests leave (a final count beside an unreadable .pr) would now be rounds.
  fs.rmSync(w, { recursive: true, force: true });
  fs.mkdirSync(w, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  // h1: its final attempt ran as PR211-r1 but rec_pair failed, so only .pr, .label and .fails at the maximum remain.
  const h1 = "d7".repeat(20), h2 = "d8".repeat(20), h3 = "d9".repeat(20);
  for (const s of [h1, h2, h3]) fs.rmSync(path.join(dir, "verdicts", `${s}.json`), { force: true });
  fs.writeFileSync(path.join(w, `${h1}.pr`), "211\n"); fs.writeFileSync(path.join(w, `${h1}.label`), "PR211-r1\n");
  fs.writeFileSync(path.join(w, `${h1}.fails`), "3\n");
  M.prs = [prObj(211, h2)];
  const ran = path.join(dir, "ran211");
  const runner = path.join(dir, "runner211.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$4" >> "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const r = await tick([], { REVIEW_RUNNER: runner }, 30000);
  assert.equal(r.code, 0, r.out);
  assert.ok(fs.existsSync(ran), r.out);
  assert.deepEqual(fs.readFileSync(ran, "utf8").trim().split("\n"), ["PR211-r2"], "h1's label is used up");
  // A busy runner: nothing ran, so the records written before it are removed and nothing is counted.
  M.prs = [prObj(212, h3)];
  const busy = path.join(dir, "runner212.sh");
  fs.writeFileSync(busy, `#!/usr/bin/env bash\necho 'another review is running'\nexit 1\n`, { mode: 0o755 });
  const b = await tick([], { REVIEW_RUNNER: busy }, 30000);
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /runner busy/);
  for (const rec of ["pr", "label"]) assert.equal(fs.existsSync(path.join(w, `${h3}.${rec}`)), false, `busy: no .${rec} left`);
  for (const s of [h1, h2, h3]) {
    for (const f of fs.readdirSync(w)) if (f.startsWith(s)) fs.rmSync(path.join(w, f), { recursive: true, force: true });
    fs.rmSync(path.join(dir, "verdicts", `${s}.json`), { force: true });
  }
});

test("AT23 (rule 38, B2b-2): a .pr with no stored verdict, message or publication is not a round and is never opened", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const w = path.join(dir, "watch");
  // A FIFO .pr (would block if opened) and a whole .pr of the same PR, neither beside a verdict: a review that was
  // busy, failed without being final, or was stopped before it stored anything.
  const f1 = "f8".repeat(20), f2 = "f9".repeat(20), head = "fa".repeat(20);
  execFileSync("mkfifo", [path.join(w, `${f1}.pr`)]);
  fs.writeFileSync(path.join(w, `${f2}.pr`), "206\n");
  M.prs = [prObj(206, head)];
  const ran = path.join(dir, "ran206");
  const runner = path.join(dir, "runner206.sh");
  // Rule 36 (pre-review B2b-2 L3): the runner itself checks that the three records are already in place.
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nfor r in pr label contract; do [[ -s "${w}/$2.$r" ]] || { echo "missing $r" >> "${ran}"; exit 1; }; done\necho "$4" >> "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const r = await tick([], { REVIEW_RUNNER: runner }, 30000);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readFileSync(ran, "utf8").trim().split("\n"), ["PR206-r1"], "neither record is a round; the records were written before the runner");
  assert.equal(fs.readFileSync(path.join(w, `${head}.contract`), "utf8").trim(), "docs/modules/review-watch.md", "rule 36: the contract is recorded");
  for (const s of [f1, f2, head]) for (const f of fs.readdirSync(w)) if (f.startsWith(s)) fs.rmSync(path.join(w, f), { recursive: true, force: true });
});

test("AT23 (rule 53 d): staging files a dead tick left are removed once older than a tick interval; fresh ones stay", async () => {
  reset(); clear();
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  M.prs = [];
  const old = path.join(dir, "watch", ".stage.OLDOLD"), fresh = path.join(dir, "watch", ".stage.NEWNEW");
  fs.writeFileSync(old, "x"); fs.writeFileSync(fresh, "x");
  const t = Date.now() / 1000 - 600; fs.utimesSync(old, t, t);
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(old), false, "the stale staging file is removed");
  assert.equal(fs.existsSync(fresh), true, "a fresh one is left");
  fs.rmSync(fresh);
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

test("AT22 (a1-1a-i-A, rules 41 and 42 a): the workflow-run list decides only when complete; the latest run of a workflow is its highest id", async () => {
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const runner = path.join(dir, "runner-a.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "ok", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const CI = ".github/workflows/ci.yml", FG = ".github/workflows/floor-guard.yml", CG = ".github/workflows/ci-gate.yml";
  const ok = { id: 602, workflow_id: 9, path: CI, created_at: "2026-11-14T00:00:01Z", status: "completed", conclusion: "success" };
  const scrub = (s) => { fs.mkdirSync(W(), { recursive: true }); for (const f of fs.readdirSync(W())) if (f.startsWith(`${s}.`)) fs.rmSync(path.join(W(), f), { recursive: true, force: true }); fs.rmSync(path.join(dir, "verdicts", `${s}.json`), { force: true }); };
  const pr = (n, s) => [{ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha: s, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  // (1) Rule 41: one incomplete run makes the list unreadable: nothing is reviewed.
  const forms = [{ id: null }, { id: 1.5 }, { workflow_id: 2.5 }, { workflow_id: 0 }, { path: undefined }, { path: `${CI}\u0001` },
    { status: "done" }, { conclusion: undefined }, { status: "completed", conclusion: "" }, { status: "in_progress", conclusion: "success" },
    { head_sha: "0".repeat(40) }, { head_sha: null }, { id: 1e100 }, { workflow_id: 2 ** 53 }];   // PR331-r4-1 (rule 43): a green run for another SHA, or with no head_sha
  for (const [i, bad] of forms.entries()) {
    reset();
    const s = `a1e${i.toString(16)}`.repeat(10); scrub(s);
    const run = { ...ok, ...bad }; for (const k of Object.keys(run)) if (run[k] === undefined) delete run[k];
    M.runs = [run]; M.prs = pr(400 + i, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.match(r.out, /the workflow-run list is not a complete answer/, `${JSON.stringify(bad)}: ${r.out}`);
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), false, `${JSON.stringify(bad)}: not reviewed`);
  }
  // (2) Rule 42 a: an older success whose created_at is impossible or sorts later never hides the newer failed run.
  // The impossible and late values tell the old created_at order from id order; null sorts lowest under both, so it
  // only shows that a null created_at is not read.
  for (const [i, ca] of ["2026-99-99T00:00:00Z", "9999-12-31T23:59:59Z", "zzz", null].entries()) {
    reset();
    const s = `a2e${i}`.repeat(10); scrub(s);
    M.runs = [{ ...ok, conclusion: "failure" }, { ...ok, id: 601, created_at: ca }]; M.prs = pr(420 + i, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.doesNotMatch(r.out, /not a complete answer/, `created_at ${ca} is not read`);
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), false, `created_at ${ca}: not reviewed: ${r.out}`);
    M.runs[0].conclusion = "success";
    await tick([], { REVIEW_RUNNER: runner });
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), true, `created_at ${ca}: reviewed once green`);
  }
  // (2d) PR331-r5-2 (rule 44): a failed ci.yml run and a newer green ci-gate.yml run under one workflow_id contradict
  // each other: the list is unreadable, never "latest of one workflow is green".
  reset();
  { const s = "a8e0".repeat(10); scrub(s);
    M.runs = [{ ...ok, conclusion: "failure" }, { ...ok, id: 603, path: CG }]; M.prs = pr(460, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.match(r.out, /not a complete answer/, r.out);
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), false, "a contradictory list is not reviewed"); }
  // (2c) PR331-r1: the list is complete or unreadable. A total_count the pages do not reach, a list longer than 30
  // pages, and two snapshots of one run id (a run re-run between page reads) each make it unreadable: not reviewed.
  const many = (n, last) => Array.from({ length: n }, (_, k) => ({ ...ok, id: 10000 + k, workflow_id: 100 + k, path: `.github/workflows/w${k}.yml`, ...(k === n - 1 ? last : {}) }));
  // A2 pre-review: each case asserts its own refusal line, so a case cannot pass on a different check.
  const lists = [["a total the pages do not reach", many(3, {}), 4, false, /list length is not its total_count/],
    ["a list longer than 30 pages", many(3001, {}), null, false, /list longer than 30 pages/],
    ["two snapshots of one run", [{ ...ok, status: "in_progress", conclusion: null }, { ...ok }], null, false, /not a complete answer/],
    ["a total over two pages that is one short", many(150, {}), 151, false, /list length is not its total_count/],
    ["3,001 runs on one oversized page (PR331-r3-1)", many(3001, {}), null, true, /list longer than 30 pages/],
    ["150 runs on one oversized page (PR331-r3-1)", many(150, {}), null, true, /page longer than 100 entries/]];
  for (const [i, [label, runs, total, onePage, why]] of lists.entries()) {
    reset();
    const s = `a5e${i}`.repeat(10); scrub(s);
    M.runs = runs; M.runsTotal = total; M.runsOnePage = !!onePage; M.prs = pr(440 + i, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.match(r.out, /cannot read workflow runs/, `${label}: ${r.out.slice(-400)}`);
    assert.match(r.out, why, `${label}: refused by its own check: ${r.out.slice(-400)}`);
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), false, `${label}: not reviewed`);
  }
  // a complete green list over two pages is read whole and reviewed once
  reset();
  const s5 = "a6e0".repeat(10); scrub(s5);
  M.runs = many(150, {}); M.prs = pr(450, s5);
  await tick([], { REVIEW_RUNNER: runner });
  assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s5}.json`)), true, "a complete 150-run list is green");
  // PR331-r2-1: exactly 30 full pages (3,000 runs, total_count 3,000) is complete within the limit: read whole and reviewed.
  reset();
  const s7 = "a7e0".repeat(10); scrub(s7);
  M.runs = many(3000, {}); M.prs = pr(451, s7);
  const r7 = await tick([], { REVIEW_RUNNER: runner });
  assert.doesNotMatch(r7.out, /cannot read workflow runs/, r7.out.slice(-400));
  assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s7}.json`)), true, "a complete 3,000-run list is green");
  // (3) Rule 41: floor guard and ci-gate red: the failed ci-gate run's id is recorded; with no ci-gate run the record is none.
  reset();
  const s3 = "a3e0".repeat(10); scrub(s3);
  M.runs = [{ ...ok, id: 501, workflow_id: 2, path: FG, conclusion: "failure" }, { ...ok, id: 777, workflow_id: 3, path: CG, conclusion: "failure" }];
  M.prs = pr(430, s3);
  await tick([], { REVIEW_RUNNER: runner });
  assert.equal(fs.readFileSync(path.join(W(), `${s3}.fgred`), "utf8").trim(), "777");
  // Rule 45 (PR332-r1, r2): a number written in any form but a canonical integer makes the answer unreadable. The
  // watcher runs only on jq 1.7 or later, which keeps the source text (see the start-up test).
  for (const [i, form] of ["100E1", "1.000", "4503599627370496.1", "4242.0"].entries()) {
    reset();
    const s = `a9e${i}`.repeat(10); scrub(s);
    M.runs = [{ ...ok, id: 501, workflow_id: 2, path: FG, conclusion: "failure" }, { ...ok, id: 4242, workflow_id: 3, path: CG, conclusion: "failure" }];
    M.runsRewrite = (t) => t.replace('"id":4242', `"id":${form}`);
    M.prs = pr(470 + i, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.match(r.out, /not a complete answer/, `${form}: ${r.out.slice(-400)}`);
    assert.equal(fs.existsSync(path.join(W(), `${s}.fgred`)), false, `${form}: nothing recorded`);
  }
  // Rule 45 restated (PR332-r3): the test is the exact value, not the bytes. An id or total_count whose value is exactly
  // the integer and whose jq 1.7 text is plain digits (1e0, 1.0e1) is that integer: recorded and read as such.
  for (const [i, [form, want]] of [["4242e0", "4242"], ["424.2e1", "4242"], ["4242E+0", "4242"]].entries()) {
    reset();
    const s = `a9d${i}`.repeat(10); scrub(s);
    M.runs = [{ ...ok, id: 501, workflow_id: 2, path: FG, conclusion: "failure" }, { ...ok, id: 4242, workflow_id: 3, path: CG, conclusion: "failure" }];
    M.runsRewrite = (t) => t.replace('"id":4242', `"id":${form}`);
    M.prs = pr(490 + i, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.equal(fs.readFileSync(path.join(W(), `${s}.fgred`), "utf8").trim(), want, `${form}: ${r.out.slice(-400)}`);
  }
  { reset();
    const s = "a9d8".repeat(10); scrub(s);
    M.runs = [{ ...ok }]; M.runsRewrite = (t) => t.replace('"total_count":1,', '"total_count":1e0,'); M.prs = pr(498, s);
    await tick([], { REVIEW_RUNNER: runner });
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), true, "total_count 1e0 is exactly 1: reviewed"); }
  // ...and one whose value is an integer but whose jq text is not plain digits fails closed, as does a fraction.
  for (const [i, form] of ["10E-1", "1e1"].entries()) {
    reset();
    const s = `a9c${i}`.repeat(10); scrub(s);
    M.runs = [{ ...ok, id: 501, workflow_id: 2, path: FG, conclusion: "failure" }, { ...ok, id: 4242, workflow_id: 3, path: CG, conclusion: "failure" }];
    M.runsRewrite = (t) => t.replace('"id":4242', `"id":${form}`);
    M.prs = pr(480 + i, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.match(r.out, /not a complete answer/, `${form}: ${r.out.slice(-400)}`);
  }
  // Rule 45: total_count 1.000 is not a canonical integer: the list is unreadable.
  { reset();
    const s = "a9f0".repeat(10); scrub(s);
    M.runs = [{ ...ok }]; M.runsRewrite = (t) => t.replace('"total_count":1,', '"total_count":1.000,'); M.prs = pr(479, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.match(r.out, /no consistent total_count/, r.out.slice(-400));
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), false, "not reviewed"); }
  // Rule 47 (PR333-r1-1): a repeated member name is not a consistent answer, even when jq's last-value-wins reading of
  // it would be a green one-run page. Two total_counts, two conclusions, a repeated name inside a nested object, invalid UTF-8 bytes (jq would read them as U+FFFD), and the forms jq's lenient parser accepts.
  for (const [i, [label, rw]] of [
    ["two total_counts and two conclusions", (t) => t.replace('"total_count":1,', '"total_count":2,"total_count":1,').replace('"conclusion":"success"', '"conclusion":"failure","conclusion":"success"')],
    ["two conclusions", (t) => t.replace('"conclusion":"success"', '"conclusion":"failure","conclusion":"success"')],
    ["a repeated name in a nested object", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":{"y":1,"y":2}')],
    // PR333-r2-1: a repeated name whose values are containers with different leaves, or a scalar then a container.
    ["a repeated object member with different leaves", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":{"a":1},"x":{"b":2}')],
    ["a scalar then an object under one name", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":1,"x":{"y":2}')],
    ["two empty objects under one name", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":{},"x":{}')],
    ["a repeated top-level list", (t) => t.replace('"workflow_runs":', '"workflow_runs":[],"workflow_runs":')],
    // PR333-r3-1: jq's parser is lenient, so jq never decides whether the bytes are JSON.
    ["a leading-zero total_count", (t) => t.replace('"total_count":1,', '"total_count":01,')],
    ["a NaN member", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":NaN')],
    ["a nan member", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":nan')],
    ["a lone surrogate escape", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":"\\ud800"')],
    ["a byte-order mark", (t) => "\ufeff" + t],
    ["a number beyond IEEE double", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":1e400')],
    // PR333-r4-1: the same range applies to an integer literal, which Python would otherwise read as an exact int.
    ["an integer literal beyond IEEE double", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":1' + "0".repeat(400))],
    // Rule 48 (PR333-r5-1): just past the largest double, which a float conversion rounds back into range.
    ["a decimal just past the largest double", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":1.7976931348623158e308')],
    // Pre-review (a1-1a-i-A4) L2: the other rule 47 refusals, each at page level.
    ["a raw control character in a string", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":"a\tb"')],
    ["data after the value", (t) => t + " {}"],
    ["an Infinity member", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":-Infinity')],
    ["a noncharacter", (t) => t.replace('"conclusion":"success"', '"conclusion":"success","x":"\\ufffe"')],
    ["invalid UTF-8 in path", (t) => { const [a, b] = t.split(".github/workflows/"); return Buffer.concat([Buffer.from(a + ".github/workflows/"), Buffer.from([0xff]), Buffer.from(b)]); }],
  ].entries()) {
    reset();
    const s = `ab${i.toString(16).padStart(2, "0")}`.repeat(10); scrub(s);   // two hex digits, so 40 characters
    M.runs = [{ ...ok }]; M.runsRewrite = rw; M.prs = pr(470 + i, s);
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.match(r.out, /not strict JSON \(rule 47\)/, `${label}: ${r.out.slice(-400)}`);
    assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s}.json`)), false, `${label}: not reviewed`);
  }
  // floor guard red with no ci-gate run: reviewable, and the record is none
  reset();
  const s4 = "a4e0".repeat(10); scrub(s4);
  M.runs = [{ ...ok, id: 501, workflow_id: 2, path: FG, conclusion: "failure" }];
  M.prs = pr(431, s4);
  await tick([], { REVIEW_RUNNER: runner });
  assert.equal(fs.readFileSync(path.join(W(), `${s4}.fgred`), "utf8").trim(), "none");
  assert.equal(fs.existsSync(path.join(dir, "verdicts", `${s4}.json`)), true, "reviewed for Keep lines");
  // and the jq source of ci_green carries no `//` default
  const src = fs.readFileSync(WATCH, "utf8");
  const cg = src.slice(src.indexOf("ci_green() {"), src.indexOf("\n}\n", src.indexOf("ci_green() {")))
    .split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(cg, /\/\/\s*\S/, "ci_green has no jq default (`//` alternative operator)");
  assert.doesNotMatch(cg, /max_by\(\.created_at\)/, "order is by id");
});

test("AT22 (rule 48, PR333-r4-1 and r5-1): the strict-JSON validator decides the IEEE double range on each number's exact value", () => {
  // The validator is run directly on single values. Both number forms, both signs, both edges: the largest double and
  // the smallest subnormal are accepted exactly; anything past them, by however little, is refused.
  const src = fs.readFileSync(WATCH, "utf8");
  const py = src.slice(src.indexOf("STRICT_JSON_PY='") + "STRICT_JSON_PY='".length, src.indexOf("\n'\n", src.indexOf("STRICT_JSON_PY='")));
  const MAX = "179769313486231570814527423731704356798070567525844996598917476803157260780028538760589558632766878171540458953514382464234321326889464182768467546703537516986049910576551282076245490090389328944075868508455133942304583236903222948165808559332123348274797826204144723168738177180919299881250404026184124858368";
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sj48-")), "v.json");
  const ok = (v) => { fs.writeFileSync(f, `{"x":${v}}`); try { execFileSync("python3", ["-I", "-c", py, f], { stdio: "ignore" }); return true; } catch { return false; } };
  for (const v of ["0", "-0", "1", "0.5", "1.7976931348623157e308", "-1.7976931348623157e308", MAX, "-" + MAX, "5e-324", "1e308", "123456789012345678901234567890"])
    assert.equal(ok(v), true, `accepted: ${v.slice(0, 40)}`);
  for (const v of ["1.7976931348623158e308", "-1.7976931348623158e308", "1.79769313486231570814527423731704356798070567525844996598917476803157260780028538760589558632766878171540458953514382464234321326889464182768467546703537516986049910576551282076245490090389328944075868508455133942304583236903222948165808559332123348274797826204144723168738177180919299881250404026184124858368000001e308",
    (BigInt(MAX) + 1n).toString(), "-" + (BigInt(MAX) + 1n).toString(), "1" + "0".repeat(400), "1" + "0".repeat(5000), "1e400", "1e-400", "-1e-400", "2e-324", "4.9406564584124654e-324", "1e999999999"])
    assert.equal(ok(v), false, `refused: ${v.slice(0, 40)}`);
});
test("AT22 (rule 47, PR333-r3-1): the watcher runs only with a working strict-JSON validator, probed before any request", async () => {
  const realPy = execFileSync("sh", ["-c", "command -v python3"], { encoding: "utf8" }).trim();
  // A python3 that accepts everything (lenient), one that refuses everything, and none at all each stop the tick; the
  // probe also needs a repeated member name refused.
  for (const [label, body, runs] of [["accepts everything", "cat >/dev/null 2>&1; exit 0", false], ["refuses everything", "exit 1", false],
    ["missing", "exit 127", false], ["the real python3", null, true]]) {
    reset();
    const shim = fs.mkdtempSync(path.join(os.tmpdir(), "pyv-"));
    try {
      fs.writeFileSync(path.join(shim, "python3"), body === null ? `#!/bin/sh\nexec ${realPy} "$@"\n` : `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
      if (runs) {
        assert.doesNotMatch(r.out, /no working strict-JSON validator/, r.out.slice(-300));
        assert.ok(M.reqs.length > 0, `the real python3: the tick goes on to its requests: ${r.out.slice(-300)}`);
      }
      else {
        assert.equal(r.code, 1, `${label}: ${r.out}`);
        assert.match(r.out, /ERROR no working strict-JSON validator/, r.out);
        assert.deepEqual(M.reqs, [], `${label}: no request of any kind`);
      }
    } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  }
});
test("AT22 (rule 45, PR332-r2-1, r4-1): the watcher runs only on a jq that keeps decimal values, probed before any request", async () => {
  const realJq = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
  // The shim stands in for a jq that rounds (jq 1.6, or a 1.7 build without decimal support), whatever its version
  // string says: only the probe's answer decides.
  for (const [answer, runs] of [["4503599627370496", false], ["4.503599627370496e+15", false], ["", false], [null, true]]) {
    reset();
    const shim = fs.mkdtempSync(path.join(os.tmpdir(), "jqv-"));
    try {
      const fake = answer === null ? "" : `[ "$#" = 2 ] && [ "$1" = -r ] && [ "$2" = tostring ] && { cat >/dev/null; [ -n "${answer}" ] && echo "${answer}"; exit 0; }\n`;
      fs.writeFileSync(path.join(shim, "jq"), `#!/bin/sh\n[ "$1" = --version ] && { echo jq-1.7.1; exit 0; }\n${fake}exec ${realJq} "$@"\n`, { mode: 0o755 });
      const r = await tick([], { PATH: `${shim}:${process.env.PATH}` });
      if (runs) { assert.doesNotMatch(r.out, /this jq rounds numbers/, r.out.slice(-300)); assert.ok(M.reqs.length > 0, `the real jq: the tick goes on to its requests: ${r.out.slice(-300)}`); }
      else {
        assert.equal(r.code, 1, `${answer || "no answer"}: ${r.out}`);
        assert.match(r.out, /ERROR this jq rounds numbers/, r.out);
        assert.deepEqual(M.reqs, [], `${answer || "no answer"}: no request of any kind`);
      }
    } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  }
});

// ---- a1-1a-i-B2b (DEVOS-280): rule 37 proofs on the record layer (status_landed, run_attempt), rules 39 and 40 b ----

test("AT23 B2b (rule 37, PR326-r1-2): a final status GitHub stored whose answer failed is found on the next tick, never posted twice", async () => {
  reset(); clear();
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const sha = "7a6b5c4d".repeat(5);
  M.green = true;
  M.prs = [{ number: 190, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const runner = path.join(dir, "runner-st.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const finals = () => M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "success").length;
  M.failStatusStored = true;   // GitHub stores the status, then the answer fails on our side
  const r1 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(finals(), 1, r1.out);
  assert.ok(fs.existsSync(path.join(W(), `${sha}.status-tried`)), "the attempt is recorded before the POST");
  M.failStatusStored = false;
  const r2 = await tick([], { REVIEW_RUNNER: runner });
  assert.match(r2.out, /final status already on the commit/, r2.out);
  assert.equal(finals(), 1, "one final status over two ticks");
  assert.ok(fs.existsSync(path.join(W(), `${sha}.published`)), r2.out);
  // Codex PR326-r2-1: an identical status by another account is not ours, so the watcher still POSTs its own.
  reset(); clear();
  const sha1 = "6c5d4e3f".repeat(5);
  M.green = true;
  M.prs = [{ number: 195, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha1, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  M.failStatus = true;
  await tick([], { REVIEW_RUNNER: runner });
  M.failStatus = false;
  const d1 = fs.readFileSync(path.join(W(), `${sha1}.state`), "utf8").trim().replace(/^success /, "");
  M.statuses.push({ sha: sha1, creator: { login: "someone-else" }, context: "codex-review", state: "success", description: d1, created_at: "2026-12-04T00:00:00Z" });
  const ro = await tick([], { REVIEW_RUNNER: runner });
  assert.doesNotMatch(ro.out, /already on the commit/, ro.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha1 && x.state === "success" && x.creator.login === "kkarnati1980").length, 1, ro.out);
  // A status read that proves nothing defers the POST; a status that never landed is POSTed on the next tick.
  reset(); clear();
  const sha2 = "8b7c6d5e".repeat(5);
  M.green = true;
  M.prs = [{ number: 191, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha2, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  M.failStatus = true;
  await tick([], { REVIEW_RUNNER: runner });
  M.failStatus = false; M.failCombined = true;
  const r3 = await tick([], { REVIEW_RUNNER: runner });
  assert.match(r3.out, /status retry deferred/, r3.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha2 && x.context === "codex-review" && x.state === "success").length, 0);
  M.failCombined = false;
  await tick([], { REVIEW_RUNNER: runner });
  assert.equal(M.statuses.filter((x) => x.sha === sha2 && x.context === "codex-review" && x.state === "success").length, 1);
});

test("AT22 B2b (rule 37, PR326-r1-3): a re-run is proved by run_attempt: a stop before the POST re-POSTs, a lost done marker does not", async () => {
  const FG = ".github/workflows/floor-guard.yml", CG = ".github/workflows/ci-gate.yml";
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const keep = path.join(dir, "runner-keep37.sh");
  fs.writeFileSync(keep, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "ok. FLOOR-GUARD KEEP fg-0123456789 a.js:7 build step only", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  const setup = (n, sha) => {
    reset();
    M.runs = [{ id: 501, workflow_id: 2, path: FG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" },
      { id: 777, workflow_id: 3, path: CG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" }];
    M.prs = [{ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  };
  // (1) The attempt is recorded, then the request never reaches GitHub (here: refused): no done marker, so the next
  // tick POSTs it. The old marker-first order would have counted it as done.
  const sha = "9c8d7e6f".repeat(5);
  setup(192, sha); M.failRerun = true;
  const r1 = await tick([], { REVIEW_RUNNER: keep });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(fs.readFileSync(path.join(W(), `${sha}.cigate-attempt`), "utf8"), "777 1\n", "the attempt is a whole line record (rule 52)");
  assert.ok(!fs.existsSync(path.join(W(), `${sha}.cigate-rerun`)), "no done marker before GitHub accepted the POST");
  M.failRerun = false;
  await tick([], { REVIEW_RUNNER: keep });
  assert.deepEqual(M.reruns, [777]);
  // (2) The POST lands but the done marker cannot be written, and the re-run finishes red again: run_attempt 2 > 1
  // proves it landed, so no second POST.
  const sha2 = "a1b2c3d4".repeat(5);
  setup(193, sha2);
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), "rw-cg-"));
  try {
    // B2b: the done marker is a record (rec_mark: a staged file renamed onto the name, rule 53 b), so the rename fails.
    const real = execFileSync("sh", ["-c", "command -v mv"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shim, "mv"), `#!/bin/sh\ncase "$*" in *.cigate-rerun) exit 1;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    const r2 = await tick([], { REVIEW_RUNNER: keep, PATH: `${shim}:${process.env.PATH}` });
    assert.match(r2.out, /cannot mark the re-run done/, r2.out);
  } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  assert.deepEqual(M.reruns, [777]);
  M.runState = { 777: ["completed", "failure"] };
  const r3 = await tick([], { REVIEW_RUNNER: keep });
  assert.match(r3.out, /the earlier re-run landed/, r3.out);
  assert.ok(fs.existsSync(path.join(W(), `${sha2}.cigate-rerun`)));
  await tick([], { REVIEW_RUNNER: keep });
  assert.deepEqual(M.reruns, [777], "one re-run over three ticks");
  // (3) Pre-push review 1: an empty record (the write stopped after the open) proves no POST went out, so it is POSTed once.
  const sha3 = "b2c3d4e5".repeat(5);
  setup(194, sha3); M.failRerun = true;
  await tick([], { REVIEW_RUNNER: keep });
  fs.writeFileSync(path.join(W(), `${sha3}.cigate-attempt`), "");
  M.failRerun = false;
  const r4 = await tick([], { REVIEW_RUNNER: keep });
  assert.match(r4.out, /treated as no record/, r4.out);
  await tick([], { REVIEW_RUNNER: keep });
  assert.deepEqual(M.reruns, [777], "an empty record leads to exactly one POST");
});

test("AT23 B2b (rule 39, PR326-r4-1): landed means newest: an older matching final status under a newer pending one is POSTed again", async () => {
  reset(); clear();
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const sha = "d0e1f2a3".repeat(5);
  M.green = true;
  M.prs = [{ number: 199, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const runner = path.join(dir, "runner-st39.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  M.failStatus = true;   // the final status POST fails; its attempt is recorded
  await tick([], { REVIEW_RUNNER: runner });
  M.failStatus = false;
  assert.ok(fs.existsSync(path.join(W(), `${sha}.status-tried`)));
  const d = fs.readFileSync(path.join(W(), `${sha}.state`), "utf8").trim().replace(/^success /, "");
  // Our earlier identical final status, then a newer pending one (a retry): the commit's codex-review state is pending.
  M.statuses.push({ sha, creator: { login: "kkarnati1980" }, context: "codex-review", state: "success", description: d, created_at: "2026-12-04T00:00:00Z" });
  M.statuses.push({ sha, creator: { login: "kkarnati1980" }, context: "codex-review", state: "pending", description: "Codex review running", created_at: "2026-12-04T00:01:00Z" });
  const r = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /already on the commit/, r.out);
  const mine = M.statuses.filter((x) => x.sha === sha && x.context === "codex-review");
  assert.equal(mine.at(-1).state, "success", "the newest codex-review status is the final one again");
  assert.ok(fs.existsSync(path.join(W(), `${sha}.published`)), r.out);
  // The newest entry is ours and matches: proof, no second POST.
  const n = M.statuses.length;
  fs.rmSync(path.join(W(), `${sha}.statused`)); fs.rmSync(path.join(W(), `${sha}.published`));
  const r2 = await tick([], { REVIEW_RUNNER: runner });
  assert.match(r2.out, /final status already on the commit/, r2.out);
  assert.equal(M.statuses.length, n, "nothing POSTed");
});

test("AT23 B2b (rule 40 b, PR326-r5-1): a codex-review status pushed off page 1 by 120 newer statuses is still found; nothing is POSTed twice", async () => {
  reset(); clear();
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const sha = "a4b5c6d7".repeat(5);
  M.green = true;
  M.prs = [{ number: 220, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const runner = path.join(dir, "runner-40b.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  M.hangStatusStored = true;   // GitHub stores the final status, but its answer is lost
  await tick([], { REVIEW_RUNNER: runner });
  M.hangStatusStored = false;
  assert.ok(fs.existsSync(path.join(W(), `${sha}.status-tried`)));
  for (let i = 0; i < 120; i++) M.statuses.push({ sha, creator: { login: "kkarnati1980" }, context: `ci/${i}`, state: "success", description: "x", created_at: "2026-12-04T00:00:00Z" });
  const n = M.statuses.filter((x) => x.context === "codex-review").length;
  const r = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /final status already on the commit/, r.out);
  assert.equal(M.statuses.filter((x) => x.context === "codex-review").length, n, "no second final status");
  assert.ok(M.reqs.some((q) => /\/statuses$/.test(q)), "the list was read");
});

test("AT22 B2b (rule 40 b, PR326-r5-2): a run answer missing its status, conclusion or run_attempt is read again next tick, never taken as not failed", async () => {
  const FG = ".github/workflows/floor-guard.yml", CG = ".github/workflows/ci-gate.yml";
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const verdict = JSON.stringify({ verdict: "PASS", summary: "ok. FLOOR-GUARD KEEP fg-0123456789 a.js:7 build step only", findings: [] });
  for (const [i, field] of ["status", "conclusion", "run_attempt"].entries()) {
    reset(); clear();
    const sha = ["f1e2d3c4", "f2e3d4c5", "f3e4d5c6"][i].repeat(5);   // B2b: SHAs no earlier test leaves records under
    M.runs = [{ id: 501, workflow_id: 2, path: FG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" },
      { id: 777, workflow_id: 3, path: CG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" }];
    M.prs = [{ number: 230 + i, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
    const runner = path.join(dir, `runner-40b-${i}.sh`);
    fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${verdict}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
    M.runDrop = field;
    const r1 = await tick([], { REVIEW_RUNNER: runner });
    assert.equal(r1.code, 0, r1.out);
    assert.match(r1.out, /not a complete answer/, `${field}: ${r1.out}`);
    assert.deepEqual(M.reruns, [], `${field}: no re-run from an incomplete answer`);
    assert.ok(!fs.existsSync(path.join(W(), `${sha}.cigate-rerun`)), `${field}: not marked done`);
    const r2 = await tick([], { REVIEW_RUNNER: "/bin/false" });
    assert.equal(r2.code, 0, r2.out);
    assert.deepEqual(M.reruns, [777], `${field}: the complete answer next tick re-runs once`);
  }
});

test("AT22/AT23 B2b (rule 40 b, PR330-r1-1 and r1-2): an incomplete newest codex-review entry or a run answer without its conclusion key proves nothing", async () => {
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  // (1) The final status's answer is lost; the newest codex-review entry is then missing its description: no POST.
  reset(); clear();
  const sha = "c5d6e7f8".repeat(5);
  M.green = true;
  M.prs = [{ number: 240, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const runner = path.join(dir, "runner-330.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  M.failStatus = true;
  await tick([], { REVIEW_RUNNER: runner });
  M.failStatus = false;
  assert.ok(fs.existsSync(path.join(W(), `${sha}.status-tried`)));
  M.statuses.push({ sha, creator: { login: "kkarnati1980" }, context: "codex-review", state: "success", created_at: "2026-12-04T00:00:00Z" });
  const mine = () => M.statuses.filter((x) => x.sha === sha && x.context === "codex-review").length;
  const n = mine();
  const r1 = await tick([], { REVIEW_RUNNER: runner });
  assert.equal(r1.code, 0, r1.out);
  assert.match(r1.out, /cannot check the commit's statuses; status retry deferred/, r1.out);
  assert.equal(mine(), n, "an incomplete newest entry defers: nothing POSTed");
  assert.ok(!fs.existsSync(path.join(W(), `${sha}.published`)), r1.out);
  // (2) A non-completed run whose answer has no conclusion key: read again, never marked done; the next complete
  // answer (completed, failure, same attempt) re-runs it once.
  const FG = ".github/workflows/floor-guard.yml", CG = ".github/workflows/ci-gate.yml";
  reset(); clear();
  const s2 = "d6e7f8a9".repeat(5);
  M.runs = [{ id: 501, workflow_id: 2, path: FG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" },
    { id: 777, workflow_id: 3, path: CG, created_at: "2026-11-14T00:00:00Z", status: "completed", conclusion: "failure" }];
  M.prs = [{ number: 241, draft: false, user: { login: "kkarnati1980" }, head: { sha: s2, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
  const keep = path.join(dir, "runner-330k.sh");
  fs.writeFileSync(keep, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "ok. FLOOR-GUARD KEEP fg-0123456789 a.js:7 build step only", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  M.runState = { 777: ["in_progress", null] }; M.runDrop = "conclusion";
  const r2 = await tick([], { REVIEW_RUNNER: keep });
  assert.equal(r2.code, 0, r2.out);
  assert.match(r2.out, /not a complete answer/, r2.out);
  assert.ok(!fs.existsSync(path.join(W(), `${s2}.cigate-rerun`)), "not marked done");
  // Codex PR330-r2-1: a completed run with an empty conclusion is not a documented answer: read again, not done.
  M.runState = { 777: ["completed", ""] };
  const r2b = await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.match(r2b.out, /not a complete answer/, r2b.out);
  assert.ok(!fs.existsSync(path.join(W(), `${s2}.cigate-rerun`)), "an empty conclusion is not marked done");
  M.runState = null;
  const r3 = await tick([], { REVIEW_RUNNER: "/bin/false" });
  assert.equal(r3.code, 0, r3.out);
  assert.deepEqual(M.reruns, [777], r3.out);
});

test("AT23 B2b (rule 40 b, pre-review L2): a status list holding a non-object entry, or one at the page cap with no codex-review entry, proves nothing; nothing is POSTed", async () => {
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const runner = path.join(dir, "runner-b2b-l2.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '%s' '${JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] })}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  for (const [i, kind] of ["non-object", "page cap"].entries()) {
    reset(); clear();
    const sha = ["e1f2a3b4", "e2f3a4b5"][i].repeat(5);
    M.green = true;
    M.prs = [{ number: 250 + i, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" }];
    M.failStatus = true;   // the final status POST fails; its attempt is recorded
    await tick([], { REVIEW_RUNNER: runner });
    M.failStatus = false;
    assert.ok(fs.existsSync(path.join(W(), `${sha}.status-tried`)), kind);
    if (i === 0) M.statuses.push({ sha, context: "ci/x", state: "success", description: "x", creator: { login: "kkarnati1980" }, created_at: "2026-12-04T00:00:00Z", __raw: "oops" });
    else for (let k = 0; k < 3000; k++) M.statuses.push({ sha, creator: { login: "kkarnati1980" }, context: `ci/${k}`, state: "success", description: "x", created_at: "2026-12-04T00:00:00Z" });
    // B2b: __raw makes the mock list that entry as a bare string (a non-object entry).
    const mine = () => M.statuses.filter((x) => x.sha === sha && x.context === "codex-review").length;
    const n = mine();
    const r = await tick([], { REVIEW_RUNNER: runner });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /cannot check the commit's statuses; status retry deferred/, `${kind}: ${r.out}`);
    assert.equal(mine(), n, `${kind}: nothing POSTed`);
    assert.ok(!fs.existsSync(path.join(W(), `${sha}.published`)), kind);
  }
});

// ---- B2c (DEVOS-280): publication — rule 41 record half, rule 42 b, rule 49 (a, b, c) ----
const b2cPr = (number, sha) => ({ number, draft: false, user: { login: "kkarnati1980" }, head: { sha, repo: { full_name: "kkarnati1980/devos" } }, body: "Review-Contract: docs/modules/S4.md" });
const b2cPass = JSON.stringify({ verdict: "PASS", summary: "fine", findings: [] });

test("AT23 (B2c, rule 49 a): a verdict goes only to the PR recorded in <sha>.pr; the record is never overwritten", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  // Case 1: two open PRs on one head, PR 402 listed first; the verdict was recorded for PR 401.
  const two = "f1".repeat(20);
  fs.writeFileSync(path.join(dir, "verdicts", `${two}.json`), b2cPass);
  fs.writeFileSync(path.join(dir, "watch", `${two}.pr`), "401\n");
  fs.writeFileSync(path.join(dir, "watch", `${two}.label`), "PR401-r1\n");
  // Case 2: the recorded PR 403 closed; a new PR 404 has the same head. The drain publishes to 403.
  const moved = "f2".repeat(20);
  fs.writeFileSync(path.join(dir, "verdicts", `${moved}.json`), b2cPass);
  fs.writeFileSync(path.join(dir, "watch", `${moved}.pr`), "403\n");
  fs.writeFileSync(path.join(dir, "watch", `${moved}.label`), "PR403-r2\n");
  // Case 3: an unreadable record (a directory at its name) publishes nowhere.
  const bad = "f3".repeat(20);
  fs.writeFileSync(path.join(dir, "verdicts", `${bad}.json`), b2cPass);
  fs.mkdirSync(path.join(dir, "watch", `${bad}.pr`));
  // Case 4: a malformed record (leading zero) publishes nowhere, on the open head or in the drain.
  const zero = "f4".repeat(20);
  fs.writeFileSync(path.join(dir, "verdicts", `${zero}.json`), b2cPass);
  fs.writeFileSync(path.join(dir, "watch", `${zero}.pr`), "0405\n");
  M.prs = [b2cPr(402, two), b2cPr(401, two), b2cPr(404, moved), b2cPr(406, bad), b2cPr(405, zero)];
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /PR #402 f1f1f1f: verdict belongs to PR #401; not published here/, r.out);
  assert.match(r.out, /PR #404 f2f2f2f: verdict belongs to PR #403; not published here/, r.out);
  assert.match(r.out, /PR #406 f3f3f3f: cannot read the PR its verdict belongs to/, r.out);
  assert.match(r.out, /PR #405 f4f4f4f: cannot read the PR its verdict belongs to/, r.out);
  const on = (sha) => M.comments.filter((c) => String(c.body).includes(sha));
  assert.deepEqual(on(two).map((c) => c.pr), [401], "one comment, on the recorded PR only");
  assert.deepEqual(on(moved).map((c) => c.pr), [403], "the drain publishes to the recorded (closed) PR");
  assert.equal(M.statuses.filter((x) => x.sha === two && x.context === "codex-review" && x.description === "Codex PASS (PR401-r1)").length, 1);
  for (const sha of [bad, zero]) {
    assert.equal(on(sha).length, 0, "an unreadable or malformed record publishes nowhere");
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "no status");
  }
  assert.equal(fs.readFileSync(path.join(dir, "watch", `${moved}.pr`), "utf8"), "403\n", "the record is never overwritten");
  assert.equal(fs.readFileSync(path.join(dir, "watch", `${zero}.pr`), "utf8"), "0405\n", "a malformed record is never overwritten");
  const r2 = await tick([]);
  assert.equal(r2.code, 0, r2.out);
  assert.equal(on(two).length + on(moved).length, 2, "published once each");
});

test("AT23 (B2c, rule 49 a): a stored verdict with no record is recorded for the PR whose head it is", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const sha = "f7".repeat(20);
  fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), b2cPass);
  M.prs = [b2cPr(407, sha)];
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /stored verdict published/, r.out);
  assert.equal(fs.readFileSync(path.join(dir, "watch", `${sha}.pr`), "utf8"), "407\n");
  assert.deepEqual(M.comments.filter((c) => String(c.body).includes(sha)).map((c) => c.pr), [407]);
});

test("AT23 (B2c, rule 49 b): a status record is published only in a form the watcher writes", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const sha = "b6".repeat(20);
  M.prs = [b2cPr(410, sha)];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.msg`), `### Codex review PR410-r1 — **PASS**\n\n- **Commit:** \`${sha}\`\n`);
  fs.writeFileSync(path.join(dir, "watch", `${sha}.pr`), "410\n");
  const bads = ["success\n", "success Codex anything (PR410-r1)\n", "success Codex PASS ()\n", "success Codex PASS (PR410-r1)\nsecond\n",
    "success Codex PASS (PR410-r1)\n\n", "success Codex PASS (PR410-r1)", "success Codex PASS (PR4\u000010-r1)\n", "failure Codex PASS (PR410-r1)\n",
    "error Codex CHANGES_REQUESTED (PR410-r1)\n", "success Codex PASS (PR(410)-r1)\n"];
  for (const b of bads) {
    fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), b);
    const r = await tick([]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /cannot read a whole status record; publication deferred/, `${JSON.stringify(b)}: ${r.out}`);
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), `${JSON.stringify(b)}: no status`);
    assert.ok(!M.comments.some((c) => String(c.body).includes(sha)), `${JSON.stringify(b)}: no comment`);
  }
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR410-r1)\n");
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "success" && x.description === "Codex PASS (PR410-r1)").length, 1);
  assert.equal(M.comments.filter((c) => String(c.body).includes(sha)).length, 1);
});

test("AT23 (B2c, rule 41 record half): an incomplete stored verdict is never published; the complete one is, once", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const sha = "b7".repeat(20);
  M.prs = [b2cPr(411, sha)];
  const f = { severity: "high", file: "a.sh", line: 3, evidence: "e", consequence: "c" };
  const bads = [
    "not json", "[]", `${b2cPass}${b2cPass}`,
    JSON.stringify({ verdict: "pass", summary: "fine", findings: [] }),
    JSON.stringify({ verdict: "PASS", summary: "  ", findings: [] }),
    JSON.stringify({ verdict: "PASS", summary: "fine" }),
    JSON.stringify({ verdict: "PASS", summary: "fine", findings: [f] }),
    JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "x", findings: [] }),
    JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "x", findings: [{ ...f, line: 1.5 }] }),
    JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "x", findings: [{ ...f, line: -1 }] }),
    JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "x", findings: [{ ...f, severity: "critical" }] }),
    JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "x", findings: [{ ...f, file: "" }] }),
  ];
  for (const b of bads) {
    fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), b);
    const r = await tick([]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /the stored verdict is not complete; not published/, `${b}: ${r.out}`);
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), `${b}: no status`);
    assert.ok(!M.comments.some((c) => String(c.body).includes(sha)), `${b}: no comment`);
    assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.msg`)), `${b}: no message built`);
  }
  fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "x", findings: [f] }));
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.equal(M.statuses.filter((x) => x.sha === sha && x.context === "codex-review" && x.state === "failure").length, 1);
  assert.equal(M.comments.filter((c) => String(c.body).includes(sha)).length, 1);
});

test("AT23 (B2c, rule 42 b): a FIFO at a stored verdict's name is never opened; the tick finishes and publishes nothing", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const sha = "b8".repeat(20);
  M.prs = [b2cPr(412, sha)];
  execFileSync("mkfifo", [path.join(dir, "verdicts", `${sha}.json`)]);
  fs.writeFileSync(path.join(dir, "watch", `${sha}.pr`), "412\n");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.state`), "success Codex PASS (PR412-r1)\n");   // .state without .msg: a rebuild is due
  try {
    const r = await tick([], {}, 60000);
    assert.equal(r.code, 0, r.out);
    assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review"), "no status");
    assert.ok(!M.comments.some((c) => String(c.body).includes(sha)), "no comment");
  } finally { fs.rmSync(path.join(dir, "verdicts", `${sha}.json`), { force: true }); }
});

test("AT23 (B2c, rules 49 c and 42 b): the stored verdict is read only through verdict_snap, once per use", () => {
  const src = fs.readFileSync(WATCH, "utf8");
  const reads = src.split("\n").filter((l) => !/^\s*#/.test(l) && /\$VDIR\/\$[A-Za-z0-9_{}]+\.json/.test(l) && /\b(cat|jq|read|cp|source)\b|<\s*"?\$VDIR/.test(l));
  assert.deepEqual(reads.map((l) => l.trim()), ['cat -- "$VDIR/$1.json" > "$2"'], "only verdict_snap opens a stored verdict");
  const rr = src.slice(src.indexOf("rerun_cigate() {"), src.indexOf("\n}\n", src.indexOf("rerun_cigate() {")));
  assert.match(rr, /verdict_snap "\$sha" "\$vs" && verdict_ok "\$vs"/, "rerun_cigate checks one copy");
  assert.doesNotMatch(rr, /jq[^\n]*\$VDIR/, "rerun_cigate never runs jq on the stored file");
});

test("AT23 (B2c, rule 42 b, pre-review L2): a symlink or a directory at a stored verdict's name is never read as a verdict", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const link = "e9".repeat(20), dirv = "ea".repeat(20);
  const target = path.join(dir, "elsewhere.json");
  for (const sha of [link, dirv]) fs.rmSync(path.join(dir, "verdicts", `${sha}.json`), { recursive: true, force: true });
  fs.writeFileSync(target, b2cPass);
  fs.symlinkSync(target, path.join(dir, "verdicts", `${link}.json`));
  fs.mkdirSync(path.join(dir, "verdicts", `${dirv}.json`));
  fs.writeFileSync(path.join(dir, "verdicts", `${dirv}.json`, "x"), "x");
  M.prs = [b2cPr(413, link), b2cPr(414, dirv)];
  try {
    const r = await tick([]);
    assert.equal(r.code, 0, r.out);
    assert.equal((r.out.match(/cannot read the stored verdict/g) || []).length, 2, r.out);
    for (const sha of [link, dirv]) {
      assert.ok(!M.statuses.some((x) => x.sha === sha && x.context === "codex-review" && x.state !== "pending"), "no verdict status");
      assert.ok(!M.comments.some((c) => String(c.body).includes(sha)), "no comment");
    }
  } finally {
    fs.rmSync(path.join(dir, "verdicts", `${link}.json`), { force: true });
    fs.rmSync(path.join(dir, "verdicts", `${dirv}.json`), { recursive: true, force: true });
    fs.rmSync(target, { force: true });
  }
});

test("AT23 (B2c, rule 41, pre-review L3): an incomplete stored PASS with a Keep line starts no ci-gate re-run", async () => {
  reset(); clear();
  M.green = true;
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "watch"), { recursive: true, mode: 0o700 });
  const sha = "eb".repeat(20);
  M.prs = [b2cPr(415, sha)];
  fs.writeFileSync(path.join(dir, "watch", `${sha}.published`), "");
  fs.writeFileSync(path.join(dir, "watch", `${sha}.fgred`), "777\n");
  const f = { severity: "high", file: "a.sh", line: 3, evidence: "e", consequence: "c" };
  fs.writeFileSync(path.join(dir, "verdicts", `${sha}.json`), JSON.stringify({ verdict: "PASS", summary: "FLOOR-GUARD KEEP FG-1 a.sh:3 ok", findings: [f] }));
  const r = await tick([]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /the stored verdict is not a complete record; no ci-gate re-run this tick/, r.out);
  assert.deepEqual(M.reruns, [], "no re-run POST");
  assert.deepEqual(M.failedOnlyReruns, [], "no failed-jobs re-run POST");
  assert.ok(!fs.existsSync(path.join(dir, "watch", `${sha}.cigate-rerun`)), "never marked done");
});
