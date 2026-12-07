// M3.4-c2-b-2b-3a (docs/modules/M3.4.md, design note "The tie-break asks once and is checked like a verdict"):
// the tie-break request, its answer check and the one exchange against a fake host service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { requestTieBreak, parseTieBreakRequest, parseRulings, ReviewError } = await import("../dist/index.js");

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const D = (finding) => ({ finding, severity: "medium", file: "src/a.ts", line: 3, evidence: "x", consequence: "y", reason: "the contract allows it" });
const REQ = { projectSlug: "demo-app", base: BASE, head: HEAD, contract: "docs/modules/M1.md", kind: "tie-break", round: 2, disputes: [D("F1"), D("F3")] };
const U = { model: "claude-opus", inputTokens: 900, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 };
const R = (finding, outcome) => ({ finding, outcome, reason: "because" });

async function fake(answer) {
  const dir = mkdtempSync(join(tmpdir(), "tb-svc-"));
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

test("one request, exactly the fixed shape, and the rulings come back in the disputes' order with usage", async () => {
  const svc = await fake(reply({ ok: true, head: HEAD, usage: U, rulings: [R("F3", "dismissed"), R("F1", "upheld")] }));
  try {
    const out = await requestTieBreak(svc.path, REQ);
    assert.deepEqual(out, { status: "rulings", usage: U, rulings: [R("F1", "upheld"), R("F3", "dismissed")] });
    assert.equal(svc.seen.length, 1);
    assert.deepEqual(JSON.parse(svc.seen[0]), REQ);
  } finally { await svc.close(); }
});

test("rulings that do not answer exactly the disputes are bad_rulings, and keep the paid usage", async () => {
  const cases = [
    [R("F1", "upheld")], // one missing
    [R("F1", "upheld"), R("F3", "dismissed"), R("F2", "upheld")], // one not disputed
    [R("F1", "upheld"), R("F1", "dismissed"), R("F3", "upheld")], // a repeat
    [R("F1", "upheld"), { finding: "F3", outcome: "maybe", reason: "x" }],
    [R("F1", "upheld"), { finding: "F3", outcome: "upheld", reason: "" }],
    [R("F1", "upheld"), { finding: "F3", outcome: "upheld", reason: "x", builder: "fixing" }],
    [],
  ];
  for (const rulings of cases) {
    const svc = await fake(reply({ ok: true, head: HEAD, usage: U, rulings }));
    try { assert.deepEqual(await requestTieBreak(svc.path, REQ), { status: "error", reason: "bad_rulings", usage: U }, JSON.stringify(rulings)); } finally { await svc.close(); }
  }
  const other = await fake(reply({ ok: true, head: "c".repeat(40), usage: U, rulings: [R("F1", "upheld"), R("F3", "upheld")] }));
  try { assert.deepEqual(await requestTieBreak(other.path, REQ), { status: "error", reason: "bad_rulings", usage: U }); } finally { await other.close(); }
});

test("a malformed answer, a missing usage or a service error is an error with no retry", async () => {
  const answers = [
    [(_l, s) => s.end("not json\n"), "bad_reply"],
    [reply({ ok: true, head: HEAD, rulings: [R("F1", "upheld"), R("F3", "upheld")] }), "bad_reply"],
    [reply({ ok: true, head: HEAD, usage: { ...U, inputTokens: -1 }, rulings: [] }), "bad_reply"],
    [reply({ ok: true, head: HEAD, usage: U, rulings: [], extra: 1 }), "bad_reply"],
    [reply({ ok: false, error: "opus down" }), "service_error"],
    [(_l, s) => s.destroy(), "closed"],
  ];
  for (const [answer, reason] of answers) {
    const svc = await fake(answer);
    try {
      assert.deepEqual(await requestTieBreak(svc.path, REQ), { status: "error", reason });
      assert.equal(svc.seen.length, 1);
    } finally { await svc.close(); }
  }
  const stall = await fake(() => {});
  try { assert.deepEqual(await requestTieBreak(stall.path, REQ, { timeoutMs: 50 }), { status: "error", reason: "timeout" }); } finally { await stall.close(); }
  assert.deepEqual(await requestTieBreak(join(tmpdir(), "no-such-tb.sock"), REQ), { status: "error", reason: "refused" });
});

test("a bad request throws bad_input before anything is sent", () => {
  const bad = [
    { ...REQ, kind: "review" },
    { ...REQ, head: BASE },
    { ...REQ, round: -1 },
    { ...REQ, round: 200 },
    { ...REQ, disputes: [] },
    { ...REQ, disputes: [D("F1"), D("F1")] },
    { ...REQ, disputes: [D("F0")] },
    { ...REQ, disputes: [D("F101")] },
    { ...REQ, disputes: [{ ...D("F1"), reason: "" }] },
    { ...REQ, disputes: [{ ...D("F1"), reason: "r".repeat(2001) }] },
    { ...REQ, disputes: [{ ...D("F1"), severity: "critical" }] },
    { ...REQ, disputes: [{ ...D("F1"), extra: 1 }] },
    { ...REQ, extra: 1 },
    new Proxy(REQ, {}),
    { ...REQ, disputes: new Proxy([D("F1")], {}) },
  ];
  for (const r of bad) assert.throws(() => parseTieBreakRequest(r), (e) => e instanceof ReviewError && e.code === "bad_input", JSON.stringify(r));
  const getter = { ...REQ };
  Object.defineProperty(getter, "head", { get() { throw new Error("boom"); }, enumerable: true });
  assert.throws(() => parseTieBreakRequest(getter), (e) => e instanceof ReviewError && e.code === "bad_input");
  assert.throws(() => requestTieBreak("/tmp/x.sock", { ...REQ, kind: "review" }), (e) => e instanceof ReviewError && e.code === "bad_input");
  assert.throws(() => requestTieBreak("", REQ), (e) => e instanceof ReviewError && e.code === "bad_input");
  assert.deepEqual(parseTieBreakRequest(REQ), REQ);
});

test("parseRulings is pure and refuses anything it would have to guess", () => {
  assert.deepEqual(parseRulings([R("F2", "upheld")], ["F2"]), [R("F2", "upheld")]);
  for (const raw of [null, {}, [null], new Proxy([R("F2", "upheld")], {}), [R("F2", "upheld"), R("F2", "upheld")]]) {
    assert.throws(() => parseRulings(raw, ["F2"]), (e) => e instanceof ReviewError && e.code === "bad_verdict");
  }
});

test("the shared exchange is internal: the package index never exports it (pre-review L2)", async () => {
  const idx = await import("../dist/index.js");
  assert.equal(idx.callService, undefined);
  assert.equal(idx.readExact, undefined);
  assert.equal(typeof idx.requestReview, "function");
  assert.equal(typeof idx.requestTieBreak, "function");
});

test("a dispute keeps any line the stored verdict can hold (pre-review L1)", () => {
  const r = parseTieBreakRequest({ ...REQ, disputes: [{ ...D("F1"), line: 3_000_000_000 }] });
  assert.equal(r.disputes[0].line, 3_000_000_000);
});
