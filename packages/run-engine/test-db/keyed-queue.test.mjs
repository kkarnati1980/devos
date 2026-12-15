// M1.5 AT16 against a real Redis: a job leaves the keyed queue only by its handler's word. Deferring, an unexpected error
// and a crashed worker all bring it back without using it up, and what a delivery saved is there in the next one.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { UnrecoverableError } from "bullmq";
import { KeyedQueue } from "../dist/index.js";

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error("REDIS_URL is required for test:db");
const open = [];
after(async () => { for (const q of open) await q.close().catch(() => {}); });
const make = (over = {}) => {
  const q = new KeyedQueue({ redisUrl, name: `m15k-${randomBytes(4).toString("hex")}`, errorDeferMs: 20, ...over });
  open.push(q);
  return q;
};
async function until(fn, ms = 20_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error("timed out");
}

test("AT16: a deferred job comes back after its delay with everything saved, as often as its handler says", async () => {
  const q = make();
  const seen = [];
  await q.add("a", { runId: "r1", n: 0 });
  q.start(async (job) => {
    seen.push({ at: Date.now(), delivery: job.delivery, data: { ...job.data } });
    if (job.delivery === 1) {
      // Two saves in one delivery: the second never drops the first.
      await job.save({ paid: "verdict" });
      await job.save({ n: 1 });
      assert.deepEqual(job.data, { runId: "r1", n: 1, paid: "verdict" });
    }
    return job.delivery < 6 ? { deferMs: 150 } : { done: true };
  });
  await until(() => q.queue.getJob("a").then((j) => j.isCompleted()));
  assert.deepEqual(seen.map((s) => s.delivery), [1, 2, 3, 4, 5, 6]);
  for (const s of seen.slice(1)) assert.deepEqual(s.data, { runId: "r1", n: 1, paid: "verdict" });
  assert.ok(seen[1].at - seen[0].at >= 140, `came back after ${seen[1].at - seen[0].at} ms`);
});

test("AT16: one id is one job: adding it again while it waits, runs or has ended changes nothing", async () => {
  const q = make();
  await q.add("a", { v: 1 });
  await q.add("a", { v: 2 });
  const ran = [];
  q.start(async (job) => { ran.push(job.data.v); if (ran.length === 1) await q.add("a", { v: 3 }); return ran.length < 2 ? { deferMs: 30 } : { done: true }; });
  await until(() => q.queue.getJob("a").then((j) => j.isCompleted()));
  await q.add("a", { v: 4 });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(ran, [1, 1]);
});

test("AT16: an unexpected error only delays the job; a failure for good is a dead letter, and KK's retry runs it with changed data", async () => {
  const q = make();
  const seen = [];
  await q.add("a", { runId: "r9", tries: 3 });
  q.start(async (job) => {
    seen.push({ ...job.data });
    if (seen.length < 4) throw new Error("db down");
    if (!job.data.retry) throw new UnrecoverableError("run-timeout");
    return { done: true };
  });
  await until(async () => (await q.deadLetters()).length === 1);
  assert.equal(seen.length, 4);
  const [dead] = await q.deadLetters();
  assert.deepEqual([dead.jobId, dead.runId, dead.reason], ["a", "r9", "run-timeout"]);
  assert.equal(await q.retryDead("none", (d) => d), false);
  assert.equal(await q.retryDead("a", ({ tries, ...d }) => ({ ...d, retry: true })), true);
  await until(() => q.queue.getJob("a").then((j) => j.isCompleted()));
  assert.deepEqual(seen.at(-1), { runId: "r9", retry: true });
  assert.equal(await q.retryDead("a", (d) => d), false, "a finished job is not a dead letter");
});

test("AT16: a save or a deferral that Redis refuses never fails the job: it is delivered again", async () => {
  const q = make();
  let n = 0;
  await q.add("a", { v: 1 });
  // The first delivery's save fails; the second one's move to delayed fails.
  const proto = Object.getPrototypeOf(await q.queue.getJob("a"));
  const { updateData, moveToDelayed } = proto;
  let refused = 0;
  proto.updateData = async function () { refused += 1; proto.updateData = updateData; throw new Error("redis"); };
  proto.moveToDelayed = async function () { refused += 1; proto.moveToDelayed = moveToDelayed; throw new Error("redis"); };
  q.start(async (job) => { n += 1; if (n === 1) { await job.save({ v: 2 }); } return n < 3 ? { deferMs: 10 } : { done: true }; });
  try {
    await until(() => q.queue.getJob("a").then((j) => j.isCompleted()));
  } finally { proto.updateData = updateData; proto.moveToDelayed = moveToDelayed; }
  assert.deepEqual([refused, n], [2, 3]);
  assert.deepEqual(await q.deadLetters(), []);
});

test("AT16: a worker that dies again and again never fails the job; the next one takes it over", async () => {
  const name = `m15k-${randomBytes(4).toString("hex")}`;
  const fast = { name, lockDurationMs: 400, stalledIntervalMs: 200 };
  const q = make(fast);
  await q.add("a", {});
  let starts = 0;
  // BullMQ fails a job at its second stall by default; three workers die holding this one.
  for (let i = 1; i <= 3; i++) {
    const dying = make(fast);
    const w = dying.start(async () => { starts += 1; return new Promise(() => {}); });
    await until(() => starts === i);
    await w.close(true);
  }
  let delivery = 0;
  q.start(async (job) => { delivery = job.delivery; return { done: true }; });
  await until(() => q.queue.getJob("a").then((j) => j.isCompleted()));
  assert.equal(delivery, 4);
  assert.deepEqual(await q.deadLetters(), []);
});
