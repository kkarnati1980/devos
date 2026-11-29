// DEVOS-112 follow-up (M2.5-b2, docs/modules/M2.5.md "M2.5-b2 follow-up: the sweep's queries on Postgres"):
// the teardown sweep's production queries (listDue, unspentGrant, Keep archived's conditional update) against real
// Postgres, through the exact code `buildTeardownSweep` uses (`teardownSweepQueries`).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { teardownSweepQueries } from "../dist/teardown-runtime.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const q = teardownSweepQueries(db, 5000);
const DAY = 86_400_000;
const mk = async (data) => {
  const slug = `m25b2q-${randomBytes(4).toString("hex")}`;
  return db.project.create({ data: { slug, name: `Project ${slug}`, ...data } });
};
const card = (projectId) =>
  db.approval.create({ data: { projectId, gate: "purge", action: "teardown.purge", target: `project:${projectId}`, reason: "test purge card" } });
/** β1: a purge card KK rejected, raised at `createdAt`. */
const rejected = (projectId, createdAt) =>
  db.approval.create({ data: { projectId, gate: "purge", action: "teardown.purge", target: `project:${projectId}`, reason: "test purge card", status: "rejected", decidedAt: createdAt, createdAt } });
const grant = (approvalId, projectId, data) =>
  db.approvalGrant.create({ data: { approvalId, projectId, scopeAction: "teardown.purge", issuedBy: "kk:test", expiresAt: new Date(Date.now() + DAY), ...data } });

test("listDue: only archived projects whose purge_after has passed, oldest first, with the row shape the sweep reads", async () => {
  // A fixed far-future "now" keeps the rows of other tests on the shared database out of the comparison: only rows
  // made here sit between base and now.
  const base = new Date(Date.UTC(2099, 0, 1));
  const now = new Date(base.getTime() + 10 * DAY);
  const at = (d) => new Date(base.getTime() + d * DAY);
  const older = await mk({ stage: "archived", archivedAt: at(-30), purgeAfter: at(2) });
  const newer = await mk({ stage: "archived", archivedAt: at(-20), purgeAfter: at(5) });
  const exact = await mk({ stage: "archived", archivedAt: at(-10), purgeAfter: now });
  const notYet = await mk({ stage: "archived", archivedAt: at(-5), purgeAfter: at(11) });
  const notArchived = await mk({ stage: "building", purgeAfter: at(1) });
  const noDate = await mk({ stage: "archived", archivedAt: at(-1) });

  const mine = new Set([older, newer, exact, notYet, notArchived, noDate].map((p) => p.id));
  // Codex PR199-r1 (low): a fixed 1,000-row page could miss these fixtures on a reused database with more earlier due
  // rows. The page is now every due row the database holds at `now` (counted with the query's own filter), plus one.
  const dueCount = await db.project.count({ where: { stage: "archived", purgeAfter: { lte: now } } });
  const all = await q.listDue(now, dueCount + 1);
  // Exact while this file runs alone on its database (CI: one Postgres per job, --test-concurrency=1).
  assert.equal(all.length, dueCount, "the page holds every due row");
  const due = all.filter((p) => mine.has(p.id));
  assert.deepEqual(due.map((p) => p.id), [older.id, newer.id, exact.id], "purge_after <= now (inclusive), ascending");
  for (const p of [notYet, notArchived, noDate]) assert.ok(!due.some((d) => d.id === p.id), p.slug);
  assert.deepEqual(due[0], { id: older.id, slug: older.slug, stage: "archived", purgeAfter: at(2), archivedAt: at(-30) });

  // The page limit is applied in the query, after the ordering.
  const page = await q.listDue(now, 1);
  assert.equal(page.length, 1);
  assert.equal(page[0].id, all[0].id, "the first page holds the oldest due row");
});

test("unspentGrant: an unrevoked, unexpired, unused grant of that card only; a used, revoked or expired grant is not", async () => {
  const p = await mk({ stage: "archived", archivedAt: new Date(), purgeAfter: new Date() });
  const now = new Date();
  const none = await card(p.id);
  assert.equal(await q.unspentGrant(none.id, now), null, "no grant at all");

  const c = await card(p.id);
  await grant(c.id, p.id, { uses: 1, maxUses: 1 });
  await grant(c.id, p.id, { revokedAt: now });
  // The database requires expires_at > issued_at (approval_grant_expiry), so past grants get an earlier issued_at.
  // A zero-use grant cannot exist (approval_grant_uses: max_uses >= 1); the code's maxUses check is defence in depth.
  const issuedAt = new Date(now.getTime() - DAY);
  await grant(c.id, p.id, { issuedAt, expiresAt: new Date(now.getTime() - 1000) });
  await grant(c.id, p.id, { issuedAt, expiresAt: now }); // expires_at > now is strict
  assert.equal(await q.unspentGrant(c.id, now), null, "used, revoked, expired and expiring-now grants are all spent");

  const good = await grant(c.id, p.id, {});
  assert.equal(await q.unspentGrant(c.id, now), good.id);
  const other = await card(p.id);
  assert.equal(await q.unspentGrant(other.id, now), null, "another card's grant is never returned");
});

test("design note 8: grantUsed is true for a used grant whatever its expiry or revocation, false for an unused or unknown one", async () => {
  const p = await mk({ stage: "archived", archivedAt: new Date(), purgeAfter: new Date() });
  const now = new Date();
  const c = await card(p.id);
  const used = await grant(c.id, p.id, { uses: 1, maxUses: 1 });
  const usedRevoked = await grant(c.id, p.id, { uses: 1, maxUses: 1, revokedAt: now });
  const unused = await grant(c.id, p.id, {});
  const revoked = await grant(c.id, p.id, { revokedAt: now });
  assert.equal(await q.grantUsed(used.id), true);
  assert.equal(await q.grantUsed(usedRevoked.id), true);
  assert.equal(await q.grantUsed(unused.id), false);
  assert.equal(await q.grantUsed(revoked.id), false, "revoked before any use: not used");
  assert.equal(await q.grantUsed("99999999-0000-4000-8000-000000000000"), false, "unknown id");
});

test("design note 11 (Codex PR265-r2): grantMaxUses reads the grant's issued use count; null for an unknown id", async () => {
  const p = await mk({ stage: "archived", archivedAt: new Date(), purgeAfter: new Date() });
  const c = await card(p.id);
  const one = await grant(c.id, p.id, { maxUses: 1 });
  const legacy = await grant(c.id, p.id, { maxUses: 3 });
  assert.equal(await q.grantMaxUses(one.id), 1);
  assert.equal(await q.grantMaxUses(legacy.id), 3);
  assert.equal(await q.grantMaxUses("99999999-0000-4000-8000-000000000000"), null);
});

test("design note 12 (Codex PR265-r3): unspentGrant never returns a legacy multi-use purge grant", async () => {
  const p = await mk({ stage: "archived", archivedAt: new Date(), purgeAfter: new Date() });
  const c = await card(p.id);
  await grant(c.id, p.id, { maxUses: 3 });
  assert.equal(await q.unspentGrant(c.id, new Date()), null, "only a legacy grant: not usable");
  const one = await grant(c.id, p.id, { maxUses: 1 });
  assert.equal(await q.unspentGrant(c.id, new Date()), one.id);
});

test("keepArchived: moves purge_after only from the expected value, once, with one audit row; a stale value or a restored project changes nothing", async () => {
  const from = new Date(Date.UTC(2030, 5, 1));
  const to = new Date(from.getTime() + 30 * DAY);
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  // β1: the card is a rejection of this archive (raised at purge_after, after archived_at).
  const c = await rejected(p.id, from);
  const audit = () => db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } });
  const purgeAfter = async (id) => (await db.project.findUnique({ where: { id }, select: { purgeAfter: true } })).purgeAfter;

  assert.equal(await q.keepArchived(p.id, from, to, c.id), true);
  assert.deepEqual(await purgeAfter(p.id), to);
  const ev = await audit();
  assert.equal(ev.length, 1);
  assert.equal(String(ev[0].actor), "system");
  assert.equal(ev[0].summary, "Kept archived another 30 days (purge card rejected)");
  // β2 (design note 2): the keep row also lists the closed period's cards by id (here only `c`).
  assert.deepEqual(ev[0].details, { approvalId: c.id, purgeAfter: to.toISOString(), usedUp: [c.id] });

  assert.equal(await q.keepArchived(p.id, from, new Date(to.getTime() + 30 * DAY), c.id), false, "a repeat from the old value is a no-op");
  assert.deepEqual(await purgeAfter(p.id), to);
  assert.equal((await audit()).length, 1, "a no-op writes no audit row");

  const restored = await mk({ stage: "building", purgeAfter: from });
  assert.equal(await q.keepArchived(restored.id, from, to, c.id), false, "a project no longer archived is not moved");
  assert.deepEqual(await purgeAfter(restored.id), from);
});

test("β1 (pre-review low 1 of #254): keepArchived moves nothing on a retired rejection, one from before the archive, or a card that is not rejected", async () => {
  const from = new Date(Date.UTC(2030, 7, 1));
  const to = new Date(from.getTime() + 30 * DAY);
  const archivedAt = new Date(from.getTime() - 30 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: from });
  const purgeAfter = async () => (await db.project.findUnique({ where: { id: p.id }, select: { purgeAfter: true } })).purgeAfter;
  // Retired by an Archive (its `teardown.archive_retired_cards` row), though dated inside the period.
  const old = await rejected(p.id, new Date(from.getTime() + 1000));
  await db.auditEvent.create({ data: { actor: "system", action: "teardown.archive_retired_cards", summary: "test", projectId: p.id, details: { retired: [old.id] } } });
  assert.equal(await q.keepArchived(p.id, from, to, old.id), false, "a retired rejection never moves purge_after");
  const before = await rejected(p.id, new Date(archivedAt.getTime() - 1));
  assert.equal(await q.keepArchived(p.id, from, to, before.id), false, "a rejection raised before this archive never moves it");
  const open = await card(p.id);
  assert.equal(await q.keepArchived(p.id, from, to, open.id), false, "a card that is not rejected never moves it");
  assert.deepEqual(await purgeAfter(), from);
  assert.equal((await db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } })).length, 0, "and writes no audit row");
  const good = await rejected(p.id, new Date(from.getTime() + 2000));
  assert.equal(await q.keepArchived(p.id, from, to, good.id), true, "this archive's rejection still moves it");
  assert.deepEqual(await purgeAfter(), to);
});

test("keepArchived: a failed audit insert rolls the purge_after move back", async () => {
  const from = new Date(Date.UTC(2031, 0, 1));
  const p = await mk({ stage: "archived", archivedAt: from, purgeAfter: from });
  const c = await rejected(p.id, from);
  // The audit insert is made to fail inside the same real transaction: the transaction client is wrapped so that
  // only auditEvent.create throws, after the real project update has run.
  const failing = {
    $transaction: (fn, opts) =>
      db.$transaction((t) => fn(new Proxy(t, { get: (o, k) => (k === "auditEvent" ? { create: async () => { throw new Error("audit down"); } } : o[k]) })), opts),
  };
  const qf = teardownSweepQueries(failing, 5000);
  await assert.rejects(qf.keepArchived(p.id, from, new Date(from.getTime() + 30 * DAY), c.id), /audit down/);
  const row = await db.project.findUnique({ where: { id: p.id }, select: { purgeAfter: true } });
  assert.deepEqual(row.purgeAfter, from, "the update is rolled back with the failed audit insert");
  assert.equal((await db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } })).length, 0);
});

test("β2 (design note 2, #255 pre-review low 5): keepCandidates picks this period's oldest unused rejection however many retired or used ones sort ahead; keepArchived uses the period up by id", async () => {
  const from = new Date(Date.UTC(2031, 3, 1));
  const archivedAt = new Date(from.getTime() - 30 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: from });
  const retiredIds = [];
  for (let i = 0; i < 60; i++) retiredIds.push((await rejected(p.id, new Date(from.getTime() + 400 * DAY + i))).id);
  await db.auditEvent.create({ data: { actor: "system", action: "teardown.archive_retired_cards", summary: "test", projectId: p.id, details: { retired: retiredIds } } });
  await rejected(p.id, new Date(archivedAt.getTime() - 1)); // before this archive
  await rejected(p.id, new Date(from.getTime() - 1)); // an early ask's rejection, before purge_after
  const real = await rejected(p.id, new Date(from.getTime() + 1000));
  const later = await rejected(p.id, new Date(from.getTime() + 2000));
  const to = new Date(from.getTime() + 30 * DAY);
  // Present at keep time and dated inside the next period (an app clock that ran ahead): used up by `keepArchived`.
  const ahead = await rejected(p.id, new Date(to.getTime() + 1000));
  // Codex PR199-r1: the page is sized from a count, so other tests' rows on the shared database never push this one off.
  const mine = async () => {
    const n = await db.project.count({ where: { stage: "archived", purgeAfter: { not: null } } });
    return (await q.keepCandidates("00000000-0000-0000-0000-000000000000", n + 1)).filter((r) => r.projectId === p.id);
  };
  const [row] = await mine();
  assert.equal(row.approvalId, real.id, "the period's oldest eligible rejection, not a retired one dated ahead");
  assert.deepEqual(row.purgeAfter, from);
  assert.deepEqual(row.createdAt, new Date(from.getTime() + 1000));
  // The cursor: a project id at or after this one is left out.
  const n = await db.project.count({ where: { stage: "archived", purgeAfter: { not: null } } });
  assert.equal((await q.keepCandidates(p.id, n + 1)).filter((r) => r.projectId === p.id).length, 0);

  assert.equal(await q.keepArchived(p.id, from, to, real.id), true);
  const [ev] = await db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } });
  assert.ok(ev.details.usedUp.includes(real.id) && ev.details.usedUp.includes(later.id), "every card of the closed period is used up by id");
  assert.ok(ev.details.usedUp.includes(retiredIds[0]), "including retired ones dated ahead (the list is by period, not eligibility)");
  // The card dated inside the new period was present at keep time, so `keepArchived` used it up by id (design note 2).
  assert.ok(ev.details.usedUp.includes(ahead.id), "a card dated after the new purge_after is used up too");
  assert.equal((await mine()).length, 0, "a used-up rejection is never a candidate, however its created_at sorts");
  assert.equal(await q.keepArchived(p.id, to, new Date(to.getTime() + 30 * DAY), ahead.id), false, "and never moves purge_after");
  assert.equal(await q.keepArchived(p.id, to, new Date(to.getTime() + 30 * DAY), real.id), false, "a used rejection never moves it twice");
  const fresh = await rejected(p.id, new Date(to.getTime() + 2000));
  assert.equal((await mine())[0]?.approvalId, fresh.id, "a new rejection of the new period is the next candidate");
  // A keep row from before β2 (no `usedUp`) names a rejection only by `approvalId`: that id rule alone excludes it.
  await db.auditEvent.create({ data: { actor: "system", action: "teardown.keep_archived", summary: "test", projectId: p.id, details: { approvalId: fresh.id, purgeAfter: to.toISOString() } } });
  assert.equal((await mine()).length, 0, "a rejection named by a keep row's approvalId is never a candidate");
  assert.equal(await q.keepArchived(p.id, to, new Date(to.getTime() + 30 * DAY), fresh.id), false, "and never moves purge_after");
});

test("β3 (b5b decision 3): keepArchived computes the new date in Postgres, under the lock: greatest(purge_after, db now) + 30 days, never before the caller's `to`", async () => {
  // purge_after passed a week ago; KK's rejection is today. The caller's `to` is purge_after + 30 days (an app clock a
  // week behind would compute that); the stored date is the database clock's now + 30 days, later.
  const from = new Date(Date.now() - 7 * DAY);
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  const c = await rejected(p.id, new Date(from.getTime() + 1000));
  const to = new Date(from.getTime() + 30 * DAY);
  const t0 = (await db.$queryRaw`SELECT clock_timestamp() AS t`)[0].t.getTime();
  assert.equal(await q.keepArchived(p.id, from, to, c.id), true);
  const t1 = (await db.$queryRaw`SELECT clock_timestamp() AS t`)[0].t.getTime();
  const row = await db.project.findUnique({ where: { id: p.id }, select: { purgeAfter: true } });
  assert.ok(row.purgeAfter.getTime() >= t0 - 1 + 30 * DAY && row.purgeAfter.getTime() <= t1 + 30 * DAY, "the database clock's now + 30 days");
  const ms = (await db.$queryRaw`SELECT (purge_after = date_trunc('milliseconds', purge_after)) AS w FROM project WHERE id = ${p.id}::uuid`)[0];
  assert.equal(ms.w, true, "whole milliseconds");
  const [ev] = await db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } });
  assert.equal(ev.details.purgeAfter, row.purgeAfter.toISOString(), "the audit row names the date the row holds");
  // A caller's `to` later than that is kept (the move only ever keeps the project archived longer).
  const p2 = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  const c2 = await rejected(p2.id, new Date(from.getTime() + 1000));
  const far = new Date(Date.now() + 90 * DAY);
  assert.equal(await q.keepArchived(p2.id, from, far, c2.id), true);
  assert.deepEqual((await db.project.findUnique({ where: { id: p2.id }, select: { purgeAfter: true } })).purgeAfter, far);
});
