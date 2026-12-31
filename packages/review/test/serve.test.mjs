// M3.4-c3-a (docs/modules/M3.4.md, design note "The host service answers once and says when nothing started"): the host
// service's socket side, asked by the real clients (`requestReview`, `requestTieBreak`) with fake model runners.
import { afterEach, test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { CAPS, MAX_CHALLENGE_PROMPT, MAX_CHALLENGE_TEXT, NotStarted, createReviewServer, requestChallenge, requestReview, requestTieBreak, MAX_REQUEST_BYTES } = await import("../dist/index.js");

const HEAD = "a".repeat(40);
const REQ = { projectSlug: "demo-app", base: "b".repeat(40), head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const D = (finding) => ({ finding, severity: "high", file: "a.ts", line: 1, evidence: "e", consequence: "c", reason: "r" });
const TB = { ...REQ, kind: "tie-break", round: 1, disputes: [D("F1")] };
const CH = { kind: "challenge", head: HEAD, prompt: "which modules?" };
const U = { model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const later = () => Date.now() + 60_000;
const error = (reason) => ({ status: "error", reason });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** A reply or a close that never comes fails its test, instead of holding the run. */
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
/** Waits for a state instead of a time a busy host may miss; a state that never comes fails the test. */
const reached = async (what, cond) => { for (const end = Date.now() + 20_000; !cond(); await wait(5)) assert.ok(Date.now() < end, `never reached: ${what}`); };

// A test that fails before its own `close` would leave its server listening; the process then never ends, and the failure is
// never shown (a CI run hung 24 minutes on that). So every service still open is closed after each test.
const open = new Set();
afterEach(() => { for (const close of open) close(); });

async function service(over = {}) {
  const s = { runs: [], logs: [] };
  const dir = mkdtempSync(join(tmpdir(), "rv-"));
  s.path = join(dir, "s.sock");
  const { review, tieBreak, challenge, ...rest } = over;
  s.server = createReviewServer({
    runners: {
      review: async (req, o) => { s.runs.push(req); s.signal = o.signal; return review ? review(req, o) : { usage: U, verdict: PASS }; },
      tieBreak: async (req, o) => { s.runs.push(req); return tieBreak ? tieBreak(req, o) : { usage: U, head: req.head, rulings: req.disputes.map((d) => ({ finding: d.finding, outcome: "upheld", reason: "x" })) }; },
      challenge: async (req, o) => { s.runs.push(req); return challenge ? challenge(req, o) : { usage: U, text: "{}" }; },
    },
    log: (l) => s.logs.push(l), ...rest,
  });
  const socks = new Set();
  s.server.on("connection", (c) => { socks.add(c); c.on("close", () => socks.delete(c)); });
  await new Promise((r) => s.server.listen(s.path, r));
  const drop = () => { for (const c of socks) c.destroy(); s.server.close(); rmSync(dir, { recursive: true, force: true }); };
  open.add(drop);
  s.close = () => new Promise((r) => s.server.close(() => { open.delete(drop); rmSync(dir, { recursive: true, force: true }); r(); }));
  return s;
}
/** Sends raw bytes and returns all that comes back. */
const raw = (path, bytes) => new Promise((resolve) => {
  const c = createConnection(path);
  let out = "";
  c.on("data", (d) => { out += d; });
  c.on("close", () => resolve(out));
  c.on("error", () => {});
  c.write(bytes);
});

test("both kinds: the runner gets exactly the parsed request, and the client reads its answer", async () => {
  const s = await service();
  const deadlineAt = later();
  assert.deepEqual(await requestReview(s.path, REQ, { deadlineAt }), { status: "verdict", verdict: PASS, usage: U });
  assert.deepEqual(await requestTieBreak(s.path, TB, { deadlineAt }), { status: "rulings", rulings: [{ finding: "F1", outcome: "upheld", reason: "x" }], usage: U });
  assert.deepEqual(s.runs, [{ ...REQ, deadlineAt }, { ...TB, deadlineAt }]);
  assert.deepEqual(s.logs.map(({ ms, ...l }) => l), [{ kind: "review", head: HEAD, outcome: "answered" }, { kind: "tie-break", head: HEAD, outcome: "answered" }]);
  await s.close();
});

test("a challenge: the runner gets exactly the parsed request, and the client gives its text and its usage, judged by nobody yet", async () => {
  const s = await service();
  const deadlineAt = later();
  assert.deepEqual(await requestChallenge(s.path, CH, { deadlineAt }), { status: "answer", text: "{}", usage: U });
  assert.deepEqual(s.runs, [{ ...CH, deadlineAt }]);
  assert.deepEqual(s.logs.map(({ ms, ...l }) => l), [{ kind: "challenge", head: HEAD, outcome: "answered" }], "the prompt is in no log");
  // The largest prompt is read whole, also when every character is 6 bytes of JSON.
  const prompt = "\u0001".repeat(MAX_CHALLENGE_PROMPT);
  assert.equal((await requestChallenge(s.path, { ...CH, prompt }, { deadlineAt })).status, "answer");
  assert.equal(s.runs[1].prompt.length, MAX_CHALLENGE_PROMPT);
  await s.close();
});

test("a challenge that is malformed sends nothing; one that is late or finds no place is not charged", async () => {
  const s = await service({ now: () => Date.now() + 120_000 });
  for (const bad of [null, {}, { ...CH, kind: "review" }, { ...CH, head: "main" }, { ...CH, prompt: "  " }, { ...CH, prompt: 1 }, { ...CH, prompt: `${"x".repeat(MAX_CHALLENGE_PROMPT)}x` }, { ...CH, projectSlug: "demo-app" }, { ...CH, deadlineAt: -1 }]) {
    assert.throws(() => requestChallenge(s.path, bad), (e) => e.name === "ReviewError" && e.code === "bad_input");
  }
  assert.equal(await raw(s.path, `${JSON.stringify({ ...CH, extra: 1 })}\n`), '{"ok":false,"error":"bad_request"}\n');
  assert.deepEqual(await requestChallenge(s.path, CH, { deadlineAt: later() }), error("not_sent"));
  assert.equal(s.runs.length, 0);
  await s.close();
  const none = await service({ challenge: () => { throw new NotStarted("no_key"); } });
  assert.deepEqual(await requestChallenge(none.path, CH, { deadlineAt: later() }), error("not_sent"));
  // PR568-r1: the deadline may come in the request too, and a call that did not start is still `not_sent`.
  assert.deepEqual(await requestChallenge(none.path, { ...CH, deadlineAt: later() }), error("not_sent"));
  // With the default options a challenge has no deadline, so it is refused before anything is sent, and the service
  // refuses such a line: no unstarted call can come back as `service_error`.
  assert.throws(() => requestChallenge(none.path, CH), (e) => e.name === "ReviewError" && e.code === "bad_input");
  assert.equal(await raw(none.path, `${JSON.stringify(CH)}\n`), '{"ok":false,"error":"bad_request"}\n');
  await none.close();
});

test("a challenge's failure is an error that shows nothing of it; an empty text keeps its usage", async () => {
  const empty = await service({ challenge: () => ({ usage: U, text: "" }) });
  assert.deepEqual(await requestChallenge(empty.path, CH, { deadlineAt: later() }), { status: "answer", text: "", usage: U });
  await empty.close();
  for (const [challenge, reason] of [[() => { throw new Error("sk-secret"); }, "service_error"], [() => ({ text: "{}" }), "service_error"], [() => ({ usage: U, text: 1 }), "bad_reply"], [() => ({ usage: U, text: "x".repeat(MAX_CHALLENGE_TEXT + 1) }), "bad_reply"]]) {
    const s = await service({ challenge });
    assert.deepEqual(await requestChallenge(s.path, CH, { deadlineAt: later() }), error(reason));
    assert.ok(!JSON.stringify(s.logs).includes("sk-"));
    await s.close();
  }
});

test("c3 acceptance item: a request past its deadline by the service's clock starts nothing and is never charged", async () => {
  const s = await service({ now: () => Date.now() + 120_000 });
  const deadlineAt = later();
  assert.deepEqual(await requestReview(s.path, REQ, { deadlineAt }), error("not_sent"));
  assert.deepEqual(await requestTieBreak(s.path, TB, { deadlineAt }), error("not_sent"));
  assert.equal(s.runs.length, 0);
  assert.equal(await raw(s.path, `${JSON.stringify({ ...REQ, deadlineAt })}\n`), '{"ok":false,"error":"deadline_passed"}\n');
  await s.close();
});

test("a service with no free place starts nothing and says so; a place is free again once its run has ended", async () => {
  let release;
  const s = await service({ concurrency: 1, review: () => new Promise((r) => { release = () => r({ usage: U, verdict: PASS }); }) });
  const first = requestReview(s.path, REQ, { deadlineAt: later() });
  await reached("the first run started", () => release);
  assert.deepEqual(await requestTieBreak(s.path, TB, { deadlineAt: later() }), error("not_sent"));
  assert.equal(s.runs.length, 1);
  release();
  assert.equal((await first).status, "verdict");
  assert.equal((await requestTieBreak(s.path, TB, { deadlineAt: later() })).status, "rulings");
  await s.close();
});

test("a bad answer of the model keeps its usage; a runner's failure is a fixed code that shows nothing of it", async () => {
  const bad = await service({ review: () => ({ usage: U, verdict: { ...PASS, sha: "c".repeat(40) } }), tieBreak: () => ({ usage: U, head: HEAD, rulings: "none" }) });
  assert.deepEqual(await requestReview(bad.path, REQ), { ...error("bad_verdict"), usage: U });
  assert.deepEqual(await requestTieBreak(bad.path, TB), { ...error("bad_rulings"), usage: U });
  await bad.close();
  for (const review of [() => { throw new Error("sk-secret"); }, () => ({ verdict: PASS }), () => ({ usage: { ...U, inputTokens: -1 }, verdict: PASS }), () => null]) {
    const s = await service({ review });
    assert.equal(await raw(s.path, `${JSON.stringify(REQ)}\n`), '{"ok":false,"error":"run_failed"}\n');
    assert.ok(!JSON.stringify(s.logs).includes("sk-"));
    await s.close();
  }
  // An answer with a part missing, or one JSON cannot write, is still one line; the first keeps its usage.
  const none = await service({ review: () => ({ usage: U, verdict: undefined }), tieBreak: () => ({ usage: U, head: HEAD, rulings: undefined }) });
  assert.deepEqual(await requestReview(none.path, REQ), { ...error("bad_verdict"), usage: U });
  assert.deepEqual(await requestTieBreak(none.path, TB), { ...error("bad_rulings"), usage: U });
  await none.close();
  const deep = await service({ review: () => { let v = []; for (let i = 0; i < 200_000; i++) v = [v]; return { usage: U, verdict: v }; } });
  assert.equal(await raw(deep.path, `${JSON.stringify(REQ)}\n`), '{"ok":false,"error":"run_failed"}\n');
  await deep.close();
  const big = await service({ review: () => ({ usage: U, verdict: "x".repeat(5_000_000) }) });
  assert.deepEqual(await requestReview(big.path, REQ), error("service_error"));
  assert.equal(big.logs[0].outcome, "too_large");
  await big.close();
});

test("a run is stopped at its limit and when its client goes away; an answer that still came is given with its usage", async () => {
  const until = (o) => new Promise((_r, rej) => o.signal.addEventListener("abort", () => rej(new Error("killed"))));
  const s = await service({ runTimeoutMs: 40, review: (_q, o) => until(o) });
  assert.equal(await raw(s.path, `${JSON.stringify(REQ)}\n`), '{"ok":false,"error":"run_timeout"}\n');
  await s.close();
  const slow = await service({ runTimeoutMs: 20, review: async () => { await wait(60); return { usage: U, verdict: PASS }; } });
  assert.equal((await requestReview(slow.path, REQ)).status, "verdict");
  await slow.close();
  const left = await service({ review: (_q, o) => until(o) });
  assert.equal((await requestReview(left.path, REQ, { timeoutMs: 500 })).reason, "timeout");
  await reached("the run of a client that left is stopped", () => left.signal?.aborted);
  await left.close();
});

test("a runner that ignores the stop is left behind: its client is answered, and its place stays taken until it ends", async () => {
  let end;
  const s = await service({ concurrency: 1, runTimeoutMs: 20, stopGraceMs: 30, review: () => new Promise((r) => { end = () => r({ usage: U, verdict: PASS }); }) });
  assert.equal(await raw(s.path, `${JSON.stringify(REQ)}\n`), '{"ok":false,"error":"run_timeout"}\n');
  assert.deepEqual(await requestTieBreak(s.path, TB, { deadlineAt: later() }), error("not_sent"));
  assert.equal(s.runs.length, 1);
  end();
  await wait(5);
  assert.equal((await requestTieBreak(s.path, TB, { deadlineAt: later() })).status, "rulings");
  await s.close();
});

test("a deadline that passes while the runner prepares: it is told not to start, and the client is not charged", async () => {
  let clock = 0;
  let started = 0;
  const review = async (_q, o) => { assert.equal(o.mayStart(), true); clock = 120_000; if (!o.mayStart()) throw new NotStarted(); started++; return { usage: U, verdict: PASS }; };
  const s = await service({ now: () => Date.now() + clock, review });
  assert.deepEqual(await requestReview(s.path, REQ, { deadlineAt: later() }), error("not_sent"));
  assert.equal(started, 0);
  await s.close();
  // A client that left right after its line: the model is not started for it either.
  let may;
  const left = await service({ review: async (_q, o) => { await reached("the client is seen as gone", () => o.signal.aborted); may = o.mayStart(); throw new NotStarted(); } });
  const c = createConnection(left.path);
  c.resume();
  await new Promise((r) => c.on("connect", r));
  c.end(`${JSON.stringify(REQ)}\n`);
  await new Promise((r) => c.on("close", r));
  await reached("the runner asked", () => may !== undefined);
  assert.equal(may, false);
  await left.close();
});

test("a client that ends its stream is gone in the same step, before the socket's close event (PR558-r3)", async () => {
  let o;
  let seen;
  const s = await service({ review: async (_q, opts) => { o = opts; await new Promise((r) => opts.signal.addEventListener("abort", r, { once: true })); throw new NotStarted(); } });
  // Added after the service's own handlers, so it runs right after the service's `end` handler and before any `close`.
  s.server.on("connection", (sock) => sock.on("end", () => { seen = o?.mayStart(); }));
  const c = createConnection(s.path);
  c.resume();
  await new Promise((r) => c.on("connect", r));
  c.end(`${JSON.stringify(REQ)}\n`);
  await reached("the end was seen", () => seen !== undefined);
  assert.equal(seen, false);
  await s.close();
});

test("a run past its limit may not start, even before the timer has run (monotonic limit)", async () => {
  let may;
  const s = await service({ runTimeoutMs: 150, review: async (_q, o) => { for (const end = performance.now() + 200; performance.now() < end;); may = o.mayStart(); throw new NotStarted(); } });
  const c = createConnection(s.path);
  c.resume();
  await new Promise((r) => c.on("connect", r));
  c.end(`${JSON.stringify(REQ)}\n`);
  await reached("the runner asked", () => may !== undefined);
  assert.equal(may, false);
  await s.close();
});

test("only one whole, well-formed line is a request; anything else starts nothing", async () => {
  const s = await service();
  const line = JSON.stringify(REQ);
  const refused = '{"ok":false,"error":"bad_request"}\n';
  for (const bytes of ["\n", "{}\n", `${line}\n${line}\n`, `${line}\nx`, `${JSON.stringify({ ...REQ, kind: "challenge" })}\n`, `${JSON.stringify({ ...REQ, extra: 1 })}\n`, `${line.replace('"kind"', '"kind":"review","kind"')}\n`, `${JSON.stringify({ ...REQ, head: "../x" })}\n`, Buffer.from([0xff, 0x0a])]) {
    assert.equal(await raw(s.path, bytes), refused, String(bytes).slice(0, 60));
  }
  // Its own service: the short limit must not also have to hold for the large requests on a busy host.
  const brief = await service({ ioTimeoutMs: 60 });
  assert.equal(await raw(brief.path, line), "", "a line that never ends is cut at the time limit");
  assert.equal(brief.runs.length, 0);
  await brief.close();
  assert.equal(await raw(s.path, "x".repeat(MAX_REQUEST_BYTES + 1)), refused);
  assert.equal(s.runs.length, 0);
  // The largest tie-break the client's rules allow is read whole.
  const t = "\u0001".repeat(2000);
  const disputes = Array.from({ length: 100 }, (_, i) => ({ ...D(`F${i + 1}`), file: "\u0001".repeat(299) + "f", evidence: `${t.slice(1)}e`, consequence: `${t.slice(1)}c`, reason: `${t.slice(1)}r` }));
  const full = await service();
  assert.equal((await requestTieBreak(full.path, { ...TB, disputes }, { deadlineAt: later() })).status, "rulings");
  await full.close();
  await s.close();
});

test("why nothing was started goes to the log as a fixed code, never to the client", async () => {
  const s = await service({ review: async (req) => { throw new NotStarted(req.contract.endsWith("M1.md") ? "fetch_failed" : "Bad text: sk-x"); } }); // not a key
  for (const contract of [REQ.contract, "docs/modules/M2.md"]) assert.deepEqual(await requestReview(s.path, { ...REQ, contract }, { deadlineAt: later() }), error("not_sent"));
  assert.deepEqual(s.logs.map(({ ms, ...l }) => l), ["fetch_failed", "not_started"].map((why) => ({ kind: "review", head: HEAD, outcome: "deadline_passed", why })));
  await s.close();
});

test("c3-b-3a: a re-review's settled findings reach the runner as they were sent, up to the most a verdict can hold", async () => {
  const s = await service();
  const settled = [D("F1"), D("F3")];
  assert.equal((await requestReview(s.path, { ...REQ, settled }, { deadlineAt: later() })).status, "verdict");
  assert.deepEqual(s.runs[0].settled, settled);
  // The largest request: every text at its cap, in characters that JSON writes with 6 bytes.
  const wide = (n) => "\u0001".repeat(n);
  const most = Array.from({ length: 100 }, (_, i) => ({ finding: `F${i + 1}`, severity: "high", file: wide(CAPS.file), line: 1, evidence: wide(CAPS.evidence), consequence: wide(CAPS.consequence), reason: wide(2000) }));
  assert.equal((await requestReview(s.path, { ...REQ, settled: most }, { deadlineAt: later() })).status, "verdict");
  assert.deepEqual(s.runs[1].settled, most);
  for (const bad of [[], null, undefined, [D("F1"), D("F1")], [D("F101")], [{ ...D("F1"), reason: "" }], [{ ...D("F1"), extra: 1 }], Array.from({ length: 101 }, () => D("F1"))]) {
    assert.throws(() => requestReview(s.path, { ...REQ, settled: bad }), { code: "bad_input" });
  }
  assert.equal(await raw(s.path, `${JSON.stringify({ ...REQ, settled: [] })}\n`), '{"ok":false,"error":"bad_request"}\n');
  assert.equal(s.runs.length, 2);
  await s.close();
});
