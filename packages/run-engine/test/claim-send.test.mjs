// M1.5 AT15: claimSend appends the claim only while the run is open, its project is not paused and the newest event
// is the caller's own at the seq before (M3.4 design note "A send is allowed by one locked claim, never by a read").
// The memory store judges and appends in one synchronous step; the Postgres cases are in test-db/prisma-store.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore } from "../dist/index.js";

const RUN = "r1";
const OWNER = { key: "delivery", token: "d-1" };
const marker = (token = "d-1") => ({ runId: RUN, seq: 1, ts: 0, type: "status", payload: { step: "review-calling", delivery: token } });
const claim = (seq = 2, by = "d-1") => ({ runId: RUN, seq, ts: 1, type: "status", payload: { step: "review-sending", by } });

function store({ status = "running", paused = false, withMarker = true } = {}) {
  const s = new MemoryRunStore();
  s.runs.set(RUN, { id: RUN, taskId: "t", projectId: "p1", role: "reviewer", model: "codex", attempt: 1, status, maxTurns: 1, maxSeconds: 60, maxCostUsd: 1, turns: 0 });
  if (paused) s.paused.add("p1");
  if (withMarker) s.events.push(marker());
  return s;
}
const claims = (s) => s.events.filter((e) => e.payload.step === "review-sending");

test("an open, unpaused run whose newest event is the owner's: claimed, the event is appended", async () => {
  for (const status of ["queued", "running"]) {
    const s = store({ status });
    assert.equal(await s.claimSend(claim(), OWNER), "claimed");
    assert.deepEqual(s.events.map((e) => e.seq), [1, 2]);
    assert.equal(claims(s).length, 1);
  }
});

test("an ended run is stopped, a paused project is paused, a missing run is missing; nothing is written", async () => {
  for (const status of ["succeeded", "failed", "limit_hit", "cancelled"]) {
    const s = store({ status });
    assert.equal(await s.claimSend(claim(), OWNER), "stopped");
    assert.equal(claims(s).length, 0);
  }
  const p = store({ paused: true });
  assert.equal(await p.claimSend(claim(), OWNER), "paused");
  assert.equal(claims(p).length, 0);
  const m = new MemoryRunStore();
  assert.equal(await m.claimSend(claim(), OWNER), "missing");
  assert.equal(m.events.length, 0);
});

test("a stop beats ownership: an ended run with a foreign newest event is stopped, a paused one is paused", async () => {
  const s = store({ status: "cancelled" });
  assert.equal(await s.claimSend(claim(), { key: "delivery", token: "other" }), "stopped");
  const p = store({ paused: true });
  assert.equal(await p.claimSend(claim(), { key: "delivery", token: "other" }), "paused");
});

test("not the owner: another token, a missing key, a newer event, no event at all; nothing is written", async () => {
  const s = store();
  assert.equal(await s.claimSend(claim(2, "x"), { key: "delivery", token: "d-2" }), "not_owner");
  assert.equal(await s.claimSend(claim(), { key: "by", token: "d-1" }), "not_owner");
  s.events.push({ runId: RUN, seq: 2, ts: 0, type: "status", payload: { step: "review-resumed", by: "d-1" } });
  assert.equal(await s.claimSend(claim(2), OWNER), "not_owner");
  assert.equal(await s.claimSend(claim(3), OWNER), "not_owner");
  assert.equal(claims(s).length, 0);
  const e = store({ withMarker: false });
  assert.equal(await e.claimSend(claim(), OWNER), "not_owner");
  assert.equal(e.events.length, 0);
});

test("an owner key inherited from the prototype is not the owner's", async () => {
  const s = store({ withMarker: false });
  const payload = Object.create({ delivery: "d-1" });
  s.events.push({ runId: RUN, seq: 1, ts: 0, type: "status", payload });
  assert.equal(await s.claimSend(claim(), OWNER), "not_owner");
});

test("two concurrent claims at one seq: exactly one is claimed, the other is not the owner", async () => {
  const s = store();
  const r = await Promise.all([s.claimSend(claim(2, "a"), OWNER), s.claimSend(claim(2, "b"), OWNER)]);
  assert.deepEqual(r.sort(), ["claimed", "not_owner"]);
  assert.equal(claims(s).length, 1);
});

test("Codex PR502-r2 (1): the caller's getters run once, before the judgement; what is judged is what is appended", async () => {
  const s = store();
  const payload = { step: "review-sending", by: "d-1" };
  Object.defineProperty(payload, "late", { enumerable: true, get() { s.paused.add("p1"); return 1; } });
  assert.equal(await s.claimSend({ runId: RUN, seq: 2, ts: 1, type: "status", payload }, OWNER), "paused");
  assert.equal(claims(s).length, 0);
  const t = store();
  let n = 0;
  const ev = { ts: 1, type: "status", payload: { step: "review-sending", by: "d-1" } };
  Object.defineProperty(ev, "runId", { enumerable: true, get: () => (n++ === 0 ? RUN : "other") });
  Object.defineProperty(ev, "seq", { enumerable: true, get: () => 2 });
  assert.equal(await t.claimSend(ev, OWNER), "claimed");
  assert.deepEqual(t.events.map((e) => [e.runId, e.seq]), [[RUN, 1], [RUN, 2]]);
});

test("a stop applied before the claim is seen; a stop after it does not undo the claim", async () => {
  const s = store();
  await s.finishOpenRun(RUN, "cancelled", 0);
  assert.equal(await s.claimSend(claim(), OWNER), "stopped");
  const t = store();
  await t.pauseProject("p1");
  assert.equal(await t.claimSend(claim(), OWNER), "paused");
  const u = store();
  assert.equal(await u.claimSend(claim(), OWNER), "claimed");
  await u.finishOpenRun(RUN, "cancelled", 0);
  assert.equal(claims(u).length, 1);
});

test("bad input is refused before any read or write; a store failure rejects and writes nothing", async () => {
  const s = store();
  await assert.rejects(s.claimSend({ ...claim(), runId: "" }, OWNER), /run-id-required/);
  await assert.rejects(s.claimSend(claim(1), OWNER), /claim-seq-not-after-an-event/);
  await assert.rejects(s.claimSend(claim(1.5), OWNER), /claim-seq-not-after-an-event/);
  await assert.rejects(s.claimSend(claim(), { key: "", token: "d-1" }), /claim-owner-key-required/);
  await assert.rejects(s.claimSend(claim(), { key: "delivery", token: "" }), /claim-owner-token-required/);
  await assert.rejects(s.claimSend(claim(), undefined), /claim-owner-key-required/);
  s.failClaimTimes = 1;
  await assert.rejects(s.claimSend(claim(), OWNER), /store-down/);
  assert.equal(claims(s).length, 0);
  assert.equal(await s.claimSend(claim(), OWNER), "claimed");
});

test("the appended claim is a copy: changing the caller's event later does not change the log", async () => {
  const s = store();
  const ev = claim();
  assert.equal(await s.claimSend(ev, OWNER), "claimed");
  ev.payload.by = "changed";
  assert.equal(claims(s)[0].payload.by, "d-1");
});
