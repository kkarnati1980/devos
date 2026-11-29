// DEVOS-112 follow-up (M2.5-b2, docs/modules/M2.5.md "M2.5-b2 follow-up: the sweep's queries on Postgres"):
// the teardown sweep's production queries (listDue, unspentGrant, Keep archived's locked conditional update (M2.5-b5b decision 3)) against real
// Postgres, through the exact code `buildTeardownSweep` uses (`teardownSweepQueries`).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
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

// M2.5-b5b decision 3: Keep archived is one statement under the lifecycle lock on the database clock. It moves
// purge_after once, to the later of purge_after and the database now plus 30 days, only for a rejected card raised in
// this archive at or after purge_after.
const KEEP = 30 * DAY;
const rejected = (projectId, createdAt) =>
  db.approval.create({ data: { projectId, gate: "purge", action: "teardown.purge", target: `project:${projectId}`, reason: "test purge card", status: "rejected", decidedAt: createdAt, createdAt } });
const purgeAfterOf = async (id) => (await db.project.findUnique({ where: { id }, select: { purgeAfter: true } })).purgeAfter;
const dbNow = async () => (await db.$queryRaw`SELECT clock_timestamp() AS t`)[0].t.getTime();

test("keepArchived: a past purge_after moves once from the database now, with one audit row; a repeat, a stale value or a restored project changes nothing", async () => {
  const from = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  const c = await rejected(p.id, new Date(from.getTime() + 1000));
  const audit = () => db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } });

  const before = await dbNow();
  const to = await q.keepArchived(p.id, from, c.id);
  const afterT = await dbNow();
  assert.ok(to instanceof Date);
  assert.ok(to.getTime() >= before - 1 + KEEP && to.getTime() <= afterT + KEEP, "the database now plus 30 days");
  assert.deepEqual(await purgeAfterOf(p.id), to);
  const ev = await audit();
  assert.equal(ev.length, 1);
  assert.equal(String(ev[0].actor), "system");
  assert.equal(ev[0].summary, "Kept archived another 30 days (purge card rejected)");
  // Design note 2: the closed period's cards (here only the rejection) are used up with it, by id.
  assert.deepEqual(ev[0].details, { approvalId: c.id, purgeAfter: to.toISOString(), usedUp: [c.id] });

  assert.equal(await q.keepArchived(p.id, from, c.id), null, "a repeat from the old value is a no-op");
  assert.equal(await q.keepArchived(p.id, to, c.id), null, "the same card again moves nothing: it is now before purge_after");
  assert.deepEqual(await purgeAfterOf(p.id), to);
  assert.equal((await audit()).length, 1, "a no-op writes no audit row");

  const restored = await mk({ stage: "building", purgeAfter: from });
  const rc = await rejected(restored.id, new Date(from.getTime() + 1000));
  assert.equal(await q.keepArchived(restored.id, from, rc.id), null, "a project no longer archived is not moved");
  assert.deepEqual(await purgeAfterOf(restored.id), from);
});

test("keepArchived: a future purge_after moves from itself; an early-ask card, another archive's card or a pending card moves nothing", async () => {
  const from = new Date(Date.UTC(2030, 5, 1));
  const archivedAt = new Date(from.getTime() - 30 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter: from });
  const early = await rejected(p.id, new Date(from.getTime() - DAY));
  assert.equal(await q.keepArchived(p.id, from, early.id), null, "an early ask (before purge_after) moves nothing");
  const old = await mk({ stage: "archived", archivedAt: new Date(from.getTime() + DAY), purgeAfter: from });
  const oldCard = await rejected(old.id, new Date(from.getTime() + 1000));
  assert.equal(await q.keepArchived(old.id, from, oldCard.id), null, "a card raised before this archive moves nothing");
  const pending = await card(p.id);
  await db.$executeRaw`UPDATE approval SET created_at = ${new Date(from.getTime() + 1000)}::timestamptz WHERE id = ${pending.id}::uuid`;
  assert.equal(await q.keepArchived(p.id, from, pending.id), null, "a card that is not rejected moves nothing");
  const other = await mk({ stage: "archived", archivedAt, purgeAfter: from });
  const otherCard = await rejected(other.id, new Date(from.getTime() + 1000));
  assert.equal(await q.keepArchived(p.id, from, otherCard.id), null, "another project's card moves nothing");
  assert.deepEqual(await purgeAfterOf(p.id), from);
  const ok = await rejected(p.id, new Date(from.getTime() + 1000));
  assert.deepEqual(await q.keepArchived(p.id, from, ok.id), new Date(from.getTime() + KEEP), "from purge_after itself while it is in the future");
});

test("keepArchived (b5b decision 14): a rejection an Archive retired, or one that already moved purge_after, never moves it, however its time sorts", async () => {
  const from = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  // An earlier archive's rejection stamped by an app clock far ahead: it sorts after both of this archive's times.
  const ahead = await rejected(p.id, new Date(Date.now() + 365 * DAY));
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { grantsRevoked: 0, cardsExpired: 0, retired: [ahead.id] } } });
  assert.equal(await q.keepArchived(p.id, from, ahead.id), null, "a retired rejection moves nothing");
  assert.deepEqual(await purgeAfterOf(p.id), from);
  // A rejection that already moved purge_after once, then still sorts after the new value: no second move.
  const twice = await rejected(p.id, new Date(Date.now() + 365 * DAY));
  const to = await q.keepArchived(p.id, from, twice.id);
  assert.ok(to instanceof Date, "the first move happens");
  assert.equal(await q.keepArchived(p.id, to, twice.id), null, "the same rejection never moves it again");
  assert.deepEqual(await purgeAfterOf(p.id), to);
});

test("keepArchived (Codex PR249-r1): a second rejection the kept period used up never moves purge_after again", async () => {
  const from = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  // Two legacy rejections dated 90 days ahead: both sort inside every period until then.
  const r1 = await rejected(p.id, new Date(Date.now() + 90 * DAY));
  const r2 = await rejected(p.id, new Date(Date.now() + 90 * DAY + 1));
  const to = await q.keepArchived(p.id, from, r1.id);
  assert.ok(to instanceof Date);
  const ev = await db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } });
  assert.deepEqual([...ev[0].details.usedUp].sort(), [r1.id, r2.id].sort(), "both used up with the closed period");
  assert.equal(await q.keepArchived(p.id, to, r2.id), null, "the used-up second rejection moves nothing");
  assert.deepEqual(await purgeAfterOf(p.id), to);
});

test("keepArchived: waits for a held lifecycle lock and then reads the row its holder left", async () => {
  const from = new Date(Date.now() - DAY);
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  const c = await rejected(p.id, new Date(from.getTime() + 1000));
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  try {
    await holder.query("SELECT pg_advisory_lock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    let settled = false;
    const keeping = q.keepArchived(p.id, from, c.id).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(settled, false, "Keep archived waits on the lifecycle lock");
    // The holder (a Restore) moves the row out of the archive before it lets go.
    await holder.query("UPDATE project SET stage = 'building', archived_at = NULL, purge_after = NULL WHERE id = $1::uuid", [p.id]);
    await holder.query("SELECT pg_advisory_unlock(hashtext('devos:provision'), hashtext($1))", [p.id]);
    assert.equal(await keeping, null);
    assert.equal(await purgeAfterOf(p.id), null);
  } finally {
    await holder.end();
  }
});

test("keepArchived: a failed audit insert rolls the purge_after move back", async () => {
  const from = new Date(Date.UTC(2031, 0, 1));
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  const c = await rejected(p.id, new Date(from.getTime() + 1000));
  // The audit insert is made to fail inside the same real transaction: the transaction client is wrapped so that
  // only auditEvent.create throws, after the real project update has run.
  const failing = {
    $transaction: (fn, opts) =>
      db.$transaction((t) => fn(new Proxy(t, { get: (o, k) => (k === "auditEvent" ? { create: async () => { throw new Error("audit down"); } } : typeof o[k] === "function" ? o[k].bind(o) : o[k]) })), opts),
  };
  const qf = teardownSweepQueries(failing, 5000);
  await assert.rejects(qf.keepArchived(p.id, from, c.id), /audit down/);
  assert.deepEqual(await purgeAfterOf(p.id), from, "the update is rolled back with the failed audit insert");
  assert.equal((await db.auditEvent.findMany({ where: { projectId: p.id, action: "teardown.keep_archived" } })).length, 0);
});

test("periodSummary and storeNow (b5b-2 decisions 5 and 6): the period decided in Postgres over all its cards, retired ids left out; the database clock", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY), purgeAfter = new Date(Date.now() - DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  const other = await mk({ stage: "archived", archivedAt, purgeAfter });
  const at = (ms, status = "expired") => db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "t", status, decidedAt: new Date(), decidedBy: "system:test", ...(status === "approved" ? { confirmationHash: "h" } : {}), createdAt: new Date(ms) } });
  assert.deepEqual(await q.periodSummary(p.id, purgeAfter), { expired: 0, rejected: false }, "an empty period");
  await at(purgeAfter.getTime() - 1_000, "rejected"); // before the period: never counted
  // Codex PR248-r4: 60 approved (spent) cards of the period, all older than its expiries, never hide them.
  for (let i = 0; i < 60; i++) await at(purgeAfter.getTime() + 10 + i, "approved");
  const a = await at(purgeAfter.getTime() + 1_000);
  const b = await at(purgeAfter.getTime() + 2_000);
  assert.deepEqual(await q.periodSummary(p.id, purgeAfter), { expired: 2, rejected: false }, "every expiry of the period counts, however many cards precede it");
  // An earlier archive's cards stamped a year ahead, retired by the current Archive (one row) and an older one.
  const old = [];
  for (let i = 0; i < 3; i++) old.push(await at(Date.now() + 365 * DAY + i, i === 0 ? "rejected" : "expired"));
  const row = (details) => db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details } });
  await row({ grantsRevoked: 0, cardsExpired: 0, retired: [old[0].id, old[1].id] });
  await row({ grantsRevoked: 0, cardsExpired: 0, retired: [old[2].id] });
  // Another project's Archive listing one of this project's ids retires nothing here.
  await db.auditEvent.create({ data: { actor: "system", projectId: other.id, action: "teardown.archive_retired_cards", summary: "test", details: { retired: [a.id] } } });
  assert.deepEqual(await q.periodSummary(p.id, purgeAfter), { expired: 2, rejected: false }, "retired cards count for nothing");
  const r = await at(purgeAfter.getTime() + 3_000, "rejected");
  assert.deepEqual(await q.periodSummary(p.id, purgeAfter), { expired: 2, rejected: true }, "a rejection after 60 other cards is seen");
  assert.ok(b.id && r.id);
  // Design note 2 (Codex PR248-r5): a rejection dated 40 days ahead that Keep archived already used (its
  // teardown.keep_archived row) is used up by id: it never blocks a later period, however its created_at sorts.
  const q2 = await mk({ stage: "archived", archivedAt, purgeAfter });
  const ahead = await db.approval.create({ data: { projectId: q2.id, gate: "purge", action: "teardown.purge", target: `project:${q2.id}`, reason: "t", status: "rejected", decidedAt: new Date(), decidedBy: "kk", createdAt: new Date(Date.now() + 40 * DAY) } });
  assert.deepEqual(await q.periodSummary(q2.id, purgeAfter), { expired: 0, rejected: true }, "not yet used");
  await db.auditEvent.create({ data: { actor: "system", projectId: q2.id, action: "teardown.keep_archived", summary: "test", details: { approvalId: ahead.id, purgeAfter: new Date().toISOString() } } });
  assert.deepEqual(await q.periodSummary(q2.id, purgeAfter), { expired: 0, rejected: false }, "a used-up rejection is excluded by id");
  // Pre-review medium: an expiry listed in a keep row's usedUp is excluded by id too.
  const e2 = await db.approval.create({ data: { projectId: q2.id, gate: "purge", action: "teardown.purge", target: `project:${q2.id}`, reason: "t", status: "expired", decidedAt: new Date(), decidedBy: "system:test", createdAt: new Date(Date.now() + 40 * DAY) } });
  assert.equal((await q.periodSummary(q2.id, purgeAfter)).expired, 1);
  await db.auditEvent.create({ data: { actor: "system", projectId: q2.id, action: "teardown.keep_archived", summary: "test", details: { approvalId: ahead.id, usedUp: [e2.id] } } });
  assert.equal((await q.periodSummary(q2.id, purgeAfter)).expired, 0, "a used-up expiry is excluded by id");
  const t = await q.storeNow();
  const dbT = (await db.$queryRaw`SELECT clock_timestamp() AS t`)[0].t;
  assert.ok(t instanceof Date && Math.abs(dbT.getTime() - t.getTime()) < 60_000);
});

test("keepCandidates (Codex PR249-r2, design note 2): 60 used-up rejections dated ahead never hide the current one; Keep archived moves purge_after and the next period is clear", async () => {
  const from = new Date(Date.now() - 2 * DAY);
  const p = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  const only = await mk({ stage: "archived", archivedAt: new Date(from.getTime() - 30 * DAY), purgeAfter: from });
  // 60 legacy rejections dated a year ahead, all used up by an earlier keep row (and one also retired by an Archive).
  const ahead = [];
  for (let i = 0; i < 60; i++) ahead.push(await rejected(p.id, new Date(Date.now() + 365 * DAY + i)));
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.keep_archived", summary: "test", details: { approvalId: ahead[0].id, purgeAfter: from.toISOString(), usedUp: ahead.map((r) => r.id) } } });
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { retired: [ahead[1].id] } } });
  // Pre-review low 1: a rejection only retired, and one only named by a keep row's approvalId, both dated before the
  // current one, so only the exclusions (not the ordering) keep them from being chosen.
  const retiredOnly = await rejected(p.id, new Date(from.getTime() + 100));
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { retired: [retiredOnly.id] } } });
  const namedOnly = await rejected(p.id, new Date(from.getTime() + 200));
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.keep_archived", summary: "test", details: { approvalId: namedOnly.id } } });
  // The current rejection, dated by the database clock, so older than every used-up one.
  const current = await rejected(p.id, new Date(from.getTime() + 1000));
  // A project whose only rejections are used up or retired has no candidate.
  const u = await rejected(only.id, new Date(from.getTime() + 1000));
  await db.auditEvent.create({ data: { actor: "system", projectId: only.id, action: "teardown.keep_archived", summary: "test", details: { approvalId: "x", usedUp: [u.id] } } });

  // Read every candidate page after the cursor, as the sweep does.
  const all = [];
  for (let after = "00000000-0000-0000-0000-000000000000"; ;) {
    const page = await q.keepCandidates(after, 50);
    assert.ok(page.length <= 50, "the page is bounded");
    for (let i = 1; i < page.length; i++) assert.ok(page[i - 1].projectId < page[i].projectId, "one row per project, in id order");
    all.push(...page);
    if (page.length < 50) break;
    after = page[page.length - 1].projectId;
  }
  const mine = all.filter((r) => r.projectId === p.id);
  assert.deepEqual(mine, [{ projectId: p.id, purgeAfter: from, approvalId: current.id }], "the eligible rejection is chosen, never a used-up one");
  assert.ok(!all.some((r) => r.projectId === only.id), "no candidate when every rejection is used up");

  const to = await q.keepArchived(p.id, mine[0].purgeAfter, mine[0].approvalId);
  assert.ok(to instanceof Date && to.getTime() > from.getTime(), "Keep archived moves purge_after");
  assert.deepEqual(await purgeAfterOf(p.id), to);
  // The next period: no rejection left in it, so the daily run raises its card; and no candidate for this project now.
  assert.deepEqual(await q.periodSummary(p.id, to), { expired: 0, rejected: false });
  const again = await q.keepCandidates("00000000-0000-0000-0000-000000000000", 100000);
  assert.ok(!again.some((r) => r.projectId === p.id), "the used rejection is no candidate again");
});

test("approvedCandidates and pendingToClose (Codex PR249-r3, design note 2): only actionable cards are read, so no number of retired, spent or open cards hides one", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY), purgeAfter = new Date(Date.now() - DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  const mkCard = (projectId, status, createdAt) => db.approval.create({ data: { projectId, gate: "purge", action: "teardown.purge", target: `project:${projectId}`, reason: "t", status,
    ...(status === "pending" ? {} : { decidedAt: new Date(), decidedBy: "kk" }), ...(status === "approved" ? { confirmationHash: "h" } : {}), createdAt } });
  // 60 approved cards of an earlier archive dated a year ahead, retired by the current Archive, grants still unspent.
  const retired = [];
  for (let i = 0; i < 60; i++) {
    const c = await mkCard(p.id, "approved", new Date(Date.now() + 365 * DAY + i));
    await grant(c.id, p.id, {});
    retired.push(c.id);
  }
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { retired } } });
  const spent = await mkCard(p.id, "approved", new Date(Date.now() - 1000));
  await grant(spent.id, p.id, { uses: 1 });
  const before = await mkCard(p.id, "approved", new Date(archivedAt.getTime() - 1000)); // an earlier archive's card
  await grant(before.id, p.id, {});
  const skipped = await mkCard(p.id, "approved", new Date(Date.now() - 3000));
  await grant(skipped.id, p.id, {});
  const current = await mkCard(p.id, "approved", new Date(Date.now() - 2000));
  await grant(current.id, p.id, {});
  // Pre-review low 1: a revoked grant, an expired grant, and a card whose project is no longer archived.
  const revoked = await mkCard(p.id, "approved", new Date(Date.now() - 500));
  await grant(revoked.id, p.id, { revokedAt: new Date() });
  const expiredG = await mkCard(p.id, "approved", new Date(Date.now() - 400));
  await grant(expiredG.id, p.id, { issuedAt: new Date(Date.now() - 2 * DAY), expiresAt: new Date(Date.now() - 1000) });
  const gone = await mk({ stage: "building", archivedAt, purgeAfter });
  const goneCard = await mkCard(gone.id, "approved", new Date(Date.now() - 300));
  await grant(goneCard.id, gone.id, {});
  const now = new Date();
  const got = await q.approvedCandidates(now, [skipped.id], 50);
  assert.ok(!got.some((c) => c.id === goneCard.id), "a card of a project no longer archived is left out");
  const mine = got.filter((c) => c.projectId === p.id);
  assert.deepEqual(mine.map((c) => c.id), [current.id], "only the actionable approved card; retired, spent, earlier-archive and skipped ones are left out");
  assert.equal(mine[0].status, "approved");
  assert.equal(mine[0].target, `project:${p.id}`);
  assert.ok(mine[0].createdAt instanceof Date);
  assert.deepEqual((await q.approvedCandidates(now, [], 50)).filter((c) => c.projectId === p.id).map((c) => c.id), [current.id, skipped.id], "newest first");

  // pendingToClose: 60 newer open cards on other archived projects never hide a restored project's card or an old one.
  const cutoff = new Date(Date.now() - 7 * DAY);
  for (let i = 0; i < 60; i++) {
    const o = await mk({ stage: "archived", archivedAt, purgeAfter });
    await mkCard(o.id, "pending", new Date(Date.now() - i));
  }
  const restoredP = await mk({ stage: "building" });
  const r = await mkCard(restoredP.id, "pending", new Date(Date.now()));
  const old = await mk({ stage: "archived", archivedAt, purgeAfter });
  const o1 = await mkCard(old.id, "pending", new Date(cutoff.getTime() - 1000));
  const fresh = await mk({ stage: "archived", archivedAt, purgeAfter });
  const f1 = await mkCard(fresh.id, "pending", new Date(cutoff.getTime() + 1000));
  const close = (await q.pendingToClose(cutoff, 100000)).map((c) => c.id);
  assert.ok(close.includes(r.id), "a restored project's card is closed");
  assert.ok(close.includes(o1.id), "an unanswered card past the cutoff is closed");
  assert.ok(!close.includes(f1.id), "a fresh card of an archived project stays open");
  assert.equal((await q.pendingToClose(cutoff, 1)).length, 1, "the page is bounded");
});

test("periodSummary (Codex PR249-r3): a card raised before the current archive (purge_after before archived_at) never counts", async () => {
  const purgeAfter = new Date(Date.now() - 10 * DAY), archivedAt = new Date(Date.now() - 5 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  const between = await rejected(p.id, new Date(Date.now() - 7 * DAY));
  assert.deepEqual(await q.periodSummary(p.id, purgeAfter), { expired: 0, rejected: false }, "the earlier archive's rejection does not block the period");
  assert.equal(await q.keepArchived(p.id, purgeAfter, between.id), null, "and Keep archived refuses it too, so the two agree");
});

test("queuedApprovals (Codex PR252-r2, design note 4): every queued approval of the current archive, no page, retired, spent and earlier-archive cards left out", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY), purgeAfter = new Date(Date.now() - DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  const mkCard = (projectId, status, createdAt) => db.approval.create({ data: { projectId, gate: "purge", action: "teardown.purge", target: `project:${projectId}`, reason: "t", status,
    decidedAt: new Date(), decidedBy: "kk", ...(status === "approved" ? { confirmationHash: "h" } : {}), createdAt } });
  const retired = [];
  for (let i = 0; i < 60; i++) {
    const c = await mkCard(p.id, "approved", new Date(Date.now() + 365 * DAY + i));
    await grant(c.id, p.id, {});
    retired.push(c.id);
  }
  await db.auditEvent.create({ data: { actor: "system", projectId: p.id, action: "teardown.archive_retired_cards", summary: "test", details: { retired } } });
  const spent = await mkCard(p.id, "approved", new Date(Date.now() - 1000));
  await grant(spent.id, p.id, { uses: 1 });
  const before = await mkCard(p.id, "approved", new Date(archivedAt.getTime() - 1000));
  await grant(before.id, p.id, {});
  const older = await mkCard(p.id, "approved", new Date(Date.now() - 3000));
  await grant(older.id, p.id, {});
  const current = await mkCard(p.id, "approved", new Date(Date.now() - 2000));
  await grant(current.id, p.id, {});
  const other = await mk({ stage: "archived", archivedAt, purgeAfter });
  const otherCard = await mkCard(other.id, "approved", new Date(Date.now() - 2500));
  await grant(otherCard.id, other.id, {});
  assert.deepEqual(await q.queuedApprovals(p.id, new Date()), [current.id, older.id], "both queued approvals, newest first; nothing retired, spent, from an earlier archive or another project");
  assert.deepEqual(await q.queuedApprovals(p.id, new Date(Date.now() + 365 * DAY)), [], "an expired grant is not queued");
});
