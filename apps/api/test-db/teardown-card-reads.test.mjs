// DEVOS-255 M2.5-b5b-2a-1a-α (docs/modules/M2.5.md, design note 5): the sweep's purge-card reads on real Postgres,
// through the exact code part β wires into the sweep (`teardownCardReads`). Every read that hands back a pending or
// approved purge card applies `CURRENT_ARCHIVE_CARD_SQL`, so an earlier archive's card never stands in for the current one.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { teardownCardReads } from "../dist/teardown-runtime.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const q = teardownCardReads(db, 5000);
const DAY = 86_400_000;
const mk = async (data) => {
  const slug = `m25a1a-${randomBytes(4).toString("hex")}`;
  return db.project.create({ data: { slug, name: `Project ${slug}`, ...data } });
};
const grant = (approvalId, projectId, data) =>
  db.approvalGrant.create({ data: { approvalId, projectId, scopeAction: "teardown.purge", issuedBy: "kk:test", expiresAt: new Date(Date.now() + DAY), ...data } });
const rejected = (projectId, createdAt) =>
  db.approval.create({ data: { projectId, gate: "purge", action: "teardown.purge", target: `project:${projectId}`, reason: "test purge card", status: "rejected", decidedAt: createdAt, createdAt } });
const retire = (projectId, ids) =>
  db.auditEvent.create({ data: { actor: "system", projectId, action: "teardown.archive_retired_cards", summary: "test", details: { grantsRevoked: 0, cardsExpired: 0, retired: ids } } });

test("currentPending (design note 5, Codex PR252-r5): only the current archive's pending cards; a legacy card from before the archive, a retired one, a decided one or another project's is left out", async () => {
  const archivedAt = new Date(Date.now() - 5 * DAY), purgeAfter = new Date(Date.now() - DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  const pending = (projectId, createdAt) => db.approval.create({ data: { projectId, gate: "purge", action: "teardown.purge", target: `project:${projectId}`, reason: "t", createdAt } });
  assert.deepEqual(await q.currentPending(p.id), [], "no card yet");
  const legacy = await pending(p.id, new Date(archivedAt.getTime() - DAY)); // an earlier archive's, never seen restored
  const ahead = await pending(p.id, new Date(Date.now() + 365 * DAY)); // an earlier archive's, app clock far ahead
  await retire(p.id, [ahead.id]);
  await rejected(p.id, new Date(Date.now() - 1000));
  const other = await mk({ stage: "archived", archivedAt, purgeAfter });
  await pending(other.id, new Date(Date.now() - 1000));
  assert.deepEqual(await q.currentPending(p.id), [], "neither the legacy nor the retired card is this archive's");
  const a = await pending(p.id, new Date(Date.now() - 2000));
  const b = await pending(p.id, new Date(Date.now() - 1000));
  const got = await q.currentPending(p.id);
  assert.deepEqual(got.map((c) => c.id), [a.id, b.id], "the current archive's pending cards, oldest first");
  assert.equal(got[0].status, "pending");
  assert.equal(got[0].projectId, p.id);
  assert.ok(got[0].createdAt instanceof Date && got[0].decidedAt === null);
  assert.ok(legacy.id);
  const restored = await mk({ stage: "building" });
  await pending(restored.id, new Date());
  assert.deepEqual(await q.currentPending(restored.id), [], "a project that is not archived has no current archive card");
});

test("periodSummary and storeNow (b5b-2 decisions 5 and 6, design note 5): the period decided in Postgres over all its cards, retired ids left out; the database clock", async () => {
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
  const got = await q.approvedCandidates(now, [skipped.id], 100000);
  assert.ok(!got.some((c) => c.id === goneCard.id), "a card of a project no longer archived is left out");
  const mine = got.filter((c) => c.projectId === p.id);
  assert.deepEqual(mine.map((c) => c.id), [current.id], "only the actionable approved card; retired, spent, earlier-archive and skipped ones are left out");
  assert.equal(mine[0].status, "approved");
  assert.equal(mine[0].target, `project:${p.id}`);
  assert.ok(mine[0].createdAt instanceof Date);
  assert.deepEqual((await q.approvedCandidates(now, [], 100000)).filter((c) => c.projectId === p.id).map((c) => c.id), [current.id, skipped.id], "newest first");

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
  // M2.5-b5d-2: id keyset pages cover every card to close exactly once, in id order. Pre-review low 1: 15 more
  // restored projects' cards, so there are more cards to close than a page of 7 and the keyset is used on Postgres.
  for (let i = 0; i < 15; i++) {
    const rp = await mk({ stage: "building" });
    await mkCard(rp.id, "pending", new Date(Date.now() - i));
  }
  const all = (await q.pendingToClose(cutoff, 100000)).map((c) => c.id);
  assert.ok(all.length > 14, `more than two pages of 7 to close (${all.length})`);
  const paged = [];
  let afterId;
  for (let i = 0; i < 10000; i++) {
    const page = await q.pendingToClose(cutoff, 7, afterId);
    paged.push(...page.map((c) => c.id));
    if (page.length < 7) break;
    afterId = page[page.length - 1].id;
  }
  assert.deepEqual(paged, all.slice().sort(), "pages of 7, each after the last id, read the same cards as one big page");
  assert.deepEqual(all, all.slice().sort(), "the read is in id order");
});


test("periodSummary (Codex PR249-r3): a card raised before the current archive (purge_after before archived_at) never counts", async () => {
  const purgeAfter = new Date(Date.now() - 10 * DAY), archivedAt = new Date(Date.now() - 5 * DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  await rejected(p.id, new Date(Date.now() - 7 * DAY));
  assert.deepEqual(await q.periodSummary(p.id, purgeAfter), { expired: 0, rejected: false }, "the earlier archive's rejection does not block the period");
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

test("design note 12 (Codex PR265-r3): queuedApprovals and approvedCandidates leave out an approval whose only grant is a legacy multi-use one", async () => {
  const archivedAt = new Date(Date.now() - 31 * DAY), purgeAfter = new Date(Date.now() - DAY);
  const p = await mk({ stage: "archived", archivedAt, purgeAfter });
  const approved = (createdAt) => db.approval.create({ data: { projectId: p.id, gate: "purge", action: "teardown.purge", target: `project:${p.id}`, reason: "t", status: "approved",
    decidedAt: new Date(), decidedBy: "kk", confirmationHash: "h", createdAt } });
  const legacy = await approved(new Date(Date.now() - 2000));
  await grant(legacy.id, p.id, { maxUses: 3 });
  const usable = await approved(new Date(Date.now() - 3000));
  await grant(usable.id, p.id, { maxUses: 1 });
  assert.deepEqual(await q.queuedApprovals(p.id, new Date()), [usable.id]);
  assert.deepEqual((await q.approvedCandidates(new Date(), [], 100000)).filter((c) => c.projectId === p.id).map((c) => c.id), [usable.id]);
});
