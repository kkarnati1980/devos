// M2.5-b5a (DEVOS-255, docs/modules/M2.5.md "M2.5-b5a"): the guarded purge-card raise against real Postgres. One
// transaction takes the project's lifecycle lock (the same key Archive, Restore and Purge hold as a session lock),
// re-reads the row (since β3 the due check and the card's date on the database clock, b5b decision 1) and writes the card
// only if the row is still the archive the caller read.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { createDb } from "@devos/db";
import { Approvals, PrismaApprovalStore } from "../dist/approvals.js";
import { purgeCard, purgeStoppedCard, STOP_REPLACED_REASON } from "../dist/teardown-sweep.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const DAY = 86_400_000;
// The app clock is pinned far in the past (a clock moved back). Since β3 (b5b decision 1) the guarded raise ignores it:
// the database clock runs the due check and dates the card. A clock behind the archive is now the database clock behind an
// archive the app clock stamped ahead before β3 (`aheadArchive` below); design note 6(a) refuses that, never floors.
const APP_NOW = Date.parse("2001-01-01T00:00:00Z");
const approvals = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => APP_NOW });

const mk = async (data) => {
  const slug = `m25b5a-${randomBytes(4).toString("hex")}`;
  return db.project.create({ data: { slug, name: `Project ${slug}`, ...data } });
};
const cardsOf = (projectId) => db.approval.findMany({ where: { projectId, action: "teardown.purge" } });

const dbNow = async () => (await db.$queryRaw`SELECT clock_timestamp() AS t`)[0].t.getTime();
// An archive the app clock stamped a day ahead of Postgres before β3: the database clock is behind it.
const aheadArchive = () => new Date(Date.now() + DAY);

test("β3 (b5b decision 1): an archived, due row gets one card, dated by the database clock alone, in whole ms", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const purgeAfter = new Date(Date.now() - DAY);
  // The app clock is 5 minutes ahead; the card is dated by Postgres, not by it (was Codex PR242-r4's app clock).
  const appNow = Date.now() + 5 * 60_000;
  const ahead = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => appNow });
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  const t0 = await dbNow();
  const c = await ahead.raiseGuardedCard(purgeCard(p, { github: 1 }), { projectId: p.id, archivedAt, due: true });
  const t1 = await dbNow();
  assert.equal(typeof c.id, "string");
  assert.ok(c.createdAt.getTime() >= t0 - 1 && c.createdAt.getTime() <= t1, "a daily card: the database clock");
  assert.notEqual(c.createdAt.getTime(), appNow);
  const ms = (await db.$queryRaw`SELECT (created_at = date_trunc('milliseconds', created_at)) AS w FROM approval WHERE id = ${c.id}::uuid`)[0];
  assert.equal(ms.w, true, "whole milliseconds, as archived_at");
  // Under the app clock pinned to 2001 an early ask is still dated by Postgres, in this archive (no floor is needed).
  const early = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + DAY) });
  const e = await approvals.raiseGuardedCard(purgeCard(early, {}), { projectId: early.id, archivedAt, due: false });
  assert.ok(e.createdAt.getTime() >= t0 - 1, "the 2001 app clock dates nothing");
  assert.ok(e.createdAt.getTime() >= archivedAt.getTime(), "inside this archive");
  // Design note 6(a): with the database clock behind the archive (stamped ahead before β3), no card at all, floored or not.
  const behind = aheadArchive();
  const b = await mk({ stage: "archived", archivedAt: behind, purgeAfter: new Date(behind.getTime() + 30 * DAY) });
  assert.deepEqual(await ahead.raiseGuardedCard(purgeCard(b, {}), { projectId: b.id, archivedAt: behind, due: false }), { refused: "clock-behind-archive" });
  assert.equal((await cardsOf(b.id)).length, 0);
  assert.equal((await cardsOf(p.id)).length, 1);
  // A second guarded raise dedupes onto the pending card, as raiseCard does.
  const again = await ahead.raiseGuardedCard(purgeCard(p, { github: 1 }), { projectId: p.id, archivedAt, due: true });
  assert.equal(again.id, c.id);
  assert.equal((await cardsOf(p.id)).length, 1);
});

test("β3 (b5b decision 1, replaces Codex PR242-r4's app clock): the due check runs on the database clock that dates the card", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  // `approvals` runs at 2001, but purge_after (yesterday at the database clock) has passed in Postgres: due.
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const c = await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true });
  assert.equal(typeof c.id, "string");
  assert.ok(c.createdAt.getTime() >= p.purgeAfter.getTime(), "a daily card is dated at or after purge_after on one clock");
  // An app clock a day ahead never makes a row due that Postgres sees as not yet due (purge_after an hour from now).
  const ahead = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => Date.now() + DAY });
  const q = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 3_600_000) });
  assert.deepEqual(await ahead.raiseGuardedCard(purgeCard(q, {}), { projectId: q.id, archivedAt, due: true }), { refused: "not-due" });
  assert.equal((await cardsOf(q.id)).length, 0);
});

test("refusals write nothing: not archived, another archive, not yet due, missing project", async () => {
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const building = await mk({ stage: "building" });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(building, {}), { projectId: building.id, archivedAt, due: false }), { refused: "not_archived" });
  const rearchived = await mk({ stage: "archived", archivedAt: new Date(archivedAt.getTime() + 1000), purgeAfter: new Date(Date.now() - DAY) });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(rearchived, {}), { projectId: rearchived.id, archivedAt, due: true }), { refused: "archive-changed" });
  const kept = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 30 * DAY) });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(kept, {}), { projectId: kept.id, archivedAt, due: true }), { refused: "not-due" });
  // The early ask (due: false) on the same row raises.
  assert.equal(typeof (await liveApprovals.raiseGuardedCard(purgeCard(kept, {}), { projectId: kept.id, archivedAt, due: false })).id, "string");
  for (const p of [building, rearchived]) assert.equal((await cardsOf(p.id)).length, 0, p.slug);
  const ghost = { id: "99999999-2222-4333-8444-555555555555", slug: "ghost" };
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(ghost, {}), { projectId: ghost.id, archivedAt, due: false }), { refused: "project-not-found" });
});

test("the raise waits for the session lifecycle lock and sees the purge that held it: no card", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    // The purge's session lock (packages/provision LOCK_SQL).
    await holder.query("SELECT pg_advisory_lock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    let settled = false;
    const raising = approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true }).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(settled, false, "the raise waits on the lock");
    await holder.query("UPDATE project SET stage = 'purged' WHERE id = $1::uuid", [p.id]);
    await holder.query("SELECT pg_advisory_unlock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    assert.deepEqual(await raising, { refused: "not_archived" });
    assert.equal((await cardsOf(p.id)).length, 0);
  } finally {
    await holder.end();
  }
});

test("Codex PR242-r1: an archive that differs from the snapshot only below the millisecond is refused", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  // Same millisecond, 400 microseconds later: another archive the JS snapshot cannot tell apart.
  await db.$executeRaw`UPDATE project SET archived_at = archived_at + interval '400 microseconds' WHERE id = ${p.id}::uuid`;
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true }), { refused: "archive-changed" });
  assert.equal((await cardsOf(p.id)).length, 0);
});

test("Codex PR242-r6: a Keep archived update in flight during the raise is waited for and read: not-due, no card", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const appNow = Date.now() + 60_000;
  const ahead = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => appNow });
  const keeper = new pg.Client({ connectionString: url });
  await keeper.connect();
  try {
    // Keep archived's update (teardown-runtime keepArchived), which takes no lifecycle lock, open but not committed.
    await keeper.query("BEGIN");
    await keeper.query("UPDATE project SET purge_after = now() + interval '30 days' WHERE id = $1::uuid", [p.id]);
    let settled = false;
    const raising = ahead.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true }).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(settled, false, "the raise waits on the row Keep archived is updating");
    await keeper.query("COMMIT");
    assert.deepEqual(await raising, { refused: "not-due" });
    assert.equal((await cardsOf(p.id)).length, 0);
  } finally {
    await keeper.end();
  }
});

test("Codex PR242-r7: the raise's row lock does not block a foreign-key check (FOR KEY SHARE) on the project", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const appNow = Date.now() + 60_000;
  const ahead = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => appNow });
  const other = new pg.Client({ connectionString: url });
  await other.connect();
  try {
    // What an audit_event insert's foreign-key check takes on the project row, held open during the raise.
    await other.query("BEGIN");
    await other.query("SELECT 1 FROM project WHERE id = $1::uuid FOR KEY SHARE", [p.id]);
    const c = await ahead.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true });
    assert.equal(typeof c.id, "string", "the raise is not blocked by the key-share lock");
    await other.query("COMMIT");
  } finally {
    await other.end();
  }
});

test("DEVOS-254 decision 34: with reuseSince, an approved card raised in the window is returned under the lock, never doubled", async () => {
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  // A pinned app clock in this archive (design note 6(a): a clock behind the archive raises and reuses nothing).
  const T = Date.now();
  const pinned = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => T });
  const since = new Date(T - 60_000);
  // KK's earlier ask, already approved (a purge card needs its confirmation hash), inside the window.
  const asked = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "asked", status: "approved", decidedAt: new Date(), decidedBy: "kk", confirmationHash: "h", createdAt: new Date(T) } });
  const got = await pinned.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, reuseSince: since });
  assert.equal(got.id, asked.id);
  assert.equal((await cardsOf(p.id)).length, 1, "no second card");
  // Outside the window the approved card is not reused: a new pending card is raised, as every other caller gets.
  const fresh = await pinned.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, reuseSince: new Date(T + 1) });
  assert.notEqual(fresh.id, asked.id);
  assert.equal((await cardsOf(p.id)).length, 2);
});

// M2.5-b5e: a live app clock, so a card is raised in the row's current archive (only such a card is bound, decision 21).
const liveApprovals = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => Date.now() });

test("M2.5-b5e decision 21 (Codex PR244-r6): a probe cycle's card is bound by id in the raise's transaction, and kept across a restore and re-archive", async () => {
  const { bindProbeCycleCard, probeCycleCard } = await import("../dist/provision-probe-purge.js");
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  assert.equal(await probeCycleCard(db, p.id, 7, 5000), null);
  const a = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, bindCycle: 7 });
  assert.equal(typeof a.id, "string");
  assert.equal(await probeCycleCard(db, p.id, 7, 5000), a.id, "bound in the raise's own transaction");
  assert.equal(await probeCycleCard(db, p.id, 8, 5000), null, "another cycle has no card");
  // KK restores and archives again; his raw re-archive moves archived_at, so a plain guarded raise is refused.
  const later = new Date(archivedAt.getTime() + 60_000);
  await db.project.update({ where: { id: p.id }, data: { archivedAt: later } });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false }), { refused: "archive-changed" });
  // The cycle's raise returns its bound card under the lock whatever the archive now is: never a second card.
  const again = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt: later, due: false, bindCycle: 7 });
  assert.equal(again.id, a.id);
  assert.equal((await cardsOf(p.id)).length, 1);
  // An adopted card is bound under the lifecycle lock; the first binding wins.
  assert.equal(await bindProbeCycleCard(db, p.id, 9, a.id, 5000), a.id);
  assert.equal(await bindProbeCycleCard(db, p.id, 9, "11111111-2222-4333-8444-555555555555", 5000), a.id);
  assert.equal(await bindProbeCycleCard(db, p.id, 7, "11111111-2222-4333-8444-555555555555", 5000), a.id);
  const rows = await db.auditEvent.findMany({ where: { projectId: p.id, action: "provision.probe_cycle_card" } });
  assert.equal(rows.length, 2, "one binding row per cycle");
  // A bad cycle number is refused before any write.
  await assert.rejects(liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt: later, due: false, bindCycle: 0 }), /invalid-input/);
  await assert.rejects(bindProbeCycleCard(db, p.id, 1.5, a.id, 5000), /probe-card-no-cycle/);
});

test("M2.5-b5e decision 21: a reuse is bound in the raise's transaction, only for a card of the current archive; a foreign id is never bound", async () => {
  const { bindProbeCycleCard, probeCycleCard } = await import("../dist/provision-probe-purge.js");
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  // A card dated before archived_at (once an early ask under the 2001 app clock; design note 6(a) now refuses that raise,
  // so it is written directly): a reuse of it is not bound.
  const now = liveApprovals;
  const old = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "before the archive", createdAt: new Date(APP_NOW) } });
  // Without a cycle, decision 34's window is unchanged and reaches the earlier card.
  assert.equal((await now.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, reuseSince: new Date(0) })).id, old.id, "decision 34 reuse");
  // Codex PR245-r1: a cycle raise never reuses an unbound card from before the current archive (here expired, as the
  // probe's expireStale leaves it); it raises a new card in this archive and binds it.
  await db.approval.update({ where: { id: old.id }, data: { status: "expired", decidedAt: new Date(), decidedBy: "system" } });
  const cyc = await now.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, bindCycle: 3, reuseSince: new Date(0) });
  assert.notEqual(cyc.id, old.id);
  assert.ok(cyc.createdAt.getTime() >= archivedAt.getTime());
  assert.equal(await probeCycleCard(db, p.id, 3, 5000), cyc.id);
  // A card of the current archive found by the reuse window is bound in the same transaction.
  // (any status: rejected here, so the pending-twin dedupe cannot be what returns it).
  await db.approval.update({ where: { id: cyc.id }, data: { status: "rejected", decidedAt: new Date(), decidedBy: "kk" } });
  const r2 = await now.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, bindCycle: 4, reuseSince: new Date(0) });
  assert.equal(r2.id, cyc.id);
  assert.equal(await probeCycleCard(db, p.id, 4, 5000), cyc.id);
  assert.equal((await cardsOf(p.id)).length, 2, "no new card");
  // An id that is not this project's purge card is refused, and nothing is written.
  const other = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  const foreign = await now.raiseGuardedCard(purgeCard(other, {}), { projectId: other.id, archivedAt, due: false });
  await assert.rejects(bindProbeCycleCard(db, p.id, 5, foreign.id, 5000), /probe-card-bind-invalid/);
  await assert.rejects(bindProbeCycleCard(db, p.id, 5, "11111111-2222-4333-8444-555555555555", 5000), /probe-card-bind-invalid/);
  assert.equal(await probeCycleCard(db, p.id, 5, 5000), null);
  // Codex PR245-r2: a card found before the lock, then made an earlier archive's by a re-archive, is never bound.
  await db.project.update({ where: { id: p.id }, data: { archivedAt: new Date() } });
  await assert.rejects(bindProbeCycleCard(db, p.id, 6, cyc.id, 5000), /probe-card-stale/);
  await db.project.update({ where: { id: p.id }, data: { stage: "building", archivedAt: null } });
  await assert.rejects(bindProbeCycleCard(db, p.id, 6, cyc.id, 5000), /probe-card-stale/);
  assert.equal(await probeCycleCard(db, p.id, 6, 5000), null);
});

test("M2.5-b5e decision 21 item 10 (Codex PR245-r4): a cycle raise never commits a card without its binding", async () => {
  const { probeCycleCard } = await import("../dist/provision-probe-purge.js");
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  // β3: the database clock is behind an archive stamped ahead before β3: a cycle raise is refused before any write.
  const behind = aheadArchive();
  const b = await mk({ stage: "archived", archivedAt: behind, purgeAfter: new Date(behind.getTime() + 30 * DAY) });
  assert.deepEqual(await liveApprovals.raiseGuardedCard(purgeCard(b, {}), { projectId: b.id, archivedAt: behind, due: false, bindCycle: 11 }), { refused: "clock-behind-archive" });
  assert.equal((await cardsOf(b.id)).length, 0, "no card");
  assert.equal(await probeCycleCard(db, b.id, 11, 5000), null);
  // Under the app clock pinned to 2001 the cycle raise is no longer refused: the database clock dates it in this archive.
  const p2 = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  const c2 = await approvals.raiseGuardedCard(purgeCard(p2, {}), { projectId: p2.id, archivedAt, due: false, bindCycle: 12 });
  assert.ok(c2.createdAt.getTime() >= archivedAt.getTime());
  assert.equal(await probeCycleCard(db, p2.id, 12, 5000), c2.id, "bound in its own transaction");
  // A pending card from before the archive (an earlier archive's card; design note 6(a) refuses a behind-clock raise, so
  // it is written directly): the cycle raise would dedupe onto it and could not bind it, so the whole transaction rolls back.
  const old = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "earlier archive", createdAt: new Date(archivedAt.getTime() - DAY) } });
  const audits = () => db.auditEvent.count({ where: { projectId: p.id } });
  const before = await audits();
  await assert.rejects(liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, bindCycle: 11 }), /cycle-card-unbound/);
  assert.equal(await audits(), before, "the raise's audit rows are rolled back too");
  const cards = await cardsOf(p.id);
  assert.deepEqual(cards.map((c) => [c.id, c.status]), [[old.id, "pending"]], "nothing new committed");
  assert.equal(await probeCycleCard(db, p.id, 11, 5000), null);
  // Once it is expired (the probe's expireStale), the cycle raise raises a new card in this archive and binds it.
  await db.approval.update({ where: { id: old.id }, data: { status: "expired", decidedAt: new Date(), decidedBy: "system" } });
  const c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, bindCycle: 11 });
  assert.equal(await probeCycleCard(db, p.id, 11, 5000), c.id);
});

test("M2.5-b5b-1 decision 27: a new purge card records the main ledger head and the database clock in its raise's transaction, once", async () => {
  const { probeCardOutcome } = await import("../dist/provision-probe-purge.js");
  const head = async () => Number((await db.$queryRaw`SELECT coalesce(max(seq), 0)::int AS s FROM policy_decision WHERE chain = 'main'`)[0].s);
  const records = (projectId) => db.auditEvent.findMany({ where: { projectId, action: "teardown.purge_card_raise" } });
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  const before = await head();
  const dbBefore = Date.now();
  const c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
  let rows = await records(p.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.cardId, c.id);
  assert.ok(Number.isSafeInteger(rows[0].details.seqAtRaise) && rows[0].details.seqAtRaise >= before && rows[0].details.seqAtRaise <= await head(), "the main ledger head at the raise");
  // The database clock (here close to the live app clock; never read from it).
  assert.ok(Math.abs(Date.parse(rows[0].details.raisedAtDb) - dbBefore) < 10 * 60_000, rows[0].details.raisedAtDb);
  // A guarded raise that dedupes onto the pending card writes no second record.
  assert.equal((await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false })).id, c.id);
  assert.equal((await records(p.id)).length, 1);
  // A plain raise (KK's early ask) of a purge card on another project records its own; a non-purge card never does.
  const q = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  const plain = await approvals.raiseCard(purgeCard(q, {}));
  rows = await records(q.id);
  assert.deepEqual(rows.map((r) => r.details.cardId), [plain.id]);
  await approvals.raiseCard({ gate: "decision", action: "deploy.app", target: `project:${q.id}`, reason: "a decision", projectId: q.id });
  assert.equal((await records(q.id)).length, 1);
  // The probe's read of that record, on Postgres: the age is measured on the database clock, and a purged row with an
  // approved card but no purge decision after `seqAtRaise` is no proof.
  await db.approval.update({ where: { id: c.id }, data: { status: "approved", decidedAt: new Date(), decidedBy: "kk", confirmationHash: "h" } });
  await db.project.update({ where: { id: p.id }, data: { stage: "purged" } });
  const o = await probeCardOutcome(db, p.id, c.id, 5000);
  assert.equal(o.card, "approved");
  assert.equal(o.byCard, false);
  assert.ok(typeof o.raisedAgoMs === "number" && o.raisedAgoMs >= 0 && o.raisedAgoMs < 10 * 60_000, String(o.raisedAgoMs));
  // A card with no raise record (raised before this version) has no age and no proof.
  await db.auditEvent.deleteMany({ where: { projectId: p.id, action: "teardown.purge_card_raise" } });
  assert.equal((await records(p.id)).length, 0);
  let none = await probeCardOutcome(db, p.id, c.id, 5000);
  assert.deepEqual([none.raisedAgoMs, none.byCard], [null, false]);
  // A malformed record (not written by this version) is no record: the read never fails on its cast.
  // Codex PR247-r1: including a time that only looks like one (30 Feb), which a timestamptz cast would reject.
  for (const details of [{ seqAtRaise: 1.5, raisedAtDb: "not-a-time" }, { seqAtRaise: 1e10, raisedAtDb: "2026-02-30T12:00:00Z" }, { seqAtRaise: "0", raisedAtDb: new Date().toISOString() }]) {
    await db.auditEvent.deleteMany({ where: { projectId: p.id, action: "teardown.purge_card_raise" } });
    await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.purge_card_raise", summary: "malformed", details: { cardId: c.id, ...details } } });
    none = await probeCardOutcome(db, p.id, c.id, 5000);
    assert.deepEqual([none.raisedAgoMs, none.byCard], [null, false], JSON.stringify(details));
  }
});

// DEVOS-255 M2.5-b5b-2a-1a-α (design note 5): the retirement readers and the r4 stale-twin expiry, on a live app clock
// (on main the app clock still dates cards and runs the due check; part β moves both to the database clock).
const live = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => Date.now() });

test("M2.5-b5b decision 15 (Codex PR244-r3): a card an Archive retired is never reused or looked up as this cycle's, however its time sorts", async () => {
  const { probeExistingCard } = await import("../dist/provision-probe-purge.js");
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  const since = new Date(Date.now() - 60_000);
  // An earlier archive's approved card, stamped by an app clock ahead of Postgres, and retired by the later Archive.
  const old = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "old", status: "approved", decidedAt: new Date(), decidedBy: "kk", confirmationHash: "h", createdAt: new Date(Date.now() + 10 * 60_000) } });
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { grantsRevoked: 0, cardsExpired: 0, retired: [old.id] } } });
  assert.equal(await probeExistingCard(db, p.id, since, 5000), null, "the probe's lookup skips the retired card");
  const got = await live.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, reuseSince: since });
  assert.notEqual(got.id, old.id, "the guarded raise does not reuse it: a new card is raised for this archive");
  assert.equal(await probeExistingCard(db, p.id, since, 5000), got.id, "the new card is the one the probe tracks");
  // probeCardOutcome: the retired approved card, though it sorts after the tracked one, never stands for it.
  const { probeCardOutcome } = await import("../dist/provision-probe-purge.js");
  const out = await probeCardOutcome(db, p.id, got.id, 5000);
  assert.equal(out.card, "pending", "the tracked card's own status, not the retired card's approval");
  assert.equal(out.decidedAt, null);
  assert.equal((await probeCardOutcome(db, p.id, old.id, 5000)).card, "missing", "a retired card tracked by id reads as missing");
});

test("M2.5-b5b decision 25 (Codex PR246-r3): a card an Archive retired is never bound to a cycle, however its created_at sorts", async () => {
  const { bindProbeCycleCard, probeCycleCard } = await import("../dist/provision-probe-purge.js");
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  // An earlier archive's pending card stamped by an app clock 10 minutes ahead (so after the current archived_at),
  // retired by the later Archive (decision 14): found before the lock, it must not pass the re-check under it.
  const old = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "old", createdAt: new Date(Date.now() + 10 * 60_000) } });
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { grantsRevoked: 0, cardsExpired: 0, retired: [old.id] } } });
  await assert.rejects(bindProbeCycleCard(db, p.id, 21, old.id, 5000), /probe-card-stale/);
  assert.equal(await probeCycleCard(db, p.id, 21, 5000), null, "nothing bound");
  // The guarded cycle raise would dedupe onto it as a pending twin: the whole transaction rolls back.
  const before = await db.auditEvent.count({ where: { projectId: p.id } });
  await assert.rejects(live.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, bindCycle: 22 }), /cycle-card-unbound/);
  assert.equal(await db.auditEvent.count({ where: { projectId: p.id } }), before, "nothing committed");
  assert.equal(await probeCycleCard(db, p.id, 22, 5000), null);
  // A live card of the current archive still binds.
  const liveCard = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "new", status: "rejected", decidedAt: new Date(), decidedBy: "kk", createdAt: new Date(archivedAt.getTime() + 1_000) } });
  assert.equal(await bindProbeCycleCard(db, p.id, 21, liveCard.id, 5000), liveCard.id);
});

test("Codex PR252-r4: an early ask never gets back a pending twin from an earlier archive; the twin is expired and a fresh card is raised", async () => {
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  // A pending card from the first archive, before a Restore and this re-archive the sweep never saw (pre-upgrade).
  const legacy = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "legacy", createdAt: new Date(archivedAt.getTime() - DAY) } });
  const got = await live.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
  assert.equal(typeof got.id, "string");
  assert.notEqual(got.id, legacy.id, "a fresh card for this archive");
  assert.ok(got.createdAt.getTime() >= archivedAt.getTime(), "dated in the current archive");
  const old = await db.approval.findUnique({ where: { id: legacy.id } });
  assert.equal(old.status, "expired", "the earlier archive's pending card is expired in the same transaction");
  assert.equal(old.decidedBy, "system:expiry");
  const ev = await db.auditEvent.findFirst({ where: { projectId: p.id, action: "approval.expired" } });
  assert.equal(ev?.details?.approvalId, legacy.id);
  assert.equal(ev?.details?.reason, "purge-card-older-archive");
  // A second ask returns the fresh card (a current-archive pending twin is still deduped), with no new expiry.
  const again = await live.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
  assert.equal(again.id, got.id);
  assert.equal(await db.auditEvent.count({ where: { projectId: p.id, action: "approval.expired" } }), 1);
  // A pending card an Archive retired, dated ahead of this archive by an app clock, is expired the same way.
  const p2 = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  const ahead = await db.approval.create({ data: { projectId: p2.id, gate: "purge", action: "teardown.purge", target: `project:${p2.id}`, reason: "retired", createdAt: new Date(Date.now() + 10 * 60_000) } });
  await db.auditEvent.create({ data: { actor: "system", projectId: p2.id, action: "teardown.archive_retired_cards", summary: "test", details: { grantsRevoked: 0, cardsExpired: 0, retired: [ahead.id] } } });
  const got2 = await live.raiseGuardedCard(purgeCard(p2, {}), { projectId: p2.id, archivedAt, due: false });
  assert.notEqual(got2.id, ahead.id);
  assert.equal((await db.approval.findUnique({ where: { id: ahead.id } })).status, "expired");
  // The daily (due) raise too: past purge_after, an earlier archive's pending twin is expired, never handed back.
  const p3 = await mk({ stage: "archived", archivedAt: new Date(Date.now() - 31 * DAY), purgeAfter: new Date(Date.now() - DAY) });
  const legacy3 = await db.approval.create({ data: { projectId: p3.id, gate: "purge", action: "teardown.purge", target: `project:${p3.id}`, reason: "legacy", createdAt: new Date(p3.archivedAt.getTime() - DAY) } });
  const daily = await live.raiseGuardedCard(purgeCard(p3, {}), { projectId: p3.id, archivedAt: p3.archivedAt, due: true });
  assert.notEqual(daily.id, legacy3.id, "the daily run gets a fresh card");
  assert.equal((await db.approval.findUnique({ where: { id: legacy3.id } })).status, "expired");
});

test("Codex PR253-r5 (design note 6(a), on the database clock since β3): a non-cycle guarded raise under a clock behind the archive expires nothing and writes nothing", async () => {
  // β3: the clock behind the archive is the database clock, behind an archive the app clock stamped ahead before β3.
  const archivedAt = aheadArchive();
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(archivedAt.getTime() + 30 * DAY) });
  // An earlier archive's pending card: the stale-twin expiry (Codex PR252-r4) would expire it, then date the replacement
  // by the database clock, before this archive, a card the executor would never use.
  const legacy = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "legacy", createdAt: new Date(Date.now() - 2 * DAY) } });
  const audits = () => db.auditEvent.count({ where: { projectId: p.id } });
  const before = await audits();
  for (const due of [false, true]) {
    assert.deepEqual(await live.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due }), due ? { refused: "not-due" } : { refused: "clock-behind-archive" });
  }
  const cards = await cardsOf(p.id);
  assert.deepEqual(cards.map((c) => [c.id, c.status]), [[legacy.id, "pending"]], "nothing expired, nothing raised");
  assert.equal(await audits(), before, "no audit row");
  // Once the archive is at or before the database clock (a later Archive stamps it on that clock), the same ask expires
  // the earlier card and raises one dated in this archive.
  const now = new Date(Date.now() - 60_000);
  await db.project.update({ where: { id: p.id }, data: { archivedAt: now, purgeAfter: new Date(now.getTime() + 30 * DAY) } });
  const got = await live.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt: now, due: false });
  assert.ok(got.createdAt.getTime() >= now.getTime());
  assert.equal((await db.approval.findUnique({ where: { id: legacy.id } })).status, "expired");
});

test("β3, b5b-2 decision 7: a plain raise of a project purge card is dated by the database clock, in whole ms, never floored; other cards keep the app clock", async () => {
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  // `approvals` runs at 2001.
  const t0 = await dbNow();
  const plain = await approvals.raiseCard(purgeCard(p, {}));
  const t1 = await dbNow();
  assert.ok(plain.createdAt.getTime() >= t0 - 1 && plain.createdAt.getTime() <= t1, "the database clock, not 2001");
  const cmp = (await db.$queryRaw`SELECT (a.created_at = date_trunc('milliseconds', a.created_at)) AS w, (a.created_at >= p.archived_at) AS inside
    FROM approval a JOIN project p ON p.id = a.project_id WHERE a.id = ${plain.id}::uuid`)[0];
  assert.deepEqual([cmp.w, cmp.inside], [true, true], "whole ms, in this archive, compared in SQL");
  const other = await approvals.raiseCard({ gate: "decision", action: "deploy.app", target: `project:${p.id}`, reason: "a decision", projectId: p.id });
  assert.equal(other.createdAt.getTime(), APP_NOW, "a non-purge card keeps the app clock");
  // Design note 6(a): never floored. Under an archive stamped ahead before β3 the card keeps the database time, so it sorts
  // before the archive: no store read counts it, and the guarded raise expires it (Codex PR252-r4).
  const behind = aheadArchive();
  const q = await mk({ stage: "archived", archivedAt: behind, purgeAfter: new Date(behind.getTime() + 30 * DAY) });
  const early = await approvals.raiseCard(purgeCard(q, {}));
  assert.ok(early.createdAt.getTime() < behind.getTime(), "not floored at archived_at");
  // The plain raise takes the project's lifecycle lock first, so it waits for an Archive (session lock) to finish.
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    const r = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
    await holder.query("SELECT pg_advisory_lock(hashtext('devos:provision'), hashtext($1))", [r.id]);
    let settled = false;
    const raising = approvals.raiseCard(purgeCard(r, {})).finally(() => { settled = true; });
    await new Promise((res) => setTimeout(res, 500));
    assert.equal(settled, false, "the plain purge-card raise waits on the lifecycle lock");
    await holder.query("SELECT pg_advisory_unlock(hashtext('devos:provision'), hashtext($1))", [r.id]);
    assert.equal(typeof (await raising).id, "string");
  } finally {
    await holder.end();
  }
});

// M2.5-b5b-2 (carried from b5b-1): AT10's proof against real `main`-chain receipts. Each receipt passes the ledger's
// own chain trigger (the next `seq`, `prev_hash` the previous receipt's hash, under the trigger's `main` chain lock).
// M2.5-b5d-3 part 4 (b5b-2a-1a pre-review low 1): the ledger is append-only, so the whole test runs in one interactive
// transaction that it rolls back. The store and `probeCardOutcome` get a client whose `$transaction` runs on that
// transaction, so every write and read here is inside it, and the test leaves no receipt for any file run before or
// after it (checked against the `main` head at the end). The proof reads only `seq`, the outcome, the request type and
// the grant's card.
const ROLLBACK = Symbol("rollback");
const onTx = (tx) => new Proxy(tx, { get: (t, k) => (k === "$transaction" ? (fn) => fn(tx) : typeof k === "string" && k.startsWith("$") && typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
test("M2.5-b5b-2: the AT10 proof on real main-chain receipts: the card's own grant after the raise passes; another grant after the raise fails; one before the raise is not counted; the receipts are rolled back", async () => {
  const { probeCardOutcome } = await import("../dist/provision-probe-purge.js");
  const head = async () => Number((await db.$queryRaw`SELECT coalesce(max(seq), 0)::int AS s FROM policy_decision WHERE chain = 'main'`)[0].s);
  const headBefore = await head();
  let ran = false;
  const out = await db.$transaction(async (tx) => {
    const db = onTx(tx);
    const liveApprovals = new Approvals({ store: new PrismaApprovalStore(db, 5000), grants: null, notifier: null, verifyKkSession: () => false, now: () => Date.now() });
    const mk = async (data) => {
      const slug = `m25b5a-${randomBytes(4).toString("hex")}`;
      return db.project.create({ data: { slug, name: `Project ${slug}`, ...data } });
    };
    const hex = () => randomBytes(32).toString("hex");
    // `ts` (optional): the receipt's app-clock time; by default the database clock at the insert (`clock_timestamp()`, not
    // the transaction's start `now()`), so cases 1–5 keep receipts dated after their raise.
    const receipt = async (projectId, grantId, ts) => db.$executeRawUnsafe(
      `INSERT INTO policy_decision (chain, seq, project_id, identity, action, outcome, enforced_outcome, matched_rule_ids, approval_grant_id, bundle_hash, hash, prev_hash, hmac, ts)
         SELECT 'main', coalesce(max(seq), 0) + 1, $1::uuid, '{"kind":"system"}'::jsonb, '{"request":{"type":"teardown.purge"}}'::jsonb,
                'allow', 'allow', '{}', $2::uuid, 'test', $3,
                (SELECT hash FROM policy_decision WHERE chain = 'main' ORDER BY seq DESC LIMIT 1), 'test', coalesce($4::timestamptz, clock_timestamp())
           FROM policy_decision WHERE chain = 'main'`, projectId, grantId, hex(), ts ?? null);
    const grant = (projectId, approvalId) => db.approvalGrant.create({ data: { approvalId, projectId, scopeAction: "teardown.purge", issuedBy: "kk:test", expiresAt: new Date(Date.now() + DAY) } });
    const archivedAt = new Date(Date.now() - 2 * DAY);
    const setUp = () => mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
    // KK approves the card; its grant is the one the sweep's purge runs under.
    const approve = async (p, c) => {
      await db.approval.update({ where: { id: c.id }, data: { status: "approved", decidedAt: new Date(), decidedBy: "kk", confirmationHash: "h" } });
      return grant(p.id, c.id);
    };
    const purged = (p) => db.project.update({ where: { id: p.id }, data: { stage: "purged" } });

    // 1. The card's own grant after the raise: proven.
    let p = await setUp();
    const other = await grant(p.id, null);
    await receipt(p.id, other.id); // before the raise: not in the window
    let c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
    let g = await approve(p, c);
    await receipt(p.id, g.id);
    await purged(p);
    let o = await probeCardOutcome(db, p.id, c.id, 5000);
    assert.deepEqual([o.card, o.byCard], ["approved", true], "only the receipt after seqAtRaise counts, and it ran under the card's grant");

    // 2. (Codex PR246-r5) another grant's purge between the raise and the sweep's receipt fails the proof.
    p = await setUp();
    c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
    const probeGrant = await grant(p.id, null);
    await receipt(p.id, probeGrant.id);
    g = await approve(p, c);
    await receipt(p.id, g.id);
    await purged(p);
    o = await probeCardOutcome(db, p.id, c.id, 5000);
    assert.equal(o.byCard, false, "a purge under any other grant after the raise is never a pass");

    // 3. Only `actor = 'system'` raise records count: a record written by anyone else gives no window, so no proof.
    p = await setUp();
    c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
    g = await approve(p, c);
    await receipt(p.id, g.id);
    await purged(p);
    const rec = await db.auditEvent.findFirst({ where: { projectId: p.id, action: "teardown.purge_card_raise" } });
    assert.equal(rec.actor, "system");
    assert.equal((await probeCardOutcome(db, p.id, c.id, 5000)).byCard, true);
    await db.auditEvent.deleteMany({ where: { projectId: p.id, action: "teardown.purge_card_raise" } });
    await db.auditEvent.create({ data: { actor: "agent", projectId: p.id, action: "teardown.purge_card_raise", summary: "not the system", details: rec.details } });
    o = await probeCardOutcome(db, p.id, c.id, 5000);
    assert.deepEqual([o.byCard, o.raisedAgoMs], [false, null], "a non-system raise record is no record");

    // 4. (Codex PR250-r4) 25 newer approved cards whose grants are spent or revoked never hide the tracked card: the
    // purge ran under its own older grant, and the proof is one aggregate, with no page of cards.
    p = await setUp();
    c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
    g = await approve(p, c);
    for (let i = 0; i < 25; i++) {
      const n = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "newer", status: "approved", decidedAt: new Date(), decidedBy: "kk", confirmationHash: "h", createdAt: new Date(Date.now() + 60_000 + i) } });
      await db.approvalGrant.create({ data: { approvalId: n.id, projectId: p.id, scopeAction: "teardown.purge", issuedBy: "kk:test", expiresAt: new Date(Date.now() + DAY), ...(i % 2 ? { uses: 1 } : { revokedAt: new Date() }) } });
    }
    await receipt(p.id, g.id);
    await purged(p);
    o = await probeCardOutcome(db, p.id, c.id, 5000);
    assert.deepEqual([o.card, o.byCard], ["approved", true], "the receipt names the tracked card's grant, so the proof holds");

    // 5. (1b pre-review low 1) a receipt after the raise under the grant of an ineligible card fails the proof: an approved
    // purge card raised before the tracked one, a retired one, or another project's.
    for (const kind of ["earlier", "retired", "other-project"]) {
      p = await setUp();
      const q = kind === "other-project" ? await setUp() : p;
      const bad = await db.approval.create({ data: { projectId: q.id, gate: "purge", action: "teardown.purge", target: `project:${q.id}`, reason: kind, status: "approved", decidedAt: new Date(), decidedBy: "kk", confirmationHash: "h", createdAt: new Date(kind === "earlier" ? Date.now() - 60_000 : Date.now() + 60_000) } });
      if (kind === "retired") await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { grantsRevoked: 0, cardsExpired: 0, retired: [bad.id] } } });
      c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
      g = await approve(p, c);
      const badGrant = await grant(q.id, bad.id);
      await receipt(p.id, g.id);
      await receipt(p.id, badGrant.id);
      await purged(p);
      o = await probeCardOutcome(db, p.id, c.id, 5000);
      assert.equal(o.byCard, false, `a purge under a grant of an ${kind} card is never a pass`);
    }

    // 6. (M2.5-b5d-3 part 4; b5b decision 23 nit, answered by decision 27) a receipt after the raise whose app-clock `ts`
    // lags a day behind the card's raise: the window is `seq`, so `ts` decides nothing. Under the card's own grant it is
    // a proof; under another grant it fails the proof.
    for (const own of [true, false]) {
      p = await setUp();
      c = await liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
      g = await approve(p, c);
      const lag = new Date(new Date(c.createdAt).getTime() - DAY);
      // Codex PR271-r1 low: in the other-grant branch the card's own receipt comes first, so the window is never empty
      // and `false` can only come from the lagging receipt being counted and its grant rejected.
      if (!own) await receipt(p.id, g.id);
      await receipt(p.id, own ? g.id : (await grant(p.id, null)).id, lag);
      const [r] = await db.$queryRawUnsafe(`SELECT ts FROM policy_decision WHERE chain = 'main' ORDER BY seq DESC LIMIT 1`);
      assert.equal(r.ts.getTime(), lag.getTime(), "the receipt is dated before the card was raised");
      await purged(p);
      o = await probeCardOutcome(db, p.id, c.id, 5000);
      assert.equal(o.byCard, own, own ? "a lagging-clock purge under the card's grant after the raise is a proof" : "a lagging-clock purge under another grant after the raise fails the proof, even beside the card's own purge");
    }
    ran = true;
    throw ROLLBACK;
  }, { timeout: 60_000, maxWait: 10_000 }).catch((e) => (e === ROLLBACK ? "rolled-back" : Promise.reject(e)));
  assert.deepEqual([ran, out], [true, "rolled-back"]);
  assert.equal(await head(), headBefore, "every receipt was rolled back: the main chain is as the test found it");
});

// M2.5-b5b-2a-2 design note 3 (Codex PR249-r5): the blockers are decided in the raise's own transaction, after the
// pending-twin lock, so a decision committed while the raise waits is seen and no second card is raised.
const DAILY = { skipApprovals: [], period: { maxUnanswered: 2 }, stopAction: "teardown.stop-report" };
async function raceDecision(decideSql) {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const open = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "open", createdAt: new Date() } });
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    // KK's decision is in flight: its transaction holds the card's row lock, as `decide` does.
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM approval WHERE id = $1::uuid FOR UPDATE", [open.id]);
    await decideSql(holder, open.id, p.id);
    let settled = false;
    const raising = approvals.raiseGuardedCard(purgeCard(p, { github: 1 }), { projectId: p.id, archivedAt, due: true, blockers: DAILY })
      .then((v) => ({ v }), (e) => ({ e })).finally(() => { settled = true; });
    // Pre-review low 2: the raise is shown waiting on a row lock (another backend in a Lock wait), not merely slow.
    let waiting = false;
    for (let i = 0; i < 50 && !waiting && !settled; i++) {
      const w = await holder.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'");
      waiting = w.rows[0].n > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 100));
    }
    await holder.query("COMMIT");
    const out = await raising;
    assert.equal(waiting, true, "the raise waited on the pending twin's lock");
    if (out.e) throw out.e;
    return { r: out.v, p, open };
  } finally {
    await holder.end();
  }
}

test("M2.5-b5b-2a-2 design note 3: an approval committed while the guarded raise waits refuses it (purge-already-approved), no second card", async () => {
  const { r, p } = await raceDecision(async (h, id, projectId) => {
    await h.query("INSERT INTO approval_grant (approval_id, project_id, scope_action, issued_by, expires_at) VALUES ($1::uuid, $2::uuid, 'teardown.purge', 'kk:test', now() + interval '1 day')", [id, projectId]);
    await h.query("UPDATE approval SET status = 'approved', decided_at = now(), decided_by = 'kk', confirmation_hash = 'h' WHERE id = $1::uuid", [id]);
  });
  assert.deepEqual(r, { refused: "purge-already-approved" });
  assert.equal((await cardsOf(p.id)).length, 1, "only the approved card");
});

test("M2.5-b5b-2a-2 design note 3: a rejection committed while the guarded raise waits refuses it (period-rejected); a kept one does not", async () => {
  const { r, p, open } = await raceDecision(async (h, id) => {
    await h.query("UPDATE approval SET status = 'rejected', decided_at = now(), decided_by = 'kk' WHERE id = $1::uuid", [id]);
  });
  assert.deepEqual(r, { refused: "period-rejected" });
  assert.equal((await cardsOf(p.id)).length, 1);
  // Once Keep archived has used that rejection (its teardown.keep_archived row names it), it blocks nothing.
  await db.auditEvent.create({ data: { projectId: p.id, actor: "system", action: "teardown.keep_archived", summary: "kept", details: { approvalId: open.id, usedUp: [open.id] } } });
  const c = await approvals.raiseGuardedCard(purgeCard(p, { github: 1 }), { projectId: p.id, archivedAt: p.archivedAt, due: true, blockers: DAILY });
  assert.equal(typeof c.id, "string");
});

test("M2.5-b5b-2a-2 design note 3: spent, skipped, retired and earlier-archive approvals block nothing; an open stop card and two expiries do", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const card = (data) => db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "x", decidedAt: new Date(), decidedBy: "kk", ...data } });
  const grant = (approvalId, extra = {}) => db.approvalGrant.create({ data: { approvalId, projectId: p.id, scopeAction: "teardown.purge", issuedBy: "kk:test", expiresAt: new Date(Date.now() + DAY), ...extra } });
  const spent = await card({ status: "approved", confirmationHash: "h", createdAt: new Date(Date.now() - 2 * DAY) });
  await grant(spent.id, { uses: 1 });
  const older = await card({ status: "approved", confirmationHash: "h", createdAt: new Date(archivedAt.getTime() - DAY) });
  await grant(older.id);
  const retiredOne = await card({ status: "approved", confirmationHash: "h", createdAt: new Date(Date.now() - 2 * DAY) });
  await grant(retiredOne.id);
  await db.auditEvent.create({ data: { projectId: p.id, actor: "system", action: "teardown.archive_retired_cards", summary: "retired", details: { retired: [retiredOne.id] } } });
  const skipped = await card({ status: "approved", confirmationHash: "h", createdAt: new Date(Date.now() - 2 * DAY) });
  await grant(skipped.id);
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: DAILY }), { refused: "purge-already-approved" }, "the skipped one blocks the daily run");
  assert.equal((await cardsOf(p.id)).length, 4, "a refusal writes nothing");
  const ask = await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, blockers: { skipApprovals: [skipped.id] } });
  assert.equal(typeof ask.id, "string", "spent, skipped, retired and earlier-archive approvals block nothing");
  await db.approval.update({ where: { id: ask.id }, data: { status: "expired", decidedAt: new Date(), decidedBy: "system:test" } });
  const daily = { ...DAILY, skipApprovals: [skipped.id] };
  // An open stop card refuses the daily raise.
  const stop = await db.approval.create({ data: { projectId: p.id, gate: "decision", action: "teardown.stop-report", target: `project:${p.id}`, reason: "stopped" } });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: daily }), { refused: "purge-stopped" });
  await db.approval.update({ where: { id: stop.id }, data: { status: "expired", decidedAt: new Date(), decidedBy: "system:test" } });
  // One expiry in the period (the ask above, dated after purge_after) is under the allowance of 2; a second uses it up.
  const one = await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: daily });
  assert.equal(typeof one.id, "string");
  await db.approval.update({ where: { id: one.id }, data: { status: "expired", decidedAt: new Date(), decidedBy: "system:test" } });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: daily }), { refused: "period-unanswered" });
  // A pending twin is returned as is, blockers or not (design note 3 (1)).
  const twin = await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false });
  const again = await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: daily });
  assert.equal(again.id, twin.id);
  // Malformed blockers are refused as input.
  await assert.rejects(() => approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: { period: { maxUnanswered: 0 } } }), /invalid-input/);
});

test("β3, b5b-2 decision 7 (Codex PR257-r1 low): a supersede of a project purge card waits on the lifecycle lock and dates its card by the database clock", async () => {
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
  const old = await approvals.raiseCard(purgeCard(p, {}));
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    // An Archive (or Restore, or Purge) holds the session form of the lifecycle lock.
    await holder.query("SELECT pg_advisory_lock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    const swapping = approvals.supersedeCard(old.id, purgeCard(p, { github: 1 }), "purge-card-superseded").then((v) => ({ v }), (e) => ({ e }));
    let waiting = false;
    for (let i = 0; i < 50 && !waiting; i++) {
      // b5d (Codex PR260-r1 low): the waiter is matched to this project's lifecycle-lock key (an ungranted advisory
      // request on (hashtext('devos:provision'), hashtext(project id))), not to any advisory waiter.
      const w = await holder.query(`SELECT count(*)::int AS n FROM pg_locks l
        WHERE l.locktype = 'advisory' AND NOT l.granted AND l.pid <> pg_backend_pid()
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.classid = hashtext('devos:provision')::oid AND l.objid = hashtext($1)::oid AND l.objsubid = 2`, [p.id]);
      waiting = w.rows[0].n > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 100));
    }
    // Pre-review low 1: the lifecycle lock comes before any write, so the old card's row is not locked by the waiting
    // supersede (NOWAIT fails if its expiry had already run).
    await holder.query("SELECT id FROM approval WHERE id = $1::uuid FOR UPDATE NOWAIT", [old.id]);
    const t0 = await dbNow();
    await holder.query("SELECT pg_advisory_unlock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    const out = await swapping;
    const t1 = await dbNow();
    assert.equal(waiting, true, "the supersede waited on the lifecycle lock");
    if (out.e) throw out.e;
    const next = out.v;
    // `approvals` runs at 2001: the new card is dated by the database clock, after the lock was released.
    assert.ok(next.createdAt.getTime() >= t0 - 1 && next.createdAt.getTime() <= t1, "the database clock, not 2001");
    const cmp = (await db.$queryRaw`SELECT (a.created_at = date_trunc('milliseconds', a.created_at)) AS w, (a.created_at >= p.archived_at) AS inside
      FROM approval a JOIN project p ON p.id = a.project_id WHERE a.id = ${next.id}::uuid`)[0];
    assert.deepEqual([cmp.w, cmp.inside], [true, true], "whole ms, in this archive, compared in SQL");
    assert.equal((await db.approval.findUnique({ where: { id: old.id } })).status, "expired");
    assert.deepEqual((await cardsOf(p.id)).filter((c) => c.status === "pending").map((c) => c.id), [next.id]);
  } finally {
    await holder.end();
  }
});

// M2.5-b5d-3 (b5b-2a pre-review low 3, test gap): a plain purge-card raise that waits on the lifecycle lock while an
// Archive holds it is dated after it gets the lock, so the card is at or after the archived_at that Archive wrote, and
// counts as that archive's card (`created_at >= archived_at`, compared in SQL).
test("M2.5-b5d-3: a plain purge-card raise held behind an Archive is dated at or after the new archived_at", async () => {
  const p = await mk({ stage: "archived", archivedAt: new Date(Date.now() - 40 * DAY), purgeAfter: new Date(Date.now() - 10 * DAY) });
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query("SELECT pg_advisory_lock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    const raising = approvals.raiseCard(purgeCard(p, {})).then((v) => ({ v }), (e) => ({ e }));
    let waiting = false;
    for (let i = 0; i < 50 && !waiting; i++) {
      const w = await holder.query(`SELECT count(*)::int AS n FROM pg_locks l
        WHERE l.locktype = 'advisory' AND NOT l.granted AND l.pid <> pg_backend_pid()
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.classid = hashtext('devos:provision')::oid AND l.objid = hashtext($1)::oid AND l.objsubid = 2`, [p.id]);
      waiting = w.rows[0].n > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(waiting, true, "the plain raise waits on the lifecycle lock");
    // Codex PR268-r1: 20 ms between the moment the raise queued on the lock and the new archived_at, and 20 ms between
    // archived_at and the unlock, so a date read before the lock is strictly earlier than archived_at and a date read
    // after it strictly later, even in whole ms; the compare below is strict, so equality never passes.
    await new Promise((r) => setTimeout(r, 20));
    // The holder is a new Archive: it stamps archived_at by the database clock while it holds the lock, in whole ms
    // as a real Archive writes it (b5b decision 1).
    await holder.query("UPDATE project SET archived_at = date_trunc('milliseconds', clock_timestamp()), purge_after = date_trunc('milliseconds', clock_timestamp()) + interval '30 days' WHERE id = $1::uuid", [p.id]);
    await new Promise((r) => setTimeout(r, 20));
    await holder.query("SELECT pg_advisory_unlock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    const out = await raising;
    if (out.e) throw out.e;
    const cmp = (await db.$queryRaw`SELECT (a.created_at > p.archived_at) AS after FROM approval a JOIN project p ON p.id = a.project_id
      WHERE a.id = ${out.v.id}::uuid`)[0];
    assert.equal(cmp.after, true, "the card is dated strictly after the new archived_at, so its date was read after the lock");
  } finally {
    await holder.end();
  }
});

test("M2.5-b5d-3 (b5e pre-review r3 low): a cycle raise and bindProbeCycleCard racing for one cycle write one binding row, and both return its card", async () => {
  const { bindProbeCycleCard, probeCycleCard } = await import("../dist/provision-probe-purge.js");
  const archivedAt = new Date(Date.now() - 2 * DAY);
  const cycle = 31;
  for (const first of ["raise", "bind"]) {
    const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() + 28 * DAY) });
    // A card of the current archive the probe adopted (decided, so the raise's pending-twin dedupe cannot return it).
    const adopted = await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "adopted", status: "rejected", decidedAt: new Date(), decidedBy: "kk" } });
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    const started = [];
    try {
      // Both binds queue behind the project's lifecycle lock, so they reach it one after the other in a known order.
      await holder.query("SELECT pg_advisory_lock(hashtext('devos:provision'), hashtext($1))", [p.id]);
      const waiters = async (n) => {
        for (let i = 0; i < 50; i++) {
          const w = await holder.query(`SELECT count(*)::int AS n FROM pg_locks l
            WHERE l.locktype = 'advisory' AND NOT l.granted AND l.pid <> pg_backend_pid()
              AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND l.classid = hashtext('devos:provision')::oid AND l.objid = hashtext($1)::oid AND l.objsubid = 2`, [p.id]);
          if (w.rows[0].n >= n) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };
      const settle = (pr) => pr.then((v) => ({ v }), (e) => ({ e }));
      const raise = () => settle(liveApprovals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: false, bindCycle: cycle }));
      const bind = () => settle(bindProbeCycleCard(db, p.id, cycle, adopted.id, 5000));
      const a = first === "raise" ? raise() : bind();
      started.push(a);
      assert.equal(await waiters(1), true, `${first} waits on the lifecycle lock`);
      const b = first === "raise" ? bind() : raise();
      started.push(b);
      assert.equal(await waiters(2), true, "both wait on the lifecycle lock");
      await holder.query("SELECT pg_advisory_unlock(hashtext('devos:provision'), hashtext($1))", [p.id]);
      const [ra, rb] = await Promise.all([a, b]);
      if (ra.e) throw ra.e;
      if (rb.e) throw rb.e;
      const raised = first === "raise" ? ra.v : rb.v;
      const bound = first === "raise" ? rb.v : ra.v;
      const rows = await db.auditEvent.findMany({ where: { projectId: p.id, action: "provision.probe_cycle_card" } });
      assert.equal(rows.length, 1, `${first} first: one binding row for the cycle`);
      const card = await probeCycleCard(db, p.id, cycle, 5000);
      assert.deepEqual([raised.id, bound], [card, card], `${first} first: both callers get the cycle's one card`);
      // The first to take the lock wins: the raise binds the card it raises; a bind first binds the adopted card, and the
      // raise then returns it without raising another.
      const n = (await cardsOf(p.id)).length;
      if (first === "raise") assert.deepEqual([card !== adopted.id, n], [true, 2], "the raise binds one new card");
      else assert.deepEqual([card, n], [adopted.id, 1], "the raise returns the adopted card and raises none");
    } finally {
      await holder.end();
      // On a failed wait check, let both callers finish before the next iteration (and the file's disconnect).
      await Promise.allSettled(started);
    }
  }
});

// M2.5-b5c (DEVOS-255): the stop report goes through the guarded raise. It is written only while the row is still the
// archive the purge ran on, waits on the lifecycle lock, and replaces a pending stop report in its own transaction.
const stopsOf = (projectId, status) => db.approval.findMany({ where: { projectId, action: "teardown.stop-report", ...(status ? { status } : {}) }, orderBy: { createdAt: "asc" } });
// Design note 4 (Codex PR261-r3): each stop has its own delivery key; a retry reuses it.
// Design note 6 (Codex PR261-r5): and its source, the approved purge card whose run stopped (one per key; a retry reuses it).
let lastSource = 0;
// Strictly increasing by default, so two sources made in a row never tie (a tie is broken by the random id).
const mkSource = async (p, at = new Date((lastSource = Math.max(Date.now(), lastSource + 1)))) =>
  (await db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `source:${randomUUID()}`, reason: "test stop source", status: "approved", confirmationHash: "test-confirmation", decidedAt: at, decidedBy: "test", createdAt: at } })).id;
const sourceOfKey = new Map();
const stopGuard = async (p, archivedAt, deliveryKey = randomUUID(), stopSource) => {
  if (!sourceOfKey.has(deliveryKey)) sourceOfKey.set(deliveryKey, stopSource ?? (await mkSource(p)));
  return { projectId: p.id, archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey, stopSource: sourceOfKey.get(deliveryKey) };
};

test("M2.5-b5c: a stop report waits on the lifecycle lock and is refused after a Restore; nothing is written", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query("SELECT pg_advisory_lock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    let settled = false;
    const raising = approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), await stopGuard(p, archivedAt)).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(settled, false, "the stop report waits on the lock");
    await holder.query("UPDATE project SET stage = 'live', archived_at = NULL, purge_after = NULL WHERE id = $1::uuid", [p.id]);
    await holder.query("SELECT pg_advisory_unlock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    assert.deepEqual(await raising, { refused: "not_archived" });
    assert.equal((await stopsOf(p.id)).length, 0);
  } finally {
    await holder.end();
  }
  // A new archive since the purge read the row: refused, nothing written.
  const q = await mk({ stage: "archived", archivedAt: new Date(Date.now() - DAY), purgeAfter: new Date(Date.now() + 29 * DAY) });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeStoppedCard(q, "leftover", {}), await stopGuard(q, archivedAt)), { refused: "archive-changed" });
  assert.equal((await stopsOf(q.id)).length, 0);
});

test("M2.5-b5c: a second stop of the same archive replaces the pending report in one transaction and names it; a retried delivery is not doubled", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const k1 = randomUUID();
  const k2 = randomUUID();
  const first = await approvals.raiseGuardedCard(purgeStoppedCard(p, "ownership_mismatch", { github: 1 }), await stopGuard(p, archivedAt, k1));
  assert.equal(typeof first.id, "string");
  // The same delivery again (retried after an error that had committed), even with changed counts: the card it raised.
  const again = await approvals.raiseGuardedCard(purgeStoppedCard(p, "ownership_mismatch", { github: 3 }), await stopGuard(p, archivedAt, k1));
  assert.equal(again.id, first.id);
  assert.equal((await stopsOf(p.id)).length, 1);
  // A second stop (its own key): the first is expired with the fixed reason, the new one names it, both in one commit.
  const second = await approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), await stopGuard(p, archivedAt, k2));
  assert.notEqual(second.id, first.id);
  const [old] = await db.approval.findMany({ where: { id: first.id } });
  assert.equal(old.status, "expired");
  const why = await db.auditEvent.findMany({ where: { projectId: p.id, action: "approval.expired" } });
  assert.ok(why.some((e) => e.details.approvalId === first.id && e.details.reason === STOP_REPLACED_REASON), "expired with the fixed reason");
  assert.match(second.reason, /the leftover check still found resources/);
  assert.ok(second.reason.endsWith(` It replaces the earlier report ${first.id}, now closed.`));
  const raised = await db.auditEvent.findMany({ where: { projectId: p.id, action: "approval.raised" } });
  assert.deepEqual(raised.find((e) => e.details.approvalId === second.id).details.supersedes, [first.id]);
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [second.id], "one open report");
  assert.equal(raised.find((e) => e.details.approvalId === second.id).details.deliveryKey, k2);
  // The replacement itself retried: still one open report.
  const retried = await approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), await stopGuard(p, archivedAt, k2));
  assert.equal(retried.id, second.id);
  // A late retry of the first delivery returns its closed card and leaves the newer report open.
  const late = await approvals.raiseGuardedCard(purgeStoppedCard(p, "ownership_mismatch", { github: 1 }), await stopGuard(p, archivedAt, k1));
  assert.equal(late.id, first.id);
  assert.equal(late.status, "expired");
  assert.equal((await stopsOf(p.id)).length, 2);
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [second.id]);
});

test("M2.5-b5c design note 4 (Codex PR261-r3): a pending report with the same text but dated ahead of the archive is replaced, never returned", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  // A pre-β3 report raised on an app clock ahead of the database: same words, dated after this archive, no key.
  const legacy = await db.approval.create({ data: { ...purgeStoppedCard(p, "leftover", { github: 1 }), projectId: p.id, createdAt: new Date(Date.now() + DAY) } });
  const r = await approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), await stopGuard(p, archivedAt));
  assert.notEqual(r.id, legacy.id);
  assert.ok(r.reason.endsWith(` It replaces the earlier report ${legacy.id}, now closed.`));
  assert.equal((await db.approval.findUnique({ where: { id: legacy.id } })).status, "expired");
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [r.id]);
});

test("M2.5-b5c design notes 6–7 (Codex PR261-r5, PR263-r1): stops are ordered by their sources' insert order, never a clock: an older stop's delivery after a newer report is refused and writes nothing", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  // (c) A legacy pending report with no recorded source (raised before b5c-2) is older than any stop: replaced.
  const legacy = await db.approval.create({ data: { ...purgeStoppedCard(p, "leftover", {}), projectId: p.id } });
  const older = await mkSource(p);
  // Design note 7 (Codex PR263-r1): the database clock stepped back, so the newer source is dated a day before the older
  // one; it is still newer (its seq is larger).
  const newer = await mkSource(p, new Date(Date.now() - DAY));
  const n = await approvals.raiseGuardedCard(purgeStoppedCard(p, "provider_forbidden", {}), await stopGuard(p, archivedAt, randomUUID(), newer));
  assert.ok(n.reason.endsWith(` It replaces the earlier report ${legacy.id}, now closed.`));
  const raisedN = await db.auditEvent.findMany({ where: { projectId: p.id, action: "approval.raised" } });
  assert.equal(raisedN.find((e) => e.details.approvalId === n.id).details.stopSource, newer, "the source is recorded with the raise");
  // (a) The older stop's delivery arrives after the newer report (another process, or a raise that waited): refused.
  const audits = await db.auditEvent.count({ where: { projectId: p.id } });
  const cards = await db.approval.count({ where: { projectId: p.id } });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeStoppedCard(p, "ownership_mismatch", {}), await stopGuard(p, archivedAt, randomUUID(), older)), { refused: "stop-superseded" });
  assert.equal(await db.auditEvent.count({ where: { projectId: p.id } }), audits, "nothing written");
  assert.equal(await db.approval.count({ where: { projectId: p.id } }), cards);
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [n.id], "the newer report stays open");
  // (b) A stop whose source is newer than the open report's replaces it.
  const newest = await mkSource(p);
  const m = await approvals.raiseGuardedCard(purgeStoppedCard(p, "scan-error", {}), await stopGuard(p, archivedAt, randomUUID(), newest));
  // Codex PR263-r2: a second process's stop of the same approval (another key, the same source) is refused.
  const dupAudits = await db.auditEvent.count({ where: { projectId: p.id } });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), await stopGuard(p, archivedAt, randomUUID(), newest)), { refused: "stop-superseded" });
  assert.equal(await db.auditEvent.count({ where: { projectId: p.id } }), dupAudits, "nothing written");
  assert.ok(m.reason.endsWith(` It replaces the earlier report ${n.id}, now closed.`));
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [m.id]);
  // An unknown source, or another project's card, is a fault, never a report.
  await assert.rejects(approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), await stopGuard(p, archivedAt, randomUUID(), randomUUID())), /replace-failed/);
  const elsewhere = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  await assert.rejects(approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), await stopGuard(p, archivedAt, randomUUID(), await mkSource(elsewhere))), /replace-failed/);
  // b5c-2b (the b5c-2a pre-review low): so is a card of this project that is not an approved purge card.
  const unapproved = await mkSource(p);
  await db.approval.update({ where: { id: unapproved }, data: { status: "expired" } });
  await assert.rejects(approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), await stopGuard(p, archivedAt, randomUUID(), unapproved)), /replace-failed/);
  const notPurge = await mkSource(p);
  await db.approval.update({ where: { id: notPurge }, data: { action: "teardown.archive", gate: "decision" } });
  await assert.rejects(approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), await stopGuard(p, archivedAt, randomUUID(), notPurge)), /replace-failed/);
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [m.id]);
  // A report already raised for a newer stop wins in any status: KK rejected it, then an older delivery arrives.
  await db.approval.update({ where: { id: m.id }, data: { status: "rejected", decidedAt: new Date(), decidedBy: "kk" } });
  const audits2 = await db.auditEvent.count({ where: { projectId: p.id } });
  assert.deepEqual(await approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), await stopGuard(p, archivedAt, randomUUID(), newer)), { refused: "stop-superseded" });
  assert.equal(await db.auditEvent.count({ where: { projectId: p.id } }), audits2, "nothing written");
  assert.equal((await stopsOf(p.id, "pending")).length, 0);
  // Codex PR264-r1: a same-source report wins only while pending; after KK closed it, the same source's later delivery
  // (the real cause, delayed behind a duplicate run's report) is raised.
  const again = await approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), await stopGuard(p, archivedAt, randomUUID(), newest));
  assert.ok(again.id && again.id !== m.id);
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [again.id]);
});

test("M2.5-b5c: a replacement that fails rolls the expiry back: the earlier report stays pending", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const first = await approvals.raiseGuardedCard(purgeStoppedCard(p, "ownership_mismatch", {}), await stopGuard(p, archivedAt));
  const second = await stopGuard(p, archivedAt); // its source is written before the trigger exists
  // A trigger refuses the next approval insert for this project, after the expiry ran in the same transaction.
  const fn = `m25b5c_refuse_${randomBytes(3).toString("hex")}`;
  await db.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.project_id = '${p.id}'::uuid THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER ${fn} BEFORE INSERT ON approval FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    // The trigger's own message: it fires only on the insert, after the expiry ran (pre-review finding 2).
    await assert.rejects(approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), second), /refused/);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER ${fn} ON approval`);
    await db.$executeRawUnsafe(`DROP FUNCTION ${fn}()`);
  }
  assert.deepEqual((await stopsOf(p.id, "pending")).map((c) => c.id), [first.id]);
});

test("design note 12 (Codex PR265-r3): a legacy multi-use purge grant is not queued, so it never blocks the guarded raise; a one-use grant still does", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: new Date(Date.now() - DAY) });
  const approved = () => db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "x", status: "approved", confirmationHash: "h", decidedAt: new Date(), decidedBy: "kk", createdAt: new Date(Date.now() - 2 * DAY) } });
  const grant = (approvalId, maxUses) => db.approvalGrant.create({ data: { approvalId, projectId: p.id, scopeAction: "teardown.purge", issuedBy: "kk:test", expiresAt: new Date(Date.now() + DAY), maxUses } });
  const legacy = await approved();
  await grant(legacy.id, 3);
  const c = await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: DAILY });
  assert.equal(typeof c.id, "string", JSON.stringify(c));
  await db.approval.update({ where: { id: c.id }, data: { status: "expired", decidedAt: new Date() } });
  const usable = await approved();
  await grant(usable.id, 1);
  assert.deepEqual(await approvals.raiseGuardedCard(purgeCard(p, {}), { projectId: p.id, archivedAt, due: true, blockers: DAILY }), { refused: "purge-already-approved" });
});
