// M3.4-c2-b-2a (docs/modules/M3.4.md, design note "The worker settles what the run decided"): the queue job for one
// review run. One call at most per run, a paid unstored verdict kept in the job, the driver asked once per ended run,
// every blocked step or refused card written to the feed, and every failure settled for good.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore, RunFailure } from "@devos/run-engine";
import { jobKeyOf } from "../dist/review-driver.js";
import { handleReviewJob } from "../dist/review-worker.js";

const P = "11111111-1111-4111-8111-111111111111";
const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);
const REQUEST = { projectSlug: "acme", base: BASE, head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const U = { model: "gpt-5-codex", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };

function seeded() {
  const store = new MemoryRunStore();
  store.runs.set("run-1", { id: "run-1", taskId: "t", projectId: P, role: "reviewer", model: "gpt-5-codex", attempt: 1, status: "queued", maxTurns: 1, maxSeconds: 900, maxCostUsd: 5, turns: 0 });
  return store;
}

function makeJob(over = {}) {
  const req = { projectId: P, prNumber: 7, head: HEAD, kind: "review", round: 0, ...(over.req ?? {}) };
  return { runId: "run-1", jobKey: jobKeyOf(req), req, request: REQUEST, ...over, ...(over.req ? { req } : {}) };
}

function harness({ store = seeded(), answer = async () => ({ status: "verdict", verdict: PASS, usage: U }), record = async () => {}, history, busy = false, tieBreak } = {}) {
  const calls = [];
  const advances = [];
  const feed = [];
  const saved = [];
  const deps = {
    run: { store, call: async (r) => { calls.push(r); return answer(r); }, record, prices: {}, estimateUsd: 0.12 },
    driver: {
      history: async (pr) => { advances.push(pr); if (history instanceof Error) throw history; return history ?? { head: HEAD, ci: null, rounds: [{ sha: HEAD, verdict: "PASS", findings: [] }] }; },
      runState: async () => null,
      prBusy: async () => busy,
      enqueue: async () => {},
      cards: { list: async () => [], raiseCard: async () => ({}) },
    },
    saveResult: async (s) => { saved.push(s); },
    feed: async (n) => { feed.push(n); },
    ...(tieBreak ? { tieBreak } : {}),
  };
  return { deps, store, calls, advances, feed, saved };
}

const isUnrecoverable = (e) => e?.name === "UnrecoverableError";

test("a stored verdict: one call, the run succeeded, the driver asked once for the next step, nothing in the feed", async () => {
  const h = harness();
  const out = await handleReviewJob(h.deps, makeJob());
  assert.equal(out.status, "succeeded");
  assert.equal(h.calls.length, 1);
  assert.equal(h.advances.length, 1);
  assert.deepEqual(h.advances[0], { projectId: P, prNumber: 7 });
  assert.ok(!("error" in out.next));
  assert.equal(h.feed.length, 0);
  assert.equal(h.store.runs.get("run-1").status, "succeeded");
});

test("a failed call is settled for good (UnrecoverableError) after the driver ran and the feed says why; no second call", async () => {
  const h = harness({ answer: async () => ({ status: "error", reason: "timeout" }) });
  await assert.rejects(handleReviewJob(h.deps, makeJob()), isUnrecoverable);
  assert.equal(h.calls.length, 1);
  assert.equal(h.advances.length, 1);
  assert.equal(h.feed.length, 1);
  assert.match(h.feed[0].body, /review-timeout/);
  assert.equal(h.feed[0].kind, "info");
  assert.equal(h.feed[0].projectId, P);
  // KK's dead-letter retry of the same job never calls again.
  const again = await handleReviewJob(h.deps, makeJob());
  assert.equal(again.status, "already_finished");
  assert.equal(again.runStatus, "failed");
  assert.equal(h.calls.length, 1);
});

test("a paid verdict that could not be stored is saved into the job; the next delivery stores it and never calls", async () => {
  let down = true;
  const rows = [];
  const h = harness({ record: async (r) => { if (down) throw new Error("db down"); rows.push(r); } });
  await assert.rejects(handleReviewJob(h.deps, makeJob()), isUnrecoverable);
  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0].unstored.headSha, HEAD);
  assert.equal(h.saved[0].unstored.verdict.verdict, "PASS");
  down = false;
  const out = await handleReviewJob(h.deps, makeJob({ saved: h.saved[0] }));
  assert.equal(out.status, "recovered");
  assert.equal(rows.length, 1);
  assert.equal(h.calls.length, 1);
});

test("double outage after the call: the verdict lives only in the job, and the retry stores it and finishes the run", async () => {
  const store = seeded();
  let down = true;
  const rows = [];
  for (const m of ["recordError", "finishRun"]) { const f = store[m].bind(store); store[m] = async (...a) => { if (down) throw new Error("run store down"); return f(...a); }; }
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (ev) => { if (down && ev.seq > 1) throw new Error("run store down"); return append(ev); };
  const h = harness({ store, record: async (r) => { if (down) throw new Error("verdict store down"); rows.push(r); } });
  // The row stayed open, so the job is retried (not settled), with the verdict already saved into it.
  await assert.rejects(handleReviewJob(h.deps, makeJob()), (e) => e instanceof RunFailure && e.retryable === true && e.message === "review-finish_failed");
  assert.equal(store.runs.get("run-1").status, "running");
  assert.equal(h.saved.length, 1);
  down = false;
  const out = await handleReviewJob(h.deps, makeJob({ saved: h.saved[0] }));
  assert.equal(out.status, "recovered");
  assert.equal(out.storeErrors, 0);
  assert.equal(rows.length, 1);
  assert.equal(store.runs.get("run-1").status, "succeeded");
  assert.equal(h.calls.length, 1);
});

test("a saved verdict for another head or round is refused before anything is stored", async () => {
  const rows = [];
  const h = harness({ record: async (r) => { rows.push(r); } });
  for (const bad of [{ projectId: P, headSha: BASE, round: 0, verdict: PASS }, { projectId: P, headSha: HEAD, round: 1, verdict: PASS }, null]) {
    await assert.rejects(handleReviewJob(h.deps, makeJob({ saved: { unstored: bad } })), (e) => e instanceof RunFailure && e.retryable === false && e.message === "review-worker-bad_saved");
  }
  assert.equal(rows.length, 0);
});

test("a saved verdict an earlier store already committed counts as stored; a store still down fails for good, no call", async () => {
  const unstored = { projectId: P, headSha: HEAD, round: 0, verdict: PASS };
  const exists = harness({ record: async () => { throw Object.assign(new Error("dup"), { code: "review-verdict-exists" }); } });
  assert.equal((await handleReviewJob(exists.deps, makeJob({ saved: { unstored } }))).status, "recovered");
  const down = harness({ record: async () => { throw new Error("db down"); } });
  await assert.rejects(handleReviewJob(down.deps, makeJob({ saved: { unstored } })), isUnrecoverable);
  assert.equal(exists.calls.length + down.calls.length, 0);
  assert.equal(down.feed.length, 1);
  assert.match(down.feed[0].body, /review-store_failed/);
});

test("a marker write that failed, or whose reply was lost, is a safe retry; the retry ends the run without a call", async () => {
  for (const lostReply of [false, true]) {
    const store = seeded();
    const append = store.appendEvent.bind(store);
    let fail = true;
    // lostReply: the store commits seq 1 and then throws (a timeout after the commit).
    store.appendEvent = async (ev) => { if (fail) { fail = false; if (lostReply) await append(ev); throw new Error("store"); } return append(ev); };
    const h = harness({ store });
    await assert.rejects(handleReviewJob(h.deps, makeJob()), (e) => e instanceof RunFailure && e.retryable === true && e.message === "review-marker_failed");
    assert.equal(h.calls.length, 0);
    assert.equal(h.advances.length, 0);
    // The queue's retry: a lost reply left the marker, so c2-a's repeat path ends the run (no call) and the PR moves on;
    // a refused write left nothing, so the retry is a normal first delivery.
    const out = lostReply ? await handleReviewJob(h.deps, makeJob()).catch((e) => e) : await handleReviewJob(h.deps, makeJob());
    if (lostReply) {
      assert.equal(out.name, "UnrecoverableError");
      assert.equal(store.runs.get("run-1").status, "failed");
      assert.equal(h.calls.length, 0);
      assert.equal(h.advances.length, 1);
    } else {
      assert.equal(out.status, "succeeded");
      assert.equal(h.calls.length, 1);
    }
  }
});

test("a job whose data names another decision than its key is refused before any call", async () => {
  const h = harness();
  const job = makeJob();
  job.jobKey = "0".repeat(64);
  await assert.rejects(handleReviewJob(h.deps, job), (e) => e instanceof RunFailure && e.retryable === false && e.message === "review-worker-key_mismatch");
  await assert.rejects(handleReviewJob(h.deps, { ...makeJob(), jobKey: "x" }), (e) => e instanceof RunFailure && e.retryable === false);
  await assert.rejects(handleReviewJob(h.deps, null), (e) => e instanceof RunFailure && e.retryable === false);
  assert.equal(h.calls.length, 0);
});

test("a tie-break goes to the tie-break port when wired; unwired, c2-a refuses it unspent", async () => {
  const tbReq = { kind: "tie-break", round: 2, tieBreak: { round: 1, findings: ["F1"] } };
  const seen = [];
  const wired = harness({ tieBreak: async (j) => { seen.push(j); return { status: "succeeded", verdict: "PASS", storeErrors: 0 }; } });
  assert.equal((await handleReviewJob(wired.deps, makeJob({ req: tbReq }))).status, "succeeded");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].kind, "tie-break");
  assert.equal(wired.calls.length, 0);
  const bare = harness();
  await assert.rejects(handleReviewJob(bare.deps, makeJob({ req: tbReq })), isUnrecoverable);
  assert.equal(bare.calls.length, 0);
  assert.match(bare.feed[0].body, /kind_not_supported/);
  // A throw from the port may come after a paid call: settled for good, never a queue retry.
  const throws = harness({ tieBreak: async () => { throw new Error("opus"); } });
  await assert.rejects(handleReviewJob(throws.deps, makeJob({ req: tbReq })), isUnrecoverable);
  assert.match(throws.feed[0].body, /review-tiebreak_threw/);
  assert.equal(throws.advances.length, 1);
});

test("a blocked next step and a refused card are written to the feed; a driver error is reported, never thrown", async () => {
  const C = "c".repeat(40);
  const disputed = { head: C, ci: null, rounds: [
    { sha: BASE, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "disputed" }] },
    { sha: HEAD, verdict: "CHANGES_REQUESTED", findings: [{ id: "F2", response: "disputed" }] },
  ] };
  const busy = harness({ history: disputed, busy: true });
  const out = await handleReviewJob(busy.deps, makeJob());
  assert.equal(out.next.blocked, "pr_busy");
  assert.equal(busy.feed.length, 1);
  assert.match(busy.feed[0].body, /pr_busy/);

  const broken = harness({ history: new Error("db down") });
  const out2 = await handleReviewJob(broken.deps, makeJob());
  assert.equal(out2.status, "succeeded");
  assert.equal(out2.next.error, "review-driver_failed");
  assert.equal(broken.feed.length, 1);

  const feedDown = harness({ history: disputed, busy: true });
  feedDown.deps.feed = async () => { throw new Error("feed down"); };
  const out3 = await handleReviewJob(feedDown.deps, makeJob());
  assert.equal(out3.feedErrors, 1);
});

test("a paused project: no call, no driver, the job completes and the run stays queued", async () => {
  const store = seeded();
  store.isProjectPaused = async () => true;
  const h = harness({ store });
  assert.deepEqual(await handleReviewJob(h.deps, makeJob()), { status: "paused", feedErrors: 0 });
  assert.equal(h.feed.length, 1);
  assert.match(h.feed[0].body, /paused/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.advances.length, 0);
  assert.equal(store.runs.get("run-1").status, "queued");
});

test("a stored verdict whose run row could not be closed is retried, and the retry closes it with no call or charge", async () => {
  const store = seeded();
  const finish = store.finishRun.bind(store);
  let down = true;
  store.finishRun = async (...a) => { if (down) throw new Error("run store"); return finish(...a); };
  const h = harness({ store });
  await assert.rejects(handleReviewJob(h.deps, makeJob()), (e) => e instanceof RunFailure && e.retryable === true && e.message === "review-finish_failed");
  assert.equal(store.runs.get("run-1").status, "running");
  down = false;
  const costs = store.costs.length;
  const out = await handleReviewJob(h.deps, makeJob());
  assert.equal(out.status, "already_finished");
  assert.equal(out.runStatus, "succeeded");
  assert.equal(store.runs.get("run-1").status, "succeeded");
  assert.equal(h.calls.length, 1);
  assert.equal(store.costs.length, costs);
});

test("a review request that names another head or kind than the job key is refused before any call", async () => {
  const h = harness();
  const C = "c".repeat(40);
  for (const request of [{ ...REQUEST, head: C }, { bogus: true }]) {
    await assert.rejects(handleReviewJob(h.deps, makeJob({ request })), (e) => e instanceof RunFailure && e.retryable === false && /^review-worker-(request_mismatch|bad_request)$/.test(e.message));
  }
  assert.equal(h.calls.length, 0);
});

test("a failed call whose run row stayed open is retried, and the retry ends the run with no second call", async () => {
  const store = seeded();
  const finish = store.finishRun.bind(store);
  let down = true;
  store.finishRun = async (...a) => { if (down) throw new Error("run store"); return finish(...a); };
  const h = harness({ store, answer: async () => ({ status: "error", reason: "timeout" }) });
  await assert.rejects(handleReviewJob(h.deps, makeJob()), (e) => e instanceof RunFailure && e.retryable === true && e.message === "review-finish_failed");
  down = false;
  await assert.rejects(handleReviewJob(h.deps, makeJob()), isUnrecoverable);
  assert.equal(store.runs.get("run-1").status, "failed");
  assert.equal(h.calls.length, 1);
  assert.equal(h.advances.length, 1);
});

test("a verdict that could not be stored nor saved to the job is reported in the feed", async () => {
  const h = harness({ record: async () => { throw new Error("db down"); } });
  h.deps.saveResult = async () => { throw new Error("redis down"); };
  await assert.rejects(handleReviewJob(h.deps, makeJob()), isUnrecoverable);
  assert.ok(h.feed.some((n) => /Paid review verdict at risk/.test(n.title) && /error event/.test(n.body)));
});

test("a stored verdict whose row stays open is never completed: retried while the run store is down, closed after", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  const finish = store.finishRun.bind(store);
  let down = true;
  store.appendEvent = async (ev) => { if (down && ev.seq > 1) throw new Error("run store"); return append(ev); };
  store.finishRun = async (...a) => { if (down) throw new Error("run store"); return finish(...a); };
  const h = harness({ store });
  const retryable = (e) => e instanceof RunFailure && e.retryable === true && e.message === "review-finish_failed";
  await assert.rejects(handleReviewJob(h.deps, makeJob()), retryable);
  // Still down on the queue's retry: the job is again retried (a plain error from c2-a's repeat path, which the queue
  // retries, or the guard's own), never completed and never settled.
  await assert.rejects(handleReviewJob(h.deps, makeJob()), (e) => e?.name !== "UnrecoverableError");
  assert.equal(store.runs.get("run-1").status, "running");
  down = false;
  // Recovered: with no review-stored event the repeat path ends the run (the stored verdict is what the history reads).
  await assert.rejects(handleReviewJob(h.deps, makeJob()), isUnrecoverable);
  assert.notEqual(store.runs.get("run-1").status, "running");
  assert.equal(h.calls.length, 1);
});

test("the at-risk notice is written even when the open-row retry fires", async () => {
  const store = seeded();
  const append = store.appendEvent.bind(store);
  store.appendEvent = async (ev) => { if (ev.seq > 1) throw new Error("run store"); return append(ev); };
  store.finishRun = async () => { throw new Error("run store"); };
  store.recordError = async () => { throw new Error("run store"); };
  const h = harness({ store, record: async () => { throw new Error("db down"); } });
  h.deps.saveResult = async () => { throw new Error("redis down"); };
  await assert.rejects(handleReviewJob(h.deps, makeJob()), (e) => e instanceof RunFailure && e.retryable === true);
  assert.ok(h.feed.some((n) => /Paid review verdict at risk/.test(n.title)));
});

test("a recovered verdict whose row stays open is retried; the saved path never calls", async () => {
  const store = seeded();
  store.finishRun = async () => { throw new Error("run store"); };
  const h = harness({ store });
  const unstored = { projectId: P, headSha: HEAD, round: 0, verdict: PASS };
  await assert.rejects(handleReviewJob(h.deps, makeJob({ saved: { unstored } })), (e) => e instanceof RunFailure && e.retryable === true && e.message === "review-finish_failed");
  assert.equal(h.calls.length, 0);
});

test("a saved ruling on a tie-break job is refused, and a refused card's finding id never reaches the feed", async () => {
  const h = harness();
  const tbReq = { kind: "tie-break", round: 2, tieBreak: { round: 1, findings: ["F1"] } };
  await assert.rejects(handleReviewJob(h.deps, makeJob({ req: tbReq, saved: { unstored: { projectId: P, headSha: HEAD, round: 2, verdict: PASS } } })), (e) => e instanceof RunFailure && e.message === "review-worker-bad_saved");
  const ruled = { head: HEAD, ci: null, rounds: [
    { sha: BASE, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "disputed" }] },
    { sha: HEAD, verdict: "CHANGES_REQUESTED", findings: [{ id: "SECRETID", response: "disputed" }] },
  ], tieBreak: { round: 1, rulings: [{ finding: "SECRETID", outcome: "upheld", builder: "disputing" }] } };
  const k = harness({ history: ruled });
  k.deps.driver.cards.raiseCard = async () => { throw Object.assign(new Error("x"), { code: "card-contains-secret" }); };
  const out = await handleReviewJob(k.deps, makeJob());
  assert.equal(out.next.step, "kk-card");
  assert.equal(out.next.failed.length, 1);
  assert.equal(k.feed.length, 1);
  assert.ok(!k.feed[0].body.includes("SECRETID"));
  assert.match(k.feed[0].body, /card-contains-secret/);
});

test("a repeat delivery whose row write still fails is not completed (already_finished with the row open)", async () => {
  const store = seeded();
  // The verdict is stored and review-stored written, but finishRun stays down across the retry.
  const finish = store.finishRun.bind(store);
  let down = true;
  store.finishRun = async (...a) => { if (down) throw new Error("run store"); return finish(...a); };
  const h = harness({ store });
  const retryable = (e) => e instanceof RunFailure && e.retryable === true && e.message === "review-finish_failed";
  await assert.rejects(handleReviewJob(h.deps, makeJob()), retryable);
  await assert.rejects(handleReviewJob(h.deps, makeJob()), retryable);
  down = false;
  const out = await handleReviewJob(h.deps, makeJob());
  assert.equal(out.status, "already_finished");
  assert.equal(store.runs.get("run-1").status, "succeeded");
  assert.equal(h.calls.length, 1);
});
