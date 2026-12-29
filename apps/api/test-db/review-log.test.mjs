// M3.4-c2-b-2b-1 (docs/modules/M3.4.md, design note "The PR's review history is an append-only log"): the
// `review_log` table and PrismaReviewLogStore against real Postgres (api-db workflow): append-only rows, one row per
// key, the history read back from the log and M1.1's verdicts, and the runState and prBusy ports over M1.5's run rows.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createDb } from "@devos/db";
import { nextStep } from "@devos/review";
import { PrismaReviewLogStore } from "../dist/review-log-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const sha = () => randomBytes(20).toString("hex");
const key = () => randomBytes(32).toString("hex");
const store = new PrismaReviewLogStore(db, 3000);

async function project() {
  const slug = `m34log-${randomBytes(4).toString("hex")}`;
  const [p] = await db.$queryRaw`INSERT INTO "project" ("slug", "name", "updated_at") VALUES (${slug}, ${slug}, now()) RETURNING "id"::text AS id`;
  const [t] = await db.$queryRaw`INSERT INTO "task" ("project_id", "kind", "title", "updated_at") VALUES (${p.id}::uuid, 'review', 'review', now()) RETURNING "id"::text AS id`;
  return { id: p.id, taskId: t.id };
}

async function run(p, status) {
  const [r] = await db.$queryRaw`
    INSERT INTO "run" ("task_id", "project_id", "role", "model", "status", "max_turns", "max_seconds", "max_cost_usd", "updated_at")
    VALUES (${p.taskId}::uuid, ${p.id}::uuid, 'reviewer', 'gpt', ${status}::run_status, 1, 60, 1, now()) RETURNING "id"::text AS id`;
  return r.id;
}

async function verdict(p, head, round, v, findings) {
  const [c] = await db.$queryRaw`
    INSERT INTO "commit" ("project_id", "sha") VALUES (${p.id}::uuid, ${head})
    ON CONFLICT ("project_id", "sha") DO UPDATE SET "sha" = EXCLUDED."sha" RETURNING "id"::text AS id`;
  const raw = { verdict: v, sha: head, summary: "s", findings: Array.from({ length: findings }, () => ({ severity: "high", file: "a.ts", line: 1, evidence: "e", consequence: "c" })) };
  await db.$queryRaw`
    INSERT INTO "review_verdict" ("commit_id", "round", "reviewer", "verdict", "summary", "raw")
    VALUES (${c.id}::uuid, ${round + 1}, 'codex', ${v === "PASS" ? "pass" : "changes_requested"}::verdict, 's', ${JSON.stringify(raw)}::jsonb)
    RETURNING "id"::text AS id`;
}

test("an entry written twice is one row; a different entry under the same key or run is refused; rows are append-only", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 4 };
  const head = sha();
  const runId = await run(p, "queued");
  const jobKey = key();
  const entry = { kind: "round", round: 0, head, runId, jobKey };
  assert.equal(await store.append(pr, entry), "inserted");
  assert.equal(await store.append(pr, { ...entry }), "existing");
  await assert.rejects(store.append(pr, { ...entry, head: sha() }), { code: "review-log-conflict" });
  await assert.rejects(store.append(pr, { ...entry, round: 1 }), { code: "review-log-conflict" }); // same run and decision
  await assert.rejects(store.append(pr, { kind: "round", round: 3, head, runId: await run(p, "queued"), jobKey: key() }), { code: "review-log-conflict" }); // a gap
  const foreign = await project();
  await assert.rejects(store.append(pr, { kind: "round", round: 1, head, runId: await run(foreign, "queued"), jobKey: key() }), { code: "review-log-invalid" });
  await assert.rejects(store.append(pr, { kind: "response", round: 0, finding: "F 1", response: "accepted" }), { code: "review-log-invalid" });
  const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM "review_log" WHERE "project_id" = ${p.id}::uuid`;
  assert.equal(n, 1);
  await assert.rejects(db.$executeRaw`UPDATE "review_log" SET "round" = 5 WHERE "project_id" = ${p.id}::uuid`, /append-only/);
  await assert.rejects(db.$executeRaw`DELETE FROM "review_log" WHERE "project_id" = ${p.id}::uuid`, /append-only/);
  await assert.rejects(db.$executeRaw`TRUNCATE "review_log"`, /append-only/);
  // A new decision that reuses a logged run is refused too (one run, one decision).
  await assert.rejects(store.append(pr, { kind: "round", round: 1, head, runId, jobKey: key() }), { code: "review-log-conflict" });
  const [{ m }] = await db.$queryRaw`SELECT count(*)::int AS m FROM "review_log" WHERE "project_id" = ${p.id}::uuid`;
  assert.equal(m, 1);
});

test("an entry the history could not fold is refused before it is written, so the PR's history never breaks", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 5 };
  const [h0, h1] = [sha(), sha()];
  await verdict(p, h0, 0, "CHANGES_REQUESTED", 2);
  await verdict(p, h1, 1, "CHANGES_REQUESTED", 3);
  await store.append(pr, { kind: "round", round: 0, head: h0, runId: await run(p, "succeeded"), jobKey: key() });
  await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
  await store.append(pr, { kind: "round", round: 1, head: h1, runId: await run(p, "succeeded"), jobKey: key() });
  await store.append(pr, { kind: "response", round: 1, finding: "F1", response: "disputed" });
  await store.append(pr, { kind: "response", round: 1, finding: "F2", response: "disputed" });
  await store.append(pr, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F2", outcome: "dismissed" }] });
  // A late dispute after the ruling, and a response to a finding the verdict does not have: refused, nothing written.
  await assert.rejects(store.append(pr, { kind: "response", round: 1, finding: "F3", response: "disputed" }), { code: "review-log-conflict" });
  await assert.rejects(store.append(pr, { kind: "response", round: 0, finding: "F5", response: "accepted" }), { code: "review-log-conflict" });
  await assert.rejects(store.append(pr, { kind: "kk_decision", round: 1, finding: "F2", decision: "fix" }), { code: "review-log-conflict" });
  // The Builder's side and KK's decision on the upheld finding round-trip through Postgres.
  assert.equal(await store.append(pr, { kind: "ruling_response", round: 1, finding: "F1", builder: "disputing" }), "inserted");
  assert.equal(nextStep(await store.history(pr, h1, null)), "kk-card");
  assert.equal(await store.append(pr, { kind: "kk_decision", round: 1, finding: "F1", decision: "dismiss" }), "inserted");
  assert.equal(await store.append(pr, { kind: "kk_decision", round: 1, finding: "F1", decision: "dismiss" }), "existing");
  const h = await store.history(pr, h1, null);
  assert.deepEqual(h.tieBreak, { round: 1, rulings: [{ finding: "F1", outcome: "dismissed" }, { finding: "F2", outcome: "dismissed" }] });
  assert.equal(nextStep(h), "fix"); // F3 of round 1 counts as accepted
});

test("the history folds the log with M1.1's verdicts and M1.5's run rows; another PR's and project's rows never show", async () => {
  const p = await project();
  const other = await project();
  const pr = { projectId: p.id, prNumber: 9 };
  const [h1, h2, h3] = [sha(), sha(), sha()];
  const r0 = await run(p, "succeeded");
  const r1 = await run(p, "failed");
  const r2 = await run(p, "succeeded");
  await verdict(p, h1, 0, "CHANGES_REQUESTED", 2);
  await verdict(p, h3, 2, "CHANGES_REQUESTED", 1);
  await store.append(pr, { kind: "round", round: 0, head: h1, runId: r0, jobKey: key() });
  await store.append(pr, { kind: "response", round: 0, finding: "F2", response: "disputed" });
  await store.append(pr, { kind: "round", round: 1, head: h2, runId: r1, jobKey: key() }); // ended, no verdict: error
  await store.append(pr, { kind: "round", round: 2, head: h3, runId: r2, jobKey: key() });
  await store.append(pr, { kind: "response", round: 2, finding: "F1", response: "disputed" });
  // Noise: the same PR number in another project, and another PR of this project.
  await store.append({ projectId: other.id, prNumber: 9 }, { kind: "round", round: 0, head: h1, runId: await run(other, "running"), jobKey: key() });
  await store.append({ projectId: p.id, prNumber: 10 }, { kind: "round", round: 0, head: sha(), runId: await run(p, "running"), jobKey: key() });

  const h = await store.history(pr, h3, null);
  assert.deepEqual(h.rounds, [
    { sha: h1, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "accepted" }, { id: "F2", response: "disputed" }] },
    { sha: h2, verdict: "error", findings: [] },
    { sha: h3, verdict: "CHANGES_REQUESTED", findings: [{ id: "F1", response: "disputed" }] },
  ]);
  assert.equal(nextStep(h), "tie-break");
  assert.equal(await store.prBusy(pr), false);
  assert.equal(await store.prBusy({ projectId: p.id, prNumber: 10 }), true);
});

test("runState: null before enqueue, active while open, stored once the verdict or ruling is stored (whatever the row), else ended", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 3 };
  const head = sha();
  const k0 = key();
  assert.equal(await store.runState(k0), null);
  const r0 = await run(p, "running");
  await store.append(pr, { kind: "round", round: 0, head, runId: r0, jobKey: k0 });
  assert.equal(await store.runState(k0), "active");
  assert.equal(await store.prBusy(pr), true);
  await verdict(p, head, 0, "CHANGES_REQUESTED", 1);
  assert.equal(await store.runState(k0), "stored"); // the row is still running: the stored verdict wins

  // The Builder's answers come before the next round and before the tie-break.
  await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
  const k1 = key();
  const r1 = await run(p, "failed");
  await store.append(pr, { kind: "round", round: 1, head: sha(), runId: r1, jobKey: k1 }); // the Builder's fix: a new head
  assert.equal(await store.runState(k1), "ended");

  const kt = key();
  const rt = await run(p, "cancelled");
  await store.append(pr, { kind: "tiebreak", round: 0, attempt: 1, findings: ["F1"], runId: rt, jobKey: kt });
  assert.equal(await store.runState(kt), "ended");
  await store.append(pr, { kind: "ruling", round: 0, rulings: [{ finding: "F1", outcome: "upheld" }] });
  assert.equal(await store.runState(kt), "stored");
});

test("the disputes of a round are frozen once its tie-break is logged, so a paid ruling can always be stored", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 6 };
  const [h0, h1] = [sha(), sha()];
  await verdict(p, h0, 0, "CHANGES_REQUESTED", 1);
  await verdict(p, h1, 1, "CHANGES_REQUESTED", 3);
  await store.append(pr, { kind: "round", round: 0, head: h0, runId: await run(p, "succeeded"), jobKey: key() });
  await store.append(pr, { kind: "round", round: 1, head: h1, runId: await run(p, "succeeded"), jobKey: key() });
  await store.append(pr, { kind: "response", round: 1, finding: "F2", response: "disputed" });
  const tb = { kind: "tiebreak", round: 1, attempt: 1, findings: ["F2"], runId: await run(p, "queued"), jobKey: key() };
  // A dispute that landed after the driver read the history: the tie-break it asked for is refused before it is paid for.
  await store.append(pr, { kind: "response", round: 1, finding: "F1", response: "disputed" });
  await assert.rejects(store.append(pr, tb), { code: "review-log-conflict" });
  // No such round, and a round nobody disputed, have no tie-break either.
  await assert.rejects(store.append(pr, { ...tb, round: 50 }), { code: "review-log-conflict" });
  await assert.rejects(store.append(pr, { ...tb, round: 0, findings: ["F1"] }), { code: "review-log-conflict" });
  // Asked about both, in any order, it is logged once.
  const both = { ...tb, findings: ["F2", "F1"] };
  assert.equal(await store.append(pr, both), "inserted");
  assert.equal(await store.append(pr, { ...both, findings: ["F1", "F2"] }), "existing");
  // From here no answer to that round is taken; one already logged is still the same row; the ruling is stored.
  await assert.rejects(store.append(pr, { kind: "response", round: 1, finding: "F3", response: "disputed" }), { code: "review-log-conflict" });
  assert.equal(await store.append(pr, { kind: "response", round: 1, finding: "F1", response: "disputed" }), "existing");
  assert.equal(await store.append(pr, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }, { finding: "F2", outcome: "dismissed" }] }), "inserted");
  assert.equal(await store.runState(both.jobKey), "stored");
});

test("a dispute and a tie-break appended at the same time never leave a ruling that cannot be stored", async () => {
  const p = await project();
  for (let n = 0; n < 20; n++) {
    const pr = { projectId: p.id, prNumber: 100 + n };
    const head = sha();
    await verdict(p, head, 0, "CHANGES_REQUESTED", 2);
    await store.append(pr, { kind: "round", round: 0, head, runId: await run(p, "succeeded"), jobKey: key() });
    await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
    const runId = await run(p, "queued");
    const out = await Promise.allSettled([
      store.append(pr, { kind: "response", round: 0, finding: "F2", response: "disputed" }),
      store.append(pr, { kind: "tiebreak", round: 0, attempt: 1, findings: ["F1"], runId, jobKey: key() }),
    ]);
    assert.deepEqual(out.map((o) => o.status).sort(), ["fulfilled", "rejected"]);
    if (out[1].status === "fulfilled") assert.equal(await store.append(pr, { kind: "ruling", round: 0, rulings: [{ finding: "F1", outcome: "upheld" }] }), "inserted");
  }
});

test("a round is logged only once the round before it has ended, and an older round's answers stay as its ruling found them", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 7 };
  const [h0, h1] = [sha(), sha()];
  await store.append(pr, { kind: "round", round: 0, head: h0, runId: await run(p, "running"), jobKey: key() });
  const next = { kind: "round", round: 1, head: h1, runId: await run(p, "running"), jobKey: key() };
  await assert.rejects(store.append(pr, next), { code: "review-log-conflict" });
  await verdict(p, h0, 0, "CHANGES_REQUESTED", 2);
  await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
  await store.append(pr, { kind: "ruling", round: 0, rulings: [{ finding: "F1", outcome: "upheld" }] });
  assert.equal(await store.append(pr, next), "inserted");
  await verdict(p, h1, 1, "CHANGES_REQUESTED", 1);
  await store.append(pr, { kind: "response", round: 1, finding: "F1", response: "disputed" });
  await store.append(pr, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "upheld" }] });
  await assert.rejects(store.append(pr, { kind: "response", round: 0, finding: "F2", response: "disputed" }), { code: "review-log-conflict" });
});

test("a new review round is taken only while the log under the lock still says review: two disputed rounds never get a third review (AT10, Codex PR541-r1)", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 8 };
  const [h0, h1, h2] = [sha(), sha(), sha()];
  await verdict(p, h0, 0, "CHANGES_REQUESTED", 1);
  await verdict(p, h1, 1, "CHANGES_REQUESTED", 1);
  await store.append(pr, { kind: "round", round: 0, head: h0, runId: await run(p, "succeeded"), jobKey: key() });
  // The Builder answers round 0 before it pushes for round 1 (c2-b-2b-2: an answer after the next round is refused).
  await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
  await store.append(pr, { kind: "round", round: 1, head: h1, runId: await run(p, "succeeded"), jobKey: key() });
  // The same head reviewed again while its round still awaits the Builder is refused (the step is fix, not review).
  await assert.rejects(store.append(pr, { kind: "round", round: 2, head: h1, runId: await run(p, "queued"), jobKey: key() }), { code: "review-log-conflict" });
  // The driver read this history (one dispute) and chose review of h2; the second dispute lands before its round is logged.
  await store.append(pr, { kind: "response", round: 1, finding: "F1", response: "disputed" });
  await assert.rejects(store.append(pr, { kind: "round", round: 2, head: h2, runId: await run(p, "queued"), jobKey: key() }), { code: "review-log-conflict" });
});

test("a first tie-break row written before attempts existed (payload without attempt) still reads as attempt 1 (Codex PR548-r1)", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 13 };
  const head = sha();
  await store.append(pr, { kind: "round", round: 0, head, runId: await run(p, "succeeded"), jobKey: key() });
  await verdict(p, head, 0, "CHANGES_REQUESTED", 1);
  await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
  const k = key();
  const runId = await run(p, "queued");
  // c2-b-2b-1's writer stored `{findings}` only.
  await db.$executeRaw`
    INSERT INTO "review_log" ("project_id", "pr_number", "kind", "round", "finding", "job_key", "run_id", "payload")
    VALUES (${p.id}::uuid, 13, 'tiebreak', 0, '', ${k}, ${runId}::uuid, ${JSON.stringify({ findings: ["F1"] })}::jsonb)`;
  assert.equal(await store.runState(k), "active");
  assert.equal((await store.history(pr, head, null)).rounds.length, 1);
  // The same entry written again by the new writer is the existing row.
  assert.equal(await store.append(pr, { kind: "tiebreak", round: 0, attempt: 1, findings: ["F1"], runId, jobKey: k }), "existing");
});

test("c2-b-2b-2: a later tie-break attempt has its own entry and decision, and only follows the attempt before it", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 11 };
  const head = sha();
  await store.append(pr, { kind: "round", round: 0, head, runId: await run(p, "succeeded"), jobKey: key() });
  await verdict(p, head, 0, "CHANGES_REQUESTED", 1);
  await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
  // Attempt 2 before attempt 1 is refused.
  await assert.rejects(store.append(pr, { kind: "tiebreak", round: 0, attempt: 2, findings: ["F1"], runId: await run(p, "queued"), jobKey: key() }), { code: "review-log-conflict" });
  const k1 = key();
  await store.append(pr, { kind: "tiebreak", round: 0, attempt: 1, findings: ["F1"], runId: await run(p, "failed"), jobKey: k1 });
  const k2 = key();
  const e2 = { kind: "tiebreak", round: 0, attempt: 2, findings: ["F1"], runId: await run(p, "queued"), jobKey: k2 };
  assert.equal(await store.append(pr, e2), "inserted");
  assert.equal(await store.append(pr, { ...e2 }), "existing");
  assert.equal(await store.runState(k1), "ended");
  assert.equal(await store.runState(k2), "active");
  assert.equal(await store.prBusy(pr), true);
  // Attempt 4 does not exist (at most 3); a row the store would never write is refused by the table too.
  await assert.rejects(store.append(pr, { kind: "tiebreak", round: 0, attempt: 4, findings: ["F1"], runId: await run(p, "queued"), jobKey: key() }), { code: "review-log-invalid" });
  await assert.rejects(db.$queryRaw`
    INSERT INTO "review_log" ("project_id", "pr_number", "kind", "round", "finding", "job_key", "run_id", "payload")
    VALUES (${p.id}::uuid, 11, 'tiebreak', 0, 'attempt-4', ${key()}, ${await run(p, "queued")}::uuid, '{}'::jsonb)`, /review_log_finding_check/);
  const rows = await db.$queryRaw`SELECT "finding", "payload" FROM "review_log" WHERE "project_id" = ${p.id}::uuid AND "kind" = 'tiebreak' ORDER BY "finding"`;
  assert.deepEqual(rows, [{ finding: "", payload: { attempt: 1, findings: ["F1"] } }, { finding: "attempt-2", payload: { attempt: 2, findings: ["F1"] } }]);
  // Attempt 3 is refused while attempt 2 is still open.
  const e3 = { kind: "tiebreak", round: 0, attempt: 3, findings: ["F1"], runId: await run(p, "queued"), jobKey: key() };
  await assert.rejects(store.append(pr, e3), { code: "review-log-conflict" });
  await db.$executeRaw`UPDATE "run" SET "status" = 'failed' WHERE "id" = ${e2.runId}::uuid`;
  assert.equal(await store.append(pr, e3), "inserted");
  // The history still folds: tie-break run entries are not rounds.
  assert.equal((await store.history(pr, head, null)).rounds.length, 1);
});

test("c2-b-2b-2: appendMany writes the Builder's answers all or none, under one lock", async () => {
  const p = await project();
  const pr = { projectId: p.id, prNumber: 12 };
  const head = sha();
  await store.append(pr, { kind: "round", round: 0, head, runId: await run(p, "succeeded"), jobKey: key() });
  await verdict(p, head, 0, "CHANGES_REQUESTED", 2);
  // F3 does not exist: the whole call is refused and F1's answer is not kept.
  await assert.rejects(store.appendMany(pr, [
    { kind: "response", round: 0, finding: "F1", response: "disputed" },
    { kind: "response", round: 0, finding: "F3", response: "disputed" },
  ]), { code: "review-log-conflict" });
  const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM "review_log" WHERE "project_id" = ${p.id}::uuid AND "kind" = 'response'`;
  assert.equal(n, 0);
  const both = [{ kind: "response", round: 0, finding: "F1", response: "disputed" }, { kind: "response", round: 0, finding: "F2", response: "disputed" }];
  assert.deepEqual(await store.appendMany(pr, both), ["inserted", "inserted"]);
  assert.deepEqual(await store.appendMany(pr, both), ["existing", "existing"]);
  const h = await store.history(pr, head, null);
  assert.deepEqual(h.rounds[0].findings, [{ id: "F1", response: "disputed" }, { id: "F2", response: "disputed" }]);
});

test("c2-b-2b-2: a dispute and the next review round logged at the same time never buy a 3rd review (AT10)", async () => {
  const p = await project();
  for (let n = 0; n < 20; n++) {
    const pr = { projectId: p.id, prNumber: 200 + n };
    const [h0, h1, h2] = [sha(), sha(), sha()];
    await verdict(p, h0, 0, "CHANGES_REQUESTED", 1);
    await verdict(p, h1, 1, "CHANGES_REQUESTED", 1);
    await store.append(pr, { kind: "round", round: 0, head: h0, runId: await run(p, "succeeded"), jobKey: key() });
    await store.append(pr, { kind: "response", round: 0, finding: "F1", response: "disputed" });
    await store.append(pr, { kind: "round", round: 1, head: h1, runId: await run(p, "succeeded"), jobKey: key() });
    const runId = await run(p, "queued");
    const out = await Promise.allSettled([
      store.append(pr, { kind: "response", round: 1, finding: "F1", response: "disputed" }),
      store.append(pr, { kind: "round", round: 2, head: h2, runId, jobKey: key() }),
    ]);
    assert.deepEqual(out.map((o) => o.status).sort(), ["fulfilled", "rejected"]);
    assert.equal(out.find((o) => o.status === "rejected").reason.code, "review-log-conflict", `n=${n}`); // refused for the race, never for another reason
  }
});
