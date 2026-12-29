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
        return [{ project_id: PROJECT, pr_number: 1, kind, round: 0, finding: "", job_key: JOB, run_id: RUN, payload: kind === "round" ? { head: A } : { attempt: 1, findings: ["F1"] } }];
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

test("history reads the run rows before the verdicts, so a verdict stored as its run ends is never read as an error round", async () => {
  // The writer commits (verdict stored, run ended) right after the store's first read of either.
  let committed = false;
  const tx = {
    async $queryRaw(strings) {
      const sql = strings.join("?");
      if (sql.includes("set_config")) return [{}];
      if (sql.includes("review_verdict")) { const out = committed ? [{ sha: A, round: 1, verdict: "pass", n: 0 }] : []; committed = true; return out; }
      if (sql.includes("FROM \"run\"")) { const out = [{ id: RUN, status: committed ? "succeeded" : "running" }]; committed = true; return out; }
      if (sql.includes("FROM \"review_log\"")) return [{ kind: "round", round: 0, finding: "", job_key: JOB, run_id: RUN, payload: { head: A } }];
      throw new Error(`unexpected query ${sql}`);
    },
  };
  const h = await new PrismaReviewLogStore({ $transaction: (fn) => fn(tx) }).history({ projectId: PROJECT, prNumber: 1 }, A, null);
  assert.deepEqual(h.rounds.map((r) => r.verdict), ["PASS"]);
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
  for (const findings of [undefined, [], ["F1", "F1"], ["F 1"], [,"F1"]]) {
    await assert.rejects(s.append(pr, { kind: "tiebreak", round: 0, attempt: 1, findings, runId: RUN, jobKey: JOB }), { code: "review-log-invalid" });
  }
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

test("c2-b-2b-2: a tie-break row's attempt is checked and must agree with its finding column", async () => {
  const state = (finding, attempt) => new PrismaReviewLogStore(oneTiebreakRow(finding, { attempt, findings: ["F1"] })).runState(JOB);
  assert.equal(await state("", 1), "ended");
  assert.equal(await state("attempt-2", 2), "ended");
  // A row from c2-b-2b-1's writer has no attempt in its payload: with finding '' it is attempt 1 (Codex PR548-r1).
  assert.equal(await state("", undefined), "ended");
  for (const [finding, attempt] of [["attempt-2", 3], ["", 2], ["attempt-2", 1], ["attempt-4", 4], ["attempt-2", undefined]]) {
    await assert.rejects(state(finding, attempt), { code: "review-log-inconsistent" }, `${finding}/${attempt}`);
  }
});

test("c2-b-2b-2: appendMany refuses an empty or oversized call before any query", async () => {
  const s = new PrismaReviewLogStore({ $transaction: () => { throw new Error("no query expected"); } });
  const pr = { projectId: PROJECT, prNumber: 1 };
  const e = { kind: "response", round: 0, finding: "F1", response: "accepted" };
  await assert.rejects(s.appendMany(pr, []), { code: "review-log-invalid" });
  await assert.rejects(s.appendMany(pr, Array.from({ length: 201 }, () => e)), { code: "review-log-invalid" });
  await assert.rejects(s.appendMany(pr, [e, { ...e, finding: "F 2" }]), { code: "review-log-invalid" });
});
