// M3.4-c2-b-2b-3b against a real Redis (api-db workflow): the review service on M1.5's `KeyedQueue`. Everything one
// delivery saves is there in the next one, a deferred job comes back by itself, a lost job is added again, and KK's
// retry of a failed job reaches the handler. One paid call per run throughout.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { KeyedQueue } from "@devos/run-engine";
import { MARKER_LEASE_MS } from "../dist/review-run.js";
import { harness, until } from "../test/review-service-harness.mjs";

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error("REDIS_URL is required for test:db");
const open = [];
after(async () => { for (const q of open) await q.close().catch(() => {}); });
const queue = () => {
  const q = new KeyedQueue({ redisUrl, name: `m34s-${randomBytes(4).toString("hex")}`, errorDeferMs: 20, concurrency: 2 });
  open.push(q);
  return q;
};
/** Makes a delayed job due now: the handler's own waits are minutes long. */
const due = async (q, id) => { const j = await q.queue.getJob(id); if (await j.isDelayed()) await j.promote(); };
const state = async (q, id) => (await q.queue.getJob(id))?.getState();

test("an outage of both stores after the paid call: the verdict and the count are both kept in the job, and the verdict is stored afterwards", async () => {
  const q = queue();
  const h = harness({ queue: q });
  let down = false;
  let clock = 0;
  const { record, verdictAt } = h.deps.run;
  const answer = h.answer;
  h.answer = (r) => { down = true; return answer(r); };
  const append = h.runs.appendEvent.bind(h.runs);
  h.runs.appendEvent = async (e) => { if (down) throw new Error("down"); return append(e); };
  Object.assign(h.service.run, {
    now: () => Date.now() + clock,
    record: async (r) => { if (down) throw new Error("down"); return record(r); },
    verdictAt: async (...a) => { if (down) throw new Error("down"); return verdictAt(...a); },
  });
  h.service.start();
  const key = h.reviewKey();
  await until(async () => (await state(q, key)) === "delayed");
  const { data } = await q.queue.getJob(key);
  assert.equal(data.saved.unstored.verdict.verdict, "PASS");
  assert.equal(data.deferrals, 1, "the second save kept the first");
  assert.equal(h.verdicts.size, 0);
  down = false;
  clock = MARKER_LEASE_MS + 1;
  await until(async () => { await due(q, key); return (await state(q, key)) === "completed"; });
  assert.equal(h.verdicts.size, 1);
  assert.equal(h.calls.length, 1);
  await h.service.stop();
});

test("a job that Redis lost is added again by the tick and runs; a failed one reaches the handler again only through KK's retry", async () => {
  const q = queue();
  const h = harness({ queue: q });
  h.answer = () => ({ status: "error", reason: "timeout" });
  // The run was started by a worker that died before its job was kept.
  await h.service.prChanged({ projectId: h.open[0].projectId, prNumber: 7 });
  const key = h.reviewKey();
  await (await q.queue.getJob(key)).remove();
  h.service.start();
  await until(async () => (await state(q, key)) === "failed");
  assert.equal(h.calls.length, 1);
  assert.deepEqual((await h.service.deadLetters()).map((d) => d.jobId), [key]);
  await h.service.tick();
  assert.equal(await state(q, key), "failed");
  const first = (await q.queue.getJob(key)).finishedOn;
  assert.equal(await h.service.retry(key), true);
  await until(async () => { const j = await q.queue.getJob(key); return (await j.isFailed()) && j.finishedOn !== first; });
  assert.equal((await q.queue.getJob(key)).data.storeRetry, true);
  assert.equal(h.calls.length, 1);
  await h.service.stop();
});
