// M3.4-c1 (docs/modules/M3.4.md, decision 8): the review call and the review job against a fake host service (AT9).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket } from "node:net";
import { performance } from "node:perf_hooks";
const { requestReview, runReviewJob, parseReviewRequest, requestExpired, DEADLINE_PASSED, DRAIN_MS, ReviewError } = await import("../dist/index.js");

const HEAD = "a".repeat(40);
const PID = "11111111-1111-4111-8111-111111111111";
const BASE = "b".repeat(40);
const REQ = { projectSlug: "demo-app", base: BASE, head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const { projectSlug: _slug, ...COMMIT } = REQ;
const SLUG_OF = async (id) => { assert.equal(id, PID); return REQ.projectSlug; };
const USAGE = { model: "gpt-5-codex", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
const U = JSON.stringify(USAGE);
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
  const svc = await fake(reply({ ok: true, verdict: CR, usage: USAGE }));
  const stored = [];
  try {
    const out = await runReviewJob(
      { slugOf: SLUG_OF, call: (r) => requestReview(svc.path, r, { timeoutMs: 2000 }), record: async (row) => { stored.push(row); } },
      { projectId: PID, round: 0, request: { ...COMMIT } },
    );
    assert.deepEqual(out, { status: "stored", verdict: "CHANGES_REQUESTED", usage: USAGE });
    assert.equal(svc.seen.length, 1);
    assert.deepEqual(JSON.parse(svc.seen[0]), REQ);
    assert.deepEqual(Object.keys(JSON.parse(svc.seen[0])), ["projectSlug", "base", "head", "contract", "kind"]);
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0], { projectId: PID, headSha: HEAD, round: 0, verdict: CR });
  } finally { await svc.close(); }
});

test("AT9 (c1 half): a service timeout is error with retry false, nothing stored, no second call", async () => {
  const svc = await fake(() => {}); // accepts and never answers
  let calls = 0;
  const stored = [];
  try {
    const out = await runReviewJob(
      { slugOf: SLUG_OF, call: (r) => { calls++; return requestReview(svc.path, r, { timeoutMs: 150 }); }, record: async (row) => { stored.push(row); } },
      { projectId: PID, round: 0, request: COMMIT },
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
    [(_l, s) => s.end(JSON.stringify({ ok: true, verdict: PASS, usage: USAGE })), "closed"], // no newline: a cut answer
    [(_l, s) => s.end("x".repeat(400) + "\n"), "too_large"],
    [(_l, s) => s.end("not json\n"), "bad_reply"],
    [reply({ ok: true, verdict: PASS, extra: 1, usage: USAGE }), "bad_reply"],
    [reply({ ok: false, error: "codex_failed" }), "service_error"],
    [reply({ ok: true, verdict: { ...PASS, sha: BASE }, usage: USAGE }), "bad_verdict"], // another SHA's verdict
    [reply({ ok: true, verdict: { ...CR, findings: [] }, usage: USAGE }), "bad_verdict"],
  ];
  for (const [answer, reason] of cases) {
    const svc = await fake(answer);
    // A bad_verdict answer was paid for, so it carries the usage the service reported (M3.4-c2-a).
    const want = reason === "bad_verdict" ? { status: "error", reason, usage: USAGE } : { status: "error", reason };
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 1000, maxReplyBytes: 300 }), want, reason); }
    finally { await svc.close(); }
  }
  const svc = await fake(reply({ ok: true, verdict: PASS, usage: USAGE }));
  try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 1000 }), { status: "verdict", verdict: PASS, usage: USAGE }); }
  finally { await svc.close(); }
});

test("AT9: the job re-checks an injected verdict and never re-calls after a store failure", async () => {
  let calls = 0;
  const call = async () => { calls++; return { status: "verdict", verdict: { ...PASS, sha: BASE }, usage: USAGE }; };
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call, record: async () => {} }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
  const ok = async () => { calls++; return { status: "verdict", verdict: PASS, usage: USAGE }; };
  // A store failure keeps the paid verdict, so the dead-letter path can retry the store, never the review.
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: ok, record: async () => { throw new Error("db down"); } }, { projectId: PID, round: 1, request: COMMIT }),
    { status: "error", reason: "store_failed", retry: false, usage: USAGE, unstored: { projectId: PID, headSha: HEAD, round: 1, verdict: PASS } });
  assert.equal(calls, 2);
  // A malformed injected result is an error, never a throw or an unknown reason.
  let n = 0;
  for (const res of [undefined, null, { status: "error", reason: "whatever" }, { status: "other" },
    { get status() { throw new Error("boom"); } }, { status: "error", get reason() { return n++ === 0 ? "timeout" : "evil"; } },
    new Proxy({ status: "verdict", verdict: PASS, usage: USAGE }, {}), { status: "verdict", verdict: PASS, extra: 1, usage: USAGE }]) {
    assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => res, record: async () => {} }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "bad_reply", retry: false });
  }
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => { throw new Error("x"); }, record: async () => {} }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "closed", retry: false });
});

test("AT9: an answer split byte by byte (a multi-byte character across chunks) and one exactly at the cap are read whole", async () => {
  const v = { ...PASS, summary: "ok \u00e9\u20ac" };
  const line = Buffer.from(`${JSON.stringify({ ok: true, verdict: v, usage: USAGE })}\n`);
  const slow = await fake((_l, s) => { let i = 0; const t = setInterval(() => { if (i < line.length) s.write(line.subarray(i, ++i)); else { clearInterval(t); s.end(); } }, 1); });
  try { assert.deepEqual(await requestReview(slow.path, REQ, { timeoutMs: 5000 }), { status: "verdict", verdict: v, usage: USAGE }); } finally { await slow.close(); }
  for (const [cap, want] of [[line.length, "verdict"], [line.length - 1, "too_large"]]) {
    const svc = await fake((_l, s) => s.end(line));
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 2000, maxReplyBytes: cap }), want === "verdict" ? { status: "verdict", verdict: v, usage: USAGE } : { status: "error", reason: "too_large" }); } finally { await svc.close(); }
  }
});

test("design note \"The reply has one buffer\" (PR397-r4): a large answer in many small chunks crosses every growth step and is read whole; one byte over the cap is too_large", async () => {
  const f = { severity: "low", file: "a.ts", line: 1, evidence: "e".repeat(2000), consequence: "c".repeat(2000) };
  const v = { ...PASS, summary: "s".repeat(4000), findings: Array.from({ length: 100 }, () => f) };
  const line = Buffer.from(`${JSON.stringify({ ok: true, verdict: v, usage: USAGE })}\n`);
  assert.ok(line.length > 4 * 65536);
  const chunked = (s) => { for (let i = 0; i < line.length; i += 7) s.write(line.subarray(i, i + 7)); s.end(); };
  for (const [cap, want] of [[undefined, "verdict"], [line.length, "verdict"], [line.length - 1, "too_large"]]) {
    const svc = await fake((_l, s) => chunked(s));
    const opts = cap === undefined ? { timeoutMs: 10000 } : { timeoutMs: 10000, maxReplyBytes: cap };
    // No per-chunk list is joined at the end: the client never calls Buffer.concat.
    const concat = Buffer.concat;
    let joins = 0;
    Buffer.concat = (...a) => { joins++; return concat(...a); };
    try { assert.deepEqual(await requestReview(svc.path, REQ, opts), want === "verdict" ? { status: "verdict", verdict: v, usage: USAGE } : { status: "error", reason: "too_large" }); } finally { Buffer.concat = concat; await svc.close(); }
    assert.equal(joins, 0);
  }
});

test("the injected call cannot change the head or slip in another SHA's verdict", async () => {
  const rows = [];
  const record = async (r) => { rows.push(r); };
  const job = () => ({ projectId: PID, round: 0, request: { ...COMMIT } });
  // Mutating the request it was given does nothing (a frozen copy), so BASE's verdict is refused for HEAD.
  const mutate = async (r) => { try { r.head = BASE; } catch {} return { status: "verdict", verdict: { ...PASS, sha: BASE }, usage: USAGE }; };
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: mutate, record }, job()), { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
  // A getter on sha that changes after three reads, or a Proxy verdict, never stores another SHA's verdict.
  let n = 0;
  const shifty = { verdict: "PASS", summary: "ok", findings: [], get sha() { return n++ < 3 ? HEAD : BASE; } };
  const out = await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: shifty, usage: USAGE }), record }, job());
  // Codex PR394-r1: the verdict is read by the strict reader, so an accessor is refused outright and nothing is stored.
  assert.deepEqual(out, { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
  assert.equal(rows.length, 0);
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: new Proxy({ ...PASS }, {}), usage: USAGE }), record }, job()), { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
  for (const r of rows) { assert.equal(r.headSha, HEAD); assert.equal(r.verdict.sha, HEAD); }
  // A call that refuses its own input before sending is bad_call, not closed, and still no retry.
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: (r) => requestReview("", r), record }, job()), { status: "error", reason: "bad_call", retry: false });
});

test("bad call options are refused before anything is sent", async () => {
  assert.throws(() => requestReview("/tmp/x.sock", REQ, null), (e) => e instanceof ReviewError && e.code === "bad_input");
  for (const o of [{ timeoutMs: 2 ** 31 }, { timeoutMs: NaN }, { timeoutMs: 0 }, { maxReplyBytes: NaN }, { maxReplyBytes: 1 }]) {
    assert.throws(() => requestReview("/nonexistent.sock", REQ, o), (e) => e instanceof ReviewError && e.code === "bad_input", JSON.stringify(o));
  }
  assert.throws(() => requestReview("/tmp/x.sock", REQ, { maxReplyBytes: 4 * 1048576 + 1 }), (e) => e instanceof ReviewError && e.code === "bad_input");
  for (const p of ["", 1, null, "/tmp/a\0b.sock", `/tmp/${"x".repeat(120)}.sock`]) assert.throws(() => requestReview(p, REQ), (e) => e instanceof ReviewError && e.code === "bad_input");
});

test("the fixed request is checked before anything is sent", () => {
  const code = (v) => { try { parseReviewRequest(v); return "ok"; } catch (e) { assert.ok(e instanceof ReviewError); return e.code; } };
  assert.equal(code(REQ), "ok");
  for (const bad of [
    null, [], { ...REQ, extra: 1 }, { ...REQ, kind: "challenge" }, { ...REQ, head: "A".repeat(40) }, { ...REQ, base: HEAD },
    { ...REQ, projectSlug: "Bad_Slug" }, { ...REQ, contract: "../etc/passwd" }, { ...REQ, contract: "docs/modules/../x.md" },
    Object.defineProperty({ projectSlug: REQ.projectSlug, base: BASE, contract: REQ.contract, kind: "review" }, "head", { get: () => HEAD, enumerable: true }),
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
  const job = { round: 0, request: COMMIT };
  Object.defineProperty(job, "projectId", { enumerable: true, get: () => (reads++ === 0 ? PID : "") });
  await assert.rejects(runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: PASS, usage: USAGE }), record: async () => {} }, job), (e) => e instanceof ReviewError && e.code === "bad_input");
  for (const bad of [Object.assign(Object.create({ x: 1 }), { projectId: PID, round: 0, request: COMMIT }), { projectId: PID, round: 0, request: COMMIT, extra: 1 }]) {
    await assert.rejects(runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: PASS, usage: USAGE }), record: async () => {} }, bad), (e) => e instanceof ReviewError && e.code === "bad_input");
  }
  await assert.rejects(runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: PASS, usage: USAGE }), record: async () => {} }, null), (e) => e instanceof ReviewError && e.code === "bad_input");
  const rows = [];
  await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: PASS, usage: USAGE }), record: async (r) => { rows.push(r); } }, { projectId: PID, round: 2, request: COMMIT });
  assert.deepEqual(rows, [{ projectId: PID, headSha: HEAD, round: 2, verdict: PASS }]);
});

test("Codex PR392-r1: a key the store would refuse never reaches the paid call", async () => {
  let calls = 0;
  const call = async () => { calls += 1; return { status: "verdict", verdict: CR, usage: USAGE }; };
  for (const job of [{ projectId: "p1", round: 0, request: COMMIT }, { projectId: "aaaaaaaa-1111-4111-8111-111111111111".toUpperCase(), round: 0, request: COMMIT }, { projectId: PID, round: 1000, request: COMMIT }]) {
    await assert.rejects(runReviewJob({ slugOf: SLUG_OF, call, record: async () => {} }, job), (e) => e instanceof ReviewError && e.code === "bad_input");
  }
  assert.equal(calls, 0);
  assert.equal((await runReviewJob({ slugOf: SLUG_OF, call, record: async () => {} }, { projectId: PID, round: 999, request: COMMIT })).status, "stored");
});

test("Codex PR392-r1: a rejection that throws when judged still ends as a no-retry error", async () => {
  const nasty = new Proxy({}, { getPrototypeOf() { throw new Error("trap"); } });
  const badCode = Object.create(ReviewError.prototype, { code: { get() { throw new Error("trap"); } } });
  for (const rej of [nasty, badCode]) {
    assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => { throw rej; }, record: async () => {} }, { projectId: PID, round: 0, request: COMMIT }), { status: "error", reason: "closed", retry: false });
  }
});

test("Codex PR392-r1: the largest verdict M3.4 accepts, written with 6-byte escapes, fits the answer cap", async () => {
  const big = "\u0001".repeat(2000);
  const f = { severity: "high", file: "\u0001".repeat(300), line: 1, evidence: big, consequence: big };
  const v = { verdict: "CHANGES_REQUESTED", sha: HEAD, summary: "\u0001".repeat(4000), findings: Array.from({ length: 100 }, () => f) };
  const line = JSON.stringify({ ok: true, verdict: v, usage: USAGE });
  assert.ok(Buffer.byteLength(line) > 2_600_000 && Buffer.byteLength(line) + 1 <= 4 * 1_048_576);
  const svc = await fake((_l, sock) => sock.end(`${line}\n`));
  try { assert.equal((await requestReview(svc.path, REQ)).status, "verdict"); } finally { await svc.close(); }
});

test("Codex PR392-r1 (pre-review): a verdict the store could not keep is bad_verdict before any store call", async () => {
  const f = CR.findings[0];
  for (const v of [{ ...CR, summary: "a\u0000b" }, { ...CR, findings: [{ ...f, line: 2_147_483_648 }] }, { ...CR, findings: [{ ...f, evidence: "a\ud800b" }] }]) {
    let stored = 0;
    const out = await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: v, usage: USAGE }), record: async () => { stored += 1; } }, { projectId: PID, round: 0, request: COMMIT });
    assert.deepEqual(out, { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
    assert.equal(stored, 0);
  }
});

test("Codex PR392-r2: the client accepts every contract path the prompt builder accepts (one rule)", async () => {
  const { CONTRACT_PATH_PATTERN } = await import("../dist/index.js");
  assert.equal(typeof CONTRACT_PATH_PATTERN, "string");
  const long = `docs/modules/${"M".repeat(80)}.md`;
  assert.equal(parseReviewRequest({ ...REQ, contract: long }).contract, long);
  for (const bad of [`docs/modules/${"M".repeat(81)}.md`, "docs/modules/a/b.md", "docs/x.md"]) {
    assert.throws(() => parseReviewRequest({ ...REQ, contract: bad }), (e) => e instanceof ReviewError && e.code === "bad_input");
  }
});

test("Codex PR392-r2 (pre-review): the slug rule is the database's with M2.4's first character", () => {
  for (const ok of ["ab", "ab-", "demo-", "a".repeat(40)]) assert.equal(parseReviewRequest({ ...REQ, projectSlug: ok }).projectSlug, ok);
  for (const bad of ["a", "a".repeat(41), "-ab", "Ab", "a_b"]) {
    assert.throws(() => parseReviewRequest({ ...REQ, projectSlug: bad }), (e) => e instanceof ReviewError && e.code === "bad_input", bad);
  }
});

test("Codex PR392-r3 (design note \"Presence is an own key, never a value\"): an own key set to null or undefined is present and checked, never defaulted", async () => {
  // Options: a default applies only to an absent key; null, undefined and an unknown key are refused before any send.
  let sent = 0;
  const svc = await fake((l, sock) => { sent++; reply({ ok: true, verdict: PASS, usage: USAGE })(l, sock); });
  try {
    for (const o of [{ timeoutMs: null }, { timeoutMs: undefined }, { maxReplyBytes: null }, { maxReplyBytes: undefined }, { timeout: 5 }, Object.create({ timeoutMs: 5 }), [], new Proxy({}, {})]) {
      assert.throws(() => requestReview(svc.path, REQ, o), (e) => e instanceof ReviewError && e.code === "bad_input", String(Object.keys(o)));
    }
    assert.throws(() => requestReview(svc.path, REQ, { get timeoutMs() { return 5; } }), (e) => e instanceof ReviewError && e.code === "bad_input");
    assert.equal(sent, 0, "no refused option reaches the service");
    // An absent key takes its default, and the call works.
    assert.deepEqual(await requestReview(svc.path, REQ, {}), { status: "verdict", verdict: PASS, usage: USAGE });
    assert.deepEqual(await requestReview(svc.path, REQ), { status: "verdict", verdict: PASS, usage: USAGE });
    assert.equal(sent, 2);
  } finally { await svc.close(); }
  // The injected result: an own key with an undefined value is an extra key, so bad_reply, never a stored PASS.
  let stored = 0;
  for (const res of [{ status: "verdict", verdict: PASS, reason: undefined, usage: USAGE }, { status: "error", reason: "timeout", verdict: undefined },
    { status: "error", reason: undefined }, { status: "verdict" }, { status: "error" }]) {
    assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => res, record: async () => { stored++; } }, { projectId: PID, round: 1, request: COMMIT }),
      { status: "error", reason: "bad_reply", retry: false }, JSON.stringify(Object.keys(res)));
  }
  // The right shape with an undefined verdict is a present verdict that does not parse.
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: undefined, usage: USAGE }), record: async () => { stored++; } }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
  assert.equal(stored, 0);
  // The exact shapes still work.
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: PASS, usage: USAGE }), record: async () => { stored++; } }, { projectId: PID, round: 1, request: COMMIT }), { status: "stored", verdict: "PASS", usage: USAGE });
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "error", reason: "timeout" }), record: async () => {} }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "timeout", retry: false });
  assert.equal(stored, 1);
});

test("Codex PR394-r1: the verdict itself is read by the strict reader (no JSON text, no own key holding undefined)", async () => {
  // Socket side: a double-encoded verdict (JSON text) is bad_verdict, never a PASS.
  const svc = await fake(reply({ ok: true, verdict: JSON.stringify(PASS), usage: USAGE }));
  try { assert.deepEqual(await requestReview(svc.path, REQ), { status: "error", reason: "bad_verdict", usage: USAGE }); } finally { await svc.close(); }
  // Job side: an own extra key holding undefined, JSON text, an accessor, a Proxy finding list, an extra array key or an
  // undefined key in a finding are all bad_verdict, and nothing is stored.
  let stored = 0;
  const record = async () => { stored++; };
  const f = { ...CR.findings[0], severity: "low" };
  const extraArr = [f]; extraArr.x = 1;
  for (const v of [{ ...PASS, extra: undefined }, JSON.stringify(PASS), { ...PASS, findings: new Proxy([], {}) }, { ...PASS, findings: extraArr },
    { ...PASS, findings: [{ ...f, extra: undefined }] }, { ...PASS, findings: [Object.defineProperty({ ...f }, "file", { get: () => "a.ts", enumerable: true })] },
    { ...PASS, findings: new Array(101).fill(f) }, Object.create(PASS),
    // Pre-review (low): a holey list balanced by an extra key, symbol keys, an accessor on an index and a Proxy finding.
    (() => { const a = [f, f]; delete a[0]; a.x = 1; return { ...PASS, findings: a }; })(),
    { ...PASS, [Symbol("s")]: 1 }, (() => { const a = [f]; a[Symbol("s")] = 1; return { ...PASS, findings: a }; })(),
    { ...PASS, findings: Object.defineProperty([f], "0", { get: () => f, enumerable: true }) }, { ...PASS, findings: [new Proxy({ ...f }, {})] }]) {
    assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: v, usage: USAGE }), record }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
  }
  assert.equal(stored, 0);
  // The exact shapes still store: a PASS with a low finding, and a CHANGES_REQUESTED.
  for (const v of [{ ...PASS, findings: [f] }, CR]) {
    assert.equal((await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: v, usage: USAGE }), record }, { projectId: PID, round: 1, request: COMMIT })).status, "stored");
  }
  assert.equal(stored, 2);
});

test("Codex PR394-r2: an answer that names a member twice, at any depth, is bad_reply, never a PASS", async () => {
  const pass = JSON.stringify(PASS);
  const finding = (extra) => `{"ok":true,"verdict":{"verdict":"PASS","sha":"${HEAD}","summary":"ok","findings":[{"severity":"low","file":"a",${extra}"line":1,"evidence":"e","consequence":"c"}]},"usage":${U}}`;
  // Codex PR408-r3 (3): each fixture is otherwise a valid answer (it carries the now-required usage), and is paired with
  // its twin without the repeated name, which is accepted, so only the duplicate-name rule can refuse the fixture.
  const pairs = [
    [`{"ok":false,"ok":true,"verdict":${pass},"usage":${U}}`, `{"ok":true,"verdict":${pass},"usage":${U}}`],
    [`{"ok":true,"verdict":${pass},"verdict":${pass},"usage":${U}}`, `{"ok":true,"verdict":${pass},"usage":${U}}`],
    [`{"ok":true,"verdict":${pass.replace('"verdict":"PASS"', '"verdict":"CHANGES_REQUESTED","verdict":"PASS"')},"usage":${U}}`, `{"ok":true,"verdict":${pass},"usage":${U}}`],
    [`{"ok":true,"\\u006fk":true,"verdict":${pass},"usage":${U}}`, `{"ok":true,"verdict":${pass},"usage":${U}}`],
    [`{ "ok" : true , "ok" : true, "verdict":${pass},"usage":${U}}`, `{ "ok" : true , "verdict":${pass},"usage":${U}}`],
    [`{"ok":true,"usage":${U},"verdict":${pass},"usage":${U}}`, `{"ok":true,"verdict":${pass},"usage":${U}}`],
    [finding(`"file":"b",`), finding("")],
  ];
  for (const [raw, twin] of pairs) {
    const svc = await fake((_l, sock) => sock.end(`${raw}\n`));
    try { assert.deepEqual(await requestReview(svc.path, REQ), { status: "error", reason: "bad_reply" }, raw); } finally { await svc.close(); }
    const ok = await fake((_l, sock) => sock.end(`${twin}\n`));
    try { assert.equal((await requestReview(ok.path, REQ)).status, "verdict", twin); } finally { await ok.close(); }
  }
  // Equal names in different objects, and a string value that looks like a member name, are fine.
  const ok = `{"ok":true,"verdict":{"verdict":"PASS","sha":"${HEAD}","summary":"\\"ok\\": x","findings":[{"severity":"low","file":"a","line":1,"evidence":"verdict","consequence":"c"},{"severity":"low","file":"a","line":2,"evidence":"e","consequence":"c"}]},"usage":${U}}`;
  const svc = await fake((_l, sock) => sock.end(`${ok}\n`));
  try { assert.equal((await requestReview(svc.path, REQ)).status, "verdict"); } finally { await svc.close(); }
});

test("Codex PR394-r3 (design note \"The answer is the whole stream\"): only a stream of exactly one newline-terminated line is an answer", async () => {
  const pass = `${JSON.stringify({ ok: true, verdict: PASS, usage: USAGE })}\n`;
  const err = `${JSON.stringify({ ok: false, error: "codex_failed" })}\n`;
  const cases = [
    [(_l, s) => s.end(pass + err), "bad_reply"], // a PASS line followed by an error line, in one chunk
    [(_l, s) => { s.write(pass); setTimeout(() => s.end(err), 20); }, "bad_reply"], // the same, in two chunks
    [(_l, s) => s.end(`${pass}x`), "bad_reply"], // a stray byte after the newline
    [(_l, s) => s.end(`${pass}\n`), "bad_reply"], // an empty second line
    [(_l, s) => s.end(`\n${pass}`), "bad_reply"], // an empty first line
    [(_l, s) => s.write(pass), "timeout"], // a line the service never ends is not yet an answer
    [(_l, s) => s.end(), "closed"], // an empty stream
    [(_l, s) => s.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(pass)])), "bad_reply"], // a BOM is not JSON (pre-review)
  ];
  for (const [answer, reason] of cases) {
    const svc = await fake(answer);
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 300 }), { status: "error", reason }, reason); }
    finally { await svc.close(); }
  }
  // The one valid shape: the line, then the service ends its side.
  const svc = await fake((_l, s) => { s.write(pass.slice(0, 10)); setTimeout(() => s.end(pass.slice(10)), 20); });
  try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 2000 }), { status: "verdict", verdict: PASS, usage: USAGE }); } finally { await svc.close(); }
});

test("Codex PR396-r1 (design note \"A number is read from its text, never from its value\"): a line is a plain non-negative integer on the wire", async () => {
  const at = (lineText) => `{"ok":true,"verdict":{"verdict":"PASS","sha":"${HEAD}","summary":"ok","findings":[{"severity":"low","file":"a","line":${lineText},"evidence":"e","consequence":"c"}]},"usage":${U}}`;
  for (const t of ["-1e-400", "1e-400", "-0", "1.0", "1e0", "1E0", "01", "-1", "0.5"]) {
    const svc = await fake((_l, sock) => sock.end(`${at(t)}\n`));
    try { assert.deepEqual(await requestReview(svc.path, REQ), { status: "error", reason: "bad_reply" }, t); } finally { await svc.close(); }
  }
  for (const t of ["0", "7", "2147483647"]) {
    const svc = await fake((_l, sock) => sock.end(`${at(t)}\n`));
    try { assert.equal((await requestReview(svc.path, REQ)).status, "verdict", t); } finally { await svc.close(); }
  }
  // A plain integer past the Postgres range passes the wire and is refused by parseVerdict.
  const big = await fake((_l, sock) => sock.end(`${at("2147483648")}\n`));
  try { assert.deepEqual(await requestReview(big.path, REQ), { status: "error", reason: "bad_verdict", usage: USAGE }); } finally { await big.close(); }
  // Digits inside strings are text, not numbers, also after an escaped quote.
  const svc = await fake((_l, sock) => sock.end(`${JSON.stringify({ ok: true, verdict: { ...PASS, summary: "\"-1e-400 01 1.5" }, usage: USAGE })}\n`));
  try { assert.equal((await requestReview(svc.path, REQ)).status, "verdict"); } finally { await svc.close(); }
  // An injected verdict holding -0 is refused by parseVerdict itself.
  const bad = { ...PASS, findings: [{ severity: "low", file: "a", line: -0, evidence: "e", consequence: "c" }] };
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: bad, usage: USAGE }), record: async () => {} }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
});

test("design note \"One project identity per job\" (Codex PR396-r3): the slug sent is the one looked up for the job's projectId", async () => {
  const sent = [];
  const call = async (r) => { sent.push(r); return { status: "verdict", verdict: PASS, usage: USAGE }; };
  const rows = [];
  const record = async (r) => { rows.push(r); };
  // The job names its project once: a request carrying its own projectSlug is refused before any lookup or call.
  let looked = 0;
  const slugOf = async (id) => { looked++; return id === PID ? "other-app" : "nope"; };
  await assert.rejects(runReviewJob({ slugOf, call, record }, { projectId: PID, round: 0, request: REQ }), (e) => e instanceof ReviewError && e.code === "bad_input");
  assert.equal(looked, 0);
  assert.equal(sent.length, 0);
  // The slug the call sends is the one resolved from projectId, and the row is stored under that same projectId.
  assert.deepEqual(await runReviewJob({ slugOf, call, record }, { projectId: PID, round: 0, request: COMMIT }), { status: "stored", verdict: "PASS", usage: USAGE });
  assert.equal(looked, 1);
  assert.deepEqual(sent, [{ ...COMMIT, projectSlug: "other-app" }]);
  assert.equal(rows[0].projectId, PID);
  // A lookup that fails is retry: true, with nothing sent (no review was paid for).
  sent.length = 0;
  assert.deepEqual(await runReviewJob({ slugOf: async () => { throw new Error("db down"); }, call, record }, { projectId: PID, round: 0, request: COMMIT }), { status: "error", reason: "lookup_failed", retry: true });
  // A lookup answer that no project row can hold is bad_project, also with nothing sent.
  for (const bad of ["-leading", "A-upper", "x", 7, null, undefined, { toString: () => "demo-app" }]) {
    assert.deepEqual(await runReviewJob({ slugOf: async () => bad, call, record }, { projectId: PID, round: 0, request: COMMIT }), { status: "error", reason: "bad_project", retry: false }, String(bad));
  }
  assert.equal(sent.length, 0);
});

test("pre-review of the PR396-r3 fix: record cannot change the key or verdict that store_failed carries", async () => {
  const C = "c".repeat(40);
  const frozen = [];
  const record = async (r) => {
    frozen.push(Object.isFrozen(r) && Object.isFrozen(r.verdict) && Object.isFrozen(r.verdict.findings) && r.verdict.findings.every(Object.isFrozen));
    try { r.headSha = C; } catch {}
    try { r.round = 9; } catch {}
    try { r.verdict.sha = C; } catch {}
    try { r.verdict.findings[0].severity = "low"; } catch {}
    try { r.verdict.findings.push(CR.findings[0]); } catch {}
    throw new Error("db down");
  };
  const out = await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: structuredClone(CR), usage: USAGE }), record }, { projectId: PID, round: 1, request: COMMIT });
  assert.deepEqual(out, { status: "error", reason: "store_failed", retry: false, usage: USAGE, unstored: { projectId: PID, headSha: HEAD, round: 1, verdict: CR } });
  assert.deepEqual(frozen, [true], "record gets a deeply frozen row");
  // A round of -0 is refused before any call, like any other value outside 0..999 written differently from it.
  await assert.rejects(runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: PASS, usage: USAGE }), record: async () => {} }, { projectId: PID, round: -0, request: COMMIT }), (e) => e instanceof ReviewError && e.code === "bad_input");
});

test("Codex PR397-r1, design note \"The deadline is checked when the answer is judged\": a verdict judged after the deadline is timeout", async () => {
  const real = performance.now.bind(performance);
  // The service answers a valid PASS, and the clock then jumps past the deadline before the client judges the answer
  // (as if decoding and checking it took that long); the client's timer has not fired yet.
  const svc = await fake((_l, sock) => { performance.now = () => real() + 60_000; sock.end(`${JSON.stringify({ ok: true, verdict: PASS, usage: USAGE })}\n`); });
  try {
    // Codex PR415-r1 (2): the late answer is still `timeout`, and it keeps the usage the service reported.
    // The jump (60 s) lands inside the drain window (timeoutMs 59 s + DRAIN_MS); beyond it the answer would be plain timeout.
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 59_000 }), { status: "error", reason: "timeout", usage: USAGE });
  } finally { performance.now = real; await svc.close(); }
  const svc2 = await fake(reply({ ok: true, verdict: PASS, usage: USAGE }));
  try { assert.deepEqual(await requestReview(svc2.path, REQ, { timeoutMs: 5000 }), { status: "verdict", verdict: PASS, usage: USAGE }); } finally { await svc2.close(); }
});

test("Codex PR397-r1, design note \"JSON text is bounded before it is parsed\": an answer nested deeper than its schema is bad_reply unparsed", async () => {
  const deep = "[".repeat(200_000) + "]".repeat(200_000);
  for (const body of [
    `{"ok":true,"verdict":{"verdict":"PASS","sha":"${HEAD}","summary":${deep},"findings":[]}}`,
    `{"ok":true,"verdict":{"verdict":"PASS","sha":"${HEAD}","summary":"ok","findings":[{"a":{}}]}}`,
  ]) {
    const svc = await fake((_l, sock) => sock.end(`${body}\n`));
    const realParse = JSON.parse;
    let parses = 0;
    try {
      // The fake service parses nothing; every JSON.parse counted here is the client's.
      JSON.parse = (...a) => { parses++; return realParse(...a); };
      assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000 }), { status: "error", reason: "bad_reply" });
      assert.equal(parses, 0, "the answer is refused before it is parsed");
    } finally { JSON.parse = realParse; await svc.close(); }
  }
  // Brackets inside strings are text, not nesting: a summary of brackets is still a verdict.
  const v = { ...PASS, summary: "[[[[[{{{{{ \\\" ]]" };
  const svc = await fake(reply({ ok: true, verdict: v, usage: USAGE }));
  try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000 }), { status: "verdict", verdict: v, usage: USAGE }); } finally { await svc.close(); }
});

test("Codex PR397-r2: a connect delivered after the deadline sends nothing", async () => {
  const svc = await fake(reply({ ok: true, verdict: PASS, usage: USAGE }));
  const real = performance.now.bind(performance);
  try {
    const p = requestReview(svc.path, REQ, { timeoutMs: 5000 });
    // The clock passes the deadline after the call starts and before its connect is delivered.
    performance.now = () => real() + 60_000;
    assert.deepEqual(await p, { status: "error", reason: "not_sent" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(svc.seen.length, 0, "no request reached the service");
  } finally { performance.now = real; await svc.close(); }
});

test("Codex PR397-r2: an answer with more members or entries than its schema is bad_reply unparsed", async () => {
  const body = `{"ok":true,"verdict":{"verdict":"PASS","sha":"${HEAD}","summary":"ok","findings":[${Array(600).fill("1").join(",")}]}}`;
  const svc = await fake((_l, sock) => sock.end(`${body}\n`));
  const realParse = JSON.parse;
  let parses = 0;
  try {
    JSON.parse = (...a) => { parses++; return realParse(...a); };
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000 }), { status: "error", reason: "bad_reply" });
    assert.equal(parses, 0);
  } finally { JSON.parse = realParse; await svc.close(); }
  // The widest valid answer (100 findings) is still a verdict.
  const wide = { ...CR, findings: Array(100).fill(CR.findings[0]) };
  const svc2 = await fake(reply({ ok: true, verdict: wide, usage: USAGE }));
  try { assert.deepEqual(await requestReview(svc2.path, REQ, { timeoutMs: 5000 }), { status: "verdict", verdict: wide, usage: USAGE }); } finally { await svc2.close(); }
});

test("M3.4-c2-a (design note \"A review is a run\"): a verdict whose spend cannot be tagged is never accepted; a paid bad verdict keeps its usage", async () => {
  for (const ans of [{ ok: true, verdict: PASS }, { ok: true, verdict: PASS, usage: { ...USAGE, inputTokens: -1 } },
    { ok: true, verdict: PASS, usage: { ...USAGE, inputTokens: 1.5 } }, { ok: true, verdict: PASS, usage: { ...USAGE, model: "" } },
    { ok: true, verdict: PASS, usage: { ...USAGE, extra: 1 } }, { ok: true, verdict: PASS, usage: { model: "m", inputTokens: 1 } },
    { ok: true, verdict: PASS, usage: { ...USAGE, model: "m".repeat(101) } }, { ok: true, verdict: PASS, usage: { ...USAGE, model: "gpt\u0000x" } },
    { ok: true, verdict: PASS, usage: { ...USAGE, model: "gpt 5" } }]) {
    const svc = await fake(reply(ans));
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 2000 }), { status: "error", reason: "bad_reply" }, JSON.stringify(ans.usage)); } finally { await svc.close(); }
  }
  // Job side: no usage, bad usage, a usage Proxy, an accessor, or usage on a non-bad_verdict error is bad_reply, nothing stored.
  const rows = [];
  const record = async (r) => { rows.push(r); };
  for (const res of [{ status: "verdict", verdict: PASS }, { status: "verdict", verdict: PASS, usage: { ...USAGE, outputTokens: -1 } },
    { status: "verdict", verdict: PASS, usage: new Proxy({ ...USAGE }, {}) }, { status: "verdict", verdict: PASS, usage: { ...USAGE, outputTokens: -0 } },
    { status: "verdict", verdict: PASS, usage: Object.defineProperty({ ...USAGE }, "model", { get: () => "m", enumerable: true }) },
    { status: "error", reason: "refused", usage: USAGE }, { status: "error", reason: "timeout", usage: { ...USAGE, model: "" } },
    { status: "error", reason: "bad_verdict", usage: { ...USAGE, model: "" } },
    { status: "verdict", verdict: PASS, usage: { ...USAGE, inputTokens: 2_147_483_648 } },
    { status: "verdict", verdict: PASS, usage: { ...USAGE, inputTokens: 2_000_000_000, cacheReadTokens: 200_000_000 } }]) {
    assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => res, record }, { projectId: PID, round: 1, request: COMMIT }), { status: "error", reason: "bad_reply", retry: false });
  }
  assert.equal(rows.length, 0);
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "error", reason: "bad_verdict", usage: USAGE }), record }, { projectId: PID, round: 1, request: COMMIT }),
    { status: "error", reason: "bad_verdict", retry: false, usage: USAGE });
  // Codex PR415-r1 (2): a late paid answer keeps its usage through the job, as bad_verdict does.
  assert.deepEqual(await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "error", reason: "timeout", usage: USAGE }), record }, { projectId: PID, round: 1, request: COMMIT }),
    { status: "error", reason: "timeout", retry: false, usage: USAGE });
  // The usage returned is the job's own frozen copy.
  const out = await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "verdict", verdict: PASS, usage: { ...USAGE } }), record }, { projectId: PID, round: 1, request: COMMIT });
  assert.deepEqual(out, { status: "stored", verdict: "PASS", usage: USAGE });
  assert.ok(Object.isFrozen(out.usage));
});

test("M3.4-c2-a-v6-1: nothing is written after the wall-clock deadlineAt, even while the monotonic timer still allows it", async () => {
  const svc = await fake(reply({ ok: true, usage: USAGE, verdict: PASS }));
  try {
    // The wall clock is already past the deadline (a host suspended with its monotonic clock stopped): not_sent, no request line.
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: Date.now() - 1 }), { status: "error", reason: "not_sent" });
    assert.equal(svc.seen.length, 0);
    // The wall clock passes the deadline between the call and the connect.
    const realNow = Date.now;
    const at = realNow() + 60_000;
    let r;
    try {
      const p = requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: at });
      Date.now = () => at;
      r = await p;
    } finally { Date.now = realNow; }
    assert.deepEqual(r, { status: "error", reason: "not_sent" });
    assert.equal(svc.seen.length, 0);
    // Inside the deadline the request is sent and answered as before.
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: Date.now() + 60_000 }), { status: "verdict", usage: USAGE, verdict: PASS });
    assert.equal(svc.seen.length, 1);
  } finally { await svc.close(); }
  // A malformed deadlineAt is bad input, refused before anything is sent.
  for (const bad of [Number.NaN, 1.5, "1", null, 2 ** 60, Number.POSITIVE_INFINITY, undefined]) {
    assert.throws(() => requestReview("/tmp/none.sock", REQ, { timeoutMs: 1000, deadlineAt: bad }), (e) => e instanceof ReviewError && e.code === "bad_input", String(bad));
  }
});

test("v6-1 pre-review: an injected bad_verdict without its usage is bad_reply, never a paid error without its spend", async () => {
  const out = await runReviewJob({ slugOf: SLUG_OF, call: async () => ({ status: "error", reason: "bad_verdict" }), record: async () => { throw new Error("no store"); } }, { projectId: PID, round: 0, request: COMMIT });
  assert.deepEqual(out, { status: "error", reason: "bad_reply", retry: false });
});

test("Codex PR413-r1: nothing that can stall runs between the deadline check and the write", async () => {
  const svc = await fake(reply({ ok: true, usage: USAGE, verdict: PASS }));
  const realNow = Date.now;
  const realStringify = JSON.stringify;
  const at = realNow() + 60_000;
  try {
    // Serializing the request moves the wall clock past the deadline (a host suspended while it serializes). The request
    // is built before the connect, so the check at connect sees the expiry and nothing is written.
    JSON.stringify = (v, ...rest) => { if (v && v.head === HEAD && v.projectSlug) Date.now = () => at; return realStringify(v, ...rest); };
    const r = await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: at });
    JSON.stringify = realStringify;
    assert.deepEqual(r, { status: "error", reason: "not_sent" });
    assert.equal(svc.seen.length, 0);
  } finally { JSON.stringify = realStringify; Date.now = realNow; await svc.close(); }
});

test("Codex PR413-r2: the request carries deadlineAt, and the service refuses an expired request before any Codex call", async () => {
  // The fake host service follows M3.4-c3's rule: parse the line, check `requestExpired` with its own clock, and start
  // Codex only when the request has not expired. Its clock is set past the deadline, as when the client was suspended
  // after its own check and wrote the request late.
  let serviceNow = 0;
  let codexCalls = 0;
  const svc = await fake((line, sock) => {
    const req = parseReviewRequest(JSON.parse(line));
    if (requestExpired(req, serviceNow)) return sock.end(`${JSON.stringify({ ok: false, error: DEADLINE_PASSED })}\n`);
    codexCalls += 1;
    sock.end(`${JSON.stringify({ ok: true, usage: USAGE, verdict: PASS })}\n`);
  });
  try {
    const at = Date.now() + 60_000;
    serviceNow = at; // the request reaches the service at its deadline
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: at }), { status: "error", reason: "not_sent" });
    assert.equal(svc.seen.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(svc.seen[0])), ["projectSlug", "base", "head", "contract", "kind", "deadlineAt"]);
    assert.equal(JSON.parse(svc.seen[0]).deadlineAt, at);
    assert.equal(codexCalls, 0);
    // In time by the service's clock, the same request is reviewed once.
    serviceNow = at - 1;
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: at }), { status: "verdict", usage: USAGE, verdict: PASS });
    assert.equal(codexCalls, 1);
    // The deadline may come in the request instead of the opts; it goes on the wire the same way.
    serviceNow = at;
    assert.deepEqual(await requestReview(svc.path, { ...REQ, deadlineAt: at }, { timeoutMs: 5000 }), { status: "error", reason: "not_sent" });
    assert.equal(JSON.parse(svc.seen[2]).deadlineAt, at);
    assert.equal(codexCalls, 1);
    // With no deadline the request stays exactly the five fixed keys, and it never expires.
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000 }), { status: "verdict", usage: USAGE, verdict: PASS });
    assert.deepEqual(Object.keys(JSON.parse(svc.seen[3])), ["projectSlug", "base", "head", "contract", "kind"]);
  } finally { await svc.close(); }
});

test("Codex PR413-r2: requestExpired, the wire deadlineAt's checks, and the deadline_passed answer's exact shape", async () => {
  const d = 1_000_000;
  assert.equal(requestExpired(parseReviewRequest(REQ), Number.MAX_SAFE_INTEGER), false);
  assert.equal(requestExpired(parseReviewRequest({ ...REQ, deadlineAt: d }), d - 1), false);
  assert.equal(requestExpired(parseReviewRequest({ ...REQ, deadlineAt: d }), d), true);
  assert.equal(requestExpired(parseReviewRequest({ ...REQ, deadlineAt: d }), Number.NaN), true);
  for (const bad of [Number.NaN, 1.5, "1", null, undefined, -1, -0, 2 ** 60, Number.POSITIVE_INFINITY]) {
    assert.throws(() => parseReviewRequest({ ...REQ, deadlineAt: bad }), (e) => e instanceof ReviewError && e.code === "bad_input", String(bad));
  }
  // One source: a deadline in both the opts and the request is bad input, refused before anything is sent.
  assert.throws(() => requestReview("/tmp/none.sock", { ...REQ, deadlineAt: d }, { deadlineAt: d }), (e) => e instanceof ReviewError && e.code === "bad_input");
  // Only the exact two-key answer to a request that carried `deadlineAt` is `not_sent`; another error string is still
  // `service_error`, an extra key `bad_reply`. Codex PR413-r3 (b): `deadline_passed` to a request without `deadlineAt`
  // does not answer that request, so it is `bad_reply` (charged), never an unspent outcome.
  const far = Date.now() + 600_000;
  for (const [answer, opts, want] of [
    [{ ok: false, error: DEADLINE_PASSED }, { deadlineAt: far }, "not_sent"],
    [{ ok: false, error: DEADLINE_PASSED }, {}, "bad_reply"],
    [{ ok: false, error: "deadline_passed!" }, { deadlineAt: far }, "service_error"],
    [{ ok: false, error: DEADLINE_PASSED, usage: USAGE }, { deadlineAt: far }, "bad_reply"],
  ]) {
    const svc = await fake(reply(answer));
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000, ...opts }), { status: "error", reason: want }, JSON.stringify([answer, opts])); } finally { await svc.close(); }
  }
});

test("v6-1 pre-review: a deadline_passed answer judged after the timer is still not_sent; a late verdict is timeout", async () => {
  const realPerf = performance.now;
  // The monotonic clock jumps past timeoutMs while the answer is in flight, so the end handler judges it late.
  // PR415-r2: a jump of 61 s (timeoutMs 60 s) is late but inside the drain; one past timeoutMs + DRAIN_MS is plain timeout.
  const late = (answer, jump) => (_l, sock) => { const base = realPerf.call(performance); performance.now = () => base + jump; sock.end(`${JSON.stringify(answer)}\n`); };
  for (const [answer, jump, want] of [
    [{ ok: false, error: DEADLINE_PASSED }, 61_000, { status: "error", reason: "not_sent" }],
    [{ ok: true, usage: USAGE, verdict: PASS }, 61_000, { status: "error", reason: "timeout", usage: USAGE }],
    [{ ok: false, error: DEADLINE_PASSED }, 60_000 + DRAIN_MS + 1_000, { status: "error", reason: "timeout" }],
    [{ ok: true, usage: USAGE, verdict: PASS }, 60_000 + DRAIN_MS + 1_000, { status: "error", reason: "timeout" }],
  ]) {
    const svc = await fake(late(answer, jump));
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 60_000, deadlineAt: Date.now() + 600_000 }), want); } finally { performance.now = realPerf; await svc.close(); }
  }
});

test("Codex PR413-r3 (a): the answer timer counts from the write, so a refusal is read even after a timer from the start would have fired", async () => {
  // The event loop is held for 400 ms between the call and the connect, then the service refuses 400 ms after the
  // write: about 800 ms after the call's start, but only 400 ms after the write. (Since PR415-r1 a start-anchored timer
  // would only mark the call late and the drain would still read this refusal; the verdict case below is the one that
  // tells the two anchors apart.)
  const svc = await fake((_l, sock) => setTimeout(() => sock.end(`${JSON.stringify({ ok: false, error: DEADLINE_PASSED })}\n`), 400));
  try {
    const p = requestReview(svc.path, REQ, { timeoutMs: 600, deadlineAt: Date.now() + 600_000 });
    const until = Date.now() + 400;
    while (Date.now() < until) { /* hold the event loop */ }
    assert.deepEqual(await p, { status: "error", reason: "not_sent" });
    assert.equal(svc.seen.length, 1);
  } finally { await svc.close(); }
  // Codex PR415-r2 (low): a verdict, with the loop held 700 ms before the connect and the answer 400 ms after the write
  // (timeoutMs 1000). A clock anchored at the call's start would judge it late (about 1100 ms) and return `timeout`;
  // anchored at the write it is a timely verdict, with about 600 ms of margin for a slow box.
  const svcV = await fake((_l, sock) => setTimeout(() => sock.end(`${JSON.stringify({ ok: true, usage: USAGE, verdict: PASS })}\n`), 400));
  try {
    const p = requestReview(svcV.path, REQ, { timeoutMs: 1000, deadlineAt: Date.now() + 600_000 });
    const until = Date.now() + 700;
    while (Date.now() < until) { /* hold the event loop */ }
    assert.deepEqual(await p, { status: "verdict", usage: USAGE, verdict: PASS });
  } finally { await svcV.close(); }
  // A service that stalls after the write still ends the call: `timeout` once timeoutMs has passed since the write.
  const stall = await fake(() => {});
  try { assert.deepEqual(await requestReview(stall.path, REQ, { timeoutMs: 300, deadlineAt: Date.now() + 600_000 }), { status: "error", reason: "timeout" }); } finally { await stall.close(); }
});

test("Codex PR415-r1 (1): when the answer timer fires first, a refusal or a paid answer already queued is read during the drain", async () => {
  // The service answers 150 ms after the timer (timeoutMs 200) fired: inside the drain, so it is read and judged.
  const after = (answer) => (_l, sock) => setTimeout(() => sock.end(`${JSON.stringify(answer)}\n`), 350);
  for (const [answer, want] of [
    [{ ok: false, error: DEADLINE_PASSED }, { status: "error", reason: "not_sent" }],
    [{ ok: true, usage: USAGE, verdict: PASS }, { status: "error", reason: "timeout", usage: USAGE }],
    [{ ok: true, usage: USAGE, verdict: "PASS" }, { status: "error", reason: "timeout", usage: USAGE }],
    [{ ok: false, error: "boom" }, { status: "error", reason: "timeout" }],
  ]) {
    const svc = await fake(after(answer));
    try { assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 200, deadlineAt: Date.now() + 600_000 }), want, JSON.stringify(answer)); } finally { await svc.close(); }
  }
  // Rule (b) on the late path: a late deadline_passed to a request that carried no deadlineAt is bad_reply, so plain timeout (charged).
  const noDeadline = await fake(after({ ok: false, error: DEADLINE_PASSED }));
  try { assert.deepEqual(await requestReview(noDeadline.path, REQ, { timeoutMs: 200 }), { status: "error", reason: "timeout" }); } finally { await noDeadline.close(); }
  // The drain is bounded: a service silent after the write ends as plain `timeout` after timeoutMs + DRAIN_MS.
  const stall = await fake(() => {});
  try {
    const t0 = performance.now();
    assert.deepEqual(await requestReview(stall.path, REQ, { timeoutMs: 200 }), { status: "error", reason: "timeout" });
    const took = performance.now() - t0;
    assert.ok(took >= 200 + DRAIN_MS - 50 && took < 200 + DRAIN_MS + 2000, `took ${took}`);
  } finally { await stall.close(); }
});

test("Codex PR415-r1 (3): the answer clock starts before the write, so a stall after the write gives no fresh window", async () => {
  const svc = await fake(reply({ ok: true, usage: USAGE, verdict: PASS }));
  const realPerf = performance.now;
  const realWrite = Socket.prototype.write;
  try {
    // Writing the request line moves the monotonic clock past timeoutMs (a worker paused in or right after the write).
    Socket.prototype.write = function (chunk, ...rest) {
      if (typeof chunk === "string" && chunk.includes("\"projectSlug\"")) { const base = realPerf.call(performance); performance.now = () => base + 61_000; }
      return realWrite.call(this, chunk, ...rest);
    };
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 60_000 }), { status: "error", reason: "timeout", usage: USAGE });
  } finally { Socket.prototype.write = realWrite; performance.now = realPerf; await svc.close(); }
});

test("Codex PR415-r2: the drain is a fixed window from the write; a late timer callback does not stretch it", async () => {
  // timeoutMs 300. The service, on reading the request (just after the write), holds the event loop from 250 ms to
  // 1750 ms after it, so the answer timer's callback runs about 1.45 s late. Its refusal comes 2.8 s after the write:
  // after the fixed window (300 + 2000 ms), but inside a fresh 2 s drain started by the late callback. It must not be
  // read: the call is the plain `timeout`.
  let wroteAt = 0;
  const svc = await fake((_l, sock) => {
    wroteAt = performance.now();
    setTimeout(() => { const until = Date.now() + 1500; while (Date.now() < until) { /* hold the event loop */ } }, 250);
    setTimeout(() => { if (!sock.destroyed) sock.end(`${JSON.stringify({ ok: false, error: DEADLINE_PASSED })}\n`); }, 2800);
  });
  try {
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 300, deadlineAt: Date.now() + 600_000 }), { status: "error", reason: "timeout" });
    assert.ok(performance.now() - wroteAt < 2750, "the call ends at the fixed window, before the refusal arrives");
  } finally { await svc.close(); }
});

test("Codex PR415-r3 (a): a wall-clock jump after the write is judged like a monotonic one", async () => {
  // A host suspended in or right after the write: the monotonic clock stops, the wall clock (which sizes the marker
  // lease) moves on. Writing the request line moves only Date.now.
  const realNow = Date.now;
  const realWrite = Socket.prototype.write;
  const jumpAtWrite = (jump) => {
    Socket.prototype.write = function (chunk, ...rest) {
      if (typeof chunk === "string" && chunk.includes("\"projectSlug\"")) { const base = realNow(); Date.now = () => base + jump; }
      return realWrite.call(this, chunk, ...rest);
    };
  };
  const restore = () => { Socket.prototype.write = realWrite; Date.now = realNow; };
  // Inside the drain (61 s, timeoutMs 60 s): a verdict is `timeout` with its usage; a refusal stays `not_sent`.
  for (const [answer, jump, want] of [
    [{ ok: true, usage: USAGE, verdict: PASS }, 61_000, { status: "error", reason: "timeout", usage: USAGE }],
    [{ ok: false, error: DEADLINE_PASSED }, 61_000, { status: "error", reason: "not_sent" }],
    // Past timeoutMs + DRAIN_MS on the wall clock: any answer is the plain `timeout`.
    [{ ok: true, usage: USAGE, verdict: PASS }, 60_000 + DRAIN_MS + 1_000, { status: "error", reason: "timeout" }],
    [{ ok: false, error: DEADLINE_PASSED }, 60_000 + DRAIN_MS + 1_000, { status: "error", reason: "timeout" }],
  ]) {
    const svc = await fake(reply(answer));
    const deadlineAt = realNow() + 600_000;
    try { jumpAtWrite(jump); assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 60_000, deadlineAt }), want, `${JSON.stringify(answer)} ${jump}`); } finally { restore(); await svc.close(); }
  }
  // A wall clock stepped backwards never shortens the window: the monotonic clock still bounds it.
  const svcB = await fake(reply({ ok: true, usage: USAGE, verdict: PASS }));
  try { jumpAtWrite(-3_600_000); assert.deepEqual(await requestReview(svcB.path, REQ, { timeoutMs: 60_000 }), { status: "verdict", usage: USAGE, verdict: PASS }); } finally { restore(); await svcB.close(); }
});

test("Codex PR415-r3 (a): the answer timer re-checks the wall clock, so the call ends at the earlier window", async () => {
  // timeoutMs 300, a silent service. At the write the wall clock jumps past timeoutMs + DRAIN_MS, so when the answer
  // timer fires (300 ms monotonic) nothing is left of the window: the call ends then, not 2 s later.
  const realNow = Date.now;
  const realWrite = Socket.prototype.write;
  const stall = await fake(() => {});
  try {
    Socket.prototype.write = function (chunk, ...rest) {
      if (typeof chunk === "string" && chunk.includes("\"projectSlug\"")) { const base = realNow(); Date.now = () => base + 300 + DRAIN_MS + 1_000; }
      return realWrite.call(this, chunk, ...rest);
    };
    const t0 = performance.now();
    assert.deepEqual(await requestReview(stall.path, REQ, { timeoutMs: 300 }), { status: "error", reason: "timeout" });
    const took = performance.now() - t0;
    assert.ok(took < 300 + DRAIN_MS / 2, `took ${took}`);
  } finally { Socket.prototype.write = realWrite; Date.now = realNow; await stall.close(); }
});

test("Codex PR418-r1: a wall clock corrected back after the answer timer re-arms the drain; a refusal inside the window is read", async () => {
  // timeoutMs 300. At the write the wall clock jumps 1.5 s ahead, so when the answer timer fires (300 ms) the wall clock
  // shows 1.8 s and only 500 ms of the window seem left (the drain would end at about 800 ms). 350 ms after the write the wall clock is corrected back; the
  // refusal comes 1 s after the write (after the one-shot drain would have ended), inside the window on both clocks as they read then: it is read (`not_sent`).
  const realNow = Date.now;
  const realWrite = Socket.prototype.write;
  const svc = await fake((_l, sock) => {
    setTimeout(() => { Date.now = realNow; }, 350);
    setTimeout(() => { if (!sock.destroyed) sock.end(`${JSON.stringify({ ok: false, error: DEADLINE_PASSED })}\n`); }, 1000);
  });
  try {
    Socket.prototype.write = function (chunk, ...rest) {
      if (typeof chunk === "string" && chunk.includes("\"projectSlug\"")) { const base = realNow(); Date.now = () => base + 1_500 + (realNow() - base); }
      return realWrite.call(this, chunk, ...rest);
    };
    assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 300, deadlineAt: realNow() + 600_000 }), { status: "error", reason: "not_sent" });
  } finally { Socket.prototype.write = realWrite; Date.now = realNow; await svc.close(); }
  // The same with a paid answer: a verdict at 1 s is late, so `timeout` with its usage (never the plain timeout).
  const svcV = await fake((_l, sock) => {
    setTimeout(() => { Date.now = realNow; }, 350);
    setTimeout(() => { if (!sock.destroyed) sock.end(`${JSON.stringify({ ok: true, usage: USAGE, verdict: PASS })}\n`); }, 1000);
  });
  try {
    Socket.prototype.write = function (chunk, ...rest) {
      if (typeof chunk === "string" && chunk.includes("\"projectSlug\"")) { const base = realNow(); Date.now = () => base + 1_500 + (realNow() - base); }
      return realWrite.call(this, chunk, ...rest);
    };
    assert.deepEqual(await requestReview(svcV.path, REQ, { timeoutMs: 300, deadlineAt: realNow() + 600_000 }), { status: "error", reason: "timeout", usage: USAGE });
  } finally { Socket.prototype.write = realWrite; Date.now = realNow; await svcV.close(); }
});

test("M3.4-c2-a-v6-2-i, Codex PR423-r2 (2): beforeSend is the last await before the write, after the connect", async () => {
  // Design note "Every guard is evaluated after the last await before its act": the ownership check runs after the
  // asynchronous connect, so a takeover during the connect is seen; a false, a throw or a rejection sends nothing.
  let conns = 0;
  const svc = await fake(reply({ ok: true, usage: USAGE, verdict: PASS }));
  try {
    const seenAtHook = [];
    const no = await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: Date.now() + 60_000, beforeSend: async () => { seenAtHook.push(svc.seen.length); return false; } });
    assert.deepEqual(no, { status: "error", reason: "not_sent" });
    assert.deepEqual(seenAtHook, [0]);
    assert.equal(svc.seen.length, 0);
    for (const hook of [async () => { throw new Error("read failed"); }, () => { throw new Error("sync"); }, async () => "yes", async () => 1]) {
      assert.deepEqual(await requestReview(svc.path, REQ, { timeoutMs: 5000, beforeSend: hook }), { status: "error", reason: "not_sent" });
    }
    assert.equal(svc.seen.length, 0);
    // The deadline is judged again after the hook resolves: a wall clock past it while the hook is pending sends nothing.
    const realNow = Date.now;
    const at = realNow() + 60_000;
    let late;
    try {
      late = await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: at, beforeSend: async () => { conns++; Date.now = () => at; return true; } });
    } finally { Date.now = realNow; }
    assert.deepEqual(late, { status: "error", reason: "not_sent" });
    assert.equal(conns, 1);
    assert.equal(svc.seen.length, 0);
    // A hook that answers true sends exactly the request (the hook never travels on the wire).
    let called = 0;
    const ok = await requestReview(svc.path, REQ, { timeoutMs: 5000, deadlineAt: Date.now() + 60_000, beforeSend: async () => { called++; return true; } });
    assert.deepEqual(ok, { status: "verdict", usage: USAGE, verdict: PASS });
    assert.equal(called, 1);
    assert.equal(svc.seen.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(svc.seen[0])).sort(), ["base", "contract", "deadlineAt", "head", "kind", "projectSlug"]);
  } finally { await svc.close(); }
  // The hook runs only after the connect: a connect that is refused (no service on the path) never asks it.
  let asked = 0;
  const goneDir = mkdtempSync(join(tmpdir(), "review-none-"));
  try {
    assert.deepEqual(await requestReview(join(goneDir, "s.sock"), REQ, { timeoutMs: 5000, beforeSend: async () => { asked++; return true; } }), { status: "error", reason: "refused" });
  } finally { rmSync(goneDir, { recursive: true, force: true }); }
  assert.equal(asked, 0);
  // A beforeSend that is not a function is bad input, refused before anything is sent.
  for (const bad of [true, "f", null, undefined, {}]) {
    assert.throws(() => requestReview("/tmp/none.sock", REQ, { timeoutMs: 1000, beforeSend: bad }), (e) => e instanceof ReviewError && e.code === "bad_input", String(bad));
  }
});
