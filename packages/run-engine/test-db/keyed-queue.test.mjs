// M1.5 AT17 against a real Redis: a job leaves the keyed queue only by its handler's word. Deferring, an unexpected error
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

test("AT17: a deferred job comes back after its delay with everything saved, as often as its handler says", async () => {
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

test("AT17: one id is one job: adding it again while it waits, runs or has ended changes nothing", async () => {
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

test("AT17: an unexpected error only delays the job; a failure for good is a dead letter, and KK's retry runs it with changed data", async () => {
  const q = make();
  const seen = [];
  await q.add("a", { runId: "r9", tries: 3 });
  const deliveries = [];
  q.start(async (job) => {
    seen.push({ ...job.data });
    deliveries.push(job.delivery);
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
  assert.deepEqual(deliveries, [1, 2, 3, 4, 1], "KK's retry starts the delivery count again");
  assert.equal(await q.retryDead("a", (d) => d), false, "a finished job is not a dead letter");
});

test("AT17: a save or a deferral that fails never fails the job, and a failed save's fields go with the next one", async () => {
  const q = make({ opTimeoutMs: 150 });
  let n = 0;
  const seen = [];
  await q.add("a", { v: 1 });
  const proto = Object.getPrototypeOf(await q.queue.getJob("a"));
  const { moveToDelayed } = proto;
  const real = q.redis.eval.bind(q.redis);
  // The first save lands but its reply is too late; the second delivery's move to delayed is refused.
  q.redis.eval = async (...a) => { q.redis.eval = real; const r = await real(...a); await new Promise((ok) => setTimeout(ok, 300)); return r; };
  proto.moveToDelayed = async function (...a) { if (n === 2) { proto.moveToDelayed = moveToDelayed; throw new Error("redis"); } return moveToDelayed.apply(this, a); };
  q.start(async (job) => {
    n += 1;
    seen.push({ ...job.data });
    if (n === 1) {
      await assert.rejects(job.save({ paid: "verdict" }), /queue-save-timeout/);
      await job.save({ err: 1 });
    }
    return n < 3 ? { deferMs: 10 } : { done: true };
  });
  try { await until(() => q.queue.getJob("a").then((j) => j.isCompleted())); } finally { proto.moveToDelayed = moveToDelayed; }
  assert.deepEqual(seen, [{ v: 1 }, { v: 1, paid: "verdict", err: 1 }, { v: 1, paid: "verdict", err: 1 }]);
  assert.deepEqual(await q.deadLetters(), []);
});

test("AT17: saves that overlap are all kept; a delay beyond the cap is cut to 24 hours", async () => {
  const q = make();
  await q.add("a", {});
  q.start(async (job) => { await Promise.all([job.save({ a: 1 }), job.save({ b: 2 }), job.save({ c: 3 })]); return { deferMs: Infinity }; });
  await until(() => q.queue.getJob("a").then((j) => j.isDelayed()));
  const j = await q.queue.getJob("a");
  assert.deepEqual(j.data, { a: 1, b: 2, c: 3 });
  assert.ok(Math.abs(j.delay - 24 * 3600_000) < 5_000, String(j.delay));
});

test("AT17: before a deferral, saves nobody awaited are finished and a failed one is tried again; a bad value spoils only itself", async () => {
  const q = make();
  const seen = [];
  await q.add("a", {});
  const real = q.redis.eval.bind(q.redis);
  q.start(async (job) => {
    seen.push({ ...job.data });
    if (job.delivery === 1) {
      // Nobody awaits these, and the first one fails: the process goes on and both fields arrive.
      q.redis.eval = async () => { q.redis.eval = real; throw new Error("redis"); };
      void job.save({ x: 1 });
      void job.save({ bad: 1n });
      void job.save({ y: 2 });
      return { deferMs: 1 };
    }
    if (job.delivery === 2) {
      await assert.rejects(job.save({ bad: 1n }), TypeError);
      q.redis.eval = async () => { q.redis.eval = real; throw new Error("redis"); };
      await assert.rejects(job.save({ paid: "verdict" }), /redis/);
      return { deferMs: 1 };
    }
    return { done: true };
  });
  await until(() => q.queue.getJob("a").then((j) => j.isCompleted()));
  assert.deepEqual(seen, [{}, { x: 1, y: 2 }, { x: 1, y: 2, paid: "verdict" }]);
});

test("AT17: a worker that lost the job can no longer write its data", async () => {
  const name = `m15k-${randomBytes(4).toString("hex")}`;
  const fast = { name, lockDurationMs: 400, stalledIntervalMs: 200 };
  const old = make(fast);
  const q = make(fast);
  await q.add("a", { v: 1 });
  let release; let late;
  const gate = new Promise((ok) => { release = ok; });
  const w = old.start(async (job) => { await gate; late = await job.save({ stale: true }).then(() => "saved", (e) => e.message); return { done: true }; });
  await until(() => q.queue.getJob("a").then((j) => j.isActive()));
  await w.pause(true);
  // The old worker stops renewing: its lock is dropped, as after a long freeze, and the job stalls.
  w.lockManager?.close?.();
  await q.redis.del(`${q.queue.toKey("a")}:lock`);
  let data;
  const done = new Promise((ok) => {
    q.start(async (job) => { await job.save({ paid: "verdict" }); release(); await until(() => late !== undefined); data = { ...(await q.queue.getJob("a")).data }; ok(); return { done: true }; });
  });
  await done;
  assert.equal(late, "queue-save-lock-lost");
  assert.deepEqual(data, { v: 1, paid: "verdict" });
});

test("AT17: a worker that dies again and again never fails the job; the next one takes it over", async () => {
  const name = `m15k-${randomBytes(4).toString("hex")}`;
  const fast = { name, lockDurationMs: 400, stalledIntervalMs: 200 };
  const q = make(fast);
  await q.add("a", {});
  // BullMQ counts stalls over the job's life and fails it past a limit, 1 by default: this job already had a great many.
  await q.redis.hset(q.queue.toKey("a"), "stc", 5_000_000);
  let starts = 0;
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
