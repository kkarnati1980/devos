// M3.4-c2-b (docs/modules/M3.4.md, "The step driver"): AT10. After 2 disputed rounds the driver asks for a tie-break,
// never a 3rd review; an upheld finding the Builder still disputes raises one M2.3 decision card, and only one however
// often `advance` runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Approvals, MemoryApprovalStore } from "../dist/approvals.js";
import { advance, disputeTarget, jobKeyOf, DISPUTE_CARD_ACTION } from "../dist/review-driver.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const PR = { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7 };
const cr = (sha, ...findings) => ({ sha, verdict: "CHANGES_REQUESTED", findings });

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
    recordKkDecision: async (pr, d) => { kk.push({ pr, d }); },
  };
  const kk = [];
  deps.__kk = kk;
  deps.__keys = keys;
  return { deps, queued, store, keys };
}

test("AT10: after 2 disputed rounds the next step is one tie-break run on the disputed findings, not a 3rd review", async () => {
  const h = { head: B, ci: null, rounds: [cr(A, { id: "F1", response: "disputed" }, { id: "F2", response: "accepted" }), cr(B, { id: "F3", response: "disputed" }, { id: "F4", response: "disputed" })] };
  const { deps, queued } = harness(h);
  const out = await advance(deps, PR);
  assert.equal(out.step, "tie-break");
  assert.equal(out.enqueued, true);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].req, { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7, head: B, kind: "tie-break", round: 2, tieBreak: { round: 1, findings: ["F3", "F4"] } });
  assert.equal(queued[0].key, out.jobKey);
  assert.match(out.jobKey, /^[0-9a-f]{64}$/);
  // A second advance while that run is queued enqueues nothing: one paid call.
  const again = await advance(deps, PR);
  assert.deepEqual(again, { step: "tie-break", enqueued: false, jobKey: out.jobKey });
  assert.equal(queued.length, 1);
  assert.ok(queued.every((q) => q.req.kind !== "review"));
  // The tie-break started and failed (dead-lettered, decision 8); the history now has an error round on the head. The
  // step is still tie-break, but the decision already has a run, so nothing is enqueued and nothing is paid twice.
  // While the run is queued nothing else happens; once it ended without a ruling, KK gets one card instead of a retry.
  const failedOnce = { ...h, rounds: [...h.rounds, { sha: B, verdict: "error", findings: [] }] };
  deps.history = async () => structuredClone(failedOnce);
  const harnessKeys = deps.__keys;
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: out.jobKey });
  harnessKeys.set(out.jobKey, "ended");
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: out.jobKey, blocked: "run_ended", card: "raised" });
  assert.deepEqual(await advance(deps, PR), { step: "tie-break", enqueued: false, jobKey: out.jobKey, blocked: "run_ended", card: "existing" });
  assert.equal(queued.length, 1);
});

test("AT10: an upheld finding the Builder still disputes raises one decision card per finding, never a duplicate", async () => {
  const h = {
    head: B, ci: null,
    rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" }, { id: "F3", response: "disputed" }, { id: "F4", response: "disputed" })],
    tieBreak: { round: 1, rulings: [{ finding: "F2", outcome: "upheld", builder: "disputing" }, { finding: "F3", outcome: "upheld", builder: "fixing" }, { finding: "F4", outcome: "dismissed" }] },
  };
  const { deps, queued, store } = harness(h);
  const out = await advance(deps, PR);
  assert.deepEqual(out, { step: "kk-card", raised: ["F2"], existing: [], decided: [], failed: [] });
  const cards = [...store.cards.values()];
  assert.equal(cards.length, 1);
  assert.equal(cards[0].action, DISPUTE_CARD_ACTION);
  assert.equal(cards[0].target, disputeTarget(PR, B, 1, "F2"));
  assert.equal(cards[0].gate, "decision");
  assert.equal(cards[0].projectId, PR.projectId);
  assert.equal(cards[0].status, "pending");
  // Advancing again (a webhook twin, the next tick) finds the card and raises none, also after KK decided it.
  assert.deepEqual(await advance(deps, PR), { step: "kk-card", raised: [], existing: ["F2"], decided: [], failed: [] });
  cards[0].status = "rejected";
  // c2-b-2b-2: a decided card is written into the log by the step itself (reject = dismiss), never raised again.
  assert.deepEqual(await advance(deps, PR), { step: "kk-card", raised: [], existing: [], decided: ["F2"], failed: [] });
  assert.deepEqual(deps.__kk.at(-1), { pr: PR, d: { round: 1, finding: "F2", decision: "dismiss" } });
  assert.equal(store.cards.size, 1);
  // An expired card means KK never decided: the question is asked again, once.
  cards[0].status = "expired";
  assert.deepEqual(await advance(deps, PR), { step: "kk-card", raised: ["F2"], existing: [], decided: [], failed: [] });
  assert.deepEqual(await advance(deps, PR), { step: "kk-card", raised: [], existing: ["F2"], decided: [], failed: [] });
  assert.equal(store.cards.size, 2);
  assert.equal(queued.length, 0);
});

test("a head not yet reviewed is one review run with the 0-based round rounds.length; fix, wait-ci, merge-ready and split call nothing", async () => {
  const fresh = harness({ head: C, ci: null, rounds: [cr(A, { id: "F1", response: "accepted" })] });
  const out = await advance(fresh.deps, PR);
  assert.equal(out.step, "review");
  assert.deepEqual(fresh.queued[0].req, { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7, head: C, kind: "review", round: 1 });
  for (const [h, step] of [
    [{ head: A, ci: null, rounds: [cr(A, { id: "F1", response: "accepted" })] }, "fix"],
    [{ head: A, ci: null, rounds: [{ sha: A, verdict: "PASS", findings: [] }] }, "wait-ci"],
    [{ head: A, ci: { sha: A, green: true }, rounds: [{ sha: A, verdict: "PASS", findings: [] }] }, "merge-ready"],
    [{ head: C, ci: null, rounds: [1, 2, 3, 4, 5].map((i) => cr(`${i}`.repeat(40), { id: `F${i}`, response: "accepted" })) }, "split"],
  ]) {
    const x = harness(h);
    assert.deepEqual(await advance(x.deps, PR), { step });
    assert.equal(x.queued.length, 0);
    assert.equal(x.store.cards.size, 0);
  }
});

test("a malformed history or PR is refused before anything is enqueued or raised", async () => {
  const x = harness({ head: "nope", ci: null, rounds: [] });
  await assert.rejects(() => advance(x.deps, PR));
  for (const pr of [null, { projectId: "", prNumber: 1 }, { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 0 }, { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 1.5 }]) {
    await assert.rejects(() => advance(harness({ head: A, ci: null, rounds: [] }).deps, pr), /review-driver-bad_pr/);
  }
  assert.equal(x.queued.length, 0);
});

test("card targets are *-free, at most 200 characters, and distinct for distinct findings; job keys ignore the round count", () => {
  const long = "x".repeat(300);
  for (const f of ["F1", "a*b", "a b", long, `${long}y`]) {
    const t = disputeTarget(PR, A, 0, f);
    assert.ok(t.length <= 200 && !t.includes("*"), t);
  }
  assert.notEqual(disputeTarget(PR, A, 0, "a*b"), disputeTarget(PR, A, 0, "a_b"));
  assert.notEqual(disputeTarget(PR, A, 0, "F2"), disputeTarget(PR, B, 0, "F2"));
  assert.notEqual(disputeTarget(PR, A, 0, "F2"), disputeTarget(PR, A, 3, "F2"));
  assert.notEqual(disputeTarget(PR, A, 0, long), disputeTarget(PR, A, 0, `${long}y`));
  const r = { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7, head: A, kind: "review", round: 1 };
  assert.equal(jobKeyOf(r), jobKeyOf({ ...r, round: 2 }));
  assert.notEqual(jobKeyOf(r), jobKeyOf({ ...r, head: B }));
  assert.notEqual(jobKeyOf(r), jobKeyOf({ ...r, reReviewOf: 1 }));
  assert.notEqual(jobKeyOf(r), jobKeyOf({ ...r, kind: "tie-break", tieBreak: { round: 0, findings: ["F1"] } }));
  assert.ok(!jobKeyOf(r).includes(":"));
});

test("a later dispute on a reused finding id (a new window, another ruled round) gets its own card", async () => {
  const D = "d".repeat(40);
  const first = {
    head: B, ci: null,
    rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" })],
    tieBreak: { round: 1, rulings: [{ finding: "F2", outcome: "upheld", builder: "disputing" }] },
  };
  const x = harness(first);
  assert.deepEqual(await advance(x.deps, PR), { step: "kk-card", raised: ["F2"], existing: [], decided: [], failed: [] });
  // KK decided, the fix passed, then two more disputed rounds and a new tie-break upholding another "F2".
  const later = {
    head: D, ci: null,
    rounds: [...first.rounds, { sha: C, verdict: "PASS", findings: [] }, cr("e".repeat(40), { id: "F1", response: "disputed" }), cr(D, { id: "F2", response: "disputed" })],
    tieBreak: { round: 4, rulings: [{ finding: "F2", outcome: "upheld", builder: "disputing" }] },
  };
  x.deps.history = async () => structuredClone(later);
  assert.deepEqual(await advance(x.deps, PR), { step: "kk-card", raised: ["F2"], existing: [], decided: [], failed: [] });
  assert.equal(x.store.cards.size, 2);
  assert.deepEqual(await advance(x.deps, PR), { step: "kk-card", raised: [], existing: ["F2"], decided: [], failed: [] });
});

test("a re-review after an all-dismissed tie-break carries the settled findings", async () => {
  const h = {
    head: B, ci: null,
    rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" }, { id: "F3", response: "disputed" })],
    tieBreak: { round: 1, rulings: [{ finding: "F2", outcome: "dismissed" }, { finding: "F3", outcome: "dismissed" }] },
  };
  const x = harness(h);
  const out = await advance(x.deps, PR);
  assert.equal(out.step, "review");
  assert.deepEqual(x.queued[0].req.settled, ["F2", "F3"]);
  assert.equal(x.queued[0].req.reReviewOf, 1);
  // The re-review is its own decision: the first review of B has a run already, the re-review still gets one.
  assert.notEqual(x.queued[0].key, jobKeyOf({ projectId: PR.projectId, prNumber: 7, head: B, kind: "review", round: 2 }));
  assert.equal(x.queued[0].req.round, 2);
});

test("a refused card never stops the cards after it, and is reported", async () => {
  const h = {
    head: B, ci: null,
    rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" }, { id: "F3", response: "disputed" })],
    tieBreak: { round: 1, rulings: [{ finding: "F2", outcome: "upheld", builder: "disputing" }, { finding: "F3", outcome: "upheld", builder: "disputing" }] },
  };
  const x = harness(h);
  const raise = x.deps.cards.raiseCard;
  x.deps.cards.raiseCard = async (c) => { if (c.target.endsWith("F2")) throw Object.assign(new Error("no"), { code: "card-contains-secret" }); return raise(c); };
  assert.deepEqual(await advance(x.deps, PR), { step: "kk-card", raised: ["F3"], existing: [], decided: [], failed: [{ finding: "F2", code: "card-contains-secret" }] });
  assert.equal(x.store.cards.size, 1);
});

test("keys never move with other rounds: a push during a queued review or a failed tie-break pays for nothing twice", async () => {
  // Head B's review is queued; the Builder pushes C, whose review is enqueued; B's run then ends (an error round on B).
  const before = { head: C, ci: null, rounds: [cr(A, { id: "F1", response: "accepted" })] };
  const x = harness(before);
  const first = await advance(x.deps, PR);
  assert.equal(first.enqueued, true);
  x.deps.history = async () => structuredClone({ ...before, rounds: [...before.rounds, { sha: B, verdict: "error", findings: [] }] });
  assert.deepEqual(await advance(x.deps, PR), { step: "review", enqueued: false, jobKey: first.jobKey });
  assert.equal(x.queued.length, 1);
  // A tie-break on B's round, queued or failed; the Builder pushes C: the same decision, the same key, no second Opus call.
  const tb = { head: B, ci: null, rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" })] };
  const y = harness(tb);
  const t1 = await advance(y.deps, PR);
  assert.equal(t1.step, "tie-break");
  assert.equal(y.queued[0].req.head, B);
  y.deps.history = async () => structuredClone({ ...tb, head: C });
  assert.deepEqual(await advance(y.deps, PR), { step: "tie-break", enqueued: false, jobKey: t1.jobKey });
  assert.equal(y.queued.length, 1);
});

test("an upper-case project id is refused like M2.3 refuses it, before anything is enqueued", async () => {
  const x = harness({ head: A, ci: null, rounds: [] });
  await assert.rejects(() => advance(x.deps, { projectId: PR.projectId.toUpperCase().replace(/1/g, "A"), prNumber: 7 }), /review-driver-bad_pr/);
  assert.equal(x.queued.length, 0);
});

test("one call per PR at a time: a new head's review waits while another run of the PR is queued or running", async () => {
  const x = harness({ head: C, ci: null, rounds: [cr(A, { id: "F1", response: "accepted" })] });
  x.keys.set("someone-else", "active");
  const out = await advance(x.deps, PR);
  assert.equal(out.step, "review");
  assert.equal(out.enqueued, false);
  assert.equal(out.blocked, "pr_busy");
  assert.equal(x.queued.length, 0);
  x.keys.set("someone-else", "stored");
  assert.equal((await advance(x.deps, PR)).enqueued, true);
});

test("a tie-break whose ruling could not decide (its round is not the newest that ran) is never paid for", async () => {
  // Two heads' rounds landed out of order: [A disputed, B disputed, C accepted] on head C.
  const h = { head: C, ci: null, rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" }), cr(C, { id: "F3", response: "accepted" })] };
  const x = harness(h);
  const out = await advance(x.deps, PR);
  assert.equal(out.step, "tie-break");
  assert.equal(out.blocked, "ruling_cannot_decide");
  assert.equal(x.queued.length, 0);
});

test("a run that ends while the driver is reading never lets a wrong review start (pre-review 15 Dec 2026)", async () => {
  // Round 0 is disputed, B's review is running and the Builder has pushed C. B's run stores a disputed round and ends
  // right after the driver's nth port call.
  const before = { head: C, ci: null, rounds: [cr(A, { id: "F1", response: "disputed" })] };
  const after = { ...before, rounds: [...before.rounds, cr(B, { id: "F2", response: "disputed" })] };
  for (let n = 0; n <= 4; n++) {
    const { deps, queued, keys } = harness(before);
    let current = before;
    let calls = 0;
    keys.set("b-review", "active");
    const end = () => { if (calls === n) { current = after; keys.set("b-review", "stored"); } };
    const count = (f) => async (...a) => { const r = await f(...a); calls++; end(); return r; };
    deps.history = count(async () => structuredClone(current));
    deps.runState = count(deps.runState);
    deps.prBusy = count(deps.prBusy);
    end();
    await advance(deps, PR);
    assert.ok(queued.every((q) => q.req.kind === "tie-break"), `ended after ${n} calls`);
    // Whatever the first call saw, the next one asks for the tie-break on B's round.
    keys.set("b-review", "stored");
    current = after;
    await advance(deps, PR);
    assert.deepEqual(queued.map((q) => [q.req.kind, q.req.head, q.req.tieBreak]), [["tie-break", B, { round: 1, findings: ["F2"] }]], `ended after ${n} calls`);
  }
});

test("a decision whose run has ended or stored its verdict is never enqueued again", async () => {
  for (const state of ["active", "stored", "ended"]) {
    const { deps, queued, keys } = harness({ head: A, ci: null, rounds: [] });
    const first = await advance(deps, PR);
    assert.equal(queued.length, 1);
    keys.set(first.jobKey, state);
    assert.deepEqual(await advance(deps, PR), { step: "review", enqueued: false, jobKey: first.jobKey }, state);
    assert.equal(queued.length, 1, state);
  }
});

test("an error round after the disputed one does not stop the tie-break; the ruled round's index is part of its key", async () => {
  const rounds = [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" }), { sha: B, verdict: "error", findings: [] }];
  const { deps, queued } = harness({ head: B, ci: null, rounds });
  assert.equal((await advance(deps, PR)).enqueued, true);
  assert.deepEqual(queued[0].req.tieBreak, { round: 1, findings: ["F2"] });
  const req = queued[0].req;
  assert.notEqual(jobKeyOf(req), jobKeyOf({ ...req, tieBreak: { ...req.tieBreak, round: 3 } }));
});
