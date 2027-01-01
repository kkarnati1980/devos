// S5-c2-c3-c (docs/modules/S5.md, rules 24 and 25; AT-c20) on Postgres: which projects are due, what earlier runs cost, and
// what a call that was cut off leaves behind.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaAnalystRunRows, PrismaAnalystRunSweeper, analystEnvelope } from "../dist/analyst-runner.js";
import { SELECTION_TITLE } from "../dist/selection-calls.js";
import { PrismaSelectionOverrides } from "../dist/selection-routes.js";
import { OVERRIDE_ACTION, PrismaSelectionRows, SELECTION_STEP } from "../dist/selection-runtime.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());
const rows = new PrismaSelectionRows(db, 5000);
const runRows = new PrismaAnalystRunRows(db, 5000);
const overrides = new PrismaSelectionOverrides(db, 5000);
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
  assert.deepEqual(await rows.source(p.id), { requirements: TEXT, head: HEAD, spentMicro: 0, last: null, open: false, kk: [], capMicro: null, request: null });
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

const ADD = { module: "SM-10", do: "add", level: "full", reason: "KK wants flags." };
const DROP = { module: "SM-13", do: "drop", reason: "KK: not here." };
const step = (p, data) => db.provisionStep.upsert({ where: { projectId_key: { projectId: p.id, key: SELECTION_STEP.key } }, create: { projectId: p.id, ...SELECTION_STEP, ...data }, update: data });
const audits = (p) => db.auditEvent.count({ where: { projectId: p.id, action: OVERRIDE_ACTION } });

test("AT-c25: KK's request makes a finished project due again, with his words; a second one waits until the run has ended", async () => {
  const p = await project({ stage: "preview" });
  await step(p, { status: "done", externalId: "d".repeat(40) });
  assert.equal(await overrides.request(p.id, { instructions: [ADD], capUsd: 1.5 }), "queued");
  const found = (await rows.due()).find((x) => x.id === p.id);
  const s = await rows.source(p.id);
  assert.deepEqual(found, { id: p.id, slug: p.slug, name: p.name, again: true, request: s.request });
  assert.deepEqual([s.last, s.open, s.kk, s.capMicro], ["d".repeat(40), true, [ADD], 1_500_000]);
  // The id of his newest request (rule 27, "A paid answer is for its request").
  const newest = async () => (await db.auditEvent.findFirst({ where: { projectId: p.id, action: OVERRIDE_ACTION }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }] })).id;
  assert.equal(s.request, await newest());
  assert.equal(await overrides.request(p.id, { instructions: [DROP], capUsd: null }), "pending");
  assert.equal(await audits(p), 1);
  assert.equal(String((await db.auditEvent.findFirst({ where: { projectId: p.id, action: OVERRIDE_ACTION } })).actor), "kk");
  // Finished: his rows are in the file now, and only the cap goes on.
  await step(p, { status: "done", externalId: "e".repeat(40) });
  assert.deepEqual([await isDue(p), (await rows.source(p.id)).kk], [false, []]);
  assert.equal(await overrides.request(p.id, { instructions: [DROP], capUsd: null }), "queued");
  const t = await rows.source(p.id);
  assert.deepEqual([t.kk, t.capMicro], [[DROP], 1_500_000]);
  assert.equal(t.request, await newest());
  assert.notEqual(t.request, s.request);
});

test("AT-c25: newestRequest names KK's newest request in any stage, archived too, and null before his first (Codex PR577-r1)", async () => {
  const p = await project({ stage: "preview" });
  assert.equal(await rows.newestRequest(p.id), null);
  await step(p, { status: "done", externalId: "d".repeat(40) });
  assert.equal(await overrides.request(p.id, { instructions: [ADD], capUsd: null }), "queued");
  const first = (await rows.source(p.id)).request;
  assert.equal(await rows.newestRequest(p.id), first);
  await db.project.update({ where: { id: p.id }, data: { archivedAt: new Date() } });
  assert.deepEqual([await rows.source(p.id), await rows.newestRequest(p.id)], [null, first]);
});

test("AT-c25: what a failed run left undone still stands, module by module; a project with no first choice, or not in use, is refused", async () => {
  const p = await project();
  assert.equal(await overrides.request(p.id, { instructions: [ADD], capUsd: null }), "not-chosen-yet");
  await step(p, { status: "failed", lastError: "selection_budget" });
  assert.equal(await overrides.request(p.id, { instructions: [ADD, DROP], capUsd: null }), "queued");
  const first = (await rows.due()).find((x) => x.id === p.id);
  // Named although there is no earlier choice (Codex PR576-r2): its notices share their text with the first run's.
  assert.deepEqual([first.again, first.request], [false, (await rows.source(p.id)).request]);
  assert.match(first.request, /^[0-9a-f]{8}-/);
  await step(p, { status: "failed", lastError: "selection_budget" });
  const lite = { ...ADD, level: "lite" };
  assert.equal(await overrides.request(p.id, { instructions: [lite], capUsd: 1 }), "queued");
  assert.deepEqual((await rows.source(p.id)).kk, [DROP, lite]);
  for (const [over, want] of [[{ stage: "provisioning" }, "not-building"], [{ archivedAt: new Date() }, "not-building"]]) {
    const q = await project(over);
    await step(q, { status: "done", externalId: HEAD });
    assert.equal(await overrides.request(q.id, { instructions: [ADD], capUsd: null }), want);
    assert.equal(await audits(q), 0);
  }
  assert.equal(await overrides.request("00000000-0000-4000-8000-000000000000", { instructions: [ADD], capUsd: null }), "not-found");
});

test("AT-c25: two requests at the same moment: one is queued", async () => {
  const p = await project();
  await step(p, { status: "done", externalId: HEAD });
  const r = await Promise.all([ADD, DROP].map((i) => overrides.request(p.id, { instructions: [i], capUsd: null })));
  assert.deepEqual(r.sort(), ["pending", "queued"]);
  assert.equal(await audits(p), 1);
});

test("AT-c26: the panel's state: nothing before the first run has ended, then its status, the cap in force and what was spent", async () => {
  const p = await project();
  assert.equal(await overrides.state(`missing-${randomBytes(3).toString("hex")}`), null);
  assert.deepEqual(await overrides.state(p.slug), { projectId: p.id, paused: false, status: null, code: null, inForce: false, kept: [], capUsd: 0.5, spentUsd: 0 });
  await cost(p, await call(p), "0.47");
  await step(p, { status: "failed", lastError: "selection_budget" });
  assert.deepEqual(await overrides.state(p.slug), { projectId: p.id, paused: false, status: "failed", code: "selection_budget", inForce: false, kept: [], capUsd: 0.5, spentUsd: 0.47 });
  await overrides.request(p.id, { instructions: [], capUsd: 1.25 });
  assert.deepEqual(await overrides.state(p.slug), { projectId: p.id, paused: false, status: "pending", code: null, inForce: false, kept: [], capUsd: 1.25, spentUsd: 0.47 });
  // A new choice that failed: the earlier one is still there, and so is what he asked for.
  await step(p, { status: "done", externalId: HEAD });
  await overrides.request(p.id, { instructions: [DROP], capUsd: null });
  await step(p, { status: "failed", lastError: "selection_refused" });
  await db.project.update({ where: { id: p.id }, data: { pausedAt: new Date() } });
  assert.deepEqual(await overrides.state(p.slug), { projectId: p.id, paused: true, status: "failed", code: "selection_refused", inForce: true, kept: ["SM-13"], capUsd: 1.25, spentUsd: 0.47 });
});

test("AT-c27: the PR hook's commit becomes the last one of a finished selection, and never ends a request that is open", async () => {
  const p = await project();
  await step(p, { status: "done", externalId: HEAD });
  assert.equal(await rows.moved(p.id, "d".repeat(40)), true);
  assert.equal((await rows.source(p.id)).last, "d".repeat(40));
  await overrides.request(p.id, { instructions: [ADD], capUsd: null });
  assert.equal(await rows.moved(p.id, "e".repeat(40)), false, "an open request takes no commit, so the hook asks again");
  assert.deepEqual([await isDue(p), (await rows.source(p.id)).last], [true, "d".repeat(40)]);
  // The run for his request names it in its notices ("Every notice names what it is about").
  const due = (await rows.due()).find((x) => x.id === p.id);
  assert.deepEqual([due.again, due.request], [true, (await rows.source(p.id)).request]);
  assert.match(due.request, /^[0-9a-f]{8}-/);
  // Codex PR576-r2: a failed override keeps the earlier selection in force, so the hook's commit becomes its last one.
  await step(p, { status: "failed", lastError: "selection_refused" });
  assert.equal(await rows.moved(p.id, "f".repeat(40)), true);
  assert.equal((await rows.source(p.id)).last, "f".repeat(40));
});
