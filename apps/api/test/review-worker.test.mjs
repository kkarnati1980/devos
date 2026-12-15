// M3.4-c2-b-2a (docs/modules/M3.4.md, design note "The worker settles what the run decided"): the queue job for one
// review or tie-break run, over the real `runReview` and the real driver. At most one call per run, a job never done while
// its run is open, a paid verdict kept in the job, and every failure settled for good and shown in the feed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore, settleOutcome } from "@devos/run-engine";
import { jobKeyOf } from "../dist/review-driver.js";
import { MARKER_LEASE_MS, RESUME_LEASE_MS } from "../dist/review-run.js";
import { DEFER_MAX_MS, advanceAndNotify, deferMs, handleReviewJob } from "../dist/review-worker.js";

const P = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const HEAD = "b".repeat(40);
const REQUEST = { base: "a".repeat(40), head: HEAD, contract: "docs/modules/M1.md", kind: "review" };
const PASS = { verdict: "PASS", sha: HEAD, summary: "ok", findings: [] };
const U = { model: "gpt-5-codex", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
const PASSED = { head: HEAD, ci: null, rounds: [{ sha: HEAD, verdict: "PASS", findings: [] }] };
const unrecoverable = (e) => e?.name === "UnrecoverableError";

function makeJob(over = {}) {
  const req = { projectId: P, prNumber: 7, head: HEAD, kind: "review", round: 0, ...(over.req ?? {}) };
  return { runId: "run-1", jobKey: jobKeyOf(req), request: REQUEST, ...over, req };
}
const TB = { kind: "tie-break", round: 2, tieBreak: { round: 1, findings: ["F1"] } };

function harness({ answer = async () => ({ status: "verdict", verdict: PASS, usage: U }), history = PASSED, tieBreak, project = P } = {}) {
  const store = new MemoryRunStore();
  store.runs.set("run-1", { id: "run-1", taskId: "t", projectId: project, role: "reviewer", model: "gpt-5-codex", attempt: 1, status: "queued", maxTurns: 1, maxSeconds: 900, maxCostUsd: 5, turns: 0 });
  const h = { store, calls: [], advances: [], feed: [], saved: [], flags: [], stored: new Map(), clock: 0, history };
  h.deps = {
    run: {
      store, prices: {}, estimateUsd: 0.12, slugOf: async () => "acme", now: () => Date.now() + h.clock,
      call: async (r, o) => {
        if (!(await o.beforeSend())) return { status: "error", reason: "not_sent" };
        h.calls.push(r);
        return answer(r);
      },
      record: async (r) => {
        const k = `${r.headSha}#${r.round}`;
        if (h.stored.has(k)) throw Object.assign(new Error("x"), { code: "review-verdict-exists" });
        h.stored.set(k, r.verdict);
      },
      verdictAt: async (_p, head, round) => h.stored.get(`${head}#${round}`) ?? null,
    },
    driver: {
      history: async (pr) => { h.advances.push(pr); if (h.history instanceof Error) throw h.history; return structuredClone(h.history); },
      runState: async () => null,
      prBusy: async () => false,
      enqueue: async () => {},
      recordKkDecision: async () => {},
      cards: { list: async () => [], raiseCard: async () => ({}) },
    },
    tieBreak: tieBreak ?? (() => { throw new Error("no tie-break expected"); }),
    save: async (s) => { if (s.saved) h.saved.push(s.saved); else if (s.pauseSaid) h.flags.push({ pauseSaid: true }); },
    settle: settleOutcome,
    feed: async (n) => { h.feed.push(n); },
  };
  h.status = () => store.runs.get("run-1").status;
  return h;
}

test("a stored verdict: one call, the run succeeded, the PR advanced once, nothing in the feed; a twin delivery calls nothing", async () => {
  const h = harness();
  const out = await handleReviewJob(h.deps, makeJob());
  assert.equal(out.status, "succeeded");
  assert.deepEqual(out.next, { step: "wait-ci" });
  assert.deepEqual(h.advances, [{ projectId: P, prNumber: 7 }]);
  assert.equal(h.feed.length, 0);
  assert.equal(h.status(), "succeeded");
  await handleReviewJob(h.deps, makeJob(), 2);
  assert.equal(h.calls.length, 1);
});

test("a delivery that loses the marker to a twin comes back, and then gives the run's own answer", async () => {
  for (const [answer, ends] of [[undefined, "succeeded"], [async () => ({ status: "error", reason: "timeout" }), "failed"]]) {
    const h = harness(answer ? { answer } : {});
    let reached, go;
    const there = new Promise((r) => { reached = r; }), held = new Promise((r) => { go = r; });
    const slugOf = h.deps.run.slugOf;
    let asked = 0;
    h.deps.run.slugOf = async () => { if (++asked === 1) { reached(); await held; } return slugOf(); };
    const slow = handleReviewJob(h.deps, makeJob());
    await there;
    const twin = handleReviewJob(h.deps, makeJob(), 2);
    if (ends === "succeeded") assert.equal((await twin).status, "succeeded"); else await assert.rejects(twin, unrecoverable);
    const said = structuredClone(h.feed);
    go();
    assert.deepEqual(await slow, { status: "deferred", reason: "review-marker_failed", afterMs: RESUME_LEASE_MS, feedErrors: 0 });
    assert.deepEqual([h.calls.length, h.status(), h.feed], [1, ends, said]);
    const back = handleReviewJob(h.deps, makeJob(), 3);
    if (ends === "succeeded") assert.notEqual((await back).status, "deferred"); else await assert.rejects(back, unrecoverable);
    assert.deepEqual([h.calls.length, h.feed.some((n) => n.body.includes("marker_failed"))], [1, false]);
  }
});

test("a failed call is settled for good after the PR advanced and the feed says why; every later delivery fails the same way", async () => {
  const h = harness({ answer: async () => ({ status: "error", reason: "timeout" }) });
  await assert.rejects(handleReviewJob(h.deps, makeJob()), unrecoverable);
  assert.equal(h.status(), "failed");
  assert.equal(h.advances.length, 1);
  assert.equal(h.feed.length, 1);
  assert.match(h.feed[0].body, /ended with review-timeout/);
  assert.deepEqual([h.feed[0].kind, h.feed[0].projectId], ["info", P]);
  await assert.rejects(handleReviewJob(h.deps, makeJob(), 2), unrecoverable);
  assert.equal(h.calls.length, 1);
});

test("a paused project or a failed lookup defers the job with the run open and nothing spent; it runs once afterwards", async () => {
  const h = harness();
  await h.store.pauseProject(P, "budget");
  const out = await handleReviewJob(h.deps, makeJob());
  assert.deepEqual(out, { status: "deferred", reason: "paused", afterMs: RESUME_LEASE_MS, feedErrors: 0 });
  assert.match(h.feed[0].body, /project is paused/);
  assert.deepEqual(h.flags, [{ pauseSaid: true }]);
  await handleReviewJob(h.deps, makeJob(h.flags[0]), 2);
  assert.equal(h.feed.length, 1, "said once");
  // A pause that begins after the first delivery is said too, and one that could not be written is not marked as said.
  const late = harness();
  await late.store.pauseProject(P, "budget");
  await handleReviewJob(late.deps, makeJob(), 5);
  assert.match(late.feed[0].body, /project is paused/);
  late.deps.feed = async () => { throw new Error("feed down"); };
  assert.equal((await handleReviewJob(late.deps, makeJob(), 6)).feedErrors, 1);
  assert.equal(late.flags.length, 1);
  assert.deepEqual([h.status(), h.calls.length, h.advances.length], ["queued", 0, 0]);

  const g = harness();
  g.deps.run.slugOf = async () => { throw new Error("db"); };
  assert.equal((await handleReviewJob(g.deps, makeJob())).reason, "lookup_failed");
  assert.equal(g.feed.length, 0, "a short outage is not news");
  await deliver(g, 3);
  assert.match(g.feed[0].title, /Review delayed/);
  g.deps.run.slugOf = async () => "acme";
  assert.equal((await handleReviewJob(g.deps, makeJob(), 5)).status, "succeeded");
  assert.equal(g.calls.length, 1);
});

test("the delay doubles from c2-a's lease and is capped", () => {
  assert.deepEqual([1, 2, 3].map(deferMs), [1, 2, 4].map((n) => Math.min(n * RESUME_LEASE_MS, DEFER_MAX_MS)));
  for (const n of [0, -1]) assert.equal(deferMs(n), RESUME_LEASE_MS);
  assert.equal(deferMs(10_000), DEFER_MAX_MS);
});

test("a job is never completed or failed while its run is open: a lost row end is deferred and finished later without a call", async () => {
  const h = harness();
  const end = h.store.finishOpenRun.bind(h.store);
  let down = true;
  h.store.finishOpenRun = async (...a) => { if (down) throw new Error("store-down"); return end(...a); };
  const out = await handleReviewJob(h.deps, makeJob());
  assert.equal(out.status, "deferred");
  assert.equal(h.advances.length, 0);
  down = false;
  h.clock = RESUME_LEASE_MS + 1000;
  const done = await handleReviewJob(h.deps, makeJob(), 2);
  assert.ok(["succeeded", "already_finished"].includes(done.status), done.status);
  assert.deepEqual([h.status(), h.calls.length, h.advances.length], ["succeeded", 1, 1]);
});

test("a fault in the worker's own settings leaves the run open, so the job waits for the fix instead of failing", async () => {
  const h = harness();
  h.deps.run.estimateUsd = 0;
  assert.deepEqual((await handleReviewJob(h.deps, makeJob())).reason, "review-bad_estimate");
  assert.equal(h.status(), "queued");
  h.deps.run.estimateUsd = 0.12;
  assert.equal((await handleReviewJob(h.deps, makeJob(), 2)).status, "succeeded");
  // The same fault on a redelivery of an ended run never reports that run as failed.
  h.deps.run.estimateUsd = 0;
  assert.equal((await handleReviewJob(h.deps, makeJob(), 3)).status, "deferred");
  assert.equal(h.feed.filter((n) => /failed/.test(n.title)).length, 0);
});

test("a pause the send claim refused leaves the run running; the job comes back and the one call is made after the resume", async () => {
  const h = harness();
  const claim = h.store.claimSend.bind(h.store);
  let first = true;
  h.store.claimSend = async (...a) => { if (first) { first = false; await h.store.pauseProject(P, "budget"); } return claim(...a); };
  const out = await handleReviewJob(h.deps, makeJob());
  assert.deepEqual([out.status, out.reason, h.status(), h.calls.length], ["deferred", "paused", "running", 0]);
  h.store.paused.delete(P);
  assert.equal((await handleReviewJob(h.deps, makeJob({ pauseSaid: true }), 2)).status, "succeeded");
  assert.equal(h.calls.length, 1);
});

/** Delivers a job as the queue does: each delivery carries the fields earlier ones saved. Returns the last result. */
async function deliver(h, times, job = makeJob(), from = 1) {
  const data = { ...job };
  h.deps.save = async (f) => { Object.assign(data, f); };
  let out;
  for (let n = from; n < from + times; n++) {
    try { out = await handleReviewJob(h.deps, data, n); } catch (e) { out = e; }
    if (out.status !== "deferred") break;
  }
  return { out, data };
}

test("a driver that fails after the run ended is tried 3 times, then the job ends as its run did and the feed names both", async () => {
  for (const answer of [undefined, async () => ({ status: "error", reason: "timeout" })]) {
    const h = harness({ answer, history: Object.assign(new Error("x"), { code: "review-log-inconsistent" }) });
    const two = await deliver(h, 2);
    assert.deepEqual([two.out.status, two.out.reason, h.feed.length], ["deferred", "review-log-inconsistent", 0]);
    const { out } = await deliver(h, 10, two.data, 3);
    assert.equal(h.advances.length, 3);
    assert.match(h.feed[0].body, /driver stopped with review-log-inconsistent/);
    if (answer) { assert.ok(unrecoverable(out)); assert.match(h.feed[1].body, /ended with review-timeout/); }
    else assert.deepEqual([["succeeded", "already_finished"].includes(out.status), out.next], [true, { error: "review-log-inconsistent" }]);
    assert.equal(h.calls.length, 1);
    // A driver that comes back in time decides the next step.
    const g = harness({ answer, history: new Error("db") });
    const { data } = await deliver(g, 1);
    g.history = PASSED;
    const ok = (await deliver(g, 1, data, 2)).out;
    if (answer) assert.ok(unrecoverable(ok)); else assert.equal(ok.next.step, "wait-ci");
    assert.equal(g.advances.length, 2);
  }
});

test("a long pause never uses up the delay notice: what goes wrong after the resume is still said, once", async () => {
  const h = harness();
  await h.store.pauseProject(P, "budget");
  const paused = await deliver(h, 5);
  assert.equal(h.feed.length, 1);
  h.store.paused.delete(P);
  h.deps.run.slugOf = async () => { throw new Error("db"); };
  const { data } = await deliver(h, 2, paused.data, 6);
  assert.equal(h.feed.length, 1);
  await deliver(h, 10, data, 8);
  assert.equal(h.feed.length, 2);
  assert.match(h.feed[1].body, /could not be finished yet \(lookup_failed\)/);
});

test("a row that cannot be read after the run counts as open; a throw from the run or the port is deferred too", async () => {
  const h = harness();
  const load = h.store.loadRun.bind(h.store);
  let n = 0;
  h.deps.run.store.loadRun = async (id) => { n += 1; if (h.calls.length > 0) throw new Error("db"); return load(id); };
  assert.equal((await handleReviewJob(h.deps, makeJob())).reason, "review-row_open");
  assert.ok(n > 1);
  const g = harness();
  g.store.lastEventSeq = async () => { throw new Error("db"); };
  assert.equal((await handleReviewJob(g.deps, makeJob())).reason, "review-run_threw");
  const t = harness();
  assert.equal((await handleReviewJob(t.deps, makeJob({ req: TB }))).reason, "review-run_threw");
});

test("both stores down after the call: the paid verdict is saved into the job and stored once the run has ended without it", async () => {
  const h = harness();
  const { record } = h.deps.run;
  const append = h.store.appendEvent.bind(h.store);
  let down = false;
  h.deps.run.call = async (r, o) => { await o.beforeSend(); h.calls.push(r); down = true; return { status: "verdict", verdict: PASS, usage: U }; };
  h.deps.run.record = async (r) => { if (down) throw new Error("db down"); return record(r); };
  const { verdictAt } = h.deps.run;
  h.deps.run.verdictAt = async (...a) => { if (down) throw new Error("db down"); return verdictAt(...a); };
  h.store.appendEvent = async (e) => { if (down) throw new Error("db down"); return append(e); };
  assert.equal((await handleReviewJob(h.deps, makeJob())).status, "deferred");
  assert.equal(h.saved.length, 1);
  assert.equal(h.saved[0].unstored.verdict.verdict, "PASS");
  // Back up, after the marker's lease: c2-a ends the run as interrupted, and the job's copy is stored.
  down = false;
  h.clock = MARKER_LEASE_MS + 1000;
  const job = makeJob({ saved: h.saved[0] });
  const out = await handleReviewJob(h.deps, job, 2);
  assert.equal(out.status, "recovered");
  assert.equal(h.stored.get(`${HEAD}#0`).verdict, "PASS");
  assert.equal(h.status(), "failed");
  // Delivered once more, the verdict it stored is recognised; nothing is called again.
  assert.equal((await handleReviewJob(h.deps, job, 3)).status, "recovered");
  assert.equal(h.calls.length, 1);
});

test("a saved verdict waits for a store that is down; refused, or behind a different stored verdict, the job fails and says so", async () => {
  const saved = { unstored: { projectId: P, headSha: HEAD, round: 0, verdict: PASS } };
  const ended = async () => { const h = harness(); await h.store.finishRun("run-1", "cancelled", 0); return h; };
  const down = await ended();
  down.deps.run.record = async () => { throw new Error("db down"); };
  down.deps.run.verdictAt = async () => { throw new Error("db down"); };
  assert.equal((await handleReviewJob(down.deps, makeJob({ saved }))).reason, "review-store_failed");

  const other = await ended();
  const theirs = { ...PASS, verdict: "CHANGES_REQUESTED" };
  other.stored.set(`${HEAD}#0`, theirs);
  await assert.rejects(handleReviewJob(other.deps, makeJob({ saved })), unrecoverable);
  assert.equal(other.stored.get(`${HEAD}#0`), theirs);
  assert.match(other.feed[0].title, /Paid review verdict not stored/);

  const invalid = await ended();
  invalid.deps.run.record = async () => { throw Object.assign(new Error("x"), { code: "review-verdict-invalid" }); };
  await assert.rejects(handleReviewJob(invalid.deps, makeJob({ saved })), unrecoverable);
  assert.equal(invalid.feed.length, 1);

  const lostReply = await ended();
  lostReply.stored.set(`${HEAD}#0`, structuredClone(PASS));
  assert.equal((await handleReviewJob(lostReply.deps, makeJob({ saved }))).status, "recovered");
});

test("a verdict that cannot be saved with the job is said in the feed at once", async () => {
  const h = harness();
  const append = h.store.appendEvent.bind(h.store);
  h.store.appendEvent = async (e) => { if (h.calls.length > 0) throw new Error("db down"); return append(e); };
  h.deps.run.record = async () => { throw new Error("db down"); };
  h.deps.run.verdictAt = async () => { throw new Error("db down"); };
  h.deps.save = async () => { throw new Error("redis down"); };
  assert.equal((await handleReviewJob(h.deps, makeJob())).status, "deferred");
  assert.match(h.feed[0].title, /Paid review verdict at risk/);
});

test("only KK's retry stores a verdict the store refused; the job passes his flag on and nothing else does", async () => {
  const h = harness();
  const { record } = h.deps.run;
  h.deps.run.record = async () => { throw Object.assign(new Error("x"), { code: "refused" }); };
  await assert.rejects(handleReviewJob(h.deps, makeJob()), unrecoverable);
  h.deps.run.record = record;
  h.clock = RESUME_LEASE_MS + 1000;
  await assert.rejects(handleReviewJob(h.deps, makeJob(), 2), unrecoverable);
  assert.equal(h.stored.size, 0);
  await handleReviewJob(h.deps, makeJob({ storeRetry: true }), 3).catch((e) => assert.ok(unrecoverable(e)));
  assert.equal(h.stored.size, 1);
  assert.equal(h.calls.length, 1);
});

test("a job that contradicts itself is refused before any call and its unstarted run is ended, but never another run", async () => {
  const bad = [
    makeJob({ jobKey: "x" }), makeJob({ jobKey: "0".repeat(64) }),
    makeJob({ request: { ...REQUEST, head: "c".repeat(40) } }), makeJob({ request: { ...REQUEST, kind: "tie-break" } }), makeJob({ request: null }),
    makeJob({ saved: { unstored: { projectId: P, headSha: HEAD, round: 1, verdict: PASS } } }), makeJob({ saved: {} }),
  ];
  for (const job of bad) {
    const h = harness();
    await assert.rejects(handleReviewJob(h.deps, job), unrecoverable);
    assert.deepEqual([h.status(), h.calls.length, h.feed.length], ["failed", 0, 1]);
    assert.match(h.feed[0].body, /nothing was spent/);
  }
  const foreign = harness({ project: OTHER });
  await assert.rejects(handleReviewJob(foreign.deps, makeJob({ jobKey: "0".repeat(64) })), unrecoverable);
  assert.equal(foreign.status(), "queued");
  assert.match(foreign.feed[0].body, /not found in this project/);
  // A PR the driver could never advance is refused before a call is paid for, even under its own key.
  const zero = harness();
  await assert.rejects(handleReviewJob(zero.deps, makeJob({ req: { prNumber: 0 } })), unrecoverable);
  assert.deepEqual([zero.calls.length, zero.status()], [0, "failed"]);
  // A refusal that cannot end the run comes back, and says so when that goes on.
  const down = harness();
  down.store.loadRun = async () => { throw new Error("db"); };
  assert.equal((await deliver(down, 6, makeJob({ jobKey: "x" }))).out.status, "deferred");
  assert.equal(down.feed.length, 1);
  // A bad PR number still ends its own unstarted run.
  const nr = harness();
  await assert.rejects(handleReviewJob(nr.deps, { ...makeJob(), req: { ...makeJob().req, prNumber: "7" } }), unrecoverable);
  assert.deepEqual([nr.status(), nr.feed.length], ["failed", 1]);
  // A run that already started belongs to the job that started it.
  const started = harness();
  await started.store.appendEvent({ runId: "run-1", seq: 1, ts: Date.now(), type: "status", payload: { status: "review-calling" } });
  await assert.rejects(handleReviewJob(started.deps, makeJob({ jobKey: "0".repeat(64) })), unrecoverable);
  assert.equal(started.status(), "queued");
  assert.match(started.feed[0].body, /already started/);
  assert.doesNotMatch(started.feed[0].body, /nothing was spent/i);
  // A good job that names another project's run ends for good and leaves that run alone.
  const mismatch = harness({ project: OTHER });
  await assert.rejects(handleReviewJob(mismatch.deps, makeJob()), unrecoverable);
  assert.deepEqual([mismatch.status(), mismatch.calls.length], ["queued", 0]);
  for (const raw of [null, {}, { runId: "" }, { runId: "run-1" }]) await assert.rejects(handleReviewJob(harness().deps, raw), unrecoverable);
});

test("a tie-break runs on the review's ledger with its own ports, its decision and its head, and keeps a paid answer the same way", async () => {
  const asked = [];
  const h = harness({ tieBreak: (req) => { asked.push(req.tieBreak); return { ...h.deps.run, kind: "tie-break", provider: "anthropic" }; } });
  const job = makeJob({ req: TB });
  assert.equal((await handleReviewJob(h.deps, job)).status, "succeeded");
  await handleReviewJob(h.deps, job, 2);
  assert.deepEqual([asked[0], h.calls.length, h.status()], [TB.tieBreak, 1, "succeeded"]);
  assert.equal(h.store.costs.at(-1).provider, "anthropic");
  // Its request names the ruled head, like a review's.
  const other = harness();
  await assert.rejects(handleReviewJob(other.deps, makeJob({ req: TB, request: null })), unrecoverable);
  // The review's own ports never take a tie-break.
  const wrong = harness({ tieBreak: () => wrong.deps.run });
  await assert.rejects(handleReviewJob(wrong.deps, job), unrecoverable);
  assert.equal(wrong.calls.length, 0);
});

test("what the driver could not start or ask reaches the feed, by fixed words and ids only; its own failure is a result", async () => {
  const D = "d".repeat(40);
  const cr = (sha) => ({ sha, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "disputed" }] });
  const pr = { projectId: P, prNumber: 7 };
  const blocked = harness({ history: { head: HEAD, ci: null, rounds: [cr(D), cr(HEAD)], tieBreak: null } });
  blocked.deps.driver.prBusy = async () => true;
  assert.equal((await advanceAndNotify(blocked.deps, pr)).next.blocked, "pr_busy");
  assert.match(blocked.feed[0].body, /tie-break of pull request 7 was not started: another review of it is still running/);

  const ruled = { head: HEAD, ci: null, rounds: [cr(D), cr(HEAD)], tieBreak: { round: 1, rulings: [{ finding: "F1", outcome: "upheld", builder: "disputing" }] } };
  const refused = harness({ history: ruled });
  refused.deps.driver.cards.raiseCard = async () => { throw Object.assign(new Error("x"), { code: "Secret TEXT" }); };
  await advanceAndNotify(refused.deps, pr);
  assert.match(refused.feed[0].body, /^Disputed finding #[0-9a-f]{12}: refused\.$/);

  const broken = harness({ history: new Error("password=x") });
  broken.deps.feed = async () => { throw new Error("feed down"); };
  assert.deepEqual(await advanceAndNotify(broken.deps, pr), { next: { error: "review-driver_failed" }, feedErrors: 1 });
});

test("KK's answer found by the driver acts at once: the step is asked again after it is written", async () => {
  const cr = { sha: HEAD, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "disputed" }] };
  const h = harness({ history: { head: HEAD, ci: null, rounds: [{ ...cr, sha: "d".repeat(40) }, cr], tieBreak: { round: 1, rulings: [{ finding: "F1", outcome: "upheld", builder: "disputing" }] } } });
  h.deps.driver.cards.list = async () => [{ id: "c", status: "approved", createdAt: new Date(0), decidedAt: new Date(1) }];
  h.deps.driver.recordKkDecision = async () => { h.history.tieBreak.rulings[0].builder = "fixing"; };
  const out = await advanceAndNotify(h.deps, { projectId: P, prNumber: 7 });
  assert.deepEqual(out, { next: { step: "fix" }, feedErrors: 0 });
  assert.equal(h.advances.length, 2);
});

test("Codex PR549-r1 (1): with every save failing, a driver failure is still settled once the deliveries reach the tries", async () => {
  for (const answer of [undefined, async () => ({ status: "error", reason: "timeout" })]) {
    const h = harness({ answer, history: Object.assign(new Error("x"), { code: "review-log-inconsistent" }) });
    const data = makeJob();
    h.deps.save = async () => { throw new Error("queue store down"); };
    let out;
    for (let n = 1; n <= 10; n++) {
      try { out = await handleReviewJob(h.deps, data, n); } catch (e) { out = e; }
      if (out.status !== "deferred") { assert.equal(n, 3, "settled at delivery DRIVER_TRIES"); break; }
    }
    assert.notEqual(out.status, "deferred");
    assert.match(h.feed[0].body, /driver stopped with review-log-inconsistent/);
    if (answer) { assert.ok(unrecoverable(out)); assert.match(h.feed[1].body, /ended with review-timeout/); }
    assert.equal(h.calls.length, 1);
  }
});

test("Codex PR549-r1 (2): a card refused on the first ask is said when the second ask, after KK\'s answer, throws or refuses it again; not when it raised it", async () => {
  const cr = { sha: HEAD, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "disputed" }, { id: "F2", response: "disputed" }] };
  const ruled = () => ({ head: HEAD, ci: null, rounds: [{ ...cr, sha: "d".repeat(40) }, cr], tieBreak: { round: 1, rulings: [
    { finding: "F1", outcome: "upheld", builder: "disputing" }, { finding: "F2", outcome: "upheld", builder: "disputing" }] } });
  const pr = { projectId: P, prNumber: 7 };
  for (const second of ["raised", "throws", "refused"]) {
    const h = harness({ history: ruled() });
    // KK answered F1's card; F2 has none yet.
    h.deps.driver.cards.list = async ({ target }) => (target.endsWith("finding F1") ? [{ id: "c", status: "approved", createdAt: new Date(0), decidedAt: new Date(1) }] : []);
    h.deps.driver.recordKkDecision = async (_pr, d) => { h.history.tieBreak.rulings.find((r) => r.finding === d.finding).builder = "fixing"; };
    let asks = 0;
    h.deps.driver.cards.raiseCard = async () => {
      asks += 1;
      if (asks === 1 || second === "refused") throw Object.assign(new Error("x"), { code: "refused" });
      return {};
    };
    if (second === "throws") {
      const history = h.deps.driver.history;
      let n = 0;
      h.deps.driver.history = async (p) => { n += 1; if (n === 2) throw new Error("db"); return history(p); };
    }
    const out = await advanceAndNotify(h.deps, pr);
    const refusals = h.feed.filter((f) => /^Disputed finding #[0-9a-f]{12}: refused\.$/.test(f.body));
    // A card the second ask raised is not called refused; otherwise the refusal is said exactly once.
    assert.equal(refusals.length, second === "raised" ? 0 : 1, `${second}: F2's refusal`);
    if (second === "throws") assert.deepEqual(out.next, { error: "review-driver_failed" });
    else assert.equal(out.next.step, "kk-card");
  }
});

test("pre-review of PR549-r1: a delay count that cannot be saved still says the delay, at the delivery the notice is due", async () => {
  const h = harness();
  h.deps.run.slugOf = async () => { throw new Error("db"); };
  const data = makeJob();
  h.deps.save = async () => { throw new Error("queue store down"); };
  const said = () => h.feed.filter((f) => /could not be finished yet \(lookup_failed\)/.test(f.body)).length;
  for (let n = 1; n <= 2; n++) assert.equal((await handleReviewJob(h.deps, data, n)).status, "deferred");
  assert.equal(said(), 0, "not before the delivery the notice is due");
  assert.equal((await handleReviewJob(h.deps, data, 3)).status, "deferred");
  assert.equal(said(), 1, "said at the delivery it is due");
  assert.equal(h.calls.length, 0);
});

test("Codex PR549-r2: a count that cannot be saved still says the delay when the first non-pause deferral comes after delivery 3 (as after pauses)", async () => {
  const h = harness();
  const data = makeJob();
  h.deps.save = async () => { throw new Error("queue store down"); };
  // Five deliveries spent paused leave the saved count at zero; the first non-pause deferral is delivery 6.
  h.deps.run.slugOf = async () => { throw new Error("db"); };
  for (let n = 6; n <= 8; n++) assert.equal((await handleReviewJob(h.deps, data, n)).status, "deferred");
  assert.ok(h.feed.some((f) => /could not be finished yet \(lookup_failed\)/.test(f.body)), "the delay is said");
  assert.equal(h.calls.length, 0);
});

// Design note "A lost save only brings a threshold forward" (Codex PR549-r3): a save that fails once and then recovers.
const flaky = (data, failAt) => { let n = 0; return async (f) => { n += 1; if (failAt.includes(n)) throw new Error("queue store down"); Object.assign(data, f); }; };

test("Codex PR549-r3: a save that fails on the first deferral and then recovers still says the delay by the third", async () => {
  for (const failAt of [[1], [2], [1, 2]]) {
    const h = harness();
    h.deps.run.slugOf = async () => { throw new Error("db"); };
    const data = makeJob();
    h.deps.save = flaky(data, failAt);
    const said = () => h.feed.filter((f) => /could not be finished yet \(lookup_failed\)/.test(f.body)).length;
    for (let n = 1; n <= 3; n++) assert.equal((await handleReviewJob(h.deps, data, n)).status, "deferred");
    assert.equal(said(), 1, `said by the third deferral (save failed at ${failAt})`);
    for (let n = 4; n <= 6; n++) await handleReviewJob(h.deps, data, n);
    assert.equal(said(), 1, "and once only once its flag is saved");
  }
});

test("Codex PR549-r3: a driver is never tried a 4th time after 3 failures, whatever the saves did", async () => {
  for (const failAt of [[], [1], [2], [1, 2, 3]]) {
    const h = harness({ history: Object.assign(new Error("x"), { code: "review-log-inconsistent" }) });
    const data = makeJob();
    h.deps.save = flaky(data, failAt);
    let out;
    for (let n = 1; n <= 10; n++) {
      try { out = await handleReviewJob(h.deps, data, n); } catch (e) { out = e; }
      if (out.status !== "deferred") break;
    }
    assert.notEqual(out.status, "deferred");
    assert.ok(h.advances.length <= 3, `at most 3 driver tries (save failed at ${failAt}), got ${h.advances.length}`);
    assert.match(h.feed.at(-1).body, /driver stopped with review-log-inconsistent/);
  }
  // The waited count is the one a driver failure relies on: lost on the first or both deferrals, the tries still stop by 3.
  for (const failAt of [[1], [2], [1, 2]]) {
    const g = harness({ history: Object.assign(new Error("x"), { code: "review-log-inconsistent" }) });
    const real = g.deps.run.slugOf;
    g.deps.run.slugOf = async () => { throw new Error("db"); };
    const data = makeJob();
    g.deps.save = flaky(data, failAt);
    for (let n = 1; n <= 2; n++) assert.equal((await handleReviewJob(g.deps, data, n)).status, "deferred");
    g.deps.run.slugOf = real;
    let out;
    for (let n = 3; n <= 12; n++) {
      try { out = await handleReviewJob(g.deps, data, n); } catch (e) { out = e; }
      if (out.status !== "deferred") break;
    }
    assert.notEqual(out.status, "deferred");
    assert.ok(g.advances.length >= 1 && g.advances.length <= 3, `1 to 3 driver tries (waited lost at ${failAt}), got ${g.advances.length}`);
  }
  // A saved count that is not a number is read as 0.
  const bad = harness({ history: Object.assign(new Error("x"), { code: "review-log-inconsistent" }) });
  const { out: o } = await deliver(bad, 10, makeJob({ waited: "x", paused: "y" }));
  assert.notEqual(o.status, "deferred");
  assert.equal(bad.advances.length, 3);
  // Deliveries that waited are not driver tries: after 2 deferrals for a failed lookup the driver still gets its 3.
  const h = harness({ history: Object.assign(new Error("x"), { code: "review-log-inconsistent" }) });
  const ok = h.deps.run.slugOf;
  h.deps.run.slugOf = async () => { throw new Error("db"); };
  const { data } = await deliver(h, 2);
  h.deps.run.slugOf = ok;
  const { out } = await deliver(h, 10, data, 3);
  assert.notEqual(out.status, "deferred");
  assert.equal(h.advances.length, 3);
});

test("Codex PR551-r1: a driver failure that is the third non-pause deferral says the delay, once, even if the driver then recovers", async () => {
  const h = harness({ history: Object.assign(new Error("x"), { code: "review-log-inconsistent" }) });
  const real = h.deps.run.slugOf;
  h.deps.run.slugOf = async () => { throw new Error("db"); };
  const { data } = await deliver(h, 2);
  h.deps.run.slugOf = real;
  const delayed = () => h.feed.filter((f) => /^Review delayed/.test(f.title));
  assert.equal(delayed().length, 0);
  const third = await deliver(h, 1, data, 3);
  assert.equal(third.out.status, "deferred");
  assert.equal(delayed().length, 1, "said at the third non-pause deferral, a driver failure");
  assert.match(delayed()[0].body, /review-log-inconsistent/);
  h.history = PASSED;
  const { out } = await deliver(h, 1, third.data, 4);
  assert.equal(out.status, "succeeded");
  assert.equal(delayed().length, 1, "once");
});
