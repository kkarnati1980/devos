// M3.4-c2-b-2b-1 (docs/modules/M3.4.md, decisions while building c2-b-2b-1): PrismaReviewLogStore's read order and
// input checks with a fake transaction (no database). The Postgres behaviour is in test-db/review-log.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PrismaReviewLogStore } from "../dist/review-log-store.js";

const A = "a".repeat(40);
const RUN = "22222222-2222-4222-8222-222222222222";
const PROJECT = "11111111-1111-4111-8111-111111111111";
const JOB = "f".repeat(64);

/**
 * A writer that stores the result and then ends the run, landing right after the store's first read of either the
 * result or the run row (pre-review M2). The store must still report the result as stored.
 */
function racingDb(kind) {
  let committed = false;
  const tx = {
    async $queryRaw(strings) {
      const sql = strings.join("?");
      if (sql.includes("set_config")) return [{}];
      if (sql.includes("WHERE \"job_key\"")) {
        return [{ project_id: PROJECT, pr_number: 1, kind, round: 0, finding: "", job_key: JOB, run_id: RUN, payload: kind === "round" ? { head: A } : {} }];
      }
      if (sql.includes("FROM \"run\"")) { const out = [{ id: RUN, status: committed ? "succeeded" : "running" }]; committed = true; return out; }
      if (sql.includes("review_verdict") || sql.includes("'ruling'")) { const out = committed ? [{ found: 1 }] : []; committed = true; return out; }
      throw new Error(`unexpected query ${sql}`);
    },
  };
  return { $transaction: (fn) => fn(tx) };
}

test("runState reads the run row before the result, so a result stored as the run ends is never read as ended", async () => {
  for (const kind of ["round", "tiebreak"]) {
    assert.equal(await new PrismaReviewLogStore(racingDb(kind)).runState(JOB), "stored", kind);
  }
});

test("bad inputs are refused before any query: job key, PR, head and CI result", async () => {
  const db = { $transaction: () => { throw new Error("no query expected"); } };
  const s = new PrismaReviewLogStore(db);
  const pr = { projectId: PROJECT, prNumber: 1 };
  await assert.rejects(s.runState("x"), { code: "review-log-invalid" });
  await assert.rejects(s.prBusy({ projectId: "nope", prNumber: 1 }), { code: "review-log-invalid" });
  await assert.rejects(s.prBusy({ projectId: PROJECT, prNumber: 0 }), { code: "review-log-invalid" });
  await assert.rejects(s.history(pr, "A".repeat(40), null), { code: "review-log-invalid" });
  await assert.rejects(s.history(pr, A, { sha: A }), { code: "review-log-invalid" });
  await assert.rejects(s.append(pr, { kind: "round", round: 0, head: A, runId: RUN, jobKey: "short" }), { code: "review-log-invalid" });
  await assert.rejects(s.append(pr, { kind: "ruling", round: 0, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F1", outcome: "dismissed" }] }), { code: "review-log-invalid" });
});

/** A database that returns one tie-break row for any job-key read, and nothing else the test reaches. */
function oneTiebreakRow(finding, payload) {
  const tx = {
    async $queryRaw(strings) {
      const sql = strings.join("?");
      if (sql.includes("set_config")) return [{}];
      if (sql.includes("WHERE \"job_key\"")) return [{ project_id: PROJECT, pr_number: 1, kind: "tiebreak", round: 0, finding, job_key: JOB, run_id: RUN, payload }];
      if (sql.includes("FROM \"run\"")) return [{ id: RUN, status: "failed" }];
      if (sql.includes("'ruling'")) return [];
      throw new Error(`unexpected query ${sql}`);
    },
  };
  return { $transaction: (fn) => fn(tx) };
}

test("c2-b-2b-2: a tie-break row's attempt comes from its finding column; a payload that disagrees is refused", async () => {
  // Written before attempts existed (payload {}), or by this code: both read.
  assert.equal(await new PrismaReviewLogStore(oneTiebreakRow("", {})).runState(JOB), "ended");
  assert.equal(await new PrismaReviewLogStore(oneTiebreakRow("attempt-2", { attempt: 2 })).runState(JOB), "ended");
  await assert.rejects(new PrismaReviewLogStore(oneTiebreakRow("attempt-2", { attempt: 3 })).runState(JOB), { code: "review-log-inconsistent" });
  await assert.rejects(new PrismaReviewLogStore(oneTiebreakRow("", { attempt: 2 })).runState(JOB), { code: "review-log-inconsistent" });
  await assert.rejects(new PrismaReviewLogStore(oneTiebreakRow("attempt-4", {})).runState(JOB), { code: "review-log-inconsistent" });
});

test("c2-b-2b-2: appendMany refuses an empty or oversized call before any query", async () => {
  const s = new PrismaReviewLogStore({ $transaction: () => { throw new Error("no query expected"); } });
  const pr = { projectId: PROJECT, prNumber: 1 };
  const e = { kind: "response", round: 0, finding: "F1", response: "accepted" };
  await assert.rejects(s.appendMany(pr, []), { code: "review-log-invalid" });
  await assert.rejects(s.appendMany(pr, Array.from({ length: 201 }, () => e)), { code: "review-log-invalid" });
  await assert.rejects(s.appendMany(pr, [e, { ...e, finding: "F 2" }]), { code: "review-log-invalid" });
});

test("checkEntry: only a dispute has a reason, 1..2000 characters, kept in the entry (c2-b-2b-3 decision 4)", async () => {
  const { checkEntry } = await import("../dist/review-log-store.js");
  const d = { kind: "response", round: 0, finding: "F1", response: "disputed" };
  assert.deepEqual(checkEntry({ ...d, reason: "why" }), { ...d, reason: "why" });
  assert.deepEqual(checkEntry(d), d);
  for (const bad of [{ ...d, reason: "a\u0000b" }, { ...d, reason: "a\ud800b" }, { ...d, reason: "" }, { ...d, reason: "  " }, { ...d, reason: "r".repeat(2001) }, { ...d, reason: 1 }, { ...d, response: "accepted", reason: "why" }]) {
    assert.throws(() => checkEntry(bad));
  }
});
