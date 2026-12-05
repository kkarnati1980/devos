// DEVOS-286 M3.4-b (docs/modules/M3.4.md, AT8): GET /projects/:slug/review-verdict?head=<sha> on a real socket.
// Session only; `none` for a head without a verdict; never another SHA's verdict; JSON output (a seeded <script> in a
// summary is inert text the dashboard escapes); a store failure is a fixed code; the input store refuses bad rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../dist/app.js";
import { KkSessionRegistry } from "../dist/auth.js";
import { loadConfig } from "../dist/config.js";
import { badgeFor, checkVerdictInput, parseBadgeQuery, PrismaReviewVerdictStore } from "../dist/review-verdicts.js";

const KK = "kk@example.com";
const ORIGIN = "http://devos:3000";
const ENV = { DEVOS_KK_LOGIN: KK, DEVOS_SESSION_KEY: "test-only-session-key-0123456789abcdef", DEVOS_ALLOWED_ORIGINS: ORIGIN };
const A = "a".repeat(40);
const B = "b".repeat(40);
const T = new Date("2026-12-05T10:00:00.000Z");
const PID = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const finding = (severity) => ({ severity, file: "src/x.ts", line: 3, evidence: "e", consequence: "c" });
const pass = (sha, summary = "fine") => ({ verdict: "PASS", sha, summary, findings: [finding("low")] });
const cr = (sha) => ({ verdict: "CHANGES_REQUESTED", sha, summary: "fix it", findings: [finding("medium"), finding("low")] });

/** An in-memory reader: rows keyed by slug and head; records calls. */
function memReader(rows) {
  const calls = [];
  return {
    calls,
    async latest(slug, head) {
      calls.push({ slug, head });
      if (slug === "boom") throw new Error("connection refused to db.internal:5432 password=hunter2");
      if (!(slug in rows)) return null;
      return rows[slug][head] ?? "none";
    },
  };
}

async function start(reviewVerdicts) {
  const app = await createApp({
    config: loadConfig(ENV), identity: { async whois() { return { login: KK, node: "kk-laptop" }; } }, grants: null, log: () => {},
    kkSessions: new KkSessionRegistry(), ...(reviewVerdicts === undefined ? {} : { reviewVerdicts }),
  });
  await app.listen(0, "127.0.0.1");
  return { app, port: app.getHttpServer().address().port };
}
function request(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let json; try { json = text ? JSON.parse(text) : undefined; } catch {} resolve({ status: res.statusCode, json, text, type: res.headers["content-type"] }); });
    });
    req.on("error", reject);
    req.end();
  });
}
function session(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/auth/session", agent: false, headers: { origin: ORIGIN } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.headers["set-cookie"][0].split(";")[0]));
    });
    req.on("error", reject);
    req.end();
  });
}

test("AT8: the badge needs a session and answers only for the exact head asked", async () => {
  const reader = memReader({
    demo: { [A]: { round: 2, verdict: pass(A, "<script>alert(1)</script>"), createdAt: T } },
    other: { [B]: { round: 0, verdict: cr(B), createdAt: T } },
    // A hand-edited row whose verdict names another SHA than the head it is filed under.
    forged: { [A]: { round: 1, verdict: pass(B), createdAt: T } },
  });
  const { app, port } = await start(reader);
  try {
    const anon = await request(port, "GET", `/projects/demo/review-verdict?head=${A}`);
    assert.equal(anon.status, 401);
    assert.equal(reader.calls.length, 0, "no store call without a session");
    const cookie = await session(port);
    const get = (path) => request(port, "GET", path, { cookie });

    const ok = await get(`/projects/demo/review-verdict?head=${A}`);
    assert.equal(ok.status, 200);
    assert.match(ok.type, /^application\/json/);
    assert.deepEqual(ok.json, { head: A, status: "PASS", round: 2, summary: "<script>alert(1)</script>", findings: { high: 0, medium: 0, low: 1 }, reviewedAt: T.toISOString() });
    assert.deepEqual(reader.calls.at(-1), { slug: "demo", head: A });
    // Another head of the same project: none, never the stored PASS (decision 3).
    assert.deepEqual((await get(`/projects/demo/review-verdict?head=${B}`)).json, { head: B, status: "none" });
    // A row filed under the head but holding another SHA's verdict is not shown.
    assert.deepEqual((await get(`/projects/forged/review-verdict?head=${A}`)).json, { head: A, status: "none" });
    assert.equal((await get(`/projects/other/review-verdict?head=${B}`)).json.status, "CHANGES_REQUESTED");
    // Bad input never reaches the store; an unknown project is 404; a store failure is a fixed code with no store text.
    const n = reader.calls.length;
    for (const [path, code] of [
      [`/projects/demo/review-verdict`, "invalid:head"],
      [`/projects/demo/review-verdict?head=${A.toUpperCase()}`, "invalid:head"],
      [`/projects/demo/review-verdict?head=${A}&head=${B}`, "invalid:head"],
      [`/projects/demo/review-verdict?head=${A}&kind=challenge`, "unknown-field"],
      [`/projects/Demo_1/review-verdict?head=${A}`, "invalid:slug"],
    ]) {
      const r = await get(path);
      assert.equal(r.status, 400, path);
      assert.equal(r.json.code, code, path);
    }
    assert.equal(reader.calls.length, n);
    assert.equal((await get(`/projects/nope/review-verdict?head=${A}`)).status, 404);
    const boom = await get(`/projects/boom/review-verdict?head=${A}`);
    assert.equal(boom.status, 503);
    assert.equal(boom.json.code, "review-verdicts-store-failed");
    assert.ok(!boom.text.includes("hunter2") && !boom.text.includes("db.internal"));
  } finally {
    await app.close();
  }
  // Without a reader the route answers 503.
  const off = await start(null);
  try {
    const cookie = await session(off.port);
    const r = await request(off.port, "GET", `/projects/demo/review-verdict?head=${A}`, { cookie });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, "review-verdicts-not-configured");
  } finally {
    await off.app.close();
  }
});

test("AT8: badgeFor and parseBadgeQuery are total", () => {
  assert.deepEqual(badgeFor(A, "none"), { head: A, status: "none" });
  assert.deepEqual(badgeFor(A, { round: 0, verdict: "not json", createdAt: T }), { head: A, status: "none" });
  assert.deepEqual(badgeFor(A, { round: 0, verdict: pass(A), createdAt: new Date(NaN) }), { head: A, status: "none" });
  assert.equal(parseBadgeQuery(undefined, { head: A }), "invalid:slug");
  assert.equal(parseBadgeQuery("demo", { head: [A] }), "invalid:head");
});

test("AT7 (input rules, no database): checkVerdictInput refuses what the store must never hold", () => {
  const ok = { projectId: PID, headSha: A, round: 0, verdict: pass(A) };
  assert.deepEqual(checkVerdictInput(ok).verdict, pass(A));
  assert.deepEqual(checkVerdictInput({ ...ok, verdict: JSON.stringify(cr(A)) }).verdict, cr(A), "a raw JSON reply parses");
  const code = (i) => { try { checkVerdictInput(i); return "ok"; } catch (e) { return e.code; } };
  for (const bad of [
    { ...ok, verdict: pass(B) }, { ...ok, verdict: { ...pass(A), extra: 1 } }, { ...ok, verdict: "{" }, { ...ok, headSha: A.toUpperCase() },
    { ...ok, round: -1 }, { ...ok, round: 1.5 }, { ...ok, round: 1000 }, { ...ok, projectId: "x" }, null, { ...ok, verdict: pass(A, "nul \u0000 here") },
  ]) assert.equal(code(bad), "review-verdict-invalid", JSON.stringify(bad)?.slice(0, 80));
  assert.equal(code({ ...ok, verdict: pass(A, "a literal \\u0000 in text is fine") }), "ok");
  // Codex PR348-r1: a finding line beyond Postgres integer range is refused; the largest one is kept.
  const lineAt = (line) => ({ ...ok, verdict: { ...pass(A), findings: [{ ...finding("low"), line }] } });
  assert.equal(code(lineAt(2_147_483_648)), "review-verdict-invalid");
  assert.equal(code(lineAt(2_147_483_647)), "ok");
  // The Postgres store refuses bad input before any database call.
  let calls = 0;
  const store = new PrismaReviewVerdictStore({ $transaction: async () => { calls++; } });
  return store.record({ ...ok, verdict: pass(B) }).then(() => assert.fail("stored"), (e) => { assert.equal(e.code, "review-verdict-invalid"); assert.equal(calls, 0); });
});
