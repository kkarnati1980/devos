// M3.4-c2-b-2b-3c-1 (docs/modules/M3.4.md, design note "The tie-break asks once and is checked like a verdict"):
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
  assert.equal(idx.storable, undefined);
  assert.equal(typeof idx.requestReview, "function");
  assert.equal(typeof idx.requestTieBreak, "function");
});

test("a dispute keeps any line the stored verdict can hold, and no line it cannot (pre-review L1, Codex PR556-r1 low)", () => {
  const r = parseTieBreakRequest({ ...REQ, disputes: [{ ...D("F1"), line: 2_147_483_647 }] });
  assert.equal(r.disputes[0].line, 2_147_483_647);
  assert.throws(() => parseTieBreakRequest({ ...REQ, disputes: [{ ...D("F1"), line: 2_147_483_648 }] }), (e) => e.code === "bad_input");
});

test("the shared exchange's rules hold for a tie-break: the wire deadline, the send claim, one whole answer, and a late paid answer keeps its usage", async () => {
  const good = { ok: true, head: HEAD, usage: U, rulings: [R("F1", "upheld"), R("F3", "upheld")] };
  // Nothing is sent after the deadline, or when the claim says no.
  for (const opts of [{ deadlineAt: Date.now() - 1 }, { beforeSend: async () => false }, { beforeSend: async () => { throw new Error("x"); } }]) {
    const svc = await fake(reply(good));
    try {
      assert.deepEqual(await requestTieBreak(svc.path, REQ, opts), { status: "error", reason: "not_sent" });
      assert.equal(svc.seen.length, 0);
    } finally { await svc.close(); }
  }
  // The deadline travels on the wire, and only then is the service's "too late" believed: nothing was spent.
  const deadlineAt = Date.now() + 60_000;
  const late = await fake(reply({ ok: false, error: "deadline_passed" }));
  try {
    assert.deepEqual(await requestTieBreak(late.path, REQ, { deadlineAt, beforeSend: async () => true }), { status: "error", reason: "not_sent" });
    assert.deepEqual(JSON.parse(late.seen[0]), { ...REQ, deadlineAt });
    assert.deepEqual(await requestTieBreak(late.path, REQ), { status: "error", reason: "bad_reply" });
  } finally { await late.close(); }
  const slow = await fake((_l, s) => setTimeout(() => s.end(`${JSON.stringify(good)}\n`), 150));
  try { assert.deepEqual(await requestTieBreak(slow.path, REQ, { timeoutMs: 60 }), { status: "error", reason: "timeout", usage: U }); } finally { await slow.close(); }
  const line = JSON.stringify(good);
  for (const raw of [`${line}\n${line}\n`, `${line.replace('"ok":true', '"ok":true,"ok":true')}\n`, `${line.slice(0, -1)},"x":[[[1]]]}\n`]) {
    const svc = await fake((_l, s) => s.end(raw));
    try { assert.deepEqual(await requestTieBreak(svc.path, REQ), { status: "error", reason: "bad_reply" }); } finally { await svc.close(); }
  }
  for (const opts of [null, { nope: 1 }, { timeoutMs: 0 }, { deadlineAt: -1 }, new Proxy({}, {})]) {
    assert.throws(() => requestTieBreak("/tmp/x.sock", REQ, opts), (e) => e instanceof ReviewError && e.code === "bad_input");
  }
});

test("the largest answer the rules accept fits the bounds; a reason the database could not keep is bad_rulings", async () => {
  const ids = Array.from({ length: 100 }, (_, i) => `F${i + 1}`);
  const req = { ...REQ, disputes: ids.map(D) };
  const rulings = ids.map((f) => ({ finding: f, outcome: "upheld", reason: "\u0001".repeat(2000) }));
  const big = await fake(reply({ ok: true, head: HEAD, usage: U, rulings }));
  try { assert.equal((await requestTieBreak(big.path, req)).rulings.length, 100); } finally { await big.close(); }
  // One ruling more than the schema can hold is never parsed, so its usage is not read (the run charges the estimate).
  const over = await fake(reply({ ok: true, head: HEAD, usage: U, rulings: [...rulings, rulings[0]] }));
  try { assert.deepEqual(await requestTieBreak(over.path, req), { status: "error", reason: "bad_reply" }); } finally { await over.close(); }
  const full = { ...D("F1"), file: "é".repeat(300), evidence: "\u0001".repeat(2000), consequence: "\u{1f600}".repeat(1000) };
  assert.deepEqual(parseTieBreakRequest({ ...REQ, disputes: [full] }).disputes, [full]);
  for (const reason of ["a\u0000b", "\ud800", "  "]) {
    const svc = await fake(reply({ ok: true, head: HEAD, usage: U, rulings: [R("F1", "upheld"), { ...R("F3", "upheld"), reason }] }));
    try { assert.deepEqual(await requestTieBreak(svc.path, REQ), { status: "error", reason: "bad_rulings", usage: U }); } finally { await svc.close(); }
    assert.throws(() => parseTieBreakRequest({ ...REQ, disputes: [{ ...D("F1"), reason }] }), (e) => e.code === "bad_input");
  }
});
