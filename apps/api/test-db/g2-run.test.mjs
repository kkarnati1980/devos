// DEVOS-266 (docs/modules/G2-run.md, part 1b, AT5) on Postgres: the G2 run's Prisma store seeds `devos-g2-run` once, raises
// its two cards through the real M2.3 store (each blocks its task), reads the Linear rows and the stored scan, and
// touches no other project's rows. The api-db database is fresh per run, so the fixed slug is absent at the start.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createDb, PrismaClient } from "@devos/db";
import { Approvals, PrismaApprovalStore } from "../dist/approvals.js";
import { g2Step, g2ReadReport, PrismaG2Store, G2_SLUG, G2_APPROVE, G2_REJECT, G2_PLAN } from "../dist/g2-run.js";
import { PROJECT_LOCK_SQL } from "../dist/approvals.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const ON = { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: G2_SLUG };
const notWired = async () => { throw new Error("g2-run-not-wired"); };
const approvalsOn = (h) => new Approvals({ store: new PrismaApprovalStore(h), grants: { issueGrant: notWired, revokeGrant: notWired }, notifier: null, verifyKkSession: () => false });
const store = new PrismaG2Store(db, (h, input, blocks) => approvalsOn(h).raiseCard(input, blocks));
// Codex PR283-r5 (design note "One connection"): a client with a pool of exactly one connection. Every statement of a
// step or report runs on its lock transaction, so overlapping holders never starve the one that holds the lock.
// Codex PR290-r1: node-postgres sizes its pool by `max`, not by a URL parameter, so the pool is built with max 1 here
// (the adapter is resolved from @devos/db, which owns it), and the first test below proves the capacity is one.
const dbRequire = createRequire(fileURLToPath(import.meta.resolve("@devos/db")));
const { PrismaPg } = await import(pathToFileURL(dbRequire.resolve("@prisma/adapter-pg")).href);
const one = new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 1 }) });
after(() => one.$disconnect());
const oneStore = new PrismaG2Store(one, (h, input, blocks) => approvalsOn(h).raiseCard(input, blocks), 4_000);

/** Every row of one project that the run could touch, as a comparable snapshot. */
/** Another project with rows in every table the seed writes: a milestone, a module and a task under it (Codex PR290-r2). */
async function otherFixture(projectId) {
  const m = await db.milestone.create({ data: { projectId, ...G2_PLAN.milestone } });
  const mod = await db.module.create({ data: { projectId, milestoneId: m.id, ...G2_PLAN.module } });
  await db.task.create({ data: { projectId, moduleId: mod.id, kind: "build", title: "G2 run: approve me" } });
}

async function snapshot(projectId) {
  // Codex PR290-r2: every table the seed writes is in the snapshot, milestones and modules included.
  const [project, milestones, modules, tasks, cards, blockers, resources, audit] = await Promise.all([
    db.project.findUnique({ where: { id: projectId } }),
    db.milestone.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
    db.module.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
    db.task.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
    db.approval.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
    db.taskBlocker.findMany({ where: { task: { projectId } }, orderBy: [{ taskId: "asc" }, { approvalId: "asc" }] }),
    db.resource.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
    db.auditEvent.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
  ]);
  return JSON.stringify({ project, milestones, modules, tasks, cards, blockers, resources, audit });
}

test("AT5 fixture (Codex PR290-r1/r4): the one-connection client really has a pool of one", async () => {
  let outside = false;
  let q;
  await one.$transaction(async (t) => {
    await t.$queryRaw`SELECT 1`;
    q = one.$queryRaw`SELECT 1`.then(() => { outside = true; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(outside, false, "a second statement waits while the only connection is held");
  }, { timeout: 5_000, maxWait: 2_000 });
  // Codex PR290-r4: the queued statement is awaited (bounded), never judged by a fixed sleep.
  let timer;
  await Promise.race([q, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("the queued statement never ran")), 10_000); })]);
  clearTimeout(timer);
  assert.equal(outside, true, "it runs once the connection is free");
});

test("AT5 on Postgres (Codex PR283-r3): the seed and both cards commit together or not at all", async () => {
  // The second raise fails: the seed and the first card, written in the same lock transaction, are rolled back.
  let n = 0;
  const failing = new PrismaG2Store(db, async (h, input, blocks) => {
    if (++n === 2) throw new Error("raise failed");
    return approvalsOn(h).raiseCard(input, blocks);
  });
  await assert.rejects(g2Step(failing, ON));
  assert.equal(n, 2);
  assert.equal(await db.project.count({ where: { slug: G2_SLUG } }), 0, "no project left behind");
  assert.equal(await db.approval.count({ where: { action: { in: [G2_APPROVE, G2_REJECT] } } }), 0, "no card left behind");
});

test("AT5 on Postgres: step seeds devos-g2-run once with two blocking cards and touches no other project", async () => {
  assert.equal(await db.project.findUnique({ where: { slug: G2_SLUG } }), null, "fresh database");
  const slug = `g2n-${randomBytes(6).toString("hex")}`;
  const other = await db.project.create({ data: { slug, name: slug } });
  await otherFixture(other.id);
  const before = await snapshot(other.id);

  assert.deepEqual(await g2Step(store, {}), { phase: "not-seeded", code: "g2-run-off", exit: 3 }, "off: nothing is created");
  assert.equal(await db.project.count({ where: { slug: G2_SLUG } }), 0);

  // Codex PR278-r3: two overlapping first steps are serialised by the advisory lock: one seed, two cards, and neither
  // reports the project before its cards are raised (no fail-cards-missing, no unique-slug failure).
  // Codex PR283-r5: on the pool of one connection, so the seed and both raises are proven to need no second one, and
  // two reports wait behind them on the same pool.
  const [r, q1, r2, q2] = await Promise.all([g2Step(oneStore, ON), g2ReadReport(oneStore), g2Step(oneStore, ON), g2ReadReport(oneStore)]);
  for (const q of [q1, q2]) assert.ok(q.phase === "not-seeded" || (q.phase === "waiting-cards" && q.projectId === r.projectId), JSON.stringify(q));
  assert.deepEqual([r.phase, r.code, r.exit], ["waiting-cards", "waiting-cards", 3]);
  assert.deepEqual([r2.phase, r2.code, r2.exit, r2.projectId], ["waiting-cards", "waiting-cards", 3, r.projectId]);
  const p = await db.project.findUnique({ where: { slug: G2_SLUG } });
  assert.equal(r.projectId, p.id);
  assert.ok(p.pausedAt, "paused from the start (decision 9)");
  assert.equal(await db.auditEvent.count({ where: { projectId: p.id, action: "g2-run.seeded", actor: "system" } }), 1, "the run's own marker");
  assert.equal(await db.milestone.count({ where: { projectId: p.id } }), 1);
  assert.equal(await db.module.count({ where: { projectId: p.id } }), 1);
  const tasks = await db.task.findMany({ where: { projectId: p.id } });
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((t) => t.status === "blocked"), "each card blocks its task");
  const cards = await db.approval.findMany({ where: { projectId: p.id } });
  assert.deepEqual(cards.map((c) => [c.action, c.gate, c.status]).sort(), [[G2_APPROVE, "decision", "pending"], [G2_REJECT, "decision", "pending"]]);

  await g2Step(store, ON);
  assert.equal(await db.project.count({ where: { slug: G2_SLUG } }), 1, "a second step creates nothing");
  assert.equal(await db.approval.count({ where: { projectId: p.id } }), 2);
  assert.equal(await db.task.count({ where: { projectId: p.id } }), 2);
  assert.equal(await snapshot(other.id), before, "the other project's rows are unchanged");
});

test("AT5 on Postgres: the report reads the cards' tasks, the Linear rows and the newest stored scan, and touches no other project", async () => {
  const p = await db.project.findUnique({ where: { slug: G2_SLUG } });
  // Codex PR283-r2: the report entry point itself (g2ReadReport, under the run lock) is what is compared, around
  // every report call of this test.
  const slug = `g2r-${randomBytes(6).toString("hex")}`;
  const other = await db.project.create({ data: { slug, name: slug } });
  await otherFixture(other.id);
  const before = await snapshot(other.id);
  const cards = await db.approval.findMany({ where: { projectId: p.id } });
  const ok = cards.find((c) => c.action === G2_APPROVE);
  const no = cards.find((c) => c.action === G2_REJECT);
  // Stand-ins for KK's two dashboard answers (M2.3's own tests prove the approve and reject paths).
  await db.approval.update({ where: { id: ok.id }, data: { status: "approved", decidedAt: new Date(), decidedBy: "kk:test" } });
  await db.approval.update({ where: { id: no.id }, data: { status: "rejected", decidedAt: new Date(), decidedBy: "kk:test" } });
  const okTask = await db.taskBlocker.findFirst({ where: { approvalId: ok.id } });
  await db.task.update({ where: { id: okTask.taskId }, data: { status: "ready" } });
  assert.equal((await g2ReadReport(store)).phase, "waiting-linear");

  const lin = await db.resource.create({ data: { projectId: p.id, provider: "linear", kind: "project", externalId: `lin-${randomBytes(4).toString("hex")}`, name: G2_SLUG } });
  assert.equal((await g2ReadReport(store)).phase, "waiting-purge");

  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.scan", summary: "Leftover scan: 1 hit(s), 0 scanner error(s)", details: { hits: [{ provider: "linear" }], errors: [] } } });
  await db.resource.update({ where: { id: lin.id }, data: { status: "deleted", deletedAt: new Date() } });
  // KK answered both cards before he removed the project: the archive time is later than both answers.
  await new Promise((r) => setTimeout(r, 5));
  await db.project.update({ where: { id: p.id }, data: { stage: "purged", archivedAt: new Date() } });
  assert.equal((await g2ReadReport(store)).code, "fail-scan-leftovers");
  await new Promise((r) => setTimeout(r, 5));
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.scan", summary: "Leftover scan: 0 hits", details: { hits: [], errors: [] } } });
  const done = (await g2ReadReport(store));
  assert.deepEqual([done.phase, done.code, done.exit, done.linearProjectRows, done.linearActive, done.scanHits, done.scanErrors], ["done", "pass", 0, 1, 0, 0, 0]);
  assert.deepEqual(done.tasks, { [G2_APPROVE]: "ready", [G2_REJECT]: "blocked" }, "the stored task states are in the evidence");

  const r = await g2Step(store, ON);
  assert.equal(r.phase, "done", "a purged run is never seeded or raised again");
  assert.equal(await db.approval.count({ where: { projectId: p.id } }), 2);
  assert.equal(await snapshot(other.id), before, "the other project's rows are unchanged by step and report");
});

test("AT5 on Postgres (Codex PR283-r2): the report waits for a step that holds the run lock", async () => {
  let release;
  const held = new Promise((r) => { release = r; });
  let locked;
  const gotLock = new Promise((r) => { locked = r; });
  // Stand-in for a step between its seed and its raises: it holds the run lock until released.
  const step = store.exclusive(async () => { locked(); await held; });
  await gotLock;
  const t0 = Date.now();
  let done = false;
  const report = g2ReadReport(store).then((x) => { done = true; return x; });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false, "the report has not read while the lock is held");
  release();
  await step;
  const out = await report;
  assert.ok(Date.now() - t0 >= 250, "it waited for the lock");
  assert.equal(out.phase, "done", "then it read the run's rows");
});

test("AT5 on Postgres (Codex PR280-r1): holdLifecycle waits for an Archive holding the project's lifecycle lock, then re-reads", async () => {
  const slug = `g2l-${randomBytes(6).toString("hex")}`;
  const q = await db.project.create({ data: { slug, name: slug, stage: "building" } });
  let release;
  const held = new Promise((r) => { release = r; });
  let locked;
  const gotLock = new Promise((r) => { locked = r; });
  // Stand-in for an Archive: it holds the lifecycle lock, archives the project, then commits.
  const archive = db.$transaction(async (tx) => {
    await tx.$queryRawUnsafe(PROJECT_LOCK_SQL, q.id);
    locked();
    await held;
    await tx.project.update({ where: { id: q.id }, data: { stage: "archived", archivedAt: new Date() } });
  }, { timeout: 10_000 });
  await gotLock;
  const t0 = Date.now();
  const waiting = store.exclusive((s) => s.holdLifecycle(q.id));
  setTimeout(() => release(), 300);
  assert.equal(await waiting, false, "it waited for the Archive and saw it");
  await archive;
  assert.ok(Date.now() - t0 >= 250, "blocked while the Archive held the lock");
  const fresh = await db.project.create({ data: { slug: `${slug}-b`, name: slug, stage: "building" } });
  assert.equal(await store.exclusive((s) => s.holdLifecycle(fresh.id)), true);
});
