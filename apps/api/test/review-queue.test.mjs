// M3.4-c2-b-2b-3b-i (docs/modules/M3.4.md, design note "A delivery is the queue's, a decision is the handler's"): one
// delivery of a review job on M1.5's keyed queue, over the real c2-b-2a handler, the real `runReview` and the real driver.
// The job here merges its saves as the keyed queue does (into the data as it is at that moment); the queue's own Redis
// behaviour is M1.5's AT17 test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore, settleOutcome } from "@devos/run-engine";
import { jobKeyOf } from "../dist/review-driver.js";
import { MARKER_LEASE_MS, RESUME_LEASE_MS } from "../dist/review-run.js";
import { bounded, deliverReviewJob, retriedReviewJob, withPortDeadlines } from "../dist/review-queue.js";

const P = "11111111-1111-4111-8111-111111111111";
const HEAD = "b".repeat(40);
const REQUEST = { base: "a".repeat(40), head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const U = { model: "gpt-5-codex", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
const PASSED = { head: HEAD, ci: null, rounds: [{ sha: HEAD, verdict: "PASS", findings: [] }] };
const MS = 50;
const hang = () => new Promise(() => {});

function data(over = {}) {
  const req = { projectId: P, prNumber: 7, head: HEAD, kind: "review", round: 0 };
  return { runId: "run-1", jobKey: jobKeyOf(req), request: REQUEST, ...over, req };
}

/** A keyed-queue job: `save` merges into the data as it is now, in order. */
function keyedJob(initial, delivery = 1, { failSave = false } = {}) {
  const j = { id: initial.jobKey, data: initial, delivery, saves: [] };
  j.save = async (fields) => {
    j.saves.push(fields);
    if (failSave) throw new Error("queue-save-lock-lost");
    j.data = { ...j.data, ...fields };
  };
  return j;
}

function deps() {
  const store = new MemoryRunStore();
  store.runs.set("run-1", { id: "run-1", taskId: "t", projectId: P, role: "reviewer", model: "gpt-5-codex", attempt: 1, status: "queued", maxTurns: 1, maxSeconds: 900, maxCostUsd: 5, turns: 0 });
  const h = { store, calls: [], feed: [], stored: new Map(), clock: 0 };
  h.deps = {
    run: {
      store, prices: {}, estimateUsd: 0.12, slugOf: async () => "acme", now: () => Date.now() + h.clock,
      call: async (r, o) => { if (!(await o.beforeSend())) return { status: "error", reason: "not_sent" }; h.calls.push(r); return { status: "verdict", verdict: PASS, usage: U }; },
      record: async (r) => { h.stored.set(`${r.headSha}#${r.round}`, r.verdict); },
      verdictAt: async (_p, head, round) => h.stored.get(`${head}#${round}`) ?? null,
    },
    driver: {
      history: async () => structuredClone(PASSED),
      runState: async () => null,
      prBusy: async () => false,
      enqueue: async () => {},
      recordKkDecision: async () => {},
      cards: { list: async () => [], raiseCard: async () => ({}) },
    },
    tieBreak: async () => { throw new Error("no tie-break expected"); },
    settle: settleOutcome,
    feed: async (n) => { h.feed.push(n); },
  };
  return h;
}

test("a run that ends is done; a paused project defers for the handler's delay and the next delivery is done after the resume", async () => {
  const h = deps();
  await h.store.pauseProject(P, "budget");
  const job = keyedJob(data());
  assert.deepEqual(await deliverReviewJob(h.deps, job, MS), { deferMs: RESUME_LEASE_MS });
  assert.equal(job.data.pauseSaid, true);
  assert.equal(job.data.paused, 1);
  assert.equal(h.calls.length, 0, "nothing is spent while paused");
  h.store.paused.delete(P);
  const next = keyedJob(job.data, 2);
  assert.deepEqual(await deliverReviewJob(h.deps, next, MS), { done: true });
  assert.equal(h.calls.length, 1);
  assert.equal(h.feed.length, 1, "the pause was said once");
  // A twin delivery of the finished run (the handler's `already_finished`) is done too, with no second call.
  assert.deepEqual(await deliverReviewJob(h.deps, keyedJob(job.data, 3), MS), { done: true });
  assert.equal(h.calls.length, 1);
});

test("a failure for good reaches the queue as UnrecoverableError (its dead letters), never as done", async () => {
  const h = deps();
  await assert.rejects(deliverReviewJob(h.deps, keyedJob({ jobKey: "x" }), MS), (e) => e?.name === "UnrecoverableError");
});

test("one delivery's two saves both reach the next delivery: the paid verdict first, then the count", async () => {
  const h = deps();
  const { record, verdictAt } = h.deps.run;
  const append = h.store.appendEvent.bind(h.store);
  let down = false;
  h.deps.run.call = async (r, o) => { await o.beforeSend(); h.calls.push(r); down = true; return { status: "verdict", verdict: PASS, usage: U }; };
  h.deps.run.record = async (r) => { if (down) throw new Error("db down"); return record(r); };
  h.deps.run.verdictAt = async (...a) => { if (down) throw new Error("db down"); return verdictAt(...a); };
  h.store.appendEvent = async (e) => { if (down) throw new Error("db down"); return append(e); };
  const job = keyedJob(data());
  assert.ok("deferMs" in (await deliverReviewJob(h.deps, job, MS)));
  assert.equal(job.saves.length, 2);
  assert.equal(job.data.saved.unstored.verdict.verdict, "PASS");
  assert.equal(job.data.waited, 1);
  // Back up after the marker's lease: the next delivery stores the job's copy and makes no second call.
  down = false;
  h.clock = MARKER_LEASE_MS + 1000;
  assert.deepEqual(await deliverReviewJob(h.deps, keyedJob(job.data, 2), MS), { done: true });
  assert.equal(h.calls.length, 1);
  assert.equal(h.stored.get(`${HEAD}#0`).verdict, "PASS");
});

test("ADR-0011: a feed, save or verdictAt that hangs ends at the port deadline, and the delivery still answers", async () => {
  const h = deps();
  await h.store.pauseProject(P, "budget");
  h.deps.feed = hang;
  const job = keyedJob(data());
  job.save = hang;
  const t0 = Date.now();
  assert.deepEqual(await deliverReviewJob(h.deps, job, MS), { deferMs: RESUME_LEASE_MS });
  assert.ok(Date.now() - t0 < 2000, "bounded by the port deadlines");
  const wired = withPortDeadlines({ ...h.deps, save: hang, run: { ...h.deps.run, verdictAt: hang } }, MS);
  await assert.rejects(wired.run.verdictAt(P, HEAD, 0), /verdict-at-timeout/);
  await assert.rejects(wired.save({ waited: 1 }), /save-timeout/);
  await assert.rejects(wired.feed({}), /feed-timeout/);
  assert.throws(() => withPortDeadlines(h.deps, 0), /positive integer/);
});

test("bounded: an answer in time is returned, a throw or a rejection is passed on unchanged", async () => {
  assert.equal(await bounded(async () => 3, MS, "x"), 3);
  await assert.rejects(bounded(async () => { throw new Error("own"); }, MS, "x"), /own/);
  await assert.rejects(bounded(() => { throw new Error("sync"); }, MS, "x"), /sync/);
});

test("KK's retry: storeRetry set, the counts and the said flags cleared, a held paid verdict kept", () => {
  const saved = { unstored: { projectId: P, headSha: HEAD, round: 0, verdict: PASS } };
  const out = retriedReviewJob(data({ saved, paused: 4, waited: 9, pauseSaid: true, delaySaid: true }));
  assert.equal(out.storeRetry, true);
  assert.deepEqual(out.saved, saved);
  for (const k of ["paused", "waited", "pauseSaid", "delaySaid"]) assert.equal(k in out, false, k);
  assert.equal(out.runId, "run-1");
});
