// M3.4-c2-b-2b-3b (docs/modules/M3.4.md, "Decisions made while building c2-b-2b-3b"): the queue wiring. One PR's work
// runs one at a time, a started run always gets its job, every port has a deadline, and the tick never repeats a message.
// The same wiring over a real Redis queue is in test-db/review-service.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DISPUTE_CARD_ACTION, TIEBREAK_FAILED_ACTION } from "../dist/review-driver.js";
import { MARKER_LEASE_MS } from "../dist/review-run.js";
import { ReviewService, TURN_DEFER_MS } from "../dist/review-service.js";
import { P, PR, changes, harness, keyOf, pass, sha, tick, until } from "./review-service-harness.mjs";

/** Starts the service with its first tick done. */
async function started(over, before = () => {}) {
  const h = harness(over);
  before(h);
  h.service.start();
  await h.service.tick();
  return h;
}

test("AT10 wiring: from an open PR to two disputed rounds, the third paid call is the tie-break, never a third review", async () => {
  const asked = [];
  const h = await started({ tieBreak: async (job, req) => { asked.push(req); await h.runs.finishOpenRun(job.runId, "failed", 0, "x"); return { status: "failed", reason: "review-timeout", errorType: "timeout" }; } });
  h.answer = (r) => changes(r.head, 2);
  // The first tick found the open PR and started its review: the run, its log entry and its job.
  assert.equal(h.queue.jobs.size, 1);
  const first = h.reviewKey();
  assert.deepEqual(h.queue.jobs.get(first).data.request, { base: sha("0"), head: sha("a"), contract: "docs/modules/M1.md", kind: "review" });
  assert.equal((await h.queue.deliver(first)).state, "done");
  assert.deepEqual(await h.service.answers(PR, ["F1", "F2"].map((f) => ({ kind: "response", round: 0, finding: f, response: "disputed" }))), { recorded: ["inserted", "inserted"] });
  h.forge.head = sha("b");
  const next = await h.service.prChanged(PR);
  assert.deepEqual([next.next.step, next.next.enqueued], ["review", true]);
  assert.equal((await h.queue.deliver(next.next.jobKey)).state, "done");
  assert.equal(h.calls.length, 2);
  await h.service.answers(PR, ["F1", "F2"].map((f) => ({ kind: "response", round: 1, finding: f, response: "disputed" })));
  h.forge.head = sha("c");
  await h.service.prChanged(PR);
  const last = h.keys().at(-1);
  assert.equal(h.queue.jobs.get(last).data.req.kind, "tie-break");
  assert.equal(h.queue.jobs.get(last).data.request, null);
  assert.equal((await h.queue.deliver(last)).state, "failed");
  assert.deepEqual(asked.map((r) => r.tieBreak), [{ round: 1, findings: ["F1", "F2"] }]);
  assert.equal(h.calls.length, 2, "no third review was bought");
  assert.equal((await h.cardStore.list({ action: TIEBREAK_FAILED_ACTION })).length, 1);
  // What the job already said is not said again by the tick.
  const said = h.feed.length;
  assert.ok(h.feed.some((n) => /whether to try once more/.test(n.body)));
  await h.service.tick();
  assert.equal(h.feed.length, said);
  // KK allows one more attempt after the PR was closed: nothing is bought for it.
  const [card] = await h.cardStore.list({ action: TIEBREAK_FAILED_ACTION });
  await h.cardStore.decide(card.id, { status: "approved", by: "kk:test", at: new Date() }, { action: "approval.decided", summary: "t", details: {} });
  const open = h.forge;
  h.forge = null;
  h.open = [];
  await h.service.tick();
  assert.deepEqual((await h.service.prChanged(PR)).next, { step: "closed" });
  assert.deepEqual([h.queue.jobs.size, h.feed.length], [3, said]);
  h.forge = open;
  await h.service.tick();
  assert.equal(h.queue.jobs.size, 4, "reopened: the approved attempt is started");
  await h.queue.deliver(h.keys().at(-1));
  // Every run's task ended with it.
  assert.deepEqual([...h.tasks.values()], ["done", "done", "failed", "failed"]);
  await h.service.stop();
  assert.equal(h.queue.closed, true);
});

test("a run whose job was never added, or was lost, gets its job from the next tick, under the same id and for the same run", async () => {
  const h = await started({}, (x) => { x.queue.addError = new Error("redis down"); });
  const [key] = h.keys();
  assert.equal(h.queue.jobs.size, 0);
  assert.match(h.feed[0].body, /review-queue_failed/);
  h.queue.addError = null;
  assert.equal((await h.service.tick()).jobsChecked, 1);
  const runId = h.queue.jobs.get(key).data.runId;
  assert.deepEqual([...h.runs.runs.keys()], [runId]);
  // Redis loses the job while the forge names a commit that cannot be reviewed: the run has not called yet, so its job
  // waits instead of ending the head's one review with nothing reviewed.
  h.queue.jobs.clear();
  const { commit } = h.deps.forge;
  const bad = async () => ({ base: sha("a"), contract: "" });
  h.deps.forge.commit = bad;
  const out = await h.service.tick();
  assert.deepEqual([out.jobsChecked, out.failed, h.queue.jobs.size], [0, [`job ${runId}:review-forge_bad_commit`], 0]);
  // The same for a run that a pause stopped at its send claim: it has events, and still its one call.
  h.deps.forge.commit = commit;
  await h.service.tick();
  const claim = h.runs.claimSend.bind(h.runs);
  h.runs.claimSend = async () => "paused";
  assert.equal((await h.queue.deliver(key)).state, "delayed");
  h.runs.claimSend = claim;
  assert.ok((await h.runs.lastEventSeq(runId)) > 0);
  h.queue.jobs.clear();
  h.deps.forge.commit = bad;
  assert.deepEqual((await h.service.tick()).failed, [`job ${runId}:review-forge_bad_commit`]);
  assert.equal(h.queue.jobs.size, 0);
  h.deps.forge.commit = async () => { throw new Error("down"); };
  assert.deepEqual((await h.service.tick()).failed, [`job ${runId}:review-forge_failed`]);
  assert.equal(h.queue.jobs.size, 0);
  h.deps.forge.commit = commit;
  await h.service.tick();
  await h.queue.deliver(key);
  h.queue.jobs.clear();
  await h.service.tick();
  assert.equal(h.queue.jobs.size, 0, "an ended run gets no job");
  assert.equal(h.calls.length, 1);
});

for (const [what, commit] of [
  ["whatever the forge names now", async () => ({ base: sha("a"), contract: "" })],
  ["when the forge cannot name the commit any more", async () => { throw new Error("gone"); }],
]) test(`a paid run whose end was not written gets its lost job back ${what}, and answers from its log`, async () => {
  const h = harness();
  let clock = 0;
  h.service.run.now = () => Date.now() + clock;
  h.service.start();
  await h.service.tick();
  const key = h.reviewKey();
  const end = h.runs.finishOpenRun.bind(h.runs);
  h.runs.finishOpenRun = async () => { throw new Error("db"); };
  assert.equal((await h.queue.deliver(key)).state, "delayed");
  h.runs.finishOpenRun = end;
  h.queue.jobs.clear();
  h.deps.forge.commit = commit;
  assert.equal((await h.service.tick()).jobsChecked, 1);
  clock = MARKER_LEASE_MS + 1;
  assert.equal((await h.queue.deliver(key)).state, "done");
  assert.deepEqual([h.calls.length, h.verdicts.size, [...h.runs.runs.values()][0].status], [1, 1, "succeeded"]);
});

test("a pause that refuses the send while the tick asks a failing forge keeps the run's one call: no job with a bad request", async () => {
  const h = harness();
  h.service.start();
  await h.service.tick();
  const key = h.reviewKey(), { runId } = h.queue.jobs.get(key).data;
  const { commit } = h.deps.forge, claim = h.runs.claimSend.bind(h.runs);
  let refuse, fail;
  h.runs.claimSend = () => new Promise((res) => { refuse = () => res("paused"); });
  const delivery = h.queue.deliver(key);
  await until(() => refuse !== undefined);
  h.queue.jobs.clear();
  h.deps.forge.commit = () => new Promise((_, rej) => { fail = () => rej(new Error("down")); });
  const tick = h.service.tick();
  await until(() => fail !== undefined);
  refuse();
  await delivery.catch(() => {});
  h.queue.jobs.clear();
  fail();
  assert.deepEqual([(await tick).failed, h.queue.jobs.size], [[`job ${runId}:review-forge_failed`], 0]);
  h.runs.claimSend = claim;
  h.deps.forge.commit = commit;
  await h.service.tick();
  assert.equal((await h.queue.deliver(key)).state, "done");
  assert.deepEqual([h.calls.length, h.runs.runs.get(runId).status], [1, "succeeded"]);
});

test("the tick reads a lost job's log only in its PR's turn: a delivery whose send claim is pending is never given a placeholder request", async () => {
  const h = harness();
  h.service.start();
  await h.service.tick();
  const key = h.reviewKey(), { runId } = h.queue.jobs.get(key).data;
  const { commit } = h.deps.forge, claim = h.runs.claimSend.bind(h.runs);
  let refuse;
  h.runs.claimSend = () => new Promise((res) => { refuse = () => res("paused"); });
  const delivery = h.queue.deliver(key);
  await until(() => refuse !== undefined);
  // Codex PR553-r1: Redis loses the active job and the forge fails at once, while the send claim is still pending.
  h.queue.jobs.clear();
  h.deps.forge.commit = async () => { throw new Error("down"); };
  assert.deepEqual([(await h.service.tick()).failed, h.queue.jobs.size], [[], 0], "the delivery has the turn, so its job is not checked yet");
  refuse();
  await delivery.catch(() => {});
  h.queue.jobs.clear();
  assert.deepEqual([(await h.service.tick()).failed, h.queue.jobs.size], [[`job ${runId}:review-forge_failed`], 0]);
  h.runs.claimSend = claim;
  h.deps.forge.commit = commit;
  await h.service.tick();
  assert.deepEqual(h.queue.jobs.get(key).data.request, { base: sha("0"), head: sha("a"), contract: "docs/modules/M1.md", kind: "review" });
  assert.equal((await h.queue.deliver(key)).state, "done");
  assert.deepEqual([h.calls.length, h.runs.runs.get(runId).status], [1, "succeeded"]);
});

test("a lost job whose run may no longer call is added whatever the forge names, so the open row ends uncharged", async () => {
  const h = harness();
  h.service.start();
  await h.service.tick();
  const key = h.reviewKey();
  const runId = h.queue.jobs.get(key).data.runId;
  // What a run leaves whose one call was refused before it was sent, for a reason other than a pause.
  await h.runs.appendEvent({ runId, seq: 1, ts: Date.now(), type: "status", payload: { status: "review-not-called" } });
  h.queue.jobs.clear();
  h.deps.forge.commit = async () => ({ base: sha("a"), contract: "" });
  assert.deepEqual([(await h.service.tick()).failed, h.queue.jobs.size], [[], 1]);
  await h.queue.deliver(key);
  assert.deepEqual([h.runs.runs.get(runId).status, h.calls.length], ["failed", 0]);
});

test("one PR at a time: answers, events and the tick wait for or skip a PR whose job has the turn; another PR is not held up", async () => {
  let release;
  const h = await started({});
  h.answer = (r) => new Promise((res) => { release = () => res(pass(r.head)); });
  const running = h.queue.deliver(h.reviewKey());
  await until(() => h.calls.length === 1);
  const before = h.order.length;
  assert.deepEqual(await h.service.answers(PR, [{ kind: "response", round: 0, finding: "F1", response: "disputed" }]), { refused: "review-service-busy" });
  assert.deepEqual(await h.service.prChanged(PR), { busy: true });
  const t = await h.service.tick();
  assert.equal(t.advanced, 0);
  assert.equal(h.order.length, before, "nobody read the PR's history meanwhile");
  const other = { projectId: P, prNumber: 8 };
  assert.equal((await h.service.prChanged(other)).next.enqueued, true);
  // A second job of the same PR comes back later, at no cost.
  h.queue.jobs.set("twin", { data: h.queue.jobs.get(h.reviewKey()).data, state: "waiting", delivery: 0 });
  const twin = await h.queue.deliver("twin");
  assert.deepEqual([twin.state, twin.deferMs], ["delayed", TURN_DEFER_MS]);
  assert.equal(h.queue.jobs.get("twin").data.waited, 1, "a turn deferral counts as waited, so the handler's thresholds do not run early");
  // A caller that still waits when the turn ends gets it.
  const waiting = h.service.prChanged(PR);
  release();
  assert.equal((await running).state, "done");
  assert.equal((await waiting).next.step, "wait-ci");
  assert.equal(h.calls.length, 1);
});

test("three deliveries deferred for the PR's turn say the delay notice once, even when the next delivery succeeds", async () => {
  let release;
  const h = await started({});
  h.answer = (r) => new Promise((res) => { release = () => res(pass(r.head)); });
  const running = h.queue.deliver(h.reviewKey());
  await until(() => h.calls.length === 1);
  h.queue.jobs.set("twin", { data: h.queue.jobs.get(h.reviewKey()).data, state: "waiting", delivery: 0 });
  const delayed = () => h.feed.filter((n) => /^Review delayed/.test(n.title));
  for (const n of [1, 2]) {
    assert.equal((await h.queue.deliver("twin")).state, "delayed");
    assert.equal(delayed().length, 0, `no notice after ${n} turn waits`);
  }
  await h.queue.deliver("twin");
  assert.equal(delayed().length, 1, "worker rule 5: the third non-pause deferral is said (Codex PR553-r1)");
  assert.deepEqual([h.queue.jobs.get("twin").data.waited, h.queue.jobs.get("twin").data.delaySaid], [3, true]);
  await h.queue.deliver("twin");
  assert.equal(delayed().length, 1, "said once");
  release();
  assert.equal((await running).state, "done");
});

test("cards the sweep could not handle, and a sweep cut short, are named in the tick's result and its feed", async () => {
  const h = await started({});
  h.cardStore.list = async () => { throw Object.assign(new Error("secret text"), { code: "P1001" }); };
  const out = await h.service.tick();
  const failed = out.failed.filter((f) => f.startsWith("cards "));
  assert.ok(failed.some((f) => f.startsWith(`cards ${DISPUTE_CARD_ACTION}:approved:`)), JSON.stringify(out.failed));
  assert.ok(failed.some((f) => f.startsWith(`cards ${TIEBREAK_FAILED_ACTION}:rejected:`)));
  assert.ok(h.feed.some((n) => n.title === "Review cards not all handled" && n.body.includes(`${DISPUTE_CARD_ACTION}:approved`)));
  assert.ok(!JSON.stringify(h.feed).includes("secret text"));
});

test("a port that hangs ends at its deadline: the feed says which, the tick goes on, and the PR is asked again later", async () => {
  let hang = true;
  const h = await started({ forge: { current: () => (hang ? new Promise(() => {}) : Promise.resolve({ head: sha("a"), ci: null })) } });
  assert.equal(h.queue.jobs.size, 0);
  assert.match(h.feed[0].body, /review-forge_timeout/);
  hang = false;
  await h.service.tick();
  assert.equal(h.queue.jobs.size, 1);
  // A forge error's own text never reaches the feed.
  const bad = await started({ forge: { current: async () => { throw new Error("token ghp_secret"); }, openPrs: async () => [PR] } });
  assert.match(bad.feed[0].body, /review-forge_failed/);
  assert.ok(!JSON.stringify(bad.feed).includes("ghp_"));
});

test("a verdict store that hangs past its deadline never buys a second review: the verdict is stored once the store is back", async () => {
  let down = true;
  let clock = 0;
  const h = harness();
  const { record, verdictAt } = h.deps.run;
  h.deps.run.now = () => Date.now() + clock;
  h.deps.run.record = (r) => (down ? Promise.reject(new Error("down")) : record(r));
  h.deps.run.verdictAt = (...a) => (down ? new Promise(() => {}) : verdictAt(...a));
  const s = new ReviewService(h.deps);
  s.start();
  await s.tick();
  const key = h.reviewKey();
  assert.equal((await h.queue.deliver(key)).state, "delayed");
  assert.equal(h.verdicts.size, 0);
  down = false;
  clock = MARKER_LEASE_MS + 1;
  assert.equal((await h.queue.deliver(key)).state, "done");
  assert.equal(h.verdicts.size, 1);
  assert.equal(h.calls.length, 1);
});

test("the tick says a lasting state once, says it again only after it had gone away, and repeats what could not be written", async () => {
  const h = await started({ log: { prBusy: async () => true } });
  const said = () => h.feed.length;
  assert.equal(said(), 1);
  assert.match(h.feed[0].body, /another review of it is still running/);
  await h.service.tick();
  assert.equal(said(), 1);
  h.log.prBusy = async () => false;
  h.open = [PR, { projectId: P, prNumber: 9 }];
  h.log.runState = async () => "active";
  await h.service.tick();
  h.log.prBusy = async () => true;
  h.log.runState = async () => null;
  h.deps.feed = async () => { throw new Error("feed down"); };
  await h.service.tick();
  assert.equal(said(), 1);
  h.deps.feed = async (n) => { h.feed.push(n); };
  await h.service.tick();
  assert.equal(said(), 3);
});

test("the tick goes on past a step that fails, says which one, and runs one at a time", async () => {
  const h = await started({});
  h.log.openRuns = async () => { throw Object.assign(new Error("secret text"), { code: "P1001" }); };
  h.open = [{ projectId: P, prNumber: 9 }];
  const [a, b] = [h.service.tick(), h.service.tick()];
  assert.equal(a, b);
  const out = await a;
  assert.deepEqual(out.failed, ["open runs:failed"]);
  assert.equal(out.advanced, 1);
  assert.match(h.feed.at(-1).body, /"open runs".*failed/);
  assert.ok(!JSON.stringify(h.feed).includes("secret text"));
  // A log that cannot be read back is reported for its own PR.
  h.log.openRuns = async () => ({ runs: [], failed: [PR], truncated: true });
  const next = await h.service.tick();
  assert.deepEqual(next.failed, [`log ${keyOf(PR)}`]);
  assert.ok(h.feed.some((n) => n.projectId === P && /could not be read back/.test(n.body)));
  assert.ok(h.feed.some((n) => /oldest 1 open review runs/.test(n.body)));
});

test("a run start that the log refuses is asked once more, and nothing is added for the refused one", async () => {
  const h = harness();
  const real = h.log.startRun;
  let refuse = 1;
  h.log.startRun = async (...a) => { if (refuse-- > 0) throw Object.assign(new Error("x"), { code: "review-log-conflict" }); return real(...a); };
  assert.equal((await h.service.prChanged(PR)).next.enqueued, true);
  assert.equal(h.feed.length, 0);
  assert.equal(h.queue.jobs.size, 1);
});

test("a forge that cannot name the commit starts nothing: no run, no log entry, no job", async () => {
  const h = harness({ forge: { commit: async () => { throw new Error("gone"); } } });
  assert.deepEqual((await h.service.prChanged(PR)).next, { error: "review-forge_failed" });
  assert.deepEqual([h.runs.runs.size, h.entries.size, h.queue.jobs.size], [0, 0, 0]);
  // So does one that names a commit or contract the review would refuse: the head keeps its one review.
  for (const commit of [{ base: sha("0"), contract: "" }, { base: "main", contract: "docs/modules/M1.md" }, { base: sha("a"), contract: "docs/modules/M1.md" }]) {
    const b = harness({ forge: { commit: async () => commit } });
    assert.deepEqual((await b.service.prChanged(PR)).next, { error: "review-forge_bad_commit" });
    assert.equal(b.runs.runs.size, 0);
  }
});

test("answers that were written but could not move the PR on say so", async () => {
  const h = await started({});
  h.answer = (r) => changes(r.head);
  await h.queue.deliver(h.reviewKey());
  h.deps.forge.current = async () => { throw new Error("x"); };
  assert.deepEqual(await h.service.answers(PR, [{ kind: "response", round: 0, finding: "F1", response: "accepted" }]), { recorded: ["inserted"], advanceFailed: "review-forge_failed" });
});

test("KK's retry runs a failed job with a store retry and fresh counts; it never buys a second review", async () => {
  const h = await started({});
  h.answer = () => ({ status: "error", reason: "timeout" });
  const key = h.reviewKey();
  assert.equal(await h.service.retry(key), false, "only a failed job");
  assert.equal((await h.queue.deliver(key)).state, "failed");
  assert.deepEqual((await h.service.deadLetters()).map((d) => d.jobId), [key]);
  Object.assign(h.queue.jobs.get(key).data, { paused: 2, waited: 3, pauseSaid: true, delaySaid: true });
  const { runId, jobKey, req, request } = h.queue.jobs.get(key).data;
  assert.equal(await h.service.retry(key), true);
  assert.deepEqual(h.queue.jobs.get(key).data, { runId, jobKey, req, request, storeRetry: true });
  assert.equal((await h.queue.deliver(key)).state, "failed");
  assert.equal(h.calls.length, 1);
});

test("KK's answer on a dispute card is written and acted on by the tick, once per PR and tick", async () => {
  const h = await started({}, (x) => { x.answer = (r) => changes(r.head); });
  for (const head of ["a", "b"]) {
    h.forge.head = sha(head);
    await h.service.prChanged(PR);
    await h.queue.deliver(h.keys().at(-1));
    await h.service.answers(PR, [{ kind: "response", round: h.calls.length - 1, finding: "F1", response: "disputed" }]);
  }
  const run = h.entries.get(keyOf(PR)).find((e) => e.kind === "tiebreak");
  await h.log.append(PR, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }] });
  await h.runs.finishOpenRun(run.runId, "succeeded", 1);
  await h.service.answers(PR, [{ kind: "ruling_response", round: 1, finding: "F1", builder: "disputing" }]);
  const [card] = await h.cardStore.list({ action: DISPUTE_CARD_ACTION });
  await h.cardStore.decide(card.id, { status: "rejected", by: "kk:test", at: new Date() }, { action: "approval.decided", summary: "t", details: {} });
  h.order.length = 0;
  const out = await h.service.tick();
  assert.equal(out.cards.recorded, 1);
  assert.equal(h.order.length, 1, "the sweep's advance is the tick's advance");
  // Everything disputed was dismissed: the same head is reviewed once more.
  assert.deepEqual(h.queue.jobs.get(h.keys().at(-1)).data.req.settled, ["F1"]);
});

test("stop waits for the running tick and takes no new one", async () => {
  let go;
  const h = harness({ forge: { openPrs: () => new Promise((r) => { go = () => r([]); }) } });
  h.service.start();
  h.service.start();
  await until(() => go);
  let stopped = false;
  const s = h.service.stop().then(() => { stopped = true; });
  await tick(20);
  assert.equal(stopped, false);
  go();
  await s;
  assert.equal(h.queue.closed, true);
});
