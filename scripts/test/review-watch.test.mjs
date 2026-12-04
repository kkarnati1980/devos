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
const reset = () => (M = { reqs: [], statuses: [], failStatus: false, failMain: false, hangMain: false, prs: [], green: false, comments: [], runsDelayMs: 0, hangComment: false, failCommentsGet: false, manyComments: false, runs: null, reruns: [], failedOnlyReruns: [], failRerun: false, runState: null, clock: null, failStatusStored: false, hangStatusStored: false, refuseStatus: false, hide: 0, failCombined: false, combinedBody: null, noDate: false, dateHeader: null });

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
      const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json", ...hdr() }); res.end(typeof obj === "string" ? obj : JSON.stringify(obj)); };
      if (M.noDate) res.sendDate = false;
      M.reqs.push(`${req.method} ${url.pathname}`);  // DEVOS-280: every request, before the auth check
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "bad credentials" });
      const p = url.pathname;
      if (p === "/repos/kkarnati1980/devos/pulls") return send(200, M.prs);
      if (p === "/repos/kkarnati1980/devos/commits/main" && M.hangMain) return; // never answers
      if (p === "/repos/kkarnati1980/devos/commits/main") return M.failMain ? send(502, {}) : send(200, { sha: M.mainSha ?? MAIN });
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
        if (M.refuseStatus) return send(422, { message: "refused" });
        M.statuses.push({ sha: st[1], ...JSON.parse(body), created_at: new Date(now() * 1000).toISOString().replace(/\.\d{3}Z$/, "Z") });
        if (M.hangStatusStored) return; // stored, but the answer never arrives (PR319-r1, r4)
        if (M.failStatusStored) return send(502, {}); // stored, then a gateway error (PR319-r2, r5)
        return send(201, {});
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

function tick(args = [], env = {}) {
  return new Promise((resolve) => {
    execFile("bash", [WATCH, ...args], {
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
eval "$(sed -n '/^gh_api() {/,/^}/p; /^hb_gh_now() {/,/^}/p' scripts/review/review-watch.sh)"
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


// Rule 20 (Codex PR314-r5-1): a 2xx page whose list is missing, null or not an array is a failed read, for every caller.
const RULE20_HARNESS = (body) => `set -euo pipefail
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
log(){ echo "$*" >&2; }
gh_api(){ printf '%s' '${body}'; }
eval "$(sed -n '/^gh_all() {/,/^}/p' scripts/review/review-watch.sh)"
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
  for (const later of ['"$draft" == "true"', "published \"$sha\"", '"$STATE/$sha.msg"', '"$VDIR/$sha.json"', "cands+="]) assert.ok(t < at(later), later);
  assert.ok(!src.includes("$RUNNER"), "the runner is never called inside the PR loop");
  const all = fs.readFileSync(WATCH, "utf8");
  // Rule 8 (DEVOS-280): the isolation probe also receives "$RUNNER" as a path to check; only the call counts.
  assert.equal((all.match(/"\$RUNNER" main /g) || []).length, 1, "one runner call site");
  // Rule 14 (PR310-r1-1) adds the root-side path-chain check and PR310-r3-2 the executable-file test (two uses); both
  // only read the path.
  assert.equal((all.match(/"\$RUNNER"/g) || []).length, 6, "the call, the probe's path argument, the root-side owner check, the executable test and the path-chain check, nothing else");
  assert.match(all, /\[\[ -f "\$RUNNER" && -x "\$RUNNER" \]\] \|\| \{ APP_WHY=/);
  // Rule 18 (PR312-r5-1): one table of trusted paths, the App key included, every entry chain-checked.
  assert.match(all, /local trusted=\("\$DIR" "\$ISOLATE" "\$SELF" "\$RUNNER" "\$APP_KEY"\)\n  for f in "\$\{trusted\[@\]\}"; do\n    chain_safe "\$f"/);
  assert.match(all, /review_one "\$pr" "\$sha" "\$contract" <\/dev\/null\n[\s\S]*done < <\(printf '%s\\n' "\$\{cands\[@\]\}"/);
  assert.match(src, /external PR, not reviewed/);
});

// a0 pre-review low 1 (rule 11(3)): the runner is started with the tick lock (fd 8) closed, so a child it leaves
// behind never holds the lock and never blocks the next tick.
test("AT17: a runner child left running does not hold the tick lock, so the next tick runs", async () => {
  reset(); M.green = true;
  const sha = (c) => c.repeat(20);  // two-character pattern: no other test uses these heads
  const pr = (n, c) => ({ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha: sha(c), repo: { full_name: "kkarnati1980/devos" } }, body: `Review-Contract: docs/modules/M${n}.md` });
  M.prs = [pr(61, "4e"), pr(62, "5d")];  // PR numbers no other test uses
  fs.mkdirSync(path.join(dir, "verdicts"), { recursive: true });
  const log = path.join(dir, "fd8-runner.log"), pidf = path.join(dir, "fd8-child.pid");
  const runner = path.join(dir, "fd8-runner.sh");
  // The child would inherit fd 8 if the watcher passed it on; it outlives the runner by far.
  fs.writeFileSync(runner, `#!/usr/bin/env bash\necho "$2" >> "${log}"\n( exec sleep 60 ) </dev/null >/dev/null 2>&1 &\necho $! > "${pidf}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${dir}/verdicts/$2.json"\n`, { mode: 0o755 });
  try {
    const r1 = await tick([], { REVIEW_RUNNER: runner });
    assert.equal(r1.code, 0, r1.out);
    const pid = Number(fs.readFileSync(pidf, "utf8").trim());
    assert.ok(pid > 0 && fs.existsSync(`/proc/${pid}`), "the runner's child is still running");
    assert.ok(!fs.readdirSync(`/proc/${pid}/fd`).includes("8"), "the child does not hold fd 8");
    const r2 = await tick([], { REVIEW_RUNNER: runner });
    assert.equal(r2.code, 0, r2.out);
    assert.doesNotMatch(r2.out, /previous tick still running/, "the next tick is not blocked");
    assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 2, "the next tick reviews the next head");
  } finally {
    try { process.kill(Number(fs.readFileSync(pidf, "utf8").trim())); } catch {}
  }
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

// DEVOS-280 (part a1 of DEVOS-276, rule 10): the App-mode tick gate. App mode is any GITHUB_APP_* line; readiness is
// decided once per tick before the PR loop, and in this version an App-mode tick does no PR work at all, ready or not.
const APP_KEY_PEM = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" });
function appDir(extra = "", { launcher = "isolating" } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rwa-"));
  const key = path.join(d, "github-app-424242.pem");
  fs.writeFileSync(key, APP_KEY_PEM, { mode: 0o600 });
  fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${key}\n${extra}`, { mode: 0o600 });
  fs.mkdirSync(path.join(d, "verdicts"), { recursive: true });
  const ran = path.join(d, "verdicts", "ran");
  const runner = path.join(d, "runner.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\numask 022\ntouch "${ran}"\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: 0o755 });
  // A stand-in for part (b)'s launcher: runs the command as nobody with no capabilities and no_new_privs (`setpriv`;
  // via `sudo -n` when the tests are not root, as on CI). "leaky" runs it as this user; "no-nnp" omits no_new_privs.
  if (launcher) {
    fs.chmodSync(d, 0o711); fs.chmodSync(path.join(d, "verdicts"), 0o777);
    fs.mkdirSync(path.join(d, "bin"), { mode: 0o755 });
    const stubs = { leaky: `#!/usr/bin/env bash\nshift 4\nexec "$@"\n`, "exit-0": `#!/usr/bin/env bash\nexit 0\n`,
      "says-ok": `#!/usr/bin/env bash\necho isolated-ok\n`, "replays-ok": `#!/usr/bin/env bash\necho "isolated-ok 0123456789abcdef0123456789abcdef"\n`,
      "echoes-nonce": `#!/usr/bin/env bash\necho "isolated-ok \${9}"\n`,
      "witness-as-self": `#!/usr/bin/env bash\nprintf '%s\\n' "\${9}" > "\${17}/w"; echo "isolated-ok \${9}"\n`,
      "witness-fifo": `#!/usr/bin/env bash\nmkfifo -m 666 "\${17}/w"; echo "isolated-ok \${9}"\n`,
      // PR311-r3-2: as another uid, rename the witness directory away and put an existing verdicts/ entry in its place.
      swaps: `#!/usr/bin/env bash\nv="\${1%/*}/verdicts"; c='mv -T -- "$1" "$2/.moved" 2>/dev/null && mv -T -- "$2/keepdir" "$1" 2>/dev/null; echo "rc=$?" > "$2/swap.rc"'\nas=(setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- bash -c "$c" swap "\${17}" "$v")\nif [[ "$(id -u)" == 0 ]]; then "\${as[@]}"; else sudo -n "\${as[@]}"; fi\necho "isolated-ok \${9}"\n`,
      hangs: `#!/usr/bin/env bash\nexec sleep 30\n`, noisy: `#!/usr/bin/env bash\necho "SECRET-NOISE $(head -c 40 "$1")"\nexit 1\n`,
      "forged-path": `#!/usr/bin/env bash\nshift 4; n="$3"; echo "isolated-no $n readable /etc/SECRET-NOISE"; exit 1\n`, "leaves-child": `#!/usr/bin/env bash\nsetsid sleep 30 &\nexit 0\n`,
      floods: `#!/usr/bin/env bash\nd="\${1%/*}/verdicts"; head -c 1048576 /dev/zero 2>/dev/null; echo "rc=$?" > "$d/flood.rc"\nexit 1\n` };
    // "inh-cap" leaves one inheritable capability (permitted and effective stay empty); "amb-cap" one ambient capability.
    const caps = { "inh-cap": "--inh-caps=+net_bind_service --bounding-set=-all,+net_bind_service",
      "amb-cap": "--inh-caps=+net_bind_service --ambient-caps=+net_bind_service --bounding-set=-all,+net_bind_service" }[launcher] || "--inh-caps=-all --bounding-set=-all";
    // "trail-nl" and "trail-nul" run the real probe isolated, then print extra bytes after its success line.
    const tail = { "trail-nl": "printf '\\n\\n'", "trail-nul": "printf '\\0'" }[launcher];
    fs.writeFileSync(path.join(d, "bin", "review-isolated"), stubs[launcher]
      ? stubs[launcher]
      : `#!/usr/bin/env bash
${launcher === "opens-tick" ? 'chmod 711 "$3"; chmod 644 "$3/auth"\n' : ""}shift 3; [[ "$1" == -- ]] || exit 64; shift
drop=(setpriv --reuid=65534 --regid=65534 --clear-groups ${launcher === "no-nnp" ? "" : "--no-new-privs "}${caps} --)
${tail ? `if [[ "$(id -u)" == 0 ]]; then "\${drop[@]}" "$@" || exit; else sudo -n "\${drop[@]}" "$@" || exit; fi
${tail}
` : `if [[ "$(id -u)" == 0 ]]; then exec "\${drop[@]}" "$@"; fi
exec sudo -n "\${drop[@]}" "$@"
`}`, { mode: 0o755 });
  }
  return { d, key, runner, ran };
}
// A directory outside $DIR with an exact mode (mkdtemp ignores the umask only for 0700), removed with the test's dir.
function extDir(t, mode) {
  const o = fs.mkdtempSync(path.join(os.tmpdir(), "rwx-"));
  fs.chmodSync(o, mode);
  (t.ext ||= []).push(o);
  return o;
}
const prObj = (n, s, body = "Review-Contract: docs/modules/review-watch.md") => ({ number: n, draft: false, user: { login: "kkarnati1980" }, head: { sha: s, repo: { full_name: "kkarnati1980/devos" } }, body });
// In App mode the only requests allowed are reads (PR list, main) and the heartbeat status on main.
function assertNoPrWork(r, label, ran) {
  assert.equal(r.code, 0, `${label}: ${r.out}`);
  assert.ok(!fs.existsSync(ran), `${label}: the runner never ran`);
  assert.equal(M.comments.length, 0, `${label}: no comment of any kind`);
  assert.deepEqual(M.statuses.filter((x) => x.context !== "codex-review-watch"), [], `${label}: no status but the heartbeat`);
  assert.deepEqual(M.reruns, [], `${label}: no ci-gate re-run`);
  // a1 pre-review L1: an App-mode tick checked no CI, so its heartbeat claims no CI count.
  for (const b of beats()) assert.match(b.description, /^alive at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ, \d+ open PRs, App mode: no PR work \((ready, part a1|not ready)\)$/, `${label}: the heartbeat says so`);
  const writes = M.reqs.filter((q) => !q.startsWith("GET ") && q !== `POST /repos/kkarnati1980/devos/statuses/${MAIN}`);
  assert.deepEqual(writes, [], `${label}: no write but the heartbeat`);
  assert.ok(!M.reqs.some((q) => /\/app\/|\/installation/.test(q)), `${label}: no App call in part a1`);
  assert.ok(!r.out.includes(TOKEN), `${label}: the token is never printed`);
  assert.doesNotMatch(r.out, /BEGIN RSA/);
}
// Per-tick work an App-mode tick must not do: a green unreviewed head, a PR without a contract line, and a stored
// verdict whose publication is pending (the drain).
function seedWork(d) {
  M.green = true;
  const a = crypto.randomBytes(20).toString("hex"), b = crypto.randomBytes(20).toString("hex"), c = crypto.randomBytes(20).toString("hex");
  M.prs = [prObj(401, a), prObj(402, b, "no contract line here")];
  const w = path.join(d, "watch"); fs.mkdirSync(w, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(w, `${c}.pr`), "399\n");
  fs.writeFileSync(path.join(w, `${c}.msg`), `### Codex review PR399-r1 — **PASS**\n\n- **Commit:** \`${c}\`\n`);
  fs.writeFileSync(path.join(w, `${c}.state`), "success Codex PASS (PR399-r1)\n");
  // A pending retry whose SHA is no longer a PR head: the retry-close loop would post an error status for it.
  const e = crypto.randomBytes(20).toString("hex");
  fs.writeFileSync(path.join(w, `${e}.fails`), "1\n"); fs.writeFileSync(path.join(w, `${e}.retry_at`), "1\n");
  return { a, b, c, e };
}

test("AT23 (a1, rule 10): a ready App-mode tick does no PR work in this part; only the heartbeat runs, with the token", async () => {
  reset();
  const { d, ran, runner } = appDir();
  try {
    seedWork(d);
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assertNoPrWork(r, "ready", ran);
    assert.match(r.out, /App mode: ready; App-posted codex-review statuses arrive with DEVOS-281, so no PR work this tick/);
    assert.equal(beats().length, 1, "the heartbeat still posts");
    // An expired record (rule 9) does not block readiness.
    reset(); seedWork(d);
    fs.writeFileSync(path.join(d, "watch", "app-token-live-until"), `${Math.floor(Date.now() / 1000) - 10}\n`);
    const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assertNoPrWork(r2, "expired record", ran);
    assert.match(r2.out, /App mode: ready/);
    // --dry-run in App mode decides the same and posts nothing at all.
    reset(); seedWork(d);
    const r3 = await tick(["--dry-run"], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assertNoPrWork(r3, "dry-run", ran);
    assert.equal(M.statuses.length, 0);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("AT23 (a1, rule 10): every broken precondition is decided once before the PR loop and stops all PR work", async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases = {
    "id not a number": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=42x\nGITHUB_APP_KEY=${k}\n`, want: /not ready: GITHUB_APP_ID is not a number/ },
    // a1 pre-review L3: an App line that is not a plain NAME= line still switches App mode on (fail closed).
    "an exported App line": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nexport GITHUB_APP_ID=424242\nGITHUB_APP_KEY=${k}\n`, want: /not ready: GITHUB_APP_ID is not a number/ },
    "an indented App line": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\n  GITHUB_APP_ID=424242\nGITHUB_APP_KEY=${k}\n`, want: /not ready: GITHUB_APP_ID is not a number/ },
    "a BOM before the only App line": { extraEnv: () => `GITHUB_REVIEW_TOKEN=${TOKEN}\n\uFEFFGITHUB_APP_ID=424242\n`, want: /not ready: GITHUB_APP_ID is not a number/ },
    // Codex PR322-r1-1: with a valid id and key, an indented, exported or repeated optional line is not ignored.
    "an indented installation id (PR322-r1-1)": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${k}\n  GITHUB_APP_INSTALLATION_ID=7\n`, want: /not ready: an App line in the env file is not a plain GITHUB_APP_<name>= line/ },
    // Codex PR322-r4-1 (rule 28): envval drops CRs and $(...) drops NULs, so the raw line bytes are what count.
    "a CR inside the App id (PR322-r4-1)": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=4242\r42\nGITHUB_APP_KEY=${k}\n`, want: /not ready: an App line in the env file has a malformed value/ },
    "a CR inside the installation id (PR322-r4-1)": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${k}\nGITHUB_APP_INSTALLATION_ID=7\r7\n`, want: /not ready: an App line in the env file has a malformed value/ },
    "a NUL inside the App id (PR322-r4-1)": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=4242\u000042\nGITHUB_APP_KEY=${k}\n`, want: /not ready: the env file holds a NUL byte/ },
    "an exported installation id (PR322-r1-1)": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${k}\nexport GITHUB_APP_INSTALLATION_ID=7\n`, want: /not ready: an App line in the env file is not a plain GITHUB_APP_<name>= line/ },
    "an installation id set twice (PR322-r1-1)": { extraEnv: (k) => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${k}\nGITHUB_APP_INSTALLATION_ID=\nGITHUB_APP_INSTALLATION_ID=7\n`, want: /not ready: GITHUB_APP_INSTALLATION_ID is set more than once/ },
    "only an empty App line": { extraEnv: () => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_INSTALLATION_ID=\n`, want: /not ready: GITHUB_APP_ID is not a number/ },
    "empty key": { extraEnv: () => `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=\n`, want: /not ready: GITHUB_APP_KEY is not a regular file path/ },
    "key mode 644": { prep: ({ key }) => fs.chmodSync(key, 0o644), want: /not ready: the App key must be owned by .* with mode 600/ },
    "key mode 400": { prep: ({ key }) => fs.chmodSync(key, 0o400), want: /not ready: the App key must be owned by .* with mode 600/ },
    "symlinked key": { prep: ({ d, key }) => { const l = path.join(d, "link.pem"); fs.symlinkSync(key, l); return l; }, want: /not ready: GITHUB_APP_KEY is not a regular file path/ },
    "key under a symlinked dir": { prep: ({ d }) => { const l = path.join(d, "kd"); fs.symlinkSync(d, l); return path.join(l, "github-app-424242.pem"); }, want: /not ready: GITHUB_APP_KEY is not at its real path/ },
    "key is a directory": { prep: ({ d }) => { const k = path.join(d, "dir.pem"); fs.mkdirSync(k); return k; }, want: /not ready: GITHUB_APP_KEY is not a regular file path/ },
    "empty key file (PR308-r2-1)": { prep: ({ key }) => fs.writeFileSync(key, ""), want: /not ready: GITHUB_APP_KEY cannot sign RS256/ },
    "malformed key (PR308-r2-1)": { prep: ({ key }) => fs.writeFileSync(key, "not a key\n"), want: /not ready: GITHUB_APP_KEY cannot sign RS256/ },
    "EC key, not RS256-capable (PR309-r1-1)": { prep: ({ key }) => fs.writeFileSync(key, crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 }), want: /not ready: GITHUB_APP_KEY cannot sign RS256/ },
    "Ed25519 key, not RS256-capable (PR309-r1-1)": { prep: ({ key }) => fs.writeFileSync(key, crypto.generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 }), want: /not ready: GITHUB_APP_KEY cannot sign RS256/ },
    "RSA-PSS-only key, cannot sign RS256 (PR309-r3-1)": { prep: ({ key }) => fs.writeFileSync(key, crypto.generateKeyPairSync("rsa-pss", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 }), want: /not ready: GITHUB_APP_KEY cannot sign RS256/ },
    "bad installation id": { extra: "GITHUB_APP_INSTALLATION_ID=0x1\n", want: /not ready: GITHUB_APP_INSTALLATION_ID is not a number/ },
    "live record": { prep: ({ d }) => { fs.writeFileSync(path.join(d, "watch", "app-token-live-until"), `${now + 600}\n`); }, want: /not ready: an App token may still be live/ },
    "pending record": { prep: ({ d }) => { fs.writeFileSync(path.join(d, "watch", "app-token-pending"), `${now + 600}\n`); }, want: /not ready: an App token may still be live/ },
    "record two lines": { prep: ({ d }) => { fs.writeFileSync(path.join(d, "watch", "app-token-pending"), `1\n${now - 600}\n`); }, want: /not ready: an App token may still be live/ },
    "record with NUL": { prep: ({ d }) => { fs.writeFileSync(path.join(d, "watch", "app-token-pending"), `1\0${now - 600}\n`); }, want: /not ready: an App token may still be live/ },
    "record leading zero": { prep: ({ d }) => { fs.writeFileSync(path.join(d, "watch", "app-token-live-until"), `0${now - 600}\n`); }, want: /not ready: an App token may still be live/ },
    "record is a directory": { prep: ({ d }) => { fs.mkdirSync(path.join(d, "watch", "app-token-live-until")); }, want: /not ready: an App token may still be live/ },
    "record is a symlink": { prep: ({ d }) => { const t = path.join(d, "old"); fs.writeFileSync(t, `${now - 600}\n`); fs.symlinkSync(t, path.join(d, "watch", "app-token-pending")); }, want: /not ready: an App token may still be live/ },
    "no launcher": { launcher: null, want: /not ready: no reviewer isolation launcher at / },
    "leaky launcher": { launcher: "leaky", want: /not ready: the reviewer isolation probe failed \((runs as root|can gain privileges|owns )/ },
    "launcher exits 0 without running the probe": { launcher: "exit-0", want: /not ready: the reviewer isolation probe did not report success/ },
    "launcher prints a success word": { launcher: "says-ok", want: /not ready: the reviewer isolation probe did not report success/ },
    "launcher replays an old nonce": { launcher: "replays-ok", want: /not ready: the reviewer isolation probe did not report success/ },
    "no no_new_privs": { launcher: "no-nnp", want: /not ready: the reviewer isolation probe failed \(can gain privileges\)/ },
    "writable runner": { prep: ({ runner }) => fs.chmodSync(runner, 0o777), want: /not ready: the reviewer could write under .*runner\.sh/ },
    "writable file under bin": { prep: ({ d }) => { const f = path.join(d, "bin", "review-commit.sh"); fs.writeFileSync(f, "#!/bin/sh\n"); fs.chmodSync(f, 0o666); }, want: /not ready: the reviewer could write under .*bin\/review-commit\.sh/ },
    "writable verdict schema": { prep: ({ d }) => { const f = path.join(d, "verdict.schema.json"); fs.writeFileSync(f, "{}"); fs.chmodSync(f, 0o666); }, want: /not ready: the reviewer could write under .*verdict\.schema\.json/ },
    "writable dotfile under bin": { prep: ({ d }) => { const f = path.join(d, "bin", ".hook"); fs.writeFileSync(f, "x"); fs.chmodSync(f, 0o666); }, want: /not ready: the reviewer could write under .*bin\/\.hook/ },
    "writable file nested under bin": { prep: ({ d }) => { fs.mkdirSync(path.join(d, "bin", "lib"), { mode: 0o755 }); const f = path.join(d, "bin", "lib", "x.sh"); fs.writeFileSync(f, "x"); fs.chmodSync(f, 0o666); }, want: /not ready: the reviewer could write under .*bin\/lib\/x\.sh/ },
    "writable file in watch": { prep: ({ d }) => { const f = path.join(d, "watch", "x.green"); fs.writeFileSync(f, "1\n"); fs.chmodSync(f, 0o664); }, want: /not ready: the reviewer could write under .*\/watch\/x\.green/ },
    "inheritable capability only (PR307-r4-1)": { launcher: "inh-cap", want: /not ready: the reviewer isolation probe failed \(has capabilities\)/ },
    "ambient capability (PR307-r4-1)": { launcher: "amb-cap", want: /not ready: the reviewer isolation probe failed \(has capabilities\)/ },
    "FIFO key path (PR307-r4-2)": { prep: ({ d }) => { execFileSync("mkfifo", ["-m", "644", path.join(d, "github-app-9.pem")]); }, want: /not ready: .*github-app-9\.pem under .* is not a regular file or directory/ },
    "symlink under bin (named by the type check)": { prep: ({ d }) => { fs.symlinkSync("/etc/hostname", path.join(d, "bin", "link")); }, want: /not ready: .*bin\/link under .* is not a regular file or directory/ },
    "launcher hangs (PR307-r4-2)": { launcher: "hangs", env: { REVIEW_PROBE_SECONDS: "2" }, want: /not ready: the reviewer isolation probe timed out after 2s/ },
    "launcher leaves a child holding stdout (r4 pre-review)": { launcher: "leaves-child", env: { REVIEW_PROBE_SECONDS: "2" }, maxMs: 15000, want: /not ready: the reviewer isolation probe did not report success/ },
    "launcher prints its own text and fails (PR307-r5-2)": { launcher: "noisy", want: /not ready: the reviewer isolation probe failed \(unrecognised output\)/, absent: /SECRET-NOISE|BEGIN RSA/ },
    "launcher forges a path the watcher never passed (PR307-r5-2)": { launcher: "forged-path", want: /not ready: the reviewer isolation probe failed \(unrecognised output\)/, absent: /SECRET-NOISE/ },
    "FIFO heartbeat state (PR307-r5-1)": { prep: ({ d }) => { execFileSync("mkfifo", ["-m", "600", path.join(d, "watch", "heartbeat.last")]); }, maxMs: 15000, want: /not ready: .*heartbeat\.last under .* is not a regular file or directory/ },
    "FIFO lock file (PR308-r1-1)": { prep: ({ d }) => { execFileSync("mkfifo", ["-m", "600", path.join(d, "watch", "watch.lock")]); }, maxMs: 15000, want: /moved aside a non-regular [\s\S]*not ready: .*watch\.lock\.bad\.[A-Za-z0-9]{8}\/entry under .* is not a regular file or directory/ },
    "launcher floods its output (PR308-r1-2)": { launcher: "floods", after: ({ d }) => assert.match(fs.readFileSync(path.join(d, "verdicts", "flood.rc"), "utf8"), /^rc=[1-9]/, "the 1 MiB write was refused"), want: /not ready: the reviewer isolation probe failed \(unrecognised output\)/ },
    "runner outside DIR in a writable directory (PR310-r1-1)": { runner: (t) => { const o = extDir(t, 0o777); const r = path.join(o, "runner.sh"); fs.copyFileSync(t.runner, r); fs.chmodSync(r, 0o755); return r; }, want: /not ready: the reviewer could replace .*\/runner\.sh: the directory .*rwx-[^ ]* above it is group\/other-writable/ },
    "runner symlink in a writable directory (PR310-r1-1)": { runner: (t) => { const o = extDir(t, 0o777); const r = path.join(o, "runner.sh"); fs.symlinkSync(t.runner, r); return r; }, want: /not ready: the reviewer could replace .*\/runner\.sh: the directory .*rwx-[^ ]* above it is group\/other-writable/ },
    "runner symlink in an owner-only directory (rule 15)": { runner: (t) => { const o = extDir(t, 0o755); const r = path.join(o, "runner.sh"); fs.symlinkSync(t.runner, r); return r; }, want: /not ready: the reviewer could replace .*\/runner\.sh: .*\/runner\.sh is a symlink/ },
    "runner through six nested links to . (rule 15; ready under rule 14)": { runner: (t) => { const o = extDir(t, 0o755); fs.copyFileSync(t.runner, path.join(o, "runner.sh")); fs.chmodSync(path.join(o, "runner.sh"), 0o755); fs.symlinkSync(".", path.join(o, "l")); return path.join(o, "l", "l", "l", "l", "l", "l", "runner.sh"); }, want: /not ready: the reviewer could replace .*runner\.sh: .*\/l is a symlink/ },
    "runner path with .. (PR310-r5-1, rule 15)": { runner: (t) => { const o = extDir(t, 0o755); fs.mkdirSync(path.join(o, "sub"), { mode: 0o755 }); fs.copyFileSync(t.runner, path.join(o, "runner.sh")); fs.chmodSync(path.join(o, "runner.sh"), 0o755); return `${o}/sub/../runner.sh`; }, want: /not ready: the reviewer could replace .*runner\.sh: the path is not a plain absolute path/ },
    "runner path with . or an empty component (rule 15)": { runner: (t) => { const o = extDir(t, 0o755); fs.copyFileSync(t.runner, path.join(o, "runner.sh")); fs.chmodSync(path.join(o, "runner.sh"), 0o755); return `${o}/.//runner.sh`; }, want: /not ready: the reviewer could replace .*runner\.sh: the path is not a plain absolute path/ },
    "runner path with a . component only (rule 15, pre-review)": { runner: (t) => { const o = extDir(t, 0o755); fs.copyFileSync(t.runner, path.join(o, "runner.sh")); fs.chmodSync(path.join(o, "runner.sh"), 0o755); return `${o}/./runner.sh`; }, want: /not ready: the reviewer could replace .*runner\.sh: the path is not a plain absolute path/ },
    // Making a directory owned by a third uid needs root (CI runs unprivileged); the root run covers the owner branch.
    ...(process.getuid() === 0 ? { "runner under a directory owned by another uid (rule 14, pre-review)": { runner: (t) => { const o = extDir(t, 0o755); fs.mkdirSync(path.join(o, "other"), { mode: 0o755 }); const r = path.join(o, "other", "runner.sh"); fs.copyFileSync(t.runner, r); fs.chmodSync(r, 0o755); fs.chownSync(path.join(o, "other"), 65534, 65534); return r; }, want: /not ready: the reviewer could replace .*runner\.sh: .*\/other is not owned by root or / } } : {}),
    "runner under a directory whose name ends in a newline (PR310-r5-1, rule 15)": { runner: (t) => { const o = extDir(t, 0o755); fs.mkdirSync(path.join(o, "x\n"), { mode: 0o755 }); const r = path.join(o, "x\n", "runner.sh"); fs.copyFileSync(t.runner, r); fs.chmodSync(r, 0o755); return r; }, want: /not ready: the reviewer could replace [\s\S]*runner\.sh: the path is not a plain absolute path/ },
    "runner two levels under a writable directory (PR310-r1-1)": { runner: (t) => { const o = extDir(t, 0o777); fs.mkdirSync(path.join(o, "sub"), { mode: 0o755 }); const r = path.join(o, "sub", "runner.sh"); fs.copyFileSync(t.runner, r); fs.chmodSync(r, 0o755); return r; }, want: /not ready: the reviewer could replace .*\/sub\/runner\.sh: the directory .*rwx-[^ ]* above it is group\/other-writable/ },
    "runner via an intermediate symlink in a writable directory (PR310-r2-1)": { runner: (t) => { const o = extDir(t, 0o777); const mid = path.join(o, "mid.sh"); fs.symlinkSync(t.runner, mid); const r = path.join(extDir(t, 0o755), "runner-link.sh"); fs.symlinkSync(mid, r); return r; }, want: /not ready: the reviewer could replace .*runner-link\.sh: .*runner-link\.sh is a symlink/ },
    "launcher echoes the nonce without running the probe (PR311-r1-1)": { launcher: "echoes-nonce", prep: ({ d }) => { fs.mkdirSync(path.join(d, "verdicts", ".probe-witness")); fs.writeFileSync(path.join(d, "verdicts", ".probe-witness", "keep"), "x"); }, after: ({ d }) => { assert.equal(fs.readFileSync(path.join(d, "verdicts", ".probe-witness", "keep"), "utf8"), "x", "an existing entry is never removed (PR311-r2-1)"); assert.deepEqual(fs.readdirSync(path.join(d, "verdicts")).filter((n) => n.startsWith(".probe.")), [], "the probe directory is removed"); }, want: /not ready: the reviewer isolation probe left no witness from another uid/ },
    "the reviewer swaps the witness directory for an existing entry (PR311-r3-2, rule 16)": { launcher: "swaps", prep: ({ d }) => { fs.mkdirSync(path.join(d, "verdicts", "keepdir"), { mode: 0o777 }); fs.writeFileSync(path.join(d, "verdicts", "keepdir", "keep"), "x"); }, after: ({ d }) => { assert.equal(fs.readFileSync(path.join(d, "verdicts", "keepdir", "keep"), "utf8"), "x", "the existing entry is never removed"); assert.match(fs.readFileSync(path.join(d, "verdicts", "swap.rc"), "utf8"), /^rc=[1-9]/, "the reviewer cannot rename the witness directory"); }, want: /not ready: the reviewer isolation probe left no witness from another uid/ },
    "the witness is a FIFO (PR311-r2-2)": { launcher: "witness-fifo", maxMs: 15000, want: /not ready: the reviewer isolation probe left no witness from another uid/ },
    "launcher writes the witness as the watcher's own uid (PR311-r1-1)": { launcher: "witness-as-self", want: /not ready: the reviewer isolation probe left no witness from another uid/ },
    "launcher adds blank lines after the success line (PR310-r2-2)": { launcher: "trail-nl", want: /not ready: the reviewer isolation probe did not report success/ },
    "launcher adds a NUL after the success line (PR310-r2-2)": { launcher: "trail-nul", want: /not ready: the reviewer isolation probe did not report success/ },
    "runner not executable (PR310-r3-2)": { prep: ({ runner }) => fs.chmodSync(runner, 0o644), want: /not ready: the runner .*runner\.sh is not an executable regular file/ },
    "runner the reviewer cannot run, mode 700 (PR310-r4-1)": { prep: ({ runner }) => fs.chmodSync(runner, 0o700), want: /not ready: the reviewer isolation probe failed \(cannot run: .*runner\.sh\)/ },
    "runner the reviewer can execute but not read, mode 711 (PR310-r5-2)": { prep: ({ runner }) => fs.chmodSync(runner, 0o711), want: /not ready: the reviewer isolation probe failed \(cannot run: .*runner\.sh\)/ },
    "runner via a link whose target ends in a newline (PR310-r4-2)": { runner: (t) => { const o = extDir(t, 0o755); const bad = extDir(t, 0o777); fs.mkdirSync(path.join(o, "x\n"), { mode: 0o755 }); fs.symlinkSync(bad, path.join(o, "x\n", "d")); fs.mkdirSync(path.join(o, "x"), { mode: 0o755 }); fs.copyFileSync(t.runner, path.join(bad, "runner.sh")); fs.chmodSync(path.join(bad, "runner.sh"), 0o755); fs.symlinkSync(path.join(o, "x\n"), path.join(o, "l")); return path.join(o, "l", "d", "runner.sh"); }, want: /not ready: the reviewer could replace .*runner\.sh: .*\/l is a symlink/ },
    "launcher makes the tick dir traversable, not listable (PR322-r3-2)": { launcher: "opens-tick", want: /not ready: the reviewer isolation probe failed \(readable: \/.*\)/ },
    "stray readable key": { prep: ({ d, key }) => { const s = path.join(d, "github-app-1.pem"); fs.copyFileSync(key, s); fs.chmodSync(s, 0o644); }, want: /probe failed \(readable: .*github-app-1\.pem\)/ },
  };
  for (const [label, c] of Object.entries(cases)) {
    reset();
    const t = appDir(c.extra || "", { launcher: c.launcher === undefined ? "isolating" : c.launcher });
    try {
      const { a } = seedWork(t.d);
      const envp = path.join(t.d, "github-review.env");
      const k2 = c.prep ? c.prep(t) : undefined;
      if (typeof k2 === "string") fs.writeFileSync(envp, `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${k2}\n`, { mode: 0o600 });
      if (c.extraEnv) fs.writeFileSync(envp, c.extraEnv(t.key), { mode: 0o600 });
      const t0 = Date.now();
      if (c.runner) t.runner = c.runner(t);
      // PR311-r3-1 (rule 16): the probe root and the tick dir live in a TMPDIR of the test's own, which every tick, on
      // every return path (a failed, hung or lying launcher included), leaves empty.
      const tmpd = extDir(t, 0o1777);
      const r = await tick([], { DEVOS_DIR: t.d, REVIEW_RUNNER: t.runner, TMPDIR: tmpd, ...(c.env || {}) });
      assert.deepEqual(fs.readdirSync(tmpd), [], `${label}: nothing is left in TMPDIR`);
      assert.deepEqual(fs.readdirSync(path.join(t.d, "verdicts")).filter((n) => n.startsWith(".probe.")), [], `${label}: no probe directory in verdicts/`);
      if (c.maxMs) assert.ok(Date.now() - t0 < c.maxMs, `${label}: the tick is not stalled (${Date.now() - t0} ms)`);
      assertNoPrWork(r, label, t.ran);
      assert.match(r.out, c.want, `${label}: ${r.out}`);
      if (c.after) c.after(t);
      if (c.absent) assert.doesNotMatch(r.out, c.absent, `${label}: launcher output is never logged`);
      assert.match(r.out, /no PR work this tick/, label);
      assert.equal(beats().length, 1, `${label}: the heartbeat still posts`);
      assert.ok(!fs.existsSync(path.join(t.d, "watch", `${a}.pr`)), `${label}: no round used`);
      if (c.maxMs) {  // the next tick is not blocked either: nothing the launcher left behind holds the tick lock
        M.clock = Math.floor(Date.now() / 1000) + 3600;   // rule 23: the next heartbeat is due by GitHub's clock
        const r2 = await tick([], { DEVOS_DIR: t.d, REVIEW_RUNNER: t.runner, ...(c.env || {}) });
        assert.doesNotMatch(r2.out, /still running/, `${label}: the next tick is not skipped`);
        assert.equal(beats().length, 2, `${label}: the next tick posts its heartbeat`);
      }
    } finally { fs.rmSync(t.d, { recursive: true, force: true }); for (const x of t.ext || []) fs.rmSync(x, { recursive: true, force: true }); }
  }
});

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

test("AT23 (a1, PR308-r2-2): a non-regular lock is moved aside, never deleted; --dry-run leaves it untouched", async () => {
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

test("AT23 (a1, PR310-r1-1, rule 15): a runner outside DIR in a sticky or owner-only directory is ready", async () => {
  // Rule 15: a runner reached through links (the r3-1 nested case) is now "not ready" (the cases table above).
  for (const mode of [0o1777, 0o755]) {
    reset();
    const t = appDir();
    try {
      seedWork(t.d);
      const o = extDir(t, mode);
      fs.copyFileSync(t.runner, path.join(o, "runner.sh")); fs.chmodSync(path.join(o, "runner.sh"), 0o755);
      const r0 = path.join(o, "runner.sh");
      const r = await tick([], { DEVOS_DIR: t.d, REVIEW_RUNNER: r0 });
      assertNoPrWork(r, `mode ${mode.toString(8)}`, t.ran);
      assert.match(r.out, /App mode: ready/, `mode ${mode.toString(8)}: ${r.out}`);
    } finally { fs.rmSync(t.d, { recursive: true, force: true }); for (const x of t.ext || []) fs.rmSync(x, { recursive: true, force: true }); }
  }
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

test("AT23 (PR312-r5-1, rule 18): an App key outside DIR in a directory another uid can write is not ready", async () => {
  reset();
  const a = appDir(); const t = { ext: [] };
  try {
    seedWork(a.d);
    const open = extDir(t, 0o777);   // group/other-writable, not sticky: another uid could swap the key path
    const key = path.join(open, "github-app-424242.pem");
    fs.writeFileSync(key, APP_KEY_PEM, { mode: 0o600 });
    fs.writeFileSync(path.join(a.d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${key}\n`, { mode: 0o600 });
    const r = await tick([], { DEVOS_DIR: a.d, REVIEW_RUNNER: a.runner });
    assertNoPrWork(r, "key in an open dir", a.ran);
    assert.match(r.out, /App mode: not ready: the reviewer could replace .*github-app-424242\.pem: the directory .*rwx-[^ ]* above it is group\/other-writable/);
    // The same key in a private directory outside DIR is ready.
    const priv = extDir(t, 0o700); const key2 = path.join(priv, "github-app-424242.pem");
    fs.writeFileSync(key2, APP_KEY_PEM, { mode: 0o600 });
    fs.writeFileSync(path.join(a.d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=${key2}\n`, { mode: 0o600 });
    reset(); seedWork(a.d);
    const r2 = await tick([], { DEVOS_DIR: a.d, REVIEW_RUNNER: a.runner });
    assertNoPrWork(r2, "key in a private dir", a.ran);
    assert.match(r2.out, /App mode: ready/);
  } finally { fs.rmSync(a.d, { recursive: true, force: true }); for (const x of t.ext) fs.rmSync(x, { recursive: true, force: true }); }
});

test("AT17 (PR310-r1-2): a first --dry-run on a fresh, unseeded state dir creates nothing; an existing one keeps its mode", async () => {
  for (const app of [true, false]) {
    reset(); M.green = true;
    const t = appDir();
    const label = app ? "App mode" : "token mode";
    if (!app) fs.writeFileSync(path.join(t.d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n`, { mode: 0o600 });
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

test("AT23 (a1): without App lines the watcher is unchanged and needs no launcher; the env file is read once", async () => {
  reset(); M.green = true;
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rwn-"));
  fs.writeFileSync(path.join(d, "github-review.env"), `GITHUB_REVIEW_TOKEN=${TOKEN}\n`, { mode: 0o600 });
  fs.mkdirSync(path.join(d, "verdicts"));
  const runner = path.join(d, "r.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: 0o755 });
  M.prs = [prObj(403, crypto.randomBytes(20).toString("hex"))];
  try {
    const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /App mode/);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").at(-1).description, "Codex PASS (PR403-r1)");
    for (const b of beats()) assert.doesNotMatch(b.description, /App mode/);
    assert.equal(M.comments.length, 1);
    // An unreadable env file (a directory at its path) stops the tick before any credential is used.
    reset();
    const envp = path.join(d, "github-review.env");
    fs.rmSync(envp); fs.mkdirSync(envp); fs.writeFileSync(path.join(envp, "x"), "GITHUB_APP_ID=1\n");
    const r2 = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.notEqual(r2.code, 0, r2.out);
    assert.match(r2.out, /cannot read .*github-review\.env; no status posted this tick/);
    assert.equal(M.reqs.length, 0, "no request at all");
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
  // Source: the env file is opened once (the snapshot); every setting and the App-mode test read the snapshot, a grep
  // read error stops the tick, and the gate runs before the PR loop with an exit, so no later call site needs it.
  const src = fs.readFileSync(WATCH, "utf8");
  const reads = src.split("\n").filter((l) => /"\$ENVF"/.test(l) && !/^\s*#/.test(l) && !/"\$ISOLATE"/.test(l));
  // Rule 26 (PR322-r2-2): besides the presence test and the one read, only envf_ok's checks name the file, all before the read.
  assert.deepEqual(reads.map((l) => l.trim()), ['[[ -s "$ENVF" ]] || die "missing $ENVF (run install-review-watch.sh)"',
    '[[ -f "$ENVF" && ! -L "$ENVF" ]] || { CHAIN_WHY="it is not a regular file"; return 1; }',
    'local m; m="$(stat -c \'%u %a\' -- "$ENVF" 2>/dev/null)" || { CHAIN_WHY="cannot stat it"; return 1; }',
    'chain_safe "$ENVF"',
    '( umask 077; cat -- "$ENVF" > "$ENVS" ) 2>/dev/null || die "cannot read $ENVF; no status posted this tick"']);
  assert.ok(src.indexOf('envf_ok || die') > 0 && src.indexOf('envf_ok || die') < src.indexOf('cat -- "$ENVF"'), "the env file is checked before its read");
  assert.match(src, /grep -q -F 'GITHUB_APP_' "\$ENVS" \|\| APP_RC=\$\?/);  // a1 pre-review L3: the name anywhere on a line
  const gate = src.indexOf("if (( APP_MODE )); then\n  HB_NOTE="), loop = src.indexOf("for i in $(seq 0 $((count - 1))); do");
  assert.ok(gate > 0 && gate < loop, "the gate precedes the PR loop");
  assert.match(src.slice(gate, loop), /heartbeat \|\| true\n  exit 0\nfi/);
  assert.equal((src.match(/APP_MODE/g) || []).length, 3, "APP_MODE is set and tested only at the gate");
});

test("AT23 (PR322-r2-2, rule 26): an env file that is a symlink, not ours or not mode 600 (r3-1) stops the tick before it is read, in both modes", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "rwe-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "rwe-o-"));
  fs.mkdirSync(path.join(d, "verdicts"));
  const runner = path.join(d, "r.sh");
  fs.writeFileSync(runner, `#!/usr/bin/env bash\nprintf '{"verdict":"PASS","summary":"ok","findings":[]}' > "${d}/verdicts/$2.json"\n`, { mode: 0o755 });
  const envp = path.join(d, "github-review.env");
  const tokenOnly = `GITHUB_REVIEW_TOKEN=${TOKEN}\n`;
  const appLines = `GITHUB_REVIEW_TOKEN=${TOKEN}\nGITHUB_APP_ID=424242\nGITHUB_APP_KEY=/nonexistent/k.pem\n`;
  const cases = {
    "symlink, token mode (the finding)": { make: () => { const t = path.join(other, "t.env"); fs.writeFileSync(t, tokenOnly, { mode: 0o600 }); fs.symlinkSync(t, envp); }, why: /it is not a regular file/ },
    "symlink, App mode": { make: () => { const t = path.join(other, "a.env"); fs.writeFileSync(t, appLines, { mode: 0o600 }); fs.symlinkSync(t, envp); }, why: /it is not a regular file/ },
    "group-writable, token mode": { make: () => { fs.writeFileSync(envp, tokenOnly); fs.chmodSync(envp, 0o620); }, why: /its mode must be 600 \(no group or other access\)/ },
    "other-writable, App mode": { make: () => { fs.writeFileSync(envp, appLines); fs.chmodSync(envp, 0o602); }, why: /its mode must be 600 \(no group or other access\)/ },
    "world-readable 644, token mode (PR322-r3-1)": { make: () => { fs.writeFileSync(envp, tokenOnly); fs.chmodSync(envp, 0o644); }, why: /its mode must be 600 \(no group or other access\)/ },
    "group-readable 640, App mode (PR322-r3-1)": { make: () => { fs.writeFileSync(envp, appLines); fs.chmodSync(envp, 0o640); }, why: /its mode must be 600 \(no group or other access\)/ },
    "a FIFO at its path": { make: () => { execFileSync("mkfifo", ["-m", "600", envp]); }, why: null },
  };
  try {
    for (const [label, c] of Object.entries(cases)) {
      reset(); M.green = true; M.prs = [prObj(404, crypto.randomBytes(20).toString("hex"))];
      fs.rmSync(envp, { force: true });
      c.make();
      const r = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
      assert.notEqual(r.code, 0, `${label}: ${r.out}`);
      if (c.why) assert.match(r.out, new RegExp(`cannot read .*github-review\\.env; no status posted this tick \\(not trusted: ${c.why.source}\\)`), `${label}: ${r.out}`);
      else assert.match(r.out, /missing .*github-review\.env|not trusted: it is not a regular file/, `${label}: ${r.out}`);
      assert.equal(M.reqs.length, 0, `${label}: no request at all`);
      assert.ok(!fs.existsSync(path.join(d, "verdicts", "404.json")), `${label}: no review ran`);
    }
    // The same content as a plain 600 file of ours is used as before.
    reset(); M.green = true; M.prs = [prObj(405, crypto.randomBytes(20).toString("hex"))];
    fs.rmSync(envp, { force: true }); fs.writeFileSync(envp, tokenOnly, { mode: 0o600 });
    const ok = await tick([], { DEVOS_DIR: d, REVIEW_RUNNER: runner });
    assert.equal(ok.code, 0, ok.out);
    assert.equal(M.statuses.filter((x) => x.context === "codex-review").at(-1).description, "Codex PASS (PR405-r1)");
  } finally { fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); }
});

test("AT18b (PR322-r1-2, rule 8) the probe reads every credential at its path and through both process roots", () => {
  // A source check (like HB11): a launcher that hides a credential at one view only cannot be built without a mount
  // namespace, so the loop's shape is pinned instead. Every credential (key, env file, each stray App key) gets all three views.
  const src = fs.readFileSync(WATCH, "utf8");
  // PR322-r2-1: only the listed $dir/bin entries are exempt; the key and the env file never are.
  assert.match(src, /creds=\("\$key" "\$envf"\); for f in "\$@"; do \[\[ "\$f" == "\$dir\/bin\/"\* \]\] \|\| creds\+=\("\$f"\); done\nfor f in "\$\{creds\[@\]\}"; do\n  for v in "\$f" "\/proc\/\$PPID\/root\$f" "\/proc\/1\/root\$f"; do/);
  assert.doesNotMatch(src, /\|\| continue\n  for v in "\$f" "\/proc/, "the old loop (any path under bin skipped, the key included) is gone");
  assert.doesNotMatch(src, /"\/proc\/1\/root\$key" "\$@"/, "the old loop (the key only through /proc/1/root) is gone");
});
