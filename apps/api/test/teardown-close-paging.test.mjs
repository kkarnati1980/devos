// DEVOS-255 M2.5-b5d-2 (docs/modules/M2.5.md "M2.5-b5d-2"): the close pass pages through every card to close (an id
// keyset, CLOSE_PAGES pages a tick), expiring page by page; and a Postgres count or ledger head is trusted only by type.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TeardownSweepJob, PURGE_ACTION, CLOSE_PAGES } from "../dist/teardown-sweep.js";
import { dbCount, recordPurgeRaiseIn } from "../dist/approvals.js";
import { teardownCardReads } from "../dist/teardown-runtime.js";

const DAY = 86_400_000;
const T0 = Date.parse("2026-11-16T10:00:00Z"); // not the daily run's minute (03:10 IST)
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A sweep over `cards` whose store read is the Postgres `pendingToClose` contract (id order, after `afterId`). */
function harness(cards, projects, { stuck = false } = {}) {
  const reads = [];
  const expired = [];
  const job = new TeardownSweepJob({
    listDue: async () => [],
    project: async (id) => (projects.has(id) ? { ...projects.get(id) } : null),
    activeCounts: async () => ({}),
    cards: async () => [],
    raise: async () => ({ id: "x" }),
    raiseLocked: async () => ({ refused: "unused" }),
    expire: async (ids, reason) => {
      expired.push({ ids: [...ids], reason });
      for (const id of ids) cards.get(id).status = "expired";
      return [...ids];
    },
    unspentGrant: async () => null,
    grantUsed: async () => false,
    currentPending: async () => [],
    queuedApprovals: async () => [],
    approvedCandidates: async () => [],
    periodSummary: async () => ({ expired: 0, rejected: false }),
    keepCandidates: async () => [],
    storeNow: async () => new Date(T0),
    pendingToClose: async (cutoff, limit, afterId) => {
      reads.push(afterId ?? null);
      const rows = [...cards.values()].filter((c) => c.status === "pending" && c.action === PURGE_ACTION
        && ((projects.has(c.projectId) && projects.get(c.projectId).stage !== "archived") || c.createdAt <= cutoff)
        && (stuck || afterId === undefined || c.id > afterId))
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      return rows.slice(0, limit).map((c) => ({ ...c }));
    },
    purge: async () => { throw new Error("no purge here"); },
    keepArchived: async () => false,
    log: () => {},
    now: () => T0,
  });
  return { job, reads, expired };
}

const card = (n, projectId, createdAt) => ({ id: uuid(n), status: "pending", action: PURGE_ACTION, target: `project:${projectId}`, projectId, createdAt, decidedAt: null });

test("M2.5-b5d-2: one close pass closes more than a page of cards, page by page, by id keyset", async () => {
  const projects = new Map();
  const cards = new Map();
  // 130 restored projects (a page is 50), and one archived project with an old and a fresh card.
  for (let i = 0; i < 130; i++) {
    const pid = uuid(100000 + i);
    projects.set(pid, { id: pid, slug: `p${i}`, stage: "building", purgeAfter: null, archivedAt: null });
    const c = card(i + 1, pid, new Date(T0 - DAY));
    cards.set(c.id, c);
  }
  const A = uuid(900000);
  projects.set(A, { id: A, slug: "a", stage: "archived", archivedAt: new Date(T0 - 40 * DAY), purgeAfter: new Date(T0 - DAY) });
  const old = card(500, A, new Date(T0 - 8 * DAY));
  const fresh = card(501, A, new Date(T0 - DAY));
  cards.set(old.id, old);
  cards.set(fresh.id, fresh);
  const h = harness(cards, projects);
  await h.job.tick();
  const open = [...cards.values()].filter((c) => c.status === "pending").map((c) => c.id);
  assert.deepEqual(open, [fresh.id], "every restored project's card and the 7-day-old card closed in one tick; the fresh card stays open");
  assert.equal(h.reads.length, 3, "130 + 1 cards to close are three pages");
  assert.equal(h.reads[0], null, "the first page has no keyset");
  assert.equal(h.reads[1], uuid(50), "the next page starts after the last id of the one before");
  assert.ok(h.expired.every((e) => e.ids.length <= 50), "each expiry is at most one page");
  assert.ok(h.expired.some((e) => e.reason === "purge-card-unanswered-7-days" && e.ids.includes(old.id)));
});

test("M2.5-b5d-2: the pass reads at most CLOSE_PAGES pages a tick and never re-reads a page whose keyset did not move", async () => {
  const projects = new Map();
  const cards = new Map();
  const n = (CLOSE_PAGES + 3) * 50;
  for (let i = 0; i < n; i++) {
    const pid = uuid(100000 + i);
    projects.set(pid, { id: pid, slug: `p${i}`, stage: "building", purgeAfter: null, archivedAt: null });
    const c = card(i + 1, pid, new Date(T0 - DAY));
    cards.set(c.id, c);
  }
  const h = harness(cards, projects);
  await h.job.tick();
  assert.equal(h.reads.length, CLOSE_PAGES, "bounded per tick");
  assert.equal([...cards.values()].filter((c) => c.status === "pending").length, 150, "the rest waits for the next tick");
  await h.job.tick();
  assert.equal([...cards.values()].filter((c) => c.status === "pending").length, 0, "and the next tick closes it");

  // A store that ignores the keyset hands the same page back: the pass stops instead of reading it CLOSE_PAGES times.
  const stuckCards = new Map();
  for (let i = 0; i < 60; i++) {
    const c = card(i + 1, uuid(900001), new Date(T0 - 8 * DAY));
    stuckCards.set(c.id, c);
  }
  const s = harness(stuckCards, new Map([[uuid(900001), { id: uuid(900001), slug: "s", stage: "archived", archivedAt: new Date(T0 - 40 * DAY), purgeAfter: new Date(T0 - DAY) }]]), { stuck: true });
  // Expiry leaves these cards pending (a store that refuses them), so every read returns the same rows.
  s.job["d"].expire = async (ids) => { s.expired.push({ ids: [...ids] }); return []; };
  await s.job.tick();
  assert.ok(s.reads.length <= 3, `a keyset that does not move stops the pass (${s.reads.length} reads)`);
});

test("M2.5-b5d-2: pendingToClose sends the keyset to Postgres as a uuid and orders by id", async () => {
  const calls = [];
  const db = { $transaction: async (fn) => fn({ $queryRawUnsafe: async (sql, ...args) => { calls.push({ sql, args }); return []; } }) };
  const q = teardownCardReads(db, 1000);
  await q.pendingToClose(new Date(T0), 50);
  await q.pendingToClose(new Date(T0), 50, uuid(7));
  assert.match(calls[0].sql, /\$3::uuid IS NULL OR a\.id > \$3::uuid/);
  assert.match(calls[0].sql, /ORDER BY a\.id LIMIT \$2::int/);
  assert.deepEqual(calls[0].args.slice(1), [50, null]);
  assert.deepEqual(calls[1].args.slice(1), [50, uuid(7)]);
});

test("M2.5-b5d-2: dbCount trusts only a safe non-negative integer by type", () => {
  for (const v of [null, undefined, false, true, "", "0", "3", 1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, {}, []]) {
    assert.equal(dbCount(v), null, `${String(v)} is refused`);
  }
  assert.equal(dbCount(0), 0);
  assert.equal(dbCount(7), 7);
});

test("M2.5-b5d-2 (#266 pre-review nit): recordPurgeRaiseIn refuses a ledger head that is not a number by type", async () => {
  for (const s of [null, "0", false, -1, 1.5]) {
    let wrote = false;
    const tx = { $queryRaw: async () => [{ s, t: "2026-11-29T10:00:00.123456Z" }], auditEvent: { create: async () => { wrote = true; } } };
    await assert.rejects(recordPurgeRaiseIn(tx, uuid(1), uuid(2)), (e) => e.code === "ledger-unreadable", `head ${String(s)}`);
    assert.equal(wrote, false, "nothing is recorded");
  }
  let details = null;
  const tx = { $queryRaw: async () => [{ s: 0, t: "2026-11-29T10:00:00.123456Z" }], auditEvent: { create: async ({ data }) => { details = data.details; } } };
  await recordPurgeRaiseIn(tx, uuid(1), uuid(2));
  assert.equal(details.seqAtRaise, 0, "an empty ledger (head 0, a number) is still recorded");
});

test("M2.5-b5d-2: periodSummary reads the expiry count by type; a null count is unreadable, never an empty period", async () => {
  for (const expired of [null, "0", false]) {
    const db = { $transaction: async (fn) => fn({ $queryRawUnsafe: async () => [{ expired, rejected: false }] }) };
    await assert.rejects(teardownCardReads(db, 1000).periodSummary(uuid(1), new Date(T0)), /period-unreadable/);
  }
  const db = { $transaction: async (fn) => fn({ $queryRawUnsafe: async () => [{ expired: 0, rejected: false }] }) };
  assert.deepEqual(await teardownCardReads(db, 1000).periodSummary(uuid(1), new Date(T0)), { expired: 0, rejected: false });
});
