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
  const active = new Set();
  const deps = {
    history: async () => structuredClone(history),
    activeRun: async ({ projectId, head, kind }) => active.has(`${projectId}/${head}/${kind}`),
    enqueue: async (req, key) => { queued.push({ req, key }); active.add(`${req.projectId}/${req.head}/${req.kind}`); },
    cards: { list: (f) => store.list(f), raiseCard: (c) => approvals.raiseCard(c) },
  };
  return { deps, queued, store };
}

test("AT10: after 2 disputed rounds the next step is one tie-break run on the disputed findings, not a 3rd review", async () => {
  const h = { head: B, ci: null, rounds: [cr(A, { id: "F1", response: "disputed" }, { id: "F2", response: "accepted" }), cr(B, { id: "F3", response: "disputed" }, { id: "F4", response: "disputed" })] };
  const { deps, queued } = harness(h);
  const out = await advance(deps, PR);
  assert.equal(out.step, "tie-break");
  assert.equal(out.enqueued, true);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0].req, { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7, head: B, kind: "tie-break", round: 3, tieBreak: { round: 1, findings: ["F3", "F4"] } });
  assert.equal(queued[0].key, out.jobKey);
  assert.match(out.jobKey, /^[0-9a-f]{64}$/);
  // A second advance while that run is queued enqueues nothing: one paid call.
  const again = await advance(deps, PR);
  assert.deepEqual(again, { step: "tie-break", enqueued: false, jobKey: out.jobKey });
  assert.equal(queued.length, 1);
  assert.ok(queued.every((q) => q.req.kind !== "review"));
});

test("AT10: an upheld finding the Builder still disputes raises one decision card per finding, never a duplicate", async () => {
  const h = {
    head: B, ci: null,
    rounds: [cr(A, { id: "F1", response: "disputed" }), cr(B, { id: "F2", response: "disputed" }, { id: "F3", response: "disputed" }, { id: "F4", response: "disputed" })],
    tieBreak: { round: 1, rulings: [{ finding: "F2", outcome: "upheld", builder: "disputing" }, { finding: "F3", outcome: "upheld", builder: "fixing" }, { finding: "F4", outcome: "dismissed" }] },
  };
  const { deps, queued, store } = harness(h);
  const out = await advance(deps, PR);
  assert.deepEqual(out, { step: "kk-card", raised: ["F2"], existing: [] });
  const cards = [...store.cards.values()];
  assert.equal(cards.length, 1);
  assert.equal(cards[0].action, DISPUTE_CARD_ACTION);
  assert.equal(cards[0].target, disputeTarget(PR, "F2"));
  assert.equal(cards[0].gate, "decision");
  assert.equal(cards[0].projectId, PR.projectId);
  assert.equal(cards[0].status, "pending");
  // Advancing again (a webhook twin, the next tick) finds the card and raises none, also after KK decided it.
  assert.deepEqual(await advance(deps, PR), { step: "kk-card", raised: [], existing: ["F2"] });
  cards[0].status = "rejected";
  assert.deepEqual(await advance(deps, PR), { step: "kk-card", raised: [], existing: ["F2"] });
  assert.equal(store.cards.size, 1);
  assert.equal(queued.length, 0);
});

test("a head not yet reviewed is one review run with the next 1-based round; fix, wait-ci, merge-ready and split call nothing", async () => {
  const fresh = harness({ head: C, ci: null, rounds: [cr(A, { id: "F1", response: "accepted" })] });
  const out = await advance(fresh.deps, PR);
  assert.equal(out.step, "review");
  assert.deepEqual(fresh.queued[0].req, { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7, head: C, kind: "review", round: 2 });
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

test("card targets are *-free, at most 200 characters, and distinct for distinct findings; job keys differ by round", () => {
  const long = "x".repeat(300);
  for (const f of ["F1", "a*b", "a b", long, `${long}y`]) {
    const t = disputeTarget(PR, f);
    assert.ok(t.length <= 200 && !t.includes("*"), t);
  }
  assert.notEqual(disputeTarget(PR, "a*b"), disputeTarget(PR, "a_b"));
  assert.notEqual(disputeTarget(PR, long), disputeTarget(PR, `${long}y`));
  const r = { projectId: "11111111-1111-4111-8111-111111111111", prNumber: 7, head: A, kind: "review", round: 1 };
  assert.notEqual(jobKeyOf(r), jobKeyOf({ ...r, round: 2 }));
  assert.ok(!jobKeyOf(r).includes(":"));
});
