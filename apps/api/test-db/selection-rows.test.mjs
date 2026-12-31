// S5-c2-c3-c (docs/modules/S5.md, rules 24 and 25; AT-c20) on Postgres: which projects are due, what earlier runs cost, and
// what a call that was cut off leaves behind.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaAnalystRunRows, PrismaAnalystRunSweeper, analystEnvelope } from "../dist/analyst-runner.js";
import { SELECTION_TITLE } from "../dist/selection-calls.js";
import { PrismaSelectionRows, SELECTION_STEP } from "../dist/selection-runtime.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());
const rows = new PrismaSelectionRows(db, 5000);
const runRows = new PrismaAnalystRunRows(db, 5000);
const HEAD = "c".repeat(40);
const TEXT = "# v1 — café\n";

async function project(over = {}, doc = {}) {
  const slug = `s5c3-${randomBytes(6).toString("hex")}`;
  const p = await db.project.create({ data: { slug, name: slug, stage: "building", continuousRun: false, preflightState: "approved", ...over } });
  // The stored text can only be written with a draft.
  const d = await db.requirementsDoc.create({ data: { projectId: p.id, version: 1, repoPath: "docs/requirements.md", status: "draft", content: TEXT, ...(doc.content === null ? { content: null } : {}) } });
  await db.requirementsDoc.update({ where: { id: d.id }, data: { status: doc.status ?? "approved", commitSha: doc.commitSha === undefined ? HEAD : doc.commitSha } });
  return p;
}
const isDue = async (p) => (await rows.due()).some((x) => x.id === p.id);
const call = (p, title = `${SELECTION_TITLE}evaluate, round 0, attempt 1`) =>
  runRows.createRun({ projectId: p.id, title, model: "claude-sonnet-5-5", maxTurns: 2, maxSeconds: 90, maxCostUsd: 0.5, envelope: analystEnvelope(Date.now()) });
const cost = (p, runId, usd) => db.costEntry.create({ data: { projectId: p.id, runId, provider: "anthropic", model: "claude-sonnet-5-5", role: "analyst", usd } });

test("AT-c20: due is a live project that is building, with the commit of its approved text, and no journal row", async () => {
  const p = await project();
  assert.equal(await isDue(p), true);
  assert.deepEqual(await rows.source(p.id), { requirements: TEXT, head: HEAD, spentMicro: 0 });
  const not = [await project({ stage: "provisioning" }), await project({ pausedAt: new Date() }), await project({ archivedAt: new Date() }), await project({}, { commitSha: null }), await project({}, { content: null }), await project({}, { status: "superseded" })];
  for (const [i, q] of not.entries()) assert.deepEqual([await isDue(q), await rows.source(q.id)], [false, null], `case ${i}`);
  assert.deepEqual([await rows.isArchived(p.id), await rows.isArchived(not[1].id), await rows.isArchived(not[2].id)], [false, false, true]);
});

test("AT-c20: a journal row ends it, done or failed", async () => {
  for (const data of [{ status: "done", externalId: HEAD }, { status: "failed", lastError: "selection_budget" }]) {
    const p = await project();
    await db.provisionStep.create({ data: { projectId: p.id, ...SELECTION_STEP, ...data } });
    assert.equal(await isDue(p), false);
  }
});

test("AT-c20: what counts is this project's selection runs, also one that was paid without usage and followed by a restart", async () => {
  const [p, other] = [await project(), await project()];
  const paid = await call(p);
  await cost(p, paid, "0.041234");
  await runRows.finishTask(paid, true);
  await db.run.update({ where: { id: paid }, data: { status: "succeeded" } });
  // Sent, no usage: the ledger has the estimate, and there is no telemetry row to carry the tag.
  const lost = await call(p, `${SELECTION_TITLE}challenge, round 1, attempt 1`);
  await cost(p, lost, "0.15");
  await runRows.finishTask(lost, false);
  const analyst = await call(p, "Analyst assist");
  await cost(p, analyst, "0.3");
  await cost(other, await call(other), "0.2");
  assert.equal(await isDue(p), true, "an open run of another kind does not hold it back");
  assert.equal((await rows.source(p.id)).spentMicro, 191_234);
});

test("AT-c20: a call cut off by a restart keeps its project waiting until the sweep has ended the run and charged it", async () => {
  const p = await project();
  const run = await call(p);
  await db.run.update({ where: { id: run }, data: { status: "running", startedAt: new Date(Date.now() - 60 * 60_000) } });
  await db.budgetReservation.create({ data: { projectId: p.id, runId: run, provider: "anthropic", reservedUsd: "0.12", reservedTokens: 200_000 } });
  assert.equal(await isDue(p), false);
  const sweeper = new PrismaAnalystRunSweeper(db, 5000);
  assert.ok((await sweeper.staleRunIds(1000)).includes(run));
  assert.equal(await sweeper.closeStale(run), true);
  assert.deepEqual([await isDue(p), (await rows.source(p.id)).spentMicro], [true, 120_000]);
});

test("AT-c20: a run that Archive cancelled before it settled keeps its project waiting, and its reservation counts in full (Codex PR571-r1)", async () => {
  const p = await project();
  const run = await call(p);
  await db.run.update({ where: { id: run }, data: { status: "cancelled", startedAt: new Date(Date.now() - 60 * 60_000), endedAt: new Date() } });
  await db.budgetReservation.create({ data: { projectId: p.id, runId: run, provider: "anthropic", reservedUsd: "0.12", reservedTokens: 200_000 } });
  assert.deepEqual([await isDue(p), (await rows.source(p.id)).spentMicro], [false, 120_000]);
  const sweeper = new PrismaAnalystRunSweeper(db, 5000);
  assert.ok((await sweeper.staleRunIds(1000)).includes(run));
  assert.equal(await sweeper.closeStale(run), true);
  // Settled: the ledger has the charge and the reservation is closed, so it is counted once.
  assert.deepEqual([await isDue(p), (await rows.source(p.id)).spentMicro], [true, 120_000]);
});

test("AT-c20: a reconciled reservation with no cost entry yet still counts, and once its entry is written it is not counted twice (Codex PR572-r2)", async () => {
  const p = await project();
  const run = await call(p);
  await runRows.finishTask(run, true);
  await db.run.update({ where: { id: run }, data: { status: "succeeded" } });
  // The engine reconciles before it writes the ledger: a restart in between leaves only this row.
  await db.budgetReservation.create({ data: { projectId: p.id, runId: run, provider: "anthropic", reservedUsd: "0.12", reservedTokens: 200_000, status: "reconciled", actualUsd: "0.073", actualTokens: 9_000 } });
  assert.equal((await rows.source(p.id)).spentMicro, 73_000);
  await cost(p, run, "0.073");
  assert.equal((await rows.source(p.id)).spentMicro, 73_000);
  // A second run, still holding its reservation, counts in full beside the first.
  const next = await call(p, `${SELECTION_TITLE}challenge, round 1, attempt 1`);
  await db.budgetReservation.create({ data: { projectId: p.id, runId: next, provider: "anthropic", reservedUsd: "0.15", reservedTokens: 43_000 } });
  assert.equal((await rows.source(p.id)).spentMicro, 223_000);
});

test("AT-c19: runCancelled reads the run's own row: cancelled only after Archive's cancel, false for another status or no row (Codex PR574-r2)", async () => {
  const p = await project();
  const run = await call(p);
  assert.equal(await rows.runCancelled(run), false);
  await db.run.update({ where: { id: run }, data: { status: "cancelled", endedAt: new Date() } });
  assert.equal(await rows.runCancelled(run), true);
  const failed = await call(p);
  await db.run.update({ where: { id: failed }, data: { status: "failed", endedAt: new Date() } });
  assert.deepEqual([await rows.runCancelled(failed), await rows.runCancelled("00000000-0000-4000-8000-000000000000")], [false, false]);
});
