// M3.4-c1 (docs/modules/M3.4.md, decision 8): the review call and the review job against a fake host service (AT9).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { requestReview, runReviewJob, parseReviewRequest, ReviewError } = await import("../dist/index.js");

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const REQ = { projectSlug: "demo-app", base: BASE, head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const U = { model: "gpt-5-codex", inputTokens: 1200, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 };
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const CR = { verdict: "CHANGES_REQUESTED", sha: HEAD, summary: "bug", findings: [{ severity: "high", file: "a.ts", line: 3, evidence: "x", consequence: "y" }] };

/** A fake host service: records every request line, then answers with `answer(line, sock)`. */
async function fake(answer) {
  const dir = mkdtempSync(join(tmpdir(), "review-svc-"));
  const path = join(dir, "s.sock");
  const seen = [];
  const server = createServer((sock) => {
    let buf = "";
    sock.on("data", (c) => {
      buf += c;
      const nl = buf.indexOf("\n");
      if (nl !== -1) { seen.push(buf.slice(0, nl)); answer(buf.slice(0, nl), sock); }
    });
    sock.on("error", () => {});
  });
  await new Promise((r) => server.listen(path, r));
  return { path, seen, close: () => new Promise((r) => server.close(() => { rmSync(dir, { recursive: true, force: true }); r(); })) };
}
const reply = (obj) => (_l, sock) => sock.end(`${JSON.stringify(obj)}\n`);

test("AT9: a review job sends exactly the fixed request and stores the verdict for that SHA", async () => {
  const svc = await fake(reply({ ok: true, usage: U, verdict: CR }));
  const stored = [];
  try {
    const out = await runReviewJob(
      { call: (r) => requestReview(svc.path, r, { timeoutMs: 2000 }), record: async (row) => { stored.push(row); } },
      { projectId: "p1", round: 0, request: { ...REQ } },
    );
    assert.deepEqual(out, { status: "stored", verdict: "CHANGES_REQUESTED", usage: U });
    assert.equal(svc.seen.length, 1);
    assert.deepEqual(JSON.parse(svc.seen[0]), REQ);
    assert.deepEqual(Object.keys(JSON.parse(svc.seen[0])), ["projectSlug", "base", "head", "contract", "kind"]);
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0], { projectId: "p1", headSha: HEAD, round: 0, verdict: CR });
  } finally { await svc.close(); }
});

test("AT9 (c1 half): a service timeout is error with retry false, nothing stored, no second call", async () => {
  const svc = await fake(() => {}); // accepts and never answers
  let calls = 0;
  const stored = [];
  try {
    const out = await runReviewJob(
      { call: (r) => { calls++; return requestReview(svc.path, r, { timeoutMs: 150 }); }, record: async (row) => { stored.push(row); } },
      { projectId: "p1", round: 0, request: REQ },
    );
    assert.deepEqual(out, { status: "error", reason: "timeout", retry: false });
    assert.equal(calls, 1);
    assert.equal(svc.seen.length, 1);
    assert.equal(stored.length, 0);
  } finally { await svc.close(); }
});

test("AT9: refused, crashed, cut, oversized and malformed answers are error, never a verdict", async () => {
  const missing = join(tmpdir(), `review-none-${process.pid}.sock`);
  assert.deepEqual(await requestReview(missing, REQ, { timeoutMs: 1000 }), { status: "error", reason: "refused" });
  const cases = [
    [(_l, s) => s.destroy(), "closed"],
    [(_l, s) => s.end(JSON.stringify({ ok: true, usage: U, verdict: PASS })), "closed"], // no newline: a cut answer
    [(_l, s) => s.end("x".repeat(500) + "\n"), "too_large"],
    [(_l, s) => s.end("not json\n"), "bad_reply"],
    [reply({ ok: true, usage: U, verdict: PASS, extra: 1 }), "bad_reply"],
    [reply({ ok: false, error: "codex_failed" }), "service_error"],
    // c2 (design note "A review is a run"): a verdict whose spend cannot be tagged is never accepted.
    [reply({ ok: true, verdict: PASS }), "bad_reply"],
    [reply({ ok: true, usage: { ...U, inputTokens: -1 }, verdict: PASS }), "bad_reply"],
    [reply({ ok: true, usage: { ...U, inputTokens: 1.5 }, verdict: PASS }), "bad_reply"],
    [reply({ ok: true, usage: { ...U, model: "" }, verdict: PASS }), "bad_reply"],
    [reply({ ok: true, usage: { ...U, extra: 1 }, verdict: PASS }), "bad_reply"],
    [reply({ ok: true, usage: { model: "m", inputTokens: 1 }, verdict: PASS }), "bad_reply"],
    [reply({ ok: true, usage: U, verdict: { ...PASS, sha: BASE } }), "bad_verdict"], // another SHA's verdict
    [reply({ ok: true, usage: U, verdict: { ...CR, findings: [] } }), "bad_verdict"],
  ];
  for (const [answer, reason] of cases) {
    const svc = await fake(answer);
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 1000, maxReplyBytes: 400 }), reason === "bad_verdict" ? { status: "error", reason, usage: U } : { status: "error", reason }, reason); }
    finally { await svc.close(); }
  }
  const svc = await fake(reply({ ok: true, usage: U, verdict: PASS }));
  try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 1000 }), { status: "verdict", usage: U, verdict: PASS }); }
  finally { await svc.close(); }
});

test("AT9: the job re-checks an injected verdict and never re-calls after a store failure", async () => {
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", usage: U, verdict: { ...PASS, sha: BASE } }; };
  assert.deepEqual(await runReviewJob({ call, record: async () => {} }, { projectId: "p", round: 1, request: REQ }), { status: "error", reason: "bad_verdict", retry: false, usage: U });
  const ok = async () => { calls++; return { status: "verdict", usage: U, verdict: PASS }; };
  // A store failure keeps the paid verdict, so the dead-letter path can retry the store, never the review.
  assert.deepEqual(await runReviewJob({ call: ok, record: async () => { throw new Error("db down"); } }, { projectId: "p", round: 1, request: REQ }),
    { status: "error", reason: "store_failed", retry: false, usage: U, unstored: { projectId: "p", headSha: HEAD, round: 1, verdict: PASS } });
  assert.equal(calls, 2);
  // A malformed injected result is an error, never a throw or an unknown reason.
  let n = 0;
  for (const res of [undefined, null, { status: "error", reason: "whatever" }, { status: "other" },
    { get status() { throw new Error("boom"); } }, { status: "error", get reason() { return n++ === 0 ? "timeout" : "evil"; } },
    new Proxy({ status: "verdict", usage: U, verdict: PASS }, {}), { status: "verdict", usage: U, verdict: PASS, extra: 1 },
    // c2: no usage, bad usage, a usage Proxy, or usage on an error result.
    { status: "verdict", verdict: PASS }, { status: "verdict", usage: { ...U, outputTokens: -1 }, verdict: PASS },
    { status: "verdict", usage: new Proxy({ ...U }, {}), verdict: PASS }, { status: "error", reason: "timeout", usage: U }]) {
    const rows = [];
    assert.deepEqual(await runReviewJob({ call: async () => res, record: async (r) => { rows.push(r); } }, { projectId: "p", round: 1, request: REQ }), { status: "error", reason: "bad_reply", retry: false });
    assert.equal(rows.length, 0);
  }
  // A paid bad verdict keeps its usage; a bad_verdict error with bad usage is bad_reply.
  assert.deepEqual(await runReviewJob({ call: async () => ({ status: "error", reason: "bad_verdict", usage: U }), record: async () => {} }, { projectId: "p", round: 1, request: REQ }), { status: "error", reason: "bad_verdict", retry: false, usage: U });
  assert.deepEqual(await runReviewJob({ call: async () => ({ status: "error", reason: "bad_verdict", usage: { ...U, model: "" } }), record: async () => {} }, { projectId: "p", round: 1, request: REQ }), { status: "error", reason: "bad_reply", retry: false });
  assert.deepEqual(await runReviewJob({ call: async () => { throw new Error("x"); }, record: async () => {} }, { projectId: "p", round: 1, request: REQ }), { status: "error", reason: "closed", retry: false });
});

test("AT9: an answer split byte by byte (a multi-byte character across chunks) and one exactly at the cap are read whole", async () => {
  const v = { ...PASS, summary: "ok \u00e9\u20ac" };
  const line = Buffer.from(`${JSON.stringify({ ok: true, usage: U, verdict: v })}\n`);
  const slow = await fake((_l, s) => { let i = 0; const t = setInterval(() => { if (i < line.length) s.write(line.subarray(i, ++i)); else { clearInterval(t); s.end(); } }, 1); });
  try { assert.deepEqual(await requestReview(slow.path, REQ, { timeoutMs: 5000 }), { status: "verdict", usage: U, verdict: v }); } finally { await slow.close(); }
  for (const [cap, want] of [[line.length, "verdict"], [line.length - 1, "too_large"]]) {
    const svc = await fake((_l, s) => s.end(line));
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 2000, maxReplyBytes: cap }), want === "verdict" ? { status: "verdict", usage: U, verdict: v } : { status: "error", reason: "too_large" }); } finally { await svc.close(); }
  }
});

test("the injected call cannot change the head or slip in another SHA's verdict", async () => {
  const rows = [];
  const record = async (r) => { rows.push(r); };
  const job = () => ({ projectId: "p", round: 0, request: { ...REQ } });
  // Mutating the request it was given does nothing (a frozen copy), so BASE's verdict is refused for HEAD.
  const mutate = async (r) => { try { r.head = BASE; } catch {} return { status: "verdict", usage: U, verdict: { ...PASS, sha: BASE } }; };
  assert.deepEqual(await runReviewJob({ call: mutate, record }, job()), { status: "error", reason: "bad_verdict", retry: false, usage: U });
  // A getter on sha that changes after three reads, or a Proxy verdict, never stores another SHA's verdict.
  let n = 0;
  const shifty = { verdict: "PASS", summary: "ok", findings: [], get sha() { return n++ < 3 ? HEAD : BASE; } };
  const out = await runReviewJob({ call: async () => ({ status: "verdict", usage: U, verdict: shifty }), record }, job());
  if (out.status === "stored") assert.equal(rows.at(-1).verdict.sha, HEAD);
  assert.deepEqual(await runReviewJob({ call: async () => ({ status: "verdict", usage: U, verdict: new Proxy({ ...PASS }, {}) }), record }, job()), { status: "error", reason: "bad_verdict", retry: false, usage: U });
  for (const r of rows) { assert.equal(r.headSha, HEAD); assert.equal(r.verdict.sha, HEAD); }
  // A call that refuses its own input before sending is bad_call, not closed, and still no retry.
  assert.deepEqual(await runReviewJob({ call: (r) => requestReview("", r), record }, job()), { status: "error", reason: "bad_call", retry: false });
});

test("bad call options are refused before anything is sent", async () => {
  assert.throws(() => requestReview("/tmp/x.sock", REQ, null), (e) => e instanceof ReviewError && e.code === "bad_input");
  for (const o of [{ timeoutMs: 2 ** 31 }, { timeoutMs: NaN }, { timeoutMs: 0 }, { maxReplyBytes: NaN }, { maxReplyBytes: 1 }]) {
    assert.throws(() => requestReview("/nonexistent.sock", REQ, o), (e) => e instanceof ReviewError && e.code === "bad_input", JSON.stringify(o));
  }
  assert.throws(() => requestReview("/tmp/x.sock", REQ, { maxReplyBytes: 2 * 1048576 }), (e) => e instanceof ReviewError && e.code === "bad_input");
  for (const p of ["", 1, null, "/tmp/a\0b.sock", `/tmp/${"x".repeat(120)}.sock`]) assert.throws(() => requestReview(p, REQ), (e) => e instanceof ReviewError && e.code === "bad_input");
});

test("the fixed request is checked before anything is sent", () => {
  const code = (v) => { try { parseReviewRequest(v); return "ok"; } catch (e) { assert.ok(e instanceof ReviewError); return e.code; } };
  assert.equal(code(REQ), "ok");
  for (const bad of [
    null, [], { ...REQ, extra: 1 }, { ...REQ, kind: "challenge" }, { ...REQ, head: "A".repeat(40) }, { ...REQ, base: HEAD },
    { ...REQ, projectSlug: "Bad_Slug" }, { ...REQ, contract: "../etc/passwd" }, { ...REQ, contract: "docs/modules/../x.md" },
    Object.defineProperty({ projectSlug: "a", base: BASE, contract: REQ.contract, kind: "review" }, "head", { get: () => HEAD, enumerable: true }),
    Object.assign(Object.create({ inherited: 1 }), REQ),
    new Proxy({ ...REQ }, {}), new Proxy({}, { getPrototypeOf() { throw new Error("trap"); } }),
  ]) assert.equal(code(bad), "bad_input", JSON.stringify(bad));
});

test("validation cannot be changed by an importer; the job is a plain object read from own data properties", async () => {
  const mod = await import("../dist/index.js");
  mod.SHA.compile(".*");
  assert.throws(() => parseReviewRequest({ ...REQ, head: "HEAD" }), (e) => e instanceof ReviewError && e.code === "bad_input");
  assert.throws(() => parseReviewRequest({ ...REQ, contract: "../../etc/shadow" }), (e) => e instanceof ReviewError && e.code === "bad_input");
  mod.SHA.compile(mod.SHA_PATTERN);
  let reads = 0;
  const job = { round: 0, request: REQ };
  Object.defineProperty(job, "projectId", { enumerable: true, get: () => (reads++ === 0 ? "p1" : "") });
  await assert.rejects(runReviewJob({ call: async () => ({ status: "verdict", usage: U, verdict: PASS }), record: async () => {} }, job), (e) => e instanceof ReviewError && e.code === "bad_input");
  for (const bad of [Object.assign(Object.create({ x: 1 }), { projectId: "p", round: 0, request: REQ }), { projectId: "p", round: 0, request: REQ, extra: 1 }]) {
    await assert.rejects(runReviewJob({ call: async () => ({ status: "verdict", usage: U, verdict: PASS }), record: async () => {} }, bad), (e) => e instanceof ReviewError && e.code === "bad_input");
  }
  await assert.rejects(runReviewJob({ call: async () => ({ status: "verdict", usage: U, verdict: PASS }), record: async () => {} }, null), (e) => e instanceof ReviewError && e.code === "bad_input");
  const rows = [];
  await runReviewJob({ call: async () => ({ status: "verdict", usage: U, verdict: PASS }), record: async (r) => { rows.push(r); } }, { projectId: "p1", round: 2, request: REQ });
  assert.deepEqual(rows, [{ projectId: "p1", headSha: HEAD, round: 2, verdict: PASS }]);
});
