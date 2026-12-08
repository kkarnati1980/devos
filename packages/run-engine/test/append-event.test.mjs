// M1.5 AT12: MemoryRunStore.appendEvent refuses a seq that exists, checked and inserted in
// one synchronous step, like the Postgres (run, seq) key (M3.4 design note "The paid answer
// is logged before anything acts on it, and every delivery answers from the log").
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore } from "../dist/index.js";

const ev = (runId, seq, type = "t") => ({ runId, seq, ts: 0, type, payload: {} });
const isTaken = (e) => e.code === "P2002" && /seq taken/.test(e.message);

test("two concurrent appends of one seq: exactly one lands, the other is refused as taken", async () => {
  const s = new MemoryRunStore();
  const results = await Promise.allSettled([s.appendEvent(ev("r1", 1, "a")), s.appendEvent(ev("r1", 1, "b"))]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert.ok(isTaken(results.find((r) => r.status === "rejected").reason));
  assert.equal(s.events.filter((e) => e.runId === "r1").length, 1);
  assert.equal(s.events[0].type, "a");
});

test("an existing seq is refused after later events too; the log is unchanged", async () => {
  const s = new MemoryRunStore();
  await s.appendEvent(ev("r1", 1));
  await s.appendEvent(ev("r1", 2));
  await assert.rejects(s.appendEvent(ev("r1", 1, "late")), isTaken);
  await assert.rejects(s.appendEvent(ev("r1", 2, "late")), isTaken);
  assert.deepEqual(s.events.map((e) => [e.seq, e.type]), [[1, "t"], [2, "t"]]);
});

test("a gap is still refused, and seqs of other runs do not collide", async () => {
  const s = new MemoryRunStore();
  await s.appendEvent(ev("r1", 1));
  await assert.rejects(s.appendEvent(ev("r1", 3)), /run_event gap: got 3, expected 2/);
  await s.appendEvent(ev("r2", 1));
  await s.appendEvent(ev("r1", 2));
  assert.equal(await s.lastEventSeq("r1"), 2);
  assert.equal(await s.lastEventSeq("r2"), 1);
});
