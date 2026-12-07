// M3.4-c2-b-2b-2 (docs/modules/M3.4.md, "Decisions made while building c2-b-2b-2"): AT10's KK step. A tie-break that
// ended without a ruling gets one more paid attempt only after KK approves its card, never by itself; KK's answer on a
// dispute card is written into the PR's log once; the Builder's answers go through the same log. No database here: the
// log's Postgres rules are in test-db/review-log.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Approvals, MemoryApprovalStore } from "../dist/approvals.js";
import { advance, jobKeyOf, tieBreakFailedTarget, disputeTarget, MAX_TIEBREAK_ATTEMPTS, TIEBREAK_FAILED_ACTION, DISPUTE_CARD_ACTION } from "../dist/review-driver.js";
import { recordBuilderResponses, syncReviewCards, parseReviewTarget, SYNC_WINDOW_MS } from "../dist/review-feedback.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const PR = { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7 };
const cr = (sha, ...findings) => ({ sha, verdict: "CHANGES_REQUESTED", findings });
const AUDIT = { action: "approval.decided", summary: "test", details: {} };

function harness(history) {
  const store = new MemoryApprovalStore();
  const approvals = new Approvals({ store, grants: { issueGrant: async () => "g", revokeGrant: async () => {} }, notifier: null, verifyKkSession: () => true });
  const queued = [];
  const keys = new Map();
  const deps = {
    history: async () => structuredClone(history),
    runState: async (key) => keys.get(key) ?? null,
    prBusy: async () => [...keys.values()].includes("active"),
    enqueue: async (req, key) => { queued.push({ req, key }); keys.set(key, "active"); },
    cards: { list: (f) => store.list(f), raiseCard: (c) => approvals.raiseCard(c) },
  };
  return { deps, queued, store, keys };
}

async function decide(store, action, target, status) {
  const [card] = await store.list({ action, target, limit: 1 });
  assert.ok(card, `card ${target}`);
  assert.ok(await store.decide(card.id, { status, by: "kk:test", at: new Date() }, AUDIT));
  return card;
}

const disputed = { head: B, ci: null, rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F1", response: "disputed" })] };

test("AT10 KK step: an ended tie-break is tried again only after KK approves its card, with its own job key", async () => {
  const { deps, queued, store, keys } = harness(disputed);
  const first = await advance(deps, PR);
  assert.equal(first.enqueued, true);
  // Attempt 1 keeps c2-b-1's key: the request carries no attempt, and naming attempt 1 gives the same key.
  assert.equal(queued[0].req.tieBreak.attempt, undefined);
  assert.equal(jobKeyOf({ ...queued[0].req, tieBreak: { ...queued[0].req.tieBreak, attempt: 1 } }), first.jobKey);
  keys.set(first.jobKey, "ended");
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: first.jobKey, blocked: "run_ended", card: "raised" });
  // Pending: asking again raises nothing and enqueues nothing.
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: first.jobKey, blocked: "run_ended", card: "existing" });
  assert.equal(queued.length, 1);

  await decide(store, TIEBREAK_FAILED_ACTION, tieBreakFailedTarget(PR, B, 1, 1), "approved");
  const second = await advance(deps, PR);
  assert.equal(second.enqueued, true);
  assert.notEqual(second.jobKey, first.jobKey);
  assert.deepEqual(queued[1].req.tieBreak, { round: 1, findings: ["F1"], attempt: 2 });
  assert.equal(queued[1].key, second.jobKey);
  // The approval is spent once: further ticks see attempt 2's run and enqueue nothing.
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: second.jobKey });
  assert.equal(queued.length, 2);

  // Attempt 2 ends too: a new card for attempt 2 (attempt 1's approved card is never reused).
  keys.set(second.jobKey, "ended");
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: second.jobKey, blocked: "run_ended", card: "raised" });
  const [card2] = await store.list({ action: TIEBREAK_FAILED_ACTION, target: tieBreakFailedTarget(PR, B, 1, 2), limit: 1 });
  assert.match(card2.reason, /attempt 2 of at most 3/);
  await decide(store, TIEBREAK_FAILED_ACTION, tieBreakFailedTarget(PR, B, 1, 2), "approved");
  const third = await advance(deps, PR);
  assert.equal(third.enqueued, true);
  assert.equal(queued[2].req.tieBreak.attempt, MAX_TIEBREAK_ATTEMPTS);

  // The last allowed attempt ends: nothing more is paid for, and no card offers another attempt.
  keys.set(third.jobKey, "ended");
  const cardsBefore = (await store.list({ action: TIEBREAK_FAILED_ACTION, limit: 50 })).length;
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: third.jobKey, blocked: "attempts_exhausted" });
  assert.equal((await store.list({ action: TIEBREAK_FAILED_ACTION, limit: 50 })).length, cardsBefore);
  assert.equal(queued.length, 3);
});

test("AT10 KK step: a rejected retry card keeps the PR blocked and enqueues nothing", async () => {
  const { deps, queued, store, keys } = harness(disputed);
  const first = await advance(deps, PR);
  keys.set(first.jobKey, "ended");
  await advance(deps, PR);
  await decide(store, TIEBREAK_FAILED_ACTION, tieBreakFailedTarget(PR, B, 1, 1), "rejected");
  for (let i = 0; i < 2; i++) assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: first.jobKey, blocked: "kk_rejected" });
  assert.equal(queued.length, 1);
});

test("AT10 KK step: an expired retry card is asked again, never read as an approval", async () => {
  const { deps, queued, store, keys } = harness(disputed);
  const first = await advance(deps, PR);
  keys.set(first.jobKey, "ended");
  await advance(deps, PR);
  const expired = await store.expire(new Date(Date.now() + 1000), new Date());
  assert.equal(expired.length, 1);
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: first.jobKey, blocked: "run_ended", card: "raised" });
  assert.equal(queued.length, 1);
});

test("the dispute card says which answer does what", async () => {
  const h = { head: B, ci: null, rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" })], tieBreak: { round: 1, rulings: [{ finding: "F2", outcome: "upheld", builder: "disputing" }] } };
  const { deps, store } = harness(h);
  const out = await advance(deps, PR);
  assert.deepEqual(out.raised, ["F2"]);
  const [card] = await store.list({ action: DISPUTE_CARD_ACTION, limit: 1 });
  assert.match(card.reason, /Approve to have the builder fix it; reject to accept the change as it is\./);
});

test("parseReviewTarget reads back exactly the targets the driver writes", () => {
  assert.deepEqual(parseReviewTarget(disputeTarget(PR, B, 3, "F12")), { pr: PR, round: 3, finding: "F12" });
  assert.deepEqual(parseReviewTarget(tieBreakFailedTarget(PR, B, 1, 2)), { pr: PR, round: 1, finding: "tie-break-2" });
  for (const bad of ["", "project x PR 7 round 1@bbbbbbbbbbbb finding F1", disputeTarget(PR, B, 1, "F1") + " ", disputeTarget({ ...PR, prNumber: 7 }, B, 1, "F 1")]) {
    assert.equal(parseReviewTarget(bad), null, bad);
  }
});

function feedback(cardsList, overrides = {}) {
  const appended = [];
  const advanced = [];
  const deps = {
    cards: { list: cardsList },
    log: { append: async (pr, e) => { const k = JSON.stringify([pr, e]); const seen = appended.includes(k); appended.push(k); return seen ? "existing" : "inserted"; } },
    advance: async (pr) => { advanced.push(pr); },
    ...overrides,
  };
  return { deps, appended, advanced };
}

test("syncReviewCards writes KK's dispute decisions once (approve = fix, reject = dismiss) and advances each PR once", async () => {
  const store = new MemoryApprovalStore();
  const approvals = new Approvals({ store, grants: { issueGrant: async () => "g", revokeGrant: async () => {} }, notifier: null, verifyKkSession: () => true });
  const raise = (action, target, projectId = PR.projectId) => approvals.raiseCard({ gate: "decision", action, target, projectId, reason: "r" });
  const t1 = disputeTarget(PR, B, 1, "F1");
  const t2 = disputeTarget(PR, B, 1, "F2");
  const t3 = tieBreakFailedTarget({ ...PR, prNumber: 8 }, A, 0, 1);
  const tPending = disputeTarget(PR, B, 1, "F3");
  await raise(DISPUTE_CARD_ACTION, t1);
  await raise(DISPUTE_CARD_ACTION, t2);
  await raise(TIEBREAK_FAILED_ACTION, t3);
  await raise(DISPUTE_CARD_ACTION, tPending);
  // A target naming another project than its card is never acted on.
  const other = await raise(DISPUTE_CARD_ACTION, disputeTarget(PR, B, 1, "F4"), "22222222-2222-4222-8222-222222222222");
  await decide(store, DISPUTE_CARD_ACTION, t1, "approved");
  await decide(store, DISPUTE_CARD_ACTION, t2, "rejected");
  await decide(store, TIEBREAK_FAILED_ACTION, t3, "approved");
  assert.ok(await store.decide(other.id, { status: "approved", by: "kk:test", at: new Date() }, AUDIT));

  const { deps, appended, advanced } = feedback((f) => store.list(f));
  const r = await syncReviewCards(deps);
  assert.equal(r.recorded, 2);
  assert.equal(r.existing, 0);
  assert.deepEqual(r.failed, [{ id: other.id, code: "review-feedback-bad_target" }]);
  assert.equal(r.truncated, false);
  assert.deepEqual(appended.map((k) => JSON.parse(k)[1]).sort((a, b) => a.finding.localeCompare(b.finding)), [
    { kind: "kk_decision", round: 1, finding: "F1", decision: "fix" },
    { kind: "kk_decision", round: 1, finding: "F2", decision: "dismiss" },
  ]);
  // PR 7 (two dispute cards) and PR 8 (an approved retry card) are each advanced once.
  assert.equal(r.advanced, 2);
  assert.deepEqual(advanced.map((p) => p.prNumber).sort(), [7, 8]);

  // A second tick records nothing new.
  const r2 = await syncReviewCards(deps);
  assert.equal(r2.recorded, 0);
  assert.equal(r2.existing, 2);
});

test("syncReviewCards writes a dispute decision whatever its age, advances only for recent or new ones, and reports failures without stopping", async () => {
  const now = Date.now();
  const card = (id, target, decidedAt, status = "approved") => ({ id, gate: "decision", action: DISPUTE_CARD_ACTION, target, reason: "r", costUsd: null, consequence: null, projectId: PR.projectId, status, decidedAt: new Date(decidedAt), decidedBy: "kk:test", confirmationHash: null, createdAt: new Date(decidedAt - 1000) });
  const old = now - SYNC_WINDOW_MS - 1;
  const cards = [
    card("c-old", disputeTarget(PR, B, 1, "F1"), old), // the sweep was down: still written, and its PR advanced
    card("c-old-seen", disputeTarget({ ...PR, prNumber: 5 }, B, 1, "F1"), old), // already written long ago: no advance
    card("c-old-refused", disputeTarget(PR, B, 1, "F5"), old), // refused long ago: counted as stale, not reported again
    card("c-new", disputeTarget(PR, B, 1, "F2"), now - 1000),
    card("c-ok", disputeTarget({ ...PR, prNumber: 9 }, B, 1, "F1"), now - 1000),
  ];
  const list = async (f) => {
    if (f.action === TIEBREAK_FAILED_ACTION && f.status === "rejected") throw Object.assign(new Error("x"), { code: "db_down" });
    return f.action === DISPUTE_CARD_ACTION && f.status === "approved" ? cards : [];
  };
  const advanced = [];
  const { deps } = feedback(list, {
    now: () => now,
    log: { append: async (pr, e) => {
      if (e.finding === "F2" || e.finding === "F5") throw Object.assign(new Error("x"), { code: "review-log-conflict" });
      return pr.prNumber === 5 ? "existing" : "inserted";
    } },
    advance: async (pr) => { advanced.push(pr.prNumber); if (pr.prNumber === 9) throw new Error("boom"); },
  });
  const r = await syncReviewCards(deps);
  assert.equal(r.recorded, 2);
  assert.equal(r.existing, 1);
  assert.equal(r.stale, 1);
  assert.deepEqual(r.failed, [
    { id: "c-new", code: "review-log-conflict" },
    { id: `${TIEBREAK_FAILED_ACTION}:rejected`, code: "db_down" },
    { id: `${PR.projectId}#9`, code: "failed" },
  ]);
  assert.deepEqual(advanced.sort(), [7, 9]);
  assert.equal(r.advanced, 1);
});

test("syncReviewCards pages by cursor and stops at its scan bound, saying so", async () => {
  const now = Date.now();
  const mk = (i) => ({ id: `c${i}`, gate: "decision", action: DISPUTE_CARD_ACTION, target: "not a review target", reason: "r", costUsd: null, consequence: null, projectId: PR.projectId, status: "approved", decidedAt: new Date(now - SYNC_WINDOW_MS - 1), decidedBy: "kk:test", confirmationHash: null, createdAt: new Date(now - i) });
  const all = Array.from({ length: 1000 }, (_, i) => mk(i));
  const cursors = [];
  const list = async (f) => {
    if (f.action !== DISPUTE_CARD_ACTION || f.status !== "approved") return [];
    cursors.push(f.cursor ?? null);
    const start = f.cursor ? all.findIndex((c) => c.id === f.cursor) + 1 : 0;
    return all.slice(start, start + f.limit);
  };
  const { deps } = feedback(list, { now: () => now });
  const r = await syncReviewCards(deps);
  assert.equal(r.truncated, true);
  assert.deepEqual(cursors, [null, "c99", "c199", "c299", "c399"]);
  assert.deepEqual(r.failed, []);
});

test("recordBuilderResponses writes only the Builder's two kinds, all of one call before one advance; a refused answer changes nothing", async () => {
  const { deps, appended, advanced } = feedback(async () => []);
  const both = [{ kind: "response", round: 0, finding: "F1", response: "disputed" }, { kind: "response", round: 0, finding: "F2", response: "disputed" }];
  assert.deepEqual(await recordBuilderResponses(deps, PR, both), { results: ["inserted", "inserted"], advanced: true });
  // Both answers were written before the one advance, so a tie-break is never asked for on half of them.
  assert.equal(appended.length, 2);
  assert.equal(advanced.length, 1);
  assert.deepEqual(await recordBuilderResponses(deps, PR, [{ kind: "ruling_response", round: 0, finding: "F1", builder: "disputing" }]), { results: ["inserted"], advanced: true });
  for (const kind of ["kk_decision", "round", "tiebreak", "ruling", undefined]) {
    // One entry of a kind the Builder may not write refuses the whole call before anything is written.
    assert.deepEqual(await recordBuilderResponses(deps, PR, [both[0], { kind, round: 0, finding: "F1", decision: "dismiss" }]), { refused: "review-feedback-bad_kind" });
  }
  for (const bad of [null, [], "x", Array.from({ length: 201 }, () => both[0])]) {
    assert.deepEqual(await recordBuilderResponses(deps, PR, bad), { refused: "review-feedback-bad_input" });
  }
  assert.equal(appended.length, 3);
  assert.equal(advanced.length, 2);

  const refusing = feedback(async () => [], { log: { append: async () => { throw Object.assign(new Error("x"), { code: "review-log-conflict" }); } } });
  assert.deepEqual(await recordBuilderResponses(refusing.deps, PR, [both[0]]), { results: [{ refused: "review-log-conflict" }], advanced: false });
  assert.equal(refusing.advanced.length, 0);

  const failing = feedback(async () => [], { advance: async () => { throw Object.assign(new Error("x"), { code: "review-log-inconsistent" }); } });
  assert.deepEqual(await recordBuilderResponses(failing.deps, PR, [both[0]]), { results: ["inserted"], advanced: false, advanceFailed: "review-log-inconsistent" });
});
