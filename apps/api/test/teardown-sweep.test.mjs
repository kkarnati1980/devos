// DEVOS-245 (M2.5-b2, docs/modules/M2.5.md "M2.5-b2 decisions"): the purge card and the teardown jobs, with the real
// M2.3 approvals core (memory store) and the real M1.7 engine issuing and checking the card's grant. AT3 through the
// jobs: no approved card → zero purge calls; the purge-due job only raises a card; Keep archived moves purge_after.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryPolicyStore, PolicyEngine } from "@devos/policy";
import { TeardownError } from "@devos/teardown";
import { KkSessionRegistry } from "../dist/auth.js";
import { Approvals, isUsablePurgeGrant, MemoryApprovalStore, MEMORY_ARCHIVE_RETIRED_BY, parseCard, replacedReason, REASON_MAX, REPLACEABLE_REASON_MAX } from "../dist/approvals.js";
import {
  TeardownSweepJob, purgeCard, purgeStoppedCard, countsText, stopReason, LINEAR_DETAIL_CODES, istClock, withLimit, PurgeTimeout,
  PURGE_ACTION, PURGE_STOPPED_ACTION, KEEP_ARCHIVED_MS, PURGE_TIME_LIMIT_MS, ARCHIVE_RETIRED_BY, STOP_REPLACED_REASON,
} from "../dist/teardown-sweep.js";
import { buildTeardownSweep, purgeCardAuthorizer } from "../dist/teardown-runtime.js";

const KEY = Buffer.alloc(32, 7);
const P = "11111111-2222-4333-8444-555555555555";
const Q = "22222222-2222-4333-8444-555555555555";
const DAY = 86_400_000;
// 03:15 IST on 17 Nov 2026 (21:45 UTC on 16 Nov): just after the daily run's time.
const T0 = Date.parse("2026-11-16T21:45:00Z");
const SECRET = "ghp_TESTONLY_not_a_real_token_0123456789";

const purgeRule = {
  id: "r-purge", name: "purge needs KK", version: 1, priority: 10, actions: ["teardown.*"], resources: [], principals: [],
  roles: [], environments: [], effect: "require_approval", constraints: {}, enabled: true,
};

function setup({ purgeImpl, purgeTimeoutMs, mode = "enforce", rules = [purgeRule], periodSummary, storeReads = false, storeClock = false } = {}) {
    const failDue = { n: 0 };
  const failRaise = { n: 0 };
  let now = T0;
  const kk = new KkSessionRegistry();
  const policyStore = new MemoryPolicyStore({ mode, rules });
  const engine = new PolicyEngine({ store: policyStore, hmacKey: KEY, now: () => now, verifyKkSession: kk.verify });
  const store = new MemoryApprovalStore();
  const approvals = new Approvals({ store, grants: engine, notifier: null, verifyKkSession: kk.verify, now: () => now });
  const projects = new Map([[P, { id: P, slug: "acme", stage: "archived", archivedAt: new Date(T0 - 31 * DAY), purgeAfter: new Date(T0 - DAY) }]]);
  const counts = { [P]: { github: 2, coolify: 5 } };
  const calls = { purge: [], providerCalls: 0, keep: [] };
  // M2.5-b5a: the guarded raise re-reads these rows (in Postgres: under the project lock, in the raise's transaction).
  store.guardRow = (id) => (projects.has(id) ? { ...projects.get(id) } : null);
  const hooks = { beforeLockedRaise: null, refuseLocked: null, beforeCounts: null, afterLockedRaise: null, failGrantUsed: false };
  const logs = [];
  // β1: the ids an Archive retired (Postgres: its `teardown.archive_retired_cards` rows); only the store reads use them.
  const retired = new Set();
  const storeCalls = [];
  // M2.5-b5b-2a-2 design note 3: the raise's own blocker checks read the same grants, retired ids and Keep rows the
  // harness's store fakes use (Postgres reads them in the raise's transaction).
  // Design note 12: the one usable-purge-grant rule, shared with the Postgres reads.
  store.grantLive = (approvalId, at) => [...policyStore.grants].some((g) => g.approvalId === approvalId && isUsablePurgeGrant(g, at));
  store.periodExcluded = (id) => ({ retired: retired.has(id), usedUp: calls.keep.some((k) => (k.usedUp ?? []).includes(id)), kept: calls.keep.some((k) => k.approvalId === id) });
  // β3 (b5b-2 decision 6): how far the store's clock is from the job's (0: they agree); `fail` makes the read throw.
  const storeSkew = { ms: 0, fail: false };
  const purge = async (projectId, grantId, cardCreatedAt) => {
    calls.purge.push({ projectId, grantId });
    // The real purge checks `teardown.purge` once before any provider call (M2.5-a1), with the production authorizer.
    const d = await purgeCardAuthorizer(engine, projectId, grantId, cardCreatedAt, async () => projects.get(projectId)?.archivedAt ?? null, async () => [...policyStore.grants].find((g) => g.id === grantId)?.maxUses ?? null)("teardown.purge", `project:${projectId}`);
    if (d !== "allow") throw new TeardownError("approval_required", false, "approval needed");
    calls.providerCalls++;
    if (purgeImpl) return purgeImpl(projectId);
    projects.get(projectId).stage = "purged";
    return { purged: true, report: { hits: [], errors: [] } };
  };
  const job = new TeardownSweepJob({
    listDue: async (at, limit) => {
      if (failDue.n > 0) { failDue.n--; throw new Error("db blip"); }
      return [...projects.values()].filter((p) => p.stage === "archived" && p.purgeAfter && p.purgeAfter <= at).slice(0, limit).map((p) => ({ ...p }));
    },
    project: async (id) => (projects.has(id) ? { ...projects.get(id) } : null),
    activeCounts: async (id) => {
      if (hooks.beforeCounts) await hooks.beforeCounts(id);
      return { ...(counts[id] ?? {}) };
    },
    cards: (f) => approvals.store.list(f),
    raise: (c) => {
      if (failRaise.n > 0) { failRaise.n--; return Promise.reject(new Error("db blip")); }
      return approvals.raiseCard(c);
    },
    raiseLocked: async (c, g) => {
      if (hooks.beforeLockedRaise) await hooks.beforeLockedRaise(c, g);
      const refused = hooks.refuseLocked?.(c);
      if (refused) return { refused };
      if (failRaise.n > 0) { failRaise.n--; throw new Error("db blip"); }
      const r = await approvals.raiseGuardedCard(c, { projectId: c.projectId, ...g });
      // A raise that committed, then failed on the way back (the reply was lost).
      if (hooks.afterLockedRaise) hooks.afterLockedRaise(c, r);
      return r;
    },
    expire: (ids, reason) => approvals.expireCardsById(ids, reason),
    ...(periodSummary ? { periodSummary: (id, since) => periodSummary(store, id, since) } : {}),
    ...(storeClock ? { storeNow: async () => { if (storeSkew.fail) throw new Error("store-clock-unreadable"); return new Date(now + storeSkew.ms); } } : {}),
    ...(storeReads ? memoryStoreReads(store, projects, policyStore, retired, (id) => storeCalls.push(id), calls.keep) : {}),
    unspentGrant: async (approvalId, at) => {
      return [...policyStore.grants].find((g) => g.approvalId === approvalId && isUsablePurgeGrant(g, at))?.id ?? null;
    },
    grantUsed: async (grantId) => {
      if (hooks.failGrantUsed) throw new Error("db blip");
      return [...policyStore.grants].some((g) => g.id === grantId && g.uses >= 1);
    },
    purge,
    keepArchived: async (id, from, to, approvalId) => {
      const p = projects.get(id);
      if (!p || p.stage !== "archived" || p.purgeAfter?.getTime() !== from.getTime()) return false;
      // β1: as in Postgres, only a rejection of the current archive (not retired, raised at or after archived_at).
      const c = store.cards.get(approvalId);
      if (!c || c.status !== "rejected" || retired.has(approvalId) || c.createdAt.getTime() < p.archivedAt.getTime()) return false;
      p.purgeAfter = to;
      calls.keep.push({ id, to, approvalId });
      return true;
    },
    log: (e) => logs.push(e),
    now: () => now,
    purgeTimeoutMs,
  });
  const session = kk.mint("kk@example.com");
  const purgeCards = (status) => approvals.store.list({ action: PURGE_ACTION, limit: 50, ...(status ? { status } : {}) });
  return { storeSkew, retired, storeCalls, hooks, failDue, failRaise, job, approvals, store, engine, policyStore, projects, counts, calls, logs, session, purgeCards, advance: (ms) => (now += ms), now: () => now };
}

/**
 * β1: the Postgres wiring's four store reads (`teardownCardReads`), on the memory store, by the same conditions: a purge
 * card on its own project's target, of the current archive (raised at or after `archived_at`, project archived, not in
 * an Archive's `retired` list), no page. `periodSummary` comes with them (current archive, retired ids left out).
 */
function memoryStoreReads(store, projects, policyStore, retired, note, keepRows = []) {
  const own = (c) => c.action === PURGE_ACTION && c.projectId && c.target === `project:${c.projectId}`;
  const current = (c) => {
    const p = projects.get(c.projectId);
    return own(c) && p?.stage === "archived" && p.archivedAt && c.createdAt.getTime() >= p.archivedAt.getTime() && !retired.has(c.id);
  };
  const unspent = (id, at) => [...policyStore.grants].some((g) => g.approvalId === id && isUsablePurgeGrant(g, at));
  const all = () => [...store.cards.values()];
  return {
    currentPending: async (id) => { note("currentPending"); return all().filter((c) => c.projectId === id && c.status === "pending" && current(c)); },
    queuedApprovals: async (id, at) => { note("queuedApprovals"); return all().filter((c) => c.projectId === id && c.status === "approved" && current(c) && unspent(c.id, at)).map((c) => c.id); },
    approvedCandidates: async (at, skip, limit) => {
      note("approvedCandidates");
      return all().filter((c) => c.status === "approved" && current(c) && unspent(c.id, at) && !skip.includes(c.id))
        .sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
    },
    // M2.5-b5d-2: id order, ids after `afterId` (the Postgres keyset).
    pendingToClose: async (cutoff, limit, afterId) => {
      note("pendingToClose");
      return all().filter((c) => c.status === "pending" && own(c)
        && ((projects.has(c.projectId) && projects.get(c.projectId).stage !== "archived") || c.createdAt <= cutoff)
        && (afterId === undefined || c.id > afterId))
        .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit);
    },
    keepCandidates: async (after, limit) => {
      note("keepCandidates");
      const used = new Set(keepRows.flatMap((k) => [k.approvalId, ...(k.usedUp ?? [])]));
      return [...projects.values()].filter((p) => p.stage === "archived" && p.purgeAfter && p.id > after).sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((p) => {
          const c = all().filter((x) => x.projectId === p.id && x.status === "rejected" && current(x) && x.createdAt >= p.purgeAfter && !used.has(x.id))
            .sort((a, b) => a.createdAt - b.createdAt)[0];
          return c ? { projectId: p.id, purgeAfter: p.purgeAfter, approvalId: c.id, decidedAt: c.decidedAt ?? null, createdAt: c.createdAt } : null;
        }).filter(Boolean).slice(0, limit);
    },
    periodSummary: async (id, since) => {
      note("periodSummary");
      const period = all().filter((c) => c.projectId === id && current(c) && c.createdAt.getTime() >= since.getTime());
      return { expired: period.filter((c) => c.status === "expired").length, rejected: period.some((c) => c.status === "rejected") };
    },
  };
}

const approve = (s, id) => s.approvals.approve(s.session, id, { confirmation: `PURGE project:${P}` });

test("AT3: the daily run only raises one gate-5 purge card naming per-provider counts; no approved card → zero purge calls", async () => {
  const s = setup();
  await s.job.tick();
  const cards = await s.purgeCards();
  assert.equal(cards.length, 1);
  const c = cards[0];
  assert.equal(c.gate, "purge");
  assert.equal(c.action, "teardown.purge");
  assert.equal(c.target, `project:${P}`);
  assert.equal(c.projectId, P);
  assert.match(c.reason, /^Purge project acme\? This deletes its code, stacks, data and backups for good\./);
  assert.match(c.reason, /Coolify: 5, GitHub: 2/);
  assert.match(c.consequence, /Reject to keep acme archived for another 30 days/);
  assert.match(c.consequence, /Restore/);
  assert.equal(s.calls.purge.length, 0, "the purge-due job never purges");
  assert.equal(s.calls.providerCalls, 0);
  // More ticks, the same day and later days, with the card pending: no second card, still no purge.
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 1);
  assert.equal(s.calls.purge.length, 0);
});

test("AT3: an approved card (typed confirmation) runs the purge once under its grant; the grant is then used up", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await assert.rejects(s.approvals.approve(s.session, c.id, {}), /purge-confirmation-mismatch/);
  await approve(s, c.id);
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1);
  assert.equal(s.calls.providerCalls, 1);
  const grant = [...s.policyStore.grants].find((g) => g.approvalId === c.id);
  assert.equal(s.calls.purge[0].grantId, grant.id);
  assert.equal(grant.uses, 1);
  assert.equal(s.projects.get(P).stage, "purged");
  assert.ok(s.logs.some((l) => l.msg === "teardown-purged" && l.projectId === P));
  s.advance(DAY);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1, "no second purge");
  assert.equal((await s.purgeCards()).length, 1, "a purged project gets no new card");
});

test("AT3: an approved card whose grant KK revoked never purges (zero provider calls)", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  const { grantId } = await approve(s, c.id);
  assert.equal(await s.engine.revokeGrant(s.session, grantId), true);
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 0);
  assert.equal(s.calls.providerCalls, 0);
  assert.equal(s.projects.get(P).stage, "archived");
});

test("AT3: Keep archived (reject) moves purge_after by 30 days, once; no purge; the card is raised again only in the new period", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  s.advance(2 * DAY);
  await s.approvals.reject(s.session, c.id);
  const decidedAt = s.now();
  await s.job.tick();
  assert.equal(s.calls.keep.length, 1);
  assert.equal(s.projects.get(P).purgeAfter.getTime(), decidedAt + KEEP_ARCHIVED_MS);
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal(s.calls.keep.length, 1, "moved once");
  assert.equal(s.calls.purge.length, 0);
  assert.equal((await s.purgeCards()).length, 1, "no card before the new purge_after");
  s.advance(30 * DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1, "a new card after the new purge_after");
});

test("decision 1: the job itself expires an unanswered card after 7 days and re-raises it once, then nothing happens (Codex PR181-r2)", async () => {
  const s = setup();
  await s.job.tick();
  s.advance(8 * DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1, "re-raised once");
  s.advance(8 * DAY);
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0);
  const expired = await s.purgeCards("expired");
  assert.equal(expired.length, 2);
  assert.ok(s.store.audit.some((a) => a.details?.reason === "purge-card-unanswered-7-days" || JSON.stringify(a).includes("purge-card-unanswered-7-days")));
  assert.equal(s.calls.purge.length, 0);
});

test("Codex PR253-r2: a card Archive retired, dated inside the new period, never uses up the period's 7-day reminder", async () => {
  const s = setup();
  // An earlier archive's pending card dated ahead (the app clock had moved backward), retired by Archive (b5b decision 11).
  const old = await s.approvals.raiseCard(purgeCard({ id: P, slug: "acme" }, {}));
  const row = s.store.cards.get(old.id);
  Object.assign(row, { status: "expired", decidedBy: ARCHIVE_RETIRED_BY, decidedAt: new Date(T0 - 31 * DAY), createdAt: new Date(T0 + DAY) });
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1, "the new period's first card");
  s.advance(8 * DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1, "the unanswered card is re-raised once (decision 1)");
  s.advance(8 * DAY);
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0, "then nothing");
  assert.equal(s.calls.purge.length, 0);
});

test("Codex PR253-r4: 60 retired cards dated ahead fill the page; the store's period count still holds the one-reminder limit", async () => {
  // The Postgres wiring's periodSummary, on the memory store: every purge card of the period, retired ids left out, no page.
  const periodSummary = async (store, id, since) => {
    const all = [...store.cards.values()].filter((c) => c.action === PURGE_ACTION && c.projectId === id
      && c.createdAt.getTime() >= since.getTime() && c.decidedBy !== ARCHIVE_RETIRED_BY);
    return { expired: all.filter((c) => c.status === "expired").length, rejected: all.some((c) => c.status === "rejected") };
  };
  const s = setup({ periodSummary });
  for (let i = 0; i < 60; i++) {
    const old = await s.approvals.raiseCard(purgeCard({ id: P, slug: "acme" }, {}));
    Object.assign(s.store.cards.get(old.id), { status: "expired", decidedBy: ARCHIVE_RETIRED_BY, decidedAt: new Date(T0 - 31 * DAY), createdAt: new Date(T0 + 400 * DAY + i) });
  }
  await s.job.tick();
  s.advance(8 * DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1, "the unanswered card is re-raised once (decision 1)");
  for (let d = 0; d < 4; d++) { s.advance(8 * DAY); await s.job.tick(); }
  assert.equal((await s.purgeCards("pending")).length, 0, "then nothing: the two expiries are counted though the page holds none of them");
  assert.equal([...s.store.cards.values()].filter((c) => c.action === PURGE_ACTION && c.status === "expired").length, 62, "the 60 retired cards plus the period's two; no third card");
  assert.equal(s.calls.purge.length, 0);
});

test("Codex PR253-r4 (pre-review low): an unreadable period count raises no card that tick, and the run is retried", async () => {
  let fail = true;
  const s = setup({ periodSummary: async () => { if (fail) throw new Error("period-unreadable"); return { expired: 0, rejected: false }; } });
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0, "no fallback to the page count");
  assert.ok(s.logs.some((e) => e.msg === "teardown-card-failed" && e.projectId === P));
  fail = false;
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1, "the next tick raises the card");
});

test("β1 (Codex PR252-r5): an earlier archive's pending card does not block the daily card; the guarded raise expires it", async () => {
  for (const storeReads of [false, true]) {
    const s = setup({ storeReads });
    // A recent archive, so the earlier archive's card is under 7 days old and the close pass leaves it alone.
    Object.assign(s.projects.get(P), { archivedAt: new Date(T0 - 2 * DAY), purgeAfter: new Date(T0 - 3_600_000) });
    const legacy = await s.approvals.raiseCard(purgeCard({ id: P, slug: "acme" }, {}));
    // Raised before this archive (an upgrade left it pending): not this archive's card.
    s.store.cards.get(legacy.id).createdAt = new Date(T0 - 3 * DAY);
    const expiries = [];
    const expire = s.job.d.expire;
    s.job.d.expire = (ids, reason) => { expiries.push(reason); return expire(ids, reason); };
    await s.job.tick();
    const closed = await s.store.get(legacy.id);
    assert.equal(closed.status, "expired", `the earlier archive's card is closed (storeReads=${storeReads})`);
    assert.deepEqual(expiries, [], "not by the close pass or the sweep: by the guarded raise, under the lock");
    const pending = await s.purgeCards("pending");
    assert.equal(pending.length, 1, `this archive's daily card is raised (storeReads=${storeReads})`);
    assert.ok(pending[0].createdAt.getTime() >= s.projects.get(P).archivedAt.getTime());
    if (storeReads) assert.ok(s.storeCalls.includes("currentPending"));
  }
});

test("β1 (pre-review low 1 of #254): a retired rejection dated inside the period never blocks the daily card", async () => {
  const s = setup({ storeReads: true });
  const old = await s.approvals.raiseCard(purgeCard({ id: P, slug: "acme" }, {}));
  // An earlier archive's card KK rejected; Archive listed it as retired. Its `created_at` (an app clock that ran ahead)
  // puts it inside the new period, and a retired rejection keeps `decided_by = kk`.
  Object.assign(s.store.cards.get(old.id), { status: "rejected", decidedBy: "kk@example.com", decidedAt: new Date(T0 - 32 * DAY), createdAt: new Date(T0 - DAY / 2) });
  s.retired.add(old.id);
  await s.job.tick();
  assert.equal(s.calls.keep.length, 0, "the retired rejection does not move purge_after");
  assert.equal((await s.purgeCards("pending")).length, 1, "the daily card is raised");
  assert.ok(s.storeCalls.includes("periodSummary"));
});

test("β1 (pre-review low 2 of #254): 60 retired approved cards dated ahead never hide a queued approval from the early ask or the daily run", async () => {
  const s = setup({ storeReads: true });
  s.projects.get(P).purgeAfter = new Date(T0 + 10 * DAY);
  const ask = await s.job.askPurge(P);
  assert.equal(ask.ok, true);
  await approve(s, ask.approvalId);
  for (let i = 0; i < 60; i++) {
    const c = await s.approvals.raiseCard({ ...purgeCard({ id: P, slug: "acme" }, {}), reason: `older ${i}` });
    Object.assign(s.store.cards.get(c.id), { status: "approved", decidedBy: "kk@example.com", decidedAt: new Date(T0 - 40 * DAY), createdAt: new Date(T0 + 400 * DAY + i) });
    s.retired.add(c.id);
  }
  const again = await s.job.askPurge(P);
  assert.deepEqual(again, { ok: false, code: "purge-already-approved" }, "the queued approval is found though 60 retired cards sort ahead of it");
  assert.equal((await s.purgeCards("pending")).length, 0, "no second card");
  // The daily run, once the period is due, does not raise one either while the approval is queued.
  s.projects.get(P).purgeAfter = new Date(T0 - DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0, "the daily run raises no second card");
  assert.ok(s.storeCalls.includes("queuedApprovals"));
});

test("β2 (#255 pre-review low 5): 60 retired rejections dated ahead never keep KK's real rejection off the Keep archived pass", async () => {
  for (const storeReads of [false, true]) {
    const s = setup({ storeReads });
    await s.job.tick();
    const [real] = await s.purgeCards("pending");
    await s.approvals.reject(s.session, real.id);
    for (let i = 0; i < 60; i++) {
      const c = await s.approvals.raiseCard({ ...purgeCard({ id: P, slug: "acme" }, {}), reason: `older ${i}` });
      Object.assign(s.store.cards.get(c.id), { status: "rejected", decidedBy: "kk@example.com", decidedAt: new Date(T0 - 40 * DAY), createdAt: new Date(T0 + 400 * DAY + i) });
      s.retired.add(c.id);
    }
    const from = s.projects.get(P).purgeAfter;
    s.advance(60_000);
    await s.job.tick();
    if (!storeReads) {
      assert.equal(s.calls.keep.length, 0, "the page wiring: the 50 newest rejections are all retired, so the real one is not seen (why β2 exists)");
      continue;
    }
    assert.equal(s.calls.keep.length, 1, "Keep archived is recorded for KK's real rejection");
    assert.equal(s.calls.keep[0].approvalId, real.id);
    assert.ok(s.projects.get(P).purgeAfter.getTime() > from.getTime());
    await s.job.tick();
    assert.equal(s.calls.keep.length, 1, "once: the used rejection is never a candidate again");
    assert.ok(s.storeCalls.includes("keepCandidates"));
  }
});

test("β2 (Codex PR249-r2, design note 2): the Keep archived pass pages by project id, continues from its cursor, starts over after a short page, and one project's failure skips only it", async () => {
  const ids = Array.from({ length: 1100 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
  const reads = [];
  const kept = [];
  const failing = ids[5];
  const logs = [];
  const open = new Set(ids);
  const job = new TeardownSweepJob({
    listDue: async () => [], project: async () => null, activeCounts: async () => ({}), cards: async () => [],
    raise: async () => ({}), raiseLocked: async () => ({ refused: "test" }), expire: async () => [], unspentGrant: async () => null, grantUsed: async () => false,
    purge: async () => { throw new Error("no purge here"); },
    keepCandidates: async (after, limit) => {
      reads.push(after);
      return ids.filter((id) => id > after && open.has(id)).slice(0, limit)
        .map((id) => ({ projectId: id, purgeAfter: new Date(T0 - DAY), approvalId: `c-${id}`, decidedAt: new Date(T0 - DAY / 2), createdAt: new Date(T0 - DAY / 2) }));
    },
    keepArchived: async (id, from, to) => {
      if (id === failing) throw new Error("lock timeout");
      assert.equal(to.getTime(), T0 - DAY / 2 + KEEP_ARCHIVED_MS, "30 days after the later of purge_after and the decision");
      kept.push(id);
      open.delete(id);
      return true;
    },
    log: (e) => logs.push(e), now: () => T0,
  });
  await job.tick();
  assert.equal(reads.length, 20, "at most KEEP_PAGES pages per tick");
  assert.equal(reads[0], "00000000-0000-0000-0000-000000000000");
  for (let i = 1; i < reads.length; i++) assert.equal(reads[i], ids[i * 50 - 1], "each page continues after the last project id");
  assert.equal(kept.length, 999, "every project but the failing one, in the first 1,000");
  assert.deepEqual(logs.filter((e) => e.msg === "teardown-keep-archived-failed").map((e) => e.projectId), [failing]);
  reads.length = 0;
  await job.tick();
  assert.equal(reads[0], ids[999], "the next tick continues from the cursor");
  assert.equal(kept.length, 1099, "and reaches the rest");
  reads.length = 0;
  await job.tick();
  assert.equal(reads[0], "00000000-0000-0000-0000-000000000000", "a short page started the cursor over");
  assert.equal(logs.filter((e) => e.msg === "teardown-keep-archived-failed").length, 2, "only the failing project is retried");
});

test("β1: the executor and the close pass read only the store's chosen cards", async () => {
  const s = setup({ storeReads: true });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1, "the approved card purges once");
  assert.ok(s.storeCalls.includes("approvedCandidates"));
  assert.ok(s.storeCalls.includes("pendingToClose"));
});

test("decision (d): Restore closes the pending card; a card approved before Restore never purges", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  s.projects.get(P).stage = "building";
  await s.job.tick();
  assert.equal((await s.store.get(c.id)).status, "expired");
  // Archived again, a new card is approved, then KK restores before the next tick.
  s.projects.get(P).stage = "archived";
  s.advance(DAY);
  await s.job.tick();
  const [c2] = await s.purgeCards("pending");
  await approve(s, c2.id);
  s.projects.get(P).stage = "building";
  await s.job.tick();
  assert.equal(s.calls.purge.length, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-skipped" && l.code === "stage-building"));
});

test("decision (c): a non-retryable stop raises one plain-language card naming what is left, never the provider message", async () => {
  const s = setup({
    purgeImpl: async () => {
      throw new TeardownError("ownership_mismatch", false, `github said: Bad credentials ${SECRET}`, { provider: "github", kind: "repo", externalId: "1", name: "devos-acme" });
    },
  });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  await s.job.tick();
  const stops = await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 });
  assert.equal(stops.length, 1);
  const stop = stops[0];
  assert.equal(stop.gate, "decision");
  assert.equal(stop.target, `project:${P}`);
  assert.match(stop.reason, /^Deleting project acme stopped: DevOS could not prove that it owns one of the project's resources/);
  assert.match(stop.reason, /Still recorded \(by provider\): Coolify: 5, GitHub: 2\./);
  const all = JSON.stringify({ stop, logs: s.logs });
  assert.ok(!all.includes(SECRET) && !all.includes("Bad credentials"), "no provider text anywhere");
  assert.equal(s.projects.get(P).stage, "archived");
  // The grant is used up; the next daily run does not raise a new purge card while the stop card is open.
  s.advance(DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0);
  assert.equal((await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 })).length, 1);
});

test("decision (c): one attempt per approval: a retryable stop never re-runs on the same card; the daily run asks again", async () => {
  let mode = "retry";
  const s = setup({
    purgeImpl: async () => {
      if (mode === "retry") throw new TeardownError("delete_unconfirmed", true, "timeout");
      return { purged: false, report: { hits: [{ provider: "github", kind: "repo" }], errors: [] } };
    },
  });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await s.approvals.approve(s.session, c.id, { confirmation: `PURGE project:${P}`, maxUses: 3, expiresInHours: 72 });
  // Design note 11 (Codex PR265-r1): a purge approval's grant has one use, whatever the approve options say.
  assert.ok([...s.policyStore.grants].filter((g) => g.approvalId === c.id).every((g) => g.maxUses === 1));
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1);
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-unfinished" && l.code === "delete_unconfirmed"));
  s.advance(DAY);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1, "the spent card is never run again");
  const fresh = await s.purgeCards("pending");
  assert.equal(fresh.length, 1, "the daily run raises a fresh card");
  mode = "leftover";
  await approve(s, fresh[0].id);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 2);
  const stops = await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 });
  assert.equal(stops.length, 1);
  assert.match(stops[0].reason, /the leftover check still found resources of this project/);
});

test("pre-review 2: a non-retryable stop is never re-run (maxUses 3 asked; design note 11 issues one use)", async () => {
  const s = setup({ purgeImpl: async () => { throw new TeardownError("provider_forbidden", false, "403"); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await s.approvals.approve(s.session, c.id, { confirmation: `PURGE project:${P}`, maxUses: 3, expiresInHours: 72 });
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1);
  assert.equal((await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 })).length, 1);
});

test("DEVOS-284: a provider_error stop gets a plain sentence, and its log names the stage, resource kind, Linear call and fixed cause", async () => {
  const msg = `delete of linear project ${P} failed: linear project archive: graphql-invalid-input`;
  const s = setup({ purgeImpl: async () => { throw new TeardownError("provider_error", false, msg); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await s.approvals.approve(s.session, c.id, { confirmation: `PURGE project:${P}`, maxUses: 1, expiresInHours: 72 });
  await s.job.tick();
  const stop = s.logs.find((l) => l.msg === "teardown-purge-stopped");
  assert.equal(stop.code, "provider_error");
  assert.equal(stop.reason, "delete:linear/project:linear-project-archive:graphql-invalid-input");
  assert.ok(s.logs.every((l) => !l.reason || !l.reason.includes(P)), "the resource id is never in a reason");
  const [report] = await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 });
  assert.match(report.reason, /stopped: a provider answered with an error DevOS cannot retry \(the teardown log names the call\)\./);
});

test("DEVOS-284 (pre-review 4): a retryable stop's log carries the reason too", async () => {
  const s = setup({ purgeImpl: async () => { throw new TeardownError("provider_error", true, `delete of linear project ${P} failed (timeout); safe to retry`); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await s.approvals.approve(s.session, c.id, { confirmation: `PURGE project:${P}`, maxUses: 1, expiresInHours: 72 });
  await s.job.tick();
  const l = s.logs.find((x) => x.msg === "teardown-purge-retry" || x.msg === "teardown-purge-unfinished");
  assert.equal(l.reason, "delete:linear/project:timeout");
});

test("DEVOS-284: stopReason keeps only fixed forms; Linear text, ids and unknown shapes never pass", () => {
  assert.equal(stopReason(`lookup of linear project ${P} failed: linear project lookup: refused`), "lookup:linear/project:linear-project-lookup:refused");
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project trash: graphql-forbidden`), "delete:linear/project:linear-project-trash:graphql-forbidden");
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: Bad <secret> text`), "delete:linear/project:linear-project-archive");
  // pre-review: an HTTP status, with the GraphQL slug Linear sent on it, is kept in fixed form.
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: HTTP 400 graphql-invalid-input`), "delete:linear/project:linear-project-archive:http-400-graphql-invalid-input");
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: HTTP 403`), "delete:linear/project:linear-project-archive:http-403");
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: HTTP 400 <secret>`), "delete:linear/project:linear-project-archive");
  assert.equal(stopReason(`delete of github repo kk/x failed: github said ghp_secret`), "delete:github/repo:provider");
  assert.equal(stopReason(`delete of coolify app x failed (timeout); safe to retry`, true), "delete:coolify/app:timeout");
  // Codex PR327-r3: provider text imitating the retry form is never read: not on a non-retryable stop, and on a
  // retryable one only a fixed provision ErrorCode is kept.
  assert.equal(stopReason(`delete of github repo kk/x failed: upstream failed (private-value); safe to retry`, false), "delete:github/repo:provider");
  assert.equal(stopReason(`delete of github repo kk/x failed: upstream failed (timeout); safe to retry`), "delete:github/repo:provider");
  assert.equal(stopReason(`delete of coolify app x failed (private-value); safe to retry`, true), "delete:coolify/app");
  // Codex PR327-r2: teardown's forbidden form keeps the status (the stage names the Linear call).
  assert.equal(stopReason(`archive of linear project ${P} was refused by linear (http 403): the token lacks the permission`), "archive:linear/project:http-403");
  assert.equal(stopReason(`delete of linear project ${P} was refused by linear (http 401): the token lacks the permission`), "delete:linear/project:http-401");
  assert.equal(stopReason(`delete of linear project ${P} was refused by linear (http 403): <secret>`), "delete:linear/project");
  assert.equal(stopReason("purge preflight: something"), undefined);
  assert.equal(stopReason(42), undefined);
  // Codex PR327-r1: only known causes are kept; a code-shaped value that is not a known Linear code is dropped.
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: graphql-abc123token`), "delete:linear/project:linear-project-archive");
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: HTTP 400 graphql-lin-api-9f8e7d`), "delete:linear/project:linear-project-archive");
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: graphql-other`), "delete:linear/project:linear-project-archive:graphql-other");
  assert.equal(stopReason(`delete of linear project ${P} failed: linear project archive: bad-response`), "delete:linear/project:linear-project-archive:bad-response");
  // The same closed list as @devos/linear-sync's KNOWN_GRAPHQL_CODES (pinned there too).
  assert.deepEqual([...LINEAR_DETAIL_CODES], ["AUTHENTICATION_ERROR", "BAD_USER_INPUT", "CONFLICT", "ENTITY_NOT_FOUND", "FEATURE_NOT_ACCESSIBLE", "FORBIDDEN",
    "GRAPHQL_ERROR", "GRAPHQL_VALIDATION_FAILED", "INTERNAL", "INTERNAL_SERVER_ERROR", "INVALID_INPUT", "LOCK_TIMEOUT", "RATELIMITED", "UNAUTHENTICATED", "USER_ERROR"]);
  assert.equal(stopReason(`delete of Linear Project x failed: y`), "delete:provider");
});

test("pre-review 1: approve, Restore, Archive again → the old card never purges", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await s.approvals.approve(s.session, c.id, { confirmation: `PURGE project:${P}`, expiresInHours: 72 });
  const p = s.projects.get(P);
  p.stage = "building";
  await s.job.tick();
  s.advance(60_000);
  p.stage = "archived";
  p.archivedAt = new Date(s.now());
  p.purgeAfter = new Date(s.now() + 30 * DAY);
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 0);
  assert.equal(p.stage, "archived");
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-skipped" && l.code === "card-before-archive"));
});

test("pre-review 5: a failed daily run is tried again on the next tick", async () => {
  const s = setup();
  s.failDue.n = 1;
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 0);
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 1);
});

test("decision (c): the purge has a 10-minute limit; a run that ends after it still reports its outcome", async () => {
  assert.equal(PURGE_TIME_LIMIT_MS, 10 * 60_000);
  const s = setup({
    purgeImpl: () => new Promise((r) => setTimeout(() => r({ purged: false, report: { hits: [{ provider: "coolify", kind: "application" }], errors: [] } }), 60)),
    purgeTimeoutMs: 20,
  });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  await s.job.tick();
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-timeout"));
  assert.equal((await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 })).length, 0);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 })).length, 1, "late leftovers still raise the stop card");
  await assert.rejects(withLimit(new Promise(() => {}), 5), (e) => e instanceof PurgeTimeout);
  assert.equal(await withLimit(Promise.resolve(7), 1000), 7);
});

test("the daily run starts at 03:10 IST, once per IST day", async () => {
  assert.deepEqual(istClock(Date.parse("2026-11-16T21:40:00Z")), { day: "2026-11-17", minute: 190 });
  const s = setup();
  s.advance(-10 * 60_000); // 03:05 IST: too early
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 0);
  s.advance(5 * 60_000); // 03:10 IST
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 1);
});

test("a project not yet past purge_after gets no card; a second due project gets its own", async () => {
  const s = setup();
  s.projects.get(P).purgeAfter = new Date(T0 + DAY);
  s.projects.set(Q, { id: Q, slug: "beta", stage: "archived", archivedAt: new Date(T0 - 30 * DAY), purgeAfter: new Date(T0 - 1) });
  await s.job.tick();
  const cards = await s.purgeCards();
  assert.deepEqual(cards.map((c) => c.projectId), [Q]);
  assert.match(cards[0].reason, /nothing recorded/);
});

test("card text is fixed: it passes card validation, and a bad slug or provider id never reaches it", () => {
  const card = purgeCard({ id: P, slug: "acme" }, { github: 1, "bad provider": 3, coolify: 0 });
  assert.deepEqual(parseCard(card), { ...card, costUsd: null });
  assert.match(card.reason, /GitHub: 1\.$/);
  assert.equal(countsText({}), "nothing recorded");
  const odd = purgeStoppedCard({ id: P, slug: "Robert'); DROP" }, "something_new", { github: 1 });
  assert.match(odd.reason, /^Deleting project \(unnamed\) stopped: it stopped with an error it cannot retry\./);
  assert.equal(typeof parseCard(odd), "object");
});

test("wiring: buildTeardownSweep is off, with a code, without its modules, the vault, the approvals core or settings", () => {
  const base = { mod: null, td: null, db: {}, databaseUrl: "postgresql://x", vault: null, policy: { decide: async () => ({ enforcedOutcome: "deny" }) }, cards: null, env: {}, timeoutMs: 1000, log: () => {} };
  assert.deepEqual(buildTeardownSweep(base), { off: "teardown-not-loaded" });
  const mods = { ...base, mod: {}, td: {} };
  assert.deepEqual(buildTeardownSweep(mods), { off: "teardown-vault-not-configured" });
  assert.deepEqual(buildTeardownSweep({ ...mods, vault: { reveal: async () => null } }), { off: "teardown-approvals-off" });
  const off = buildTeardownSweep({ ...mods, vault: { reveal: async () => null }, cards: { list: async () => [], raise: async () => ({}), raiseLocked: async () => ({ refused: "test" }), expire: async () => [] } });
  assert.ok("off" in off && typeof off.off === "string");
});

test("M2.5-b5c pre-review low 3: the runtime wiring passes replacePending, the key, the source (and the archive) through to the guarded raise", async () => {
  const seen = [];
  class Store { project() { return null; } activeResources() { return []; } }
  const job = buildTeardownSweep({
    mod: { GitHubClient: class {}, CoolifyClient: class {} }, td: { PrismaTeardownStore: Store }, db: { $transaction: async (fn) => fn({}) }, databaseUrl: "postgresql://x",
    vault: { reveal: async () => null }, policy: { decide: async () => ({ enforcedOutcome: "deny" }) },
    cards: { list: async () => [], raise: async () => ({}), raiseLocked: async (card, g) => { seen.push(g); return { refused: "test" }; }, expire: async () => [] },
    env: { DEVOS_GITHUB_OWNER: "acme", DEVOS_COOLIFY_URL: "https://coolify.example.com", DEVOS_COOLIFY_SERVER_UUID: "srv-1", DEVOS_TAILNET_IP: "100.64.0.7", GIT_SHA: "a".repeat(40) }, timeoutMs: 1000, log: () => {},
  });
  assert.ok(!("off" in job), JSON.stringify(job.off));
  const archivedAt = new Date(T0);
  const deliveryKey = "11111111-2222-4333-8444-555555555555";
  const stopSource = "21111111-2222-4333-8444-555555555555";
  await job.d.raiseLocked(purgeStoppedCard({ id: P, slug: "acme" }, "leftover", {}), { archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey, stopSource });
  assert.deepEqual(seen.pop(), { projectId: P, archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey, stopSource });
  await job.d.raiseLocked(purgeCard({ id: P, slug: "acme" }, {}), { archivedAt, due: true });
  assert.deepEqual(seen.pop(), { projectId: P, archivedAt, due: true }, "a purge card never carries it");
});

test("pre-review 6: the production queries: an unspent grant only, and Keep archived is conditional and audited", async () => {
  const seen = [];
  const tx = {
    approvalGrant: { findMany: async (q) => { seen.push(["grant", q]); return [{ id: "g1", uses: 0, maxUses: 1 }]; } },
    $queryRawUnsafe: async (sql, ...params) => {
      if (sql.includes("pg_advisory_xact_lock")) { seen.push(["lock", params]); return [{ locked: 1 }]; }
      // β3 (b5b decision 3): the move is one UPDATE … RETURNING the date Postgres computed under the lock.
      if (sql.includes("UPDATE project")) { seen.push(["update", { sql, params }]); return [{ purgeAfter: new Date(T0 + KEEP_ARCHIVED_MS + 5_000) }]; }
      seen.push(["used", { sql, params }]);
      return [{ id: "a1" }];
    },
    auditEvent: { create: async (q) => { seen.push(["audit", q]); return {}; } },
  };
  const db = { $transaction: async (fn, o) => { seen.push(["tx", o]); return fn(tx); } };
  class Store { project() { return null; } activeResources() { return []; } }
  const mod = { GitHubClient: class {}, CoolifyClient: class {} };
  const job = buildTeardownSweep({
    mod, td: { PrismaTeardownStore: Store }, db, databaseUrl: "postgresql://x", vault: { reveal: async () => null },
    policy: { decide: async () => ({ enforcedOutcome: "deny" }) }, cards: { list: async () => [], raise: async () => ({}), raiseLocked: async () => ({ refused: "test" }), expire: async () => [] },
    env: { DEVOS_GITHUB_OWNER: "acme", DEVOS_COOLIFY_URL: "https://coolify.example.com", DEVOS_COOLIFY_SERVER_UUID: "srv-1", DEVOS_TAILNET_IP: "100.64.0.7", GIT_SHA: "a".repeat(40) }, timeoutMs: 1000, log: () => {},
  });
  assert.ok(!("off" in job), JSON.stringify(job.off));
  const now = new Date(T0);
  assert.equal(await job.d.unspentGrant("a1", now), "g1");
  const g = seen.find((x) => x[0] === "grant")[1];
  assert.deepEqual(g.where, { approvalId: "a1", revokedAt: null, expiresAt: { gt: now }, uses: 0, maxUses: 1 });
  const from = new Date(T0), to = new Date(T0 + KEEP_ARCHIVED_MS);
  assert.equal(await job.d.keepArchived(P, from, to, "a1"), true);
  const u = seen.find((x) => x[0] === "update")[1];
  assert.deepEqual(u.params, [P, from, to, "a1", KEEP_ARCHIVED_MS]);
  // Still conditional on the row (archived, purge_after still `from`); β1 adds the card's own archive (not retired).
  assert.match(u.sql, /p\.id = \$1::uuid AND p\.stage = 'archived' AND p\.purge_after = \$2::timestamptz/);
  // b5b decision 3 (β3): the new date is the database clock's, under the lock, never earlier than the caller's `to`.
  assert.match(u.sql, /SET purge_after = greatest\(\$3::timestamptz,\s+greatest\(p\.purge_after, date_trunc\('milliseconds', clock_timestamp\(\)\)\) \+ \(\$5::bigint \* interval '1 millisecond'\)\)/);
  assert.match(u.sql, /RETURNING p\.purge_after/);
  assert.match(u.sql, /a\.id = \$4::uuid AND a\.project_id = p\.id AND a\.status = 'rejected'/);
  assert.match(u.sql, /a\.created_at >= p\.archived_at/);
  assert.match(u.sql, /teardown\.archive_retired_cards/);
  const audit = seen.find((x) => x[0] === "audit")[1].data;
  assert.equal(audit.action, "teardown.keep_archived");
  assert.equal(audit.details.approvalId, "a1");
  assert.equal(audit.details.purgeAfter, new Date(T0 + KEEP_ARCHIVED_MS + 5_000).toISOString(), "the date the row now holds");
  // β2 (design note 2): the closed period's cards are used up by id, read after the move, from `from` on.
  assert.deepEqual(audit.details.usedUp, ["a1"]);
  const order = seen.map((x) => x[0]).filter((k) => k === "lock" || k === "update" || k === "used");
  assert.deepEqual(order, ["lock", "update", "used"], "the lifecycle lock comes first (β2 pre-review low 2)");
  assert.deepEqual(seen.find((x) => x[0] === "lock")[1], [P]);
  assert.deepEqual(seen.find((x) => x[0] === "used")[1].params, [P, `project:${P}`, from]);
  assert.match(u.sql, /a\.created_at >= p\.purge_after/);
  assert.match(u.sql, /k\.details -> 'usedUp' @> jsonb_build_array\(a\.id::text\)/);
  assert.ok(seen.filter((x) => x[0] === "tx").every((x) => x[1].timeout === 1000 && x[1].maxWait === 1000), "every read bounded");
});

test("pre-review r2 1: observe mode or an allow rule never purges un-gated; one approval = at most one attempt", async () => {
  const allowRule = { ...purgeRule, id: "r-allow", effect: "allow" };
  for (const opts of [{ mode: "observe", rules: [] }, { mode: "enforce", rules: [allowRule] }]) {
    const s = setup(opts);
    await s.job.tick();
    const [c] = await s.purgeCards("pending");
    await approve(s, c.id);
    await s.job.tick();
    s.advance(10 * 60_000);
    await s.job.tick();
    s.advance(DAY);
    await s.job.tick();
    assert.equal(s.calls.providerCalls, 0, `${opts.mode}: refused at the check, nothing deleted`);
    assert.equal(s.calls.purge.length, 1, `${opts.mode}: one attempt only`);
    assert.equal(s.projects.get(P).stage, "archived");
  }
});

test("pre-review r2 2: the authorizer refuses a card older than archived_at, re-read when the purge asks", async () => {
  const s = setup();
  let archivedAt = new Date(T0);
  const auth = purgeCardAuthorizer(s.engine, P, "00000000-0000-4000-8000-0000000000ff", new Date(T0 - 1), async () => archivedAt, async () => 1);
  assert.equal(await auth("teardown.purge", `project:${P}`), "deny");
  assert.equal(await auth("teardown.archive", `project:${P}`), "deny");
  archivedAt = null;
  assert.equal(await auth("teardown.purge", `project:${P}`), "deny");
});

test("pre-review r2 3: not_archived (Restore while waiting for the lock) is a skip, never a stop card, and not re-run", async () => {
  const s = setup({ purgeImpl: async () => { throw new TeardownError("not_archived", false, "x"); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await s.approvals.approve(s.session, c.id, { confirmation: `PURGE project:${P}`, maxUses: 3, expiresInHours: 72 });
  await s.job.tick();
  s.advance(DAY);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1);
  assert.equal((await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 })).length, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-skipped" && l.code === "not-archived"));
});

test("Codex PR181-r1: a stop card that could not be raised is retried on the next tick", async () => {
  const s = setup({ purgeImpl: async () => { throw new TeardownError("ownership_mismatch", false, "x"); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  s.failRaise.n = 1;
  await s.job.tick();
  assert.equal((await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 })).length, 0);
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal((await s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10 })).length, 1);
  assert.equal(s.calls.purge.length, 1);
  s.advance(DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0, "the open stop card holds back a new purge card");
});

test("Codex PR181-r1: a due project whose card could not be raised is retried on the next tick, the same day", async () => {
  const s = setup();
  s.failRaise.n = 1;
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 0);
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 1);
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 1, "no second card");
});


// DEVOS-246 (M2.5-b3, decision 2): KK's early ask raises the same gate-5 card; nothing is deleted until it is approved.
const early = (opts = {}) => {
  const s = setup(opts);
  const p = s.projects.get(P);
  p.archivedAt = new Date(T0 - 2 * DAY);
  p.purgeAfter = new Date(T0 + 28 * DAY);
  return s;
};

test("M2.5-b3: an early ask raises one gate-5 purge card before purge_after; asking again returns it; no purge until approved", async () => {
  const s = early();
  const r = await s.job.askPurge(P);
  assert.equal(r.ok, true);
  assert.equal(r.raised, true);
  const cards = await s.purgeCards();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, r.approvalId);
  assert.equal(cards[0].gate, "purge");
  assert.match(cards[0].reason, /Coolify: 5, GitHub: 2/);
  assert.deepEqual(await s.job.askPurge(P), { ok: true, approvalId: r.approvalId, raised: false });
  assert.equal(await s.job.pendingCard(s.projects.get(P)), r.approvalId);
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 1, "the job raises no second card");
  assert.equal(s.calls.purge.length, 0, "an ask never purges");
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-asked" && l.approvalId === r.approvalId));
  await approve(s, r.approvalId);
  assert.equal(await s.job.pendingCard(s.projects.get(P)), null, "only a pending card is linked");
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "purge-already-approved" });
  await s.job.tick();
  assert.equal(s.calls.purge.length, 1, "the approved early card purges once, before purge_after");
  assert.equal(s.projects.get(P).stage, "purged");
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "not_archived" });
});

test("M2.5-b3: a rejected early card leaves purge_after as is and does not use up the daily run's card", async () => {
  const s = early();
  const { approvalId } = await s.job.askPurge(P);
  await s.approvals.reject(s.session, approvalId);
  const before = s.projects.get(P).purgeAfter.getTime();
  await s.job.tick();
  assert.equal(s.calls.keep.length, 0);
  assert.equal(s.projects.get(P).purgeAfter.getTime(), before);
  s.advance(29 * DAY);
  await s.job.tick();
  const pending = await s.purgeCards("pending");
  assert.equal(pending.length, 1, "the daily run still raises its card after purge_after");
  assert.notEqual(pending[0].id, approvalId);
  assert.equal(s.calls.purge.length, 0);
});

test("M2.5-b3: unknown and not-archived projects are refused; a pending card from an earlier archive is closed, never linked", async () => {
  // β1 (re-review nit): `pendingCard` and the ask on both wirings.
  for (const storeReads of [false, true]) {
    const s = early({ storeReads });
    assert.deepEqual(await s.job.askPurge(Q), { ok: false, code: "project-not-found" });
    s.projects.get(P).stage = "building";
    assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "not_archived" });
    assert.equal(await s.job.pendingCard(s.projects.get(P)), null);
    assert.equal((await s.purgeCards()).length, 0);
    // A card raised in an earlier archive, then Restore and Archive again before the job's next tick.
    s.projects.get(P).stage = "archived";
    const old = await s.job.askPurge(P);
    s.advance(60_000);
    s.projects.get(P).archivedAt = new Date(s.now());
    assert.equal(await s.job.pendingCard(s.projects.get(P)), null, "an old archive's card is not linked");
    const r = await s.job.askPurge(P);
    assert.equal(r.raised, true);
    assert.notEqual(r.approvalId, old.approvalId);
    assert.equal((await s.store.get(old.approvalId)).status, "expired");
    assert.equal(await s.job.pendingCard(s.projects.get(P)), r.approvalId);
  }
});

// Pre-review (M2.5-b3) 1 and 2: the ask after a stopped, waiting or still-running approved purge. The grant stays
// unspent here (a stop before the policy check spent it), which is the case that could dead-end KK's ask.
function askHarness(purgeImpl, { store = false, holdQueued = null } = {}) {
  let now = T0;
  const p = { id: P, slug: "acme", stage: "archived", archivedAt: new Date(T0 - 2 * DAY), purgeAfter: new Date(T0 + 28 * DAY) };
  const approved = { id: "33333333-2222-4333-8444-555555555555", status: "approved", action: PURGE_ACTION, target: `project:${P}`, projectId: P, createdAt: new Date(T0 - DAY), decidedAt: new Date(T0 - DAY) };
  const cards = [approved];
  const raised = [];
  const job = new TeardownSweepJob({
    listDue: async () => [],
    project: async (id) => (id === P ? { ...p } : null),
    activeCounts: async () => ({ github: 1 }),
    cards: async (f) => cards.filter((c) => (!f.status || c.status === f.status) && c.action === f.action && (!f.target || c.target === f.target)),
    raise: async (c) => {
      if (c.action !== PURGE_ACTION) return { id: "stop" };
      const card = { ...c, id: `44444444-2222-4333-8444-55555555555${raised.length}`, status: "pending", createdAt: new Date(now) };
      raised.push(card);
      cards.push(card);
      return card;
    },
    raiseLocked: async (c) => {
      // M2.5-b5c: the stop report goes through the guarded raise too; only purge cards are counted here.
      if (c.action !== PURGE_ACTION) return { id: "stop" };
      const card = { ...c, id: `44444444-2222-4333-8444-55555555555${raised.length}`, status: "pending", createdAt: new Date(now) };
      raised.push(card);
      cards.push(card);
      return card;
    },
    expire: async () => [],
    unspentGrant: async () => "g1",
    grantUsed: async () => false,
    // β1: the store wiring's reads over the same cards (every grant here is unspent; no card is retired).
    ...(store ? {
      currentPending: async (id) => cards.filter((c) => c.projectId === id && c.status === "pending" && c.createdAt >= p.archivedAt),
      queuedApprovals: async (id) => {
        const ids = cards.filter((c) => c.projectId === id && c.status === "approved" && c.createdAt >= p.archivedAt).map((c) => c.id);
        if (holdQueued) await holdQueued();
        return ids;
      },
      approvedCandidates: async (_at, skip, limit) => cards.filter((c) => c.status === "approved" && c.createdAt >= p.archivedAt && !skip.includes(c.id)).slice(0, limit),
      pendingToClose: async () => [],
      periodSummary: async () => ({ expired: 0, rejected: false }),
    } : {}),
    purge: purgeImpl,
    keepArchived: async () => false,
    log: () => {},
    now: () => now,
    purgeTimeoutMs: 5,
  });
  return { job, raised, advance: (ms) => (now += ms) };
}

test("pre-review 1 (M2.5-b3): after an approved purge stopped for good, the early ask raises a new card", async () => {
  // β1: on the page wiring and on the store wiring (`currentPending`, `queuedApprovals`).
  for (const store of [false, true]) {
    const h = askHarness(async () => { throw new TeardownError("policy_denied", false, "denied"); }, { store });
    assert.deepEqual(await h.job.askPurge(P), { ok: false, code: "purge-already-approved" }, "before the job ran it, the approval is queued");
    await h.job.tick();
    const r = await h.job.askPurge(P);
    assert.equal(r.ok, true);
    assert.equal(r.raised, true);
    assert.equal(h.raised.length, 1);
  }
});

test("pre-review 1 (M2.5-b3): a retryable stop with the grant unspent answers purge-waits-for-daily-run", async () => {
  // β1: on the page wiring and on the store wiring (`currentPending`, `queuedApprovals`).
  for (const store of [false, true]) {
    const h = askHarness(async () => { throw new TeardownError("provider_error", true, "blip"); }, { store });
    await h.job.tick();
    assert.deepEqual(await h.job.askPurge(P), { ok: false, code: "purge-waits-for-daily-run" });
    assert.equal(h.raised.length, 0);
  }
});

test("pre-review 2 (M2.5-b3): while a purge runs past its 10-minute limit, the ask raises no second card", async () => {
  // β1: on the page wiring and on the store wiring (`currentPending`, `queuedApprovals`).
  for (const store of [false, true]) {
    let finish;
    const h = askHarness(() => new Promise((resolve) => { finish = resolve; }), { store });
    await h.job.tick();
    assert.deepEqual(await h.job.askPurge(P), { ok: false, code: "purge-already-approved" });
    finish({ purged: true, report: { hits: [], errors: [] } });
    await new Promise((r) => setImmediate(r));
    assert.equal(h.raised.length, 0);
  }
});

test("β1 (design note 4, Codex PR252-r2): the store's queued ids are classified only after the read; a daily run that clears the wait in between answers purge-already-approved", async () => {
  let calls = 0;
  let release;
  const held = new Promise((r) => { release = r; });
  // First purge: a retryable failure before any write (the approval waits for the daily run); the retry then runs on.
  const h = askHarness(async () => { if (calls++ === 0) throw new TeardownError("provider_error", true, "blip"); return new Promise(() => {}); },
    { store: true, holdQueued: () => (calls === 1 ? held : undefined) });
  await h.job.tick();
  const asking = h.job.askPurge(P);
  await new Promise((r) => setImmediate(r));
  h.advance(DAY);
  await h.job.tick();
  assert.equal(calls, 2, "the daily run cleared the wait and ran the approval again");
  release();
  assert.deepEqual(await asking, { ok: false, code: "purge-already-approved" }, "not purge-waits-for-daily-run: the wait was read after the store answered");
  assert.equal(h.raised.length, 0);
});

// M2.5-b5a (DEVOS-255, docs/modules/M2.5.md "M2.5-b5a"): the purge card is raised under the project's lifecycle lock on
// a fresh read of the row, so a purge, a Restore or a new Archive that lands after the caller's read gets no card.
test("M2.5-b5a AT1: an early ask whose row is purged before its locked raise answers not_archived and raises no card", async () => {
  const s = setup();
  s.projects.get(P).purgeAfter = new Date(T0 + 10 * DAY);
  s.hooks.beforeLockedRaise = async () => { s.projects.get(P).stage = "purged"; };
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "not_archived" });
  assert.equal((await s.purgeCards()).length, 0, "no card for a purged row");
  // Unchanged behaviour on an archived row: the ask raises its card.
  s.hooks.beforeLockedRaise = null;
  s.projects.get(P).stage = "archived";
  const r = await s.job.askPurge(P);
  assert.equal(r.ok, true);
  assert.equal(r.raised, true);
  assert.equal((await s.purgeCards("pending")).length, 1);
});

test("M2.5-b5a AT1: a failed locked raise raises nothing and is not reported as a card", async () => {
  const s = setup();
  s.projects.get(P).purgeAfter = new Date(T0 + 10 * DAY);
  s.failRaise.n = 1;
  await assert.rejects(() => s.job.askPurge(P));
  assert.equal((await s.purgeCards()).length, 0);
});

test("M2.5-b5a AT2: a daily run whose row is purged before its locked raise raises nothing", async () => {
  const s = setup();
  s.hooks.beforeLockedRaise = async () => { s.projects.get(P).stage = "purged"; };
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-card-skipped" && l.code === "not_archived"));
});

test("M2.5-b5a AT3: a row restored and archived again after listDue gets no card from that run; the next day's run raises one", async () => {
  const s = setup();
  s.hooks.beforeLockedRaise = async () => {
    const p = s.projects.get(P);
    p.archivedAt = new Date(s.now());
    p.purgeAfter = new Date(s.now() - 1000); // already due, but a different archive than listDue returned
  };
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 0, "the stale due snapshot raises nothing");
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-card-skipped" && l.code === "archive-changed"));
  s.hooks.beforeLockedRaise = null;
  s.advance(DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1, "the new archive's own daily run raises its card");
});

test("M2.5-b5a AT3: Keep archived moving the purge date after listDue refuses the daily card (not-due)", async () => {
  const s = setup();
  s.hooks.beforeLockedRaise = async () => { s.projects.get(P).purgeAfter = new Date(s.now() + 30 * DAY); };
  await s.job.tick();
  assert.equal((await s.purgeCards()).length, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-card-skipped" && l.code === "not-due"));
});

test("M2.5-b5a: the daily run never queues behind this process's own running purge", async () => {
  let finish;
  const s = setup({ purgeImpl: () => new Promise((r) => { finish = r; }), purgeTimeoutMs: 5 });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  s.advance(5 * 60_000);
  await s.job.tick(); // runs the purge; it times out at 5 ms and keeps running under the lock
  assert.equal(s.calls.providerCalls, 1);
  s.advance(DAY);
  let locked = 0;
  s.hooks.beforeLockedRaise = async () => { locked++; };
  await s.job.tick(); // the next day's run: the row is still archived and due, its purge still running
  assert.equal(locked, 0, "no locked raise while this process's purge is still running");
  assert.equal((await s.purgeCards("pending")).length, 0);
  finish({ purged: true, report: { hits: [], errors: [] } });
});

test("Codex PR242-r4/r5: a guarded card is dated by the app clock alone, and the due check uses that clock", async () => {
  const { guardRefusal, Approvals, MemoryApprovalStore } = await import("../dist/approvals.js");
  const archivedAt = new Date(T0 - 31 * DAY);
  const purgeAfter = new Date(T0 + 60_000); // 1 minute ahead of the app clock T0
  let row = { stage: "archived", archivedAt, purgeAfter };
  const g = { projectId: P, archivedAt, due: true };
  // One clock: at app time T0 this row is not yet due.
  assert.equal(guardRefusal(row, g, new Date(T0)), "not-due");
  assert.equal(guardRefusal(row, g, new Date(purgeAfter.getTime() + 1)), null);
  let appNow = purgeAfter.getTime() + 1;
  const store = new MemoryApprovalStore();
  store.guardRow = () => row;
  const ap = new Approvals({ store, grants: null, notifier: null, verifyKkSession: () => false, now: () => appNow });
  const P2 = "11111111-2222-4333-8444-666666666666";
  // A daily card raised just after purge_after on the app clock is dated after it: never floored at purge_after (r4).
  const daily = await ap.raiseGuardedCard(purgeCard({ id: P, slug: "acme" }, {}), g);
  assert.equal(daily.createdAt.getTime(), appNow);
  assert.ok(daily.createdAt.getTime() > purgeAfter.getTime());
  // r5: an app clock moved back behind archived_at never yields a card floored at archived_at (one that could pass
  // "raised this archive" for this archive or a later one). Design note 6(a) (Codex PR253-r5): it yields no card at all,
  // since a card dated by that clock could never purge this archive.
  appNow = archivedAt.getTime() - DAY;
  row = { stage: "archived", archivedAt, purgeAfter: new Date(T0 + 10 * DAY) };
  const early = await ap.raiseGuardedCard(purgeCard({ id: P2, slug: "beta" }, {}), { projectId: P2, archivedAt, due: false });
  assert.deepEqual(early, { refused: "clock-behind-archive" }, "no card, floored or not");
  assert.equal([...store.cards.values()].filter((c) => c.projectId === P2).length, 0);
});

test("Codex PR242-r3 (2): an early ask whose project starts purging during its awaits never calls the locked raise", async () => {
  let finish;
  const s = setup({ purgeImpl: () => new Promise((r) => { finish = r; }), purgeTimeoutMs: 5 });
  s.projects.get(P).purgeAfter = new Date(T0 + 10 * DAY);
  const counts = s.job["d"].activeCounts;
  let locked = 0;
  s.hooks.beforeLockedRaise = async () => { locked++; };
  s.job["d"].activeCounts = async (id) => { s.job["purging"].add(id); return counts(id); };
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "purge-already-approved" });
  assert.equal(locked, 0);
  assert.equal((await s.purgeCards()).length, 0);
  void finish;
});

test("Codex PR252-r4 (memory store mirror): a guarded early ask expires a pending twin from before the current archive and raises a fresh card", async () => {
  const P = "22222222-3333-4444-8555-666666666666";
  const archivedAt = new Date("2026-11-28T10:00:00Z");
  let now = Date.parse("2026-11-20T10:00:00Z"); // the first archive's time
  const store = new MemoryApprovalStore();
  store.guardRow = () => ({ stage: "archived", archivedAt, purgeAfter: new Date(archivedAt.getTime() + 30 * 86_400_000) });
  const ap = new Approvals({ store, grants: null, notifier: null, verifyKkSession: () => false, now: () => now });
  const legacy = await ap.raiseCard(purgeCard({ id: P, slug: "p" }, {}));
  now = archivedAt.getTime() + 5000;
  const got = await ap.raiseGuardedCard(purgeCard({ id: P, slug: "p" }, {}), { projectId: P, archivedAt, due: false });
  assert.notEqual(got.id, legacy.id, "a fresh card for this archive");
  assert.equal(store.cards.get(legacy.id).status, "expired");
  assert.ok(store.audit.some((e) => e.action === "approval.expired" && e.details.approvalId === legacy.id && e.details.reason === "purge-card-older-archive"));
  const again = await ap.raiseGuardedCard(purgeCard({ id: P, slug: "p" }, {}), { projectId: P, archivedAt, due: false });
  assert.equal(again.id, got.id, "a pending card of this archive is still deduped");
  assert.equal(store.cards.get(got.id).status, "pending");
});

test("Codex PR253-r5 (design note 6(a)): with the app clock behind the archive, an early ask expires nothing and raises no card", async () => {
  const s = setup();
  // A pending card dated by the app clock at T0, from an earlier archive; then a Restore and an Archive dated after the
  // app clock (the clock has since moved back): the ask could only raise a card dated before this archive.
  const legacy = await s.approvals.raiseCard(purgeCard({ id: P, slug: "acme" }, {}));
  const archivedAt = new Date(T0 + DAY);
  Object.assign(s.projects.get(P), { archivedAt, purgeAfter: new Date(archivedAt.getTime() + 30 * DAY) });
  let locked = 0;
  s.hooks.beforeLockedRaise = async () => { locked++; };
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "clock-behind-archive" });
  assert.equal(locked, 0, "refused before the locked raise");
  assert.deepEqual((await s.purgeCards()).map((c) => [c.id, c.status]), [[legacy.id, "pending"]], "nothing expired, nothing raised");
  // The guarded raise refuses the same case under the lock, before its stale-twin expiry: nothing is written.
  const audits = s.store.audit.length;
  const r = await s.approvals.raiseGuardedCard(purgeCard({ id: P, slug: "acme" }, {}), { projectId: P, archivedAt, due: false });
  assert.deepEqual(r, { refused: "clock-behind-archive" });
  assert.equal(s.store.cards.get(legacy.id).status, "pending");
  assert.equal(s.store.cards.size, 1);
  assert.equal(s.store.audit.length, audits, "no audit row");
  // Once the app clock reaches the archive, the ask expires the earlier card and raises one dated in this archive.
  s.advance(DAY + 1000);
  const ok = await s.job.askPurge(P);
  assert.equal(ok.ok, true);
  assert.equal(ok.raised, true);
  assert.equal(s.store.cards.get(legacy.id).status, "expired");
  assert.ok(s.store.cards.get(ok.approvalId).createdAt.getTime() >= archivedAt.getTime());
});

test("Codex PR254-r1 (design note 6(a)): a clock that moves behind the archive during the ask's awaits leaves the earlier card pending", async () => {
  const s = setup();
  const legacy = await s.approvals.raiseCard(purgeCard({ id: P, slug: "acme" }, {})); // dated T0, an earlier archive's card
  const archivedAt = new Date(T0 + DAY);
  Object.assign(s.projects.get(P), { archivedAt, purgeAfter: new Date(archivedAt.getTime() + 30 * DAY) });
  s.advance(DAY + 1000); // the ask's own clock check passes
  const counts = s.job["d"].activeCounts;
  s.job["d"].activeCounts = async (id) => { s.advance(-2000); return counts(id); }; // then the clock moves back
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "clock-behind-archive" });
  assert.deepEqual((await s.purgeCards()).map((c) => [c.id, c.status]), [[legacy.id, "pending"]], "the refusal expired nothing");
  // With the clock past the archive again, the guarded raise expires it and raises this archive's card in one step.
  s.advance(5000);
  const ok = await s.job.askPurge(P);
  assert.equal(ok.raised, true);
  assert.equal(s.store.cards.get(legacy.id).status, "expired");
});

test("β3, b5b-2 decision 6 (Codex PR248-r2): the 7-day expiry runs on the store's clock too", async () => {
  const s = setup({ storeClock: true });
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1);
  // The job's clock jumps 8 days ahead while the store's clock (which dates the card since β3) moves only 1 day.
  s.advance(8 * DAY);
  s.storeSkew.ms = -7 * DAY;
  await s.job.tick();
  assert.equal((await s.purgeCards("expired")).length, 0, "an app clock ahead never expires a card early");
  s.storeSkew.ms = 0;
  await s.job.tick();
  assert.equal((await s.purgeCards("expired")).length, 1, "expired once 7 days have passed on the store's clock");
});

test("β3, b5b-2 decision 6 (Codex PR248-r3): a card dated by the app clock is never expired early by a store clock ahead", async () => {
  // A card from before β3 carries an app-clock created_at; Postgres is 8 days ahead of the app clock.
  const s = setup({ storeClock: true });
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1);
  s.storeSkew.ms = 8 * DAY;
  s.advance(DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("expired")).length, 0, "not 7 days old on the clock that dated it");
  s.advance(6 * DAY);
  await s.job.tick();
  assert.equal((await s.purgeCards("expired")).length, 1, "expired once 7 days old on both clocks");
});

test("β3, b5b-2 decision 6: an unreadable store clock expires nothing that tick, and the next tick does", async () => {
  const s = setup({ storeClock: true });
  await s.job.tick();
  s.advance(8 * DAY);
  s.storeSkew.fail = true;
  await s.job.tick();
  assert.equal((await s.purgeCards("expired")).length, 0, "no cutoff from one clock alone");
  assert.ok(s.logs.some((e) => e.msg === "teardown-sweep-failed" && e.code === "teardown-restored-pass-failed"), "the pass is logged as failed");
  s.storeSkew.fail = false;
  await s.job.tick();
  assert.equal((await s.purgeCards("expired")).length, 1);
});

test("β3 (pre-review low 1): an unreadable store clock still closes a restored project's card that tick", async () => {
  const s = setup({ storeClock: true });
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 1);
  s.projects.get(P).stage = "building";
  s.storeSkew.fail = true;
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0, "closed as project-not-archived without a clock");
  assert.equal((await s.purgeCards("expired")).length, 1);
  assert.ok(s.logs.some((e) => e.msg === "teardown-sweep-failed" && e.code === "teardown-restored-pass-failed"), "the cutoff half is still reported failed");
});

test("β3, design note 6(a): the early ask's first clock filter reads the store's clock when wired", async () => {
  const s = setup({ storeClock: true });
  // Not yet due, so the daily run raises nothing; KK asks early.
  s.projects.get(P).purgeAfter = new Date(T0 + 10 * DAY);
  // The store's clock (which stamps archived_at) is behind this archive although the app clock is past it.
  s.storeSkew.ms = -32 * DAY;
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "clock-behind-archive" });
  assert.equal((await s.purgeCards()).length, 0, "nothing written");
  s.storeSkew.fail = true;
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "clock-unreadable" }, "an unreadable store clock is a temporary refusal");
  assert.equal((await s.purgeCards()).length, 0, "nothing written");
  s.storeSkew = Object.assign(s.storeSkew, { ms: 0, fail: false });
  const r = await s.job.askPurge(P);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((await s.purgeCards("pending")).length, 1);
});

// M2.5-b5b-2a-2 design note 3 (Codex PR249-r5): the daily run's checks are only a first filter; a decision that lands
// between them and the guarded raise is seen in the raise's own step, so no second card is raised.
function raceHarness(decide) {
  const s = setup();
  let fired = false;
  s.hooks.beforeLockedRaise = async () => {
    if (fired) return;
    fired = true;
    s.hooks.beforeLockedRaise = null;
    // Another path (KK's early ask) raises the card after the daily run's checks, and KK decides it at once.
    const c = await s.approvals.raiseGuardedCard({ gate: "purge", action: PURGE_ACTION, target: `project:${P}`, projectId: P, reason: "Delete project acme for good?" }, { projectId: P, archivedAt: s.projects.get(P).archivedAt, due: false });
    await decide(s, c.id);
  };
  return s;
}

test("M2.5-b5b-2a-2 design note 3 (Codex PR249-r5): an approval committed after the daily run's checks gets no second card", async () => {
  const s = raceHarness((s, id) => approve(s, id));
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0, "no second card beside the approval");
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-card-skipped" && l.code === "purge-already-approved"));
});

test("M2.5-b5b-2a-2 design note 3: a rejection committed after the daily run's checks gets no second card this period", async () => {
  const s = raceHarness((s, id) => s.approvals.reject(s.session, id));
  await s.job.tick();
  assert.equal((await s.purgeCards("pending")).length, 0, "the period's rejection holds");
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-card-skipped" && l.code === "period-rejected"));
});

test("M2.5-b5b-2a-2 design note 3: the early ask answers purge-already-approved for an approval that lands after its checks", async () => {
  const s = setup();
  s.projects.get(P).purgeAfter = new Date(T0 + 10 * DAY);
  let fired = false;
  s.hooks.beforeLockedRaise = async () => {
    if (fired) return;
    fired = true;
    s.hooks.beforeLockedRaise = null;
    const c = await s.approvals.raiseGuardedCard({ gate: "purge", action: PURGE_ACTION, target: `project:${P}`, projectId: P, reason: "Delete project acme for good?" }, { projectId: P, archivedAt: s.projects.get(P).archivedAt, due: false });
    await approve(s, c.id);
  };
  assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "purge-already-approved" });
  assert.equal((await s.purgeCards("pending")).length, 0);
});

test("M2.5-b5b-2a-2 design note 3: an unreadable blocker read fails the daily run (no skip) and KK's ask (no not_archived)", async () => {
  const s = setup();
  s.store.raiseGuarded = async () => ({ refused: "blockers-unreadable" });
  await s.job.tick();
  assert.ok(s.logs.some((l) => l.msg === "teardown-card-failed" && l.code === "purge-due"));
  assert.ok(!s.logs.some((l) => l.msg === "teardown-purge-card-skipped"));
  await assert.rejects(() => s.job.askPurge(P), /blockers-unreadable/);
});

test("M2.5-b5b-2a-2 design note 3: the memory store's retired mark is the sweep's", () => {
  assert.equal(MEMORY_ARCHIVE_RETIRED_BY, ARCHIVE_RETIRED_BY);
});

// M2.5-b5c (DEVOS-255, docs/modules/M2.5.md "M2.5-b5c decisions"): the stop report through the guarded raise.
const stopCards = (s, status) => s.approvals.store.list({ action: PURGE_STOPPED_ACTION, limit: 10, ...(status ? { status } : {}) });
// M2.5-b5c design notes 6–7: a stop's source, the approved purge card whose run stopped; stops are ordered by the order
// their sources were inserted (never by `at`, which only dates the card).
let sourceN = 0;
const stopSource = (s, at = s.now()) => {
  const id = `${String(++sourceN).padStart(8, "0")}-0000-4000-8000-000000000000`;
  s.store.cards.set(id, { gate: "purge", action: "teardown.purge", target: `source:${id}`, reason: "source", costUsd: null, consequence: null, projectId: P, id, status: "approved", decidedAt: new Date(at), decidedBy: "test", confirmationHash: null, createdAt: new Date(at) });
  return id;
};

test("M2.5-b5c decision 1: a Restore committed before the stop report is written: no report, the owed one is dropped", async () => {
  const s = setup({
    purgeImpl: async (id) => {
      // KK presses Restore as the purge ends: the row is no longer the archive the purge ran on.
      Object.assign(s.projects.get(id), { stage: "active", archivedAt: null, purgeAfter: null });
      throw new TeardownError("ownership_mismatch", false, "x");
    },
  });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  await s.job.tick();
  assert.equal((await stopCards(s)).length, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-stop-card-skipped" && l.code === "not_archived"));
  // Dropped, not owed: archived again later, the next ticks write no report for the old archive.
  Object.assign(s.projects.get(P), { stage: "archived", archivedAt: new Date(s.now()), purgeAfter: new Date(s.now() + 30 * DAY) });
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal((await stopCards(s)).length, 0);
  assert.equal(s.job.stopsOwed.size, 0, "dropped, not owed");
});

test("M2.5-b5c decision 1: a new Archive before the report is written: refused archive-changed, nothing written", async () => {
  const s = setup({
    purgeImpl: async (id) => {
      Object.assign(s.projects.get(id), { archivedAt: new Date(s.now()), purgeAfter: new Date(s.now() + 30 * DAY) });
      throw new TeardownError("ownership_mismatch", false, "x");
    },
  });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  await s.job.tick();
  assert.equal((await stopCards(s)).length, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-stop-card-skipped" && l.code === "archive-changed"));
});

test("M2.5-b5c decision 2: a second stop of the same archive replaces the open report and names it; one report stays open", async () => {
  let code = "ownership_mismatch";
  const s = setup({ purgeImpl: async () => { throw new TeardownError(code, false, "x"); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  await s.job.tick();
  const [first] = await stopCards(s, "pending");
  assert.match(first.reason, /could not prove that it owns/);
  // KK asks to delete again (the daily run waits while a report is open); the second purge stops for another cause.
  const ask = await s.job.askPurge(P);
  assert.equal(ask.ok, true);
  code = "provider_forbidden";
  await approve(s, ask.approvalId);
  await s.job.tick();
  assert.equal(s.calls.purge.length, 2);
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1, "one open report");
  assert.notEqual(open[0].id, first.id);
  assert.match(open[0].reason, /a provider refused the delete/);
  assert.ok(open[0].reason.endsWith(` It replaces the earlier report ${first.id}, now closed.`), "the new report names the earlier one");
  assert.equal(s.store.cards.get(first.id).status, "expired");
  assert.ok(s.store.audit.some((a) => a.action === "approval.expired" && a.details.approvalId === first.id && a.details.reason === STOP_REPLACED_REASON));
  assert.ok(s.store.audit.some((a) => a.action === "approval.raised" && a.details.supersedes?.length === 1 && a.details.supersedes[0] === first.id));
});

test("M2.5-b5c design note 4 (Codex PR261-r3): a delivery retried with its key is the card it raised, in any status; text never decides", async () => {
  const s = setup();
  const p = s.projects.get(P);
  const k1 = "11111111-2222-4333-8444-555555555555";
  const k2 = "21111111-2222-4333-8444-555555555555";
  const k3 = "31111111-2222-4333-8444-555555555555";
  const src = { [k1]: stopSource(s, s.now() - 3000), [k2]: stopSource(s, s.now() - 2000), [k3]: stopSource(s, s.now() - 1000) };
  const guard = (deliveryKey) => ({ projectId: P, archivedAt: p.archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey, stopSource: src[deliveryKey] });
  const a = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), guard(k1));
  const a2 = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), guard(k1));
  assert.equal(a2.id, a.id, "the same delivery retried");
  // A retry whose counts changed in between is still the same delivery: one card, never a replacement.
  const a3 = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 2 }), guard(k1));
  assert.equal(a3.id, a.id);
  // r3 finding 2: a new stop with exactly the same text is a new report (a new key) and replaces the open one.
  const b = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), guard(k2));
  assert.notEqual(b.id, a.id);
  assert.ok(b.reason.endsWith(` It replaces the earlier report ${a.id}, now closed.`));
  assert.equal(s.store.cards.get(a.id).status, "expired");
  // A late retry of the first delivery returns its own (now closed) card; it never replaces the newer report.
  const late = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), guard(k1));
  assert.equal(late.id, a.id);
  assert.equal(late.status, "expired");
  assert.equal(s.store.cards.get(b.id).status, "pending");
  assert.equal((await stopCards(s, "pending")).length, 1);
  // r3 finding 1: a pending report with matching text but no matching key (an earlier archive's, or a legacy one dated
  // ahead of the archive) is replaced and named, never handed back.
  s.advance(DAY);
  p.archivedAt = new Date(s.now() - 60_000);
  p.purgeAfter = new Date(s.now() + 29 * DAY);
  s.store.cards.get(b.id).createdAt = new Date(s.now() + DAY);
  const c = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", { github: 1 }), { ...guard(k3), archivedAt: p.archivedAt });
  assert.notEqual(c.id, b.id);
  assert.ok(c.reason.includes(` It replaces the earlier report ${b.id}, now closed.`));
  assert.equal(s.store.cards.get(b.id).status, "expired");
  assert.ok(s.store.audit.some((x) => x.action === "approval.raised" && x.details.deliveryKey === k3));
});

test("M2.5-b5c: the job keeps one delivery key per stop across retries (a committed raise whose reply was lost is not doubled), and a new stop gets a new key", async () => {
  const keys = [];
  let code = "ownership_mismatch";
  const s = setup({ purgeImpl: async () => { throw new TeardownError(code, false, "x"); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  const sources = [];
  s.hooks.beforeLockedRaise = (card, g) => { if (card.action === PURGE_STOPPED_ACTION) { keys.push(g.deliveryKey); sources.push(g.stopSource); } };
  // Attempt 1 is refused before anything is written; attempt 2 commits but its reply is lost; attempt 3 succeeds.
  let refuse = 1;
  s.hooks.refuseLocked = (card) => (card.action === PURGE_STOPPED_ACTION && refuse-- > 0 ? "clock-behind-archive" : null);
  let lose = 1;
  s.hooks.afterLockedRaise = (card) => { if (card.action === PURGE_STOPPED_ACTION && lose-- > 0) throw new Error("reply lost"); };
  await s.job.tick();
  for (let i = 0; i < 2; i++) { s.advance(5 * 60_000); await s.job.tick(); }
  assert.equal(keys.length, 3, "three attempts");
  assert.match(keys[0], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(new Set(keys).size, 1, "one key for every attempt of one stop");
  assert.deepEqual([...new Set(sources)], [c.id], "design note 6: the stop's source is the approved purge card whose run stopped");
  assert.equal((await stopCards(s)).length, 1, "the lost reply's card is the report; none doubled");
  const [first] = await stopCards(s, "pending");
  // A second stop gets a new key and replaces the open report.
  const ask = await s.job.askPurge(P);
  assert.equal(ask.ok, true);
  code = "provider_forbidden";
  await approve(s, ask.approvalId);
  await s.job.tick();
  assert.equal(keys.length, 4);
  assert.notEqual(keys[3], keys[0], "a new stop, a new key");
  assert.equal(sources[3], ask.approvalId);
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first.id);
});

test("M2.5-b5c design note 5 (Codex PR261-r4): an older stop's delivery that resumes late never replaces a newer stop's report, and never drops it", async () => {
  const s = setup();
  const p = s.projects.get(P);
  let release;
  const gate = new Promise((r) => { release = r; });
  // The older stop's delivery is held in its inventory read while a newer stop of the same archive happens.
  s.hooks.beforeCounts = async () => { s.hooks.beforeCounts = null; await gate; };
  const older = s.job.raiseStopped(p, "ownership_mismatch", stopSource(s, s.now() - 1000));
  await new Promise((r) => setImmediate(r));
  // The newer stop's first delivery fails (it must stay owed, not be dropped by the older delivery's completion).
  let refuse = 1;
  s.hooks.refuseLocked = (card) => (card.action === PURGE_STOPPED_ACTION && /provider refused/.test(card.reason) && refuse-- > 0 ? "clock-behind-archive" : null);
  const newer = s.job.raiseStopped(p, "provider_forbidden", stopSource(s));
  release();
  await Promise.all([older, newer]);
  assert.equal((await stopCards(s)).length, 0, "the older report is never written once a newer stop is owed");
  assert.equal(s.job.stopsOwed.get(P)?.code, "provider_forbidden", "the newer stop is still owed");
  s.advance(5 * 60_000);
  await s.job.tick();
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1);
  assert.match(open[0].reason, /a provider refused the delete/);
  assert.equal(s.job.stopsOwed.size, 0);
});

test("M2.5-b5c design note 5: deliveries are ordered: an older delivery held inside its raise finishes before a newer stop's, which then replaces it", async () => {
  const s = setup();
  const p = s.projects.get(P);
  let release;
  const gate = new Promise((r) => { release = r; });
  // The older delivery has passed its re-check and is waiting inside the guarded raise (e.g. on the lifecycle lock).
  s.hooks.beforeLockedRaise = async (card) => { if (/could not prove/.test(card.reason)) { s.hooks.beforeLockedRaise = null; await gate; } };
  const older = s.job.raiseStopped(p, "ownership_mismatch", stopSource(s, s.now() - 1000));
  await new Promise((r) => setImmediate(r));
  const newer = s.job.raiseStopped(p, "provider_forbidden", stopSource(s));
  await new Promise((r) => setImmediate(r));
  release();
  await Promise.all([older, newer]);
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1);
  assert.match(open[0].reason, /a provider refused the delete/, "the newest stop is the open report");
  assert.equal(s.job.stopsOwed.size, 0);
  // Only the chain gives this: the older report is written first and then replaced, never refused (design note 6 keeps
  // the chain to avoid needless refusals). Without it the newer one commits first and the older is refused.
  const all = await stopCards(s);
  assert.equal(all.length, 2, "the older report was written, then replaced");
  const old = all.find((c) => c.id !== open[0].id);
  assert.match(old.reason, /could not prove/);
  assert.ok(open[0].reason.endsWith(` It replaces the earlier report ${old.id}, now closed.`));
  assert.ok(!s.logs.some((l) => l.code === "stop-superseded"), "no needless refusal");
});

test("M2.5-b5c design note 6 (Codex PR261-r5): stops are ordered by their sources, never by arrival: an older stop's delivery after a newer report is refused, writing nothing", async () => {
  const s = setup();
  const p = s.projects.get(P);
  const g = (deliveryKey, src) => ({ projectId: P, archivedAt: p.archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey, stopSource: src });
  const older = stopSource(s, s.now() - 2000);
  // Design note 7 (Codex PR263-r1): the clock stepped back, so the newer source has the earlier date; order is insert order.
  const newer = stopSource(s, s.now() - 5000);
  // (c) A legacy pending report (raised before b5c-2, no recorded source) is older than any stop: replaced.
  const legacy = await s.approvals.raiseCard(purgeStoppedCard(p, "leftover", { github: 1 }));
  const n = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "provider_forbidden", {}), g("11111111-2222-4333-8444-555555555555", newer));
  assert.ok(n.reason.endsWith(` It replaces the earlier report ${legacy.id}, now closed.`));
  // (a) The older stop's delivery arrives after the newer report (another process, or a late raise): refused.
  const audits = s.store.audit.length;
  const cards = s.store.cards.size;
  const r = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "ownership_mismatch", {}), g("21111111-2222-4333-8444-555555555555", older));
  assert.deepEqual(r, { refused: "stop-superseded" });
  assert.equal(s.store.cards.get(n.id).status, "pending", "the newer report stays open");
  assert.equal(s.store.audit.length, audits, "nothing written");
  assert.equal(s.store.cards.size, cards);
  // (b) A stop newer than the open report replaces it.
  const newest = stopSource(s);
  const m = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "scan-error", {}), g("31111111-2222-4333-8444-555555555555", newest));
  assert.ok(m.reason.endsWith(` It replaces the earlier report ${n.id}, now closed.`));
  assert.deepEqual((await stopCards(s, "pending")).map((c) => c.id), [m.id]);
  assert.ok(s.store.audit.some((x) => x.action === "approval.raised" && x.details.deliveryKey === "31111111-2222-4333-8444-555555555555" && x.details.stopSource === newest));
  // Codex PR263-r2: a second process's stop of the same approval (another key, the same source) never replaces the
  // first report of that source: refused, nothing written.
  const dup = s.store.audit.length;
  assert.deepEqual(await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), g("71111111-2222-4333-8444-555555555555", newest)), { refused: "stop-superseded" });
  assert.equal(s.store.audit.length, dup);
  assert.deepEqual((await stopCards(s, "pending")).map((c) => c.id), [m.id]);
  // A report already raised for a newer stop wins in any status: KK rejected it, then an older delivery arrives.
  await s.approvals.reject(s.session, m.id);
  assert.equal(s.store.cards.get(m.id).status, "rejected");
  const before = s.store.audit.length;
  assert.deepEqual(await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), g("61111111-2222-4333-8444-555555555555", newer)), { refused: "stop-superseded" });
  assert.equal(s.store.audit.length, before, "nothing written");
  assert.equal((await stopCards(s, "pending")).length, 0);
  // Codex PR264-r1: a same-source report wins only while pending. Once KK closed it, a later delivery of the same source
  // (the real cause, delayed behind a duplicate run's report) is raised.
  const again = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "scan-error", {}), g("91111111-2222-4333-8444-555555555555", newest));
  assert.ok(again.id && again.id !== m.id, "raised after the same-source report was closed");
  assert.deepEqual((await stopCards(s, "pending")).map((c) => c.id), [again.id]);
  await s.approvals.reject(s.session, again.id);
  // An unknown source, or another project's card, is a fault, never a report.
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), g("41111111-2222-4333-8444-555555555555", "99999999-0000-4000-8000-000000000000")), /replace-failed/);
  const other = stopSource(s, s.now() + DAY);
  s.store.cards.get(other).projectId = "77777777-0000-4000-8000-000000000000";
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), g("81111111-2222-4333-8444-555555555555", other)), /replace-failed/);
  // b5c-2b (the b5c-2a pre-review low): so is a card of this project that is not an approved purge card (only an approved
  // purge card's insert order is stop order): a purge card not approved, or an approved card of another action.
  const unapproved = stopSource(s, s.now() + DAY);
  s.store.cards.get(unapproved).status = "expired";
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), g("a1111111-2222-4333-8444-555555555555", unapproved)), /replace-failed/);
  const notPurge = stopSource(s, s.now() + DAY);
  s.store.cards.get(notPurge).action = "teardown.archive";
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), g("b1111111-2222-4333-8444-555555555555", notPurge)), /replace-failed/);
  assert.equal((await stopCards(s, "pending")).length, 0, "no report raised for a wrong source");
});

test("M2.5-b5c design note 6 (Codex PR262-r1): an older delivery held inside its raise while another process delivers a newer stop leaves the newer report open; the older stop is dropped", async () => {
  const s = setup();
  const p = s.projects.get(P);
  let release;
  const gate = new Promise((r) => { release = r; });
  s.hooks.beforeLockedRaise = async (card) => { if (/could not prove/.test(card.reason)) { s.hooks.beforeLockedRaise = null; await gate; } };
  const older = s.job.raiseStopped(p, "ownership_mismatch", stopSource(s, s.now() - 1000));
  await new Promise((r) => setImmediate(r));
  // Another sweep process delivers a newer stop of the same archive while this one waits on the lifecycle lock.
  const n = await s.approvals.raiseGuardedCard(purgeStoppedCard(p, "provider_forbidden", {}), { projectId: P, archivedAt: p.archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey: "51111111-2222-4333-8444-555555555555", stopSource: stopSource(s) });
  release();
  await older;
  assert.deepEqual((await stopCards(s, "pending")).map((c) => c.id), [n.id], "the newer report is the open one");
  assert.equal((await stopCards(s)).length, 1, "the older report is never written");
  assert.equal(s.job.stopsOwed.size, 0, "the superseded stop is dropped, not retried");
  assert.ok(s.logs.some((l) => l.msg === "teardown-stop-card-skipped" && l.code === "stop-superseded"));
});

test("Codex PR261-r1/r2: a replacement's reason is never cut; the stop card always fits, its list cut at a whole entry", async () => {
  const s = setup();
  const p = s.projects.get(P);
  let n = 0;
  const guard = () => ({ projectId: P, archivedAt: p.archivedAt, due: false, replacePending: STOP_REPLACED_REASON, deliveryKey: `${String(++n).padStart(8, "0")}-2222-4333-8444-555555555555`, stopSource: stopSource(s, s.now() + n) });
  const card = (r) => ({ ...purgeStoppedCard(p, "leftover", {}), reason: r });
  const max = REPLACEABLE_REASON_MAX;
  const a = await s.approvals.raiseGuardedCard(card("a".repeat(max)), guard());
  const b = await s.approvals.raiseGuardedCard(card("b".repeat(max)), guard());
  assert.notEqual(b.id, a.id);
  assert.ok(b.reason.startsWith("b".repeat(max)) && b.reason.length <= REASON_MAX, "whole, never cut");
  // A reason too long for the note to fit whole is refused, never cut.
  await assert.rejects(s.approvals.raiseGuardedCard(card("d".repeat(max + 1)), guard()), /invalid-input/);
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`provider_${String(i).padStart(30, "0")}`, 2]));
  const big = purgeStoppedCard(p, "leftover", many);
  assert.ok(big.reason.length <= max);
  assert.match(big.reason, /Still recorded \(by provider\): provider_0+: 2, .*, and \d+ more providers \(the teardown report lists them\)\.$/);
  const shown = (big.reason.match(/provider_\d+: 2/g) ?? []).length;
  const more = Number(big.reason.match(/and (\d+) more providers/)[1]);
  assert.equal(shown + more, 60);
  assert.ok(purgeStoppedCard(p, "leftover", { github: 1 }).reason.endsWith("Still recorded (by provider): GitHub: 1."), "short lists are whole");
});

test("M2.5-b5c decision 4: replacePending is for report cards only, with a valid reason and delivery key; the note stays within REASON_MAX", async () => {
  const s = setup();
  const p = s.projects.get(P);
  const key = "11111111-2222-4333-8444-555555555555";
  const base = { projectId: P, archivedAt: p.archivedAt, due: false, deliveryKey: key, stopSource: stopSource(s) };
  await assert.rejects(s.approvals.raiseGuardedCard(purgeCard(p, {}), { ...base, replacePending: STOP_REPLACED_REASON }), /invalid-input/);
  // Pre-review low 2: no gate-5 purge action either (any `isPurgeAction`, e.g. a probe purge).
  await assert.rejects(s.approvals.raiseGuardedCard({ ...purgeStoppedCard(p, "leftover", {}), action: "provision.probe.purge" }, { ...base, replacePending: STOP_REPLACED_REASON }), /invalid-input/);
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { ...base, replacePending: "" }), /invalid-input/);
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { ...base, replacePending: "a\nb" }), /invalid-input/);
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { ...base, replacePending: STOP_REPLACED_REASON, blockers: {} }), /invalid-input/);
  // Design note 4: the key is required with replacePending, must be a uuid, and never comes alone.
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { ...base, deliveryKey: undefined, replacePending: STOP_REPLACED_REASON }), /invalid-input/);
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { ...base, deliveryKey: "retry-1", replacePending: STOP_REPLACED_REASON }), /invalid-input/);
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), base), /invalid-input/);
  // Design note 6: the source is required with replacePending, must be a uuid, and never comes alone.
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { ...base, stopSource: undefined, replacePending: STOP_REPLACED_REASON }), /invalid-input/);
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { ...base, stopSource: "card-1", replacePending: STOP_REPLACED_REASON }), /invalid-input/);
  await assert.rejects(s.approvals.raiseGuardedCard(purgeStoppedCard(p, "leftover", {}), { projectId: P, archivedAt: p.archivedAt, due: false, stopSource: base.stopSource }), /invalid-input/);
  const ids = ["a", "b", "c", "d"].map((x) => `${x.repeat(8)}-2222-4333-8444-555555555555`);
  const long = replacedReason("x".repeat(REPLACEABLE_REASON_MAX), ids);
  assert.ok(long.length <= REASON_MAX && long.startsWith("x".repeat(REPLACEABLE_REASON_MAX)));
  assert.ok(long.endsWith(`reports ${ids.slice(0, 3).join(", ")}, and more, now closed.`));
  assert.equal(replacedReason("Stopped.", [ids[0]]), `Stopped. It replaces the earlier report ${ids[0]}, now closed.`);
});

test("M2.5-b5c decision 5: a refusal that is not about the archive keeps the report owed for the next tick", async () => {
  const s = setup({ purgeImpl: async () => { throw new TeardownError("ownership_mismatch", false, "x"); } });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  // The guarded raise refuses once for a reason that says nothing about the archive (a clock behind it, say).
  let refuse = 1;
  s.hooks.refuseLocked = (card) => (card.action === PURGE_STOPPED_ACTION && refuse-- > 0 ? "clock-behind-archive" : null);
  await s.job.tick();
  assert.equal((await stopCards(s)).length, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-card-failed" && l.code === "clock-behind-archive"));
  assert.ok(!s.logs.some((l) => l.msg === "teardown-stop-card-skipped"));
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal((await stopCards(s, "pending")).length, 1, "delivered on the next tick");
});

test("design note 8 (Codex PR263-r3): a duplicate run of one approval that loses the grant race is no stop; the real cause is reported whichever delivery would have come first", async () => {
  for (const loserFirst of [true, false]) {
    let release;
    const gate = new Promise((r) => { release = r; });
    // Two sweep processes read the same unspent grant. The first run spends it, then stops on an ownership mismatch;
    // the second is refused at the policy check because the grant is spent.
    const s = setup({
      purgeImpl: async () => { throw new TeardownError("ownership_mismatch", false, "x"); },
    });
    await s.job.tick();
    const [c] = await s.purgeCards("pending");
    await approve(s, c.id);
    const grantId = await s.job.d.unspentGrant(c.id, new Date(s.now()));
    assert.ok(grantId);
    const p = s.projects.get(P);
    // The winner's run: spends the grant (as its policy check would), then its stop report's delivery is held in the
    // inventory read when the loser delivers first.
    [...s.policyStore.grants].find((g) => g.id === grantId).uses = 1;
    if (loserFirst) s.hooks.beforeCounts = async () => { s.hooks.beforeCounts = null; await gate; };
    const winner = s.job.afterError(p, c.id, grantId, new TeardownError("ownership_mismatch", false, "x"));
    await new Promise((r) => setImmediate(r));
    // The loser's run, in another process: the same approval and grant, refused approval_required.
    const other = new TeardownSweepJob(s.job.d);
    await other.afterError(p, c.id, grantId, new TeardownError("approval_required", false, "approval needed"));
    release();
    await winner;
    const open = await stopCards(s, "pending");
    assert.equal(open.length, 1, `one report (loserFirst=${loserFirst})`);
    assert.match(open[0].reason, /could not prove that it owns/, "the report names the real cause");
    assert.ok(!(await stopCards(s)).some((x) => /no longer valid/.test(x.reason)), "the loser raises nothing");
    assert.equal(other.stopsOwed.size, 0);
    assert.equal(other.grantChecks.size, 0);
    assert.ok(s.logs.some((l) => l.msg === "teardown-purge-skipped" && l.code === "grant-spent-elsewhere"));
  }
});

test("design note 8: approval_required on a grant nobody used (it expired or was revoked first) is still a stop with its report; after a failed grant read it is raised only once a read works", async () => {
  for (const fail of [false, true]) {
    const s = setup();
    await s.job.tick();
    const [c] = await s.purgeCards("pending");
    await approve(s, c.id);
    const grantId = await s.job.d.unspentGrant(c.id, new Date(s.now()));
    [...s.policyStore.grants].find((g) => g.id === grantId).revokedAt = new Date(s.now());
    s.hooks.failGrantUsed = fail;
    await s.job.afterError(s.projects.get(P), c.id, grantId, new TeardownError("approval_required", false, "approval needed"));
    if (fail) {
      // Codex PR263-r4: a failed read never raises unchecked; the stop stays owed and is checked again next tick.
      assert.equal((await stopCards(s)).length, 0, "nothing raised while the grant read fails");
      assert.equal(s.job.grantChecks.size, 1, "kept as a candidate, not owed");
      assert.equal(s.job.stopsOwed.size, 0);
      s.hooks.failGrantUsed = false;
      s.advance(5 * 60_000);
      await s.job.tick();
    }
    const open = await stopCards(s, "pending");
    assert.equal(open.length, 1, `reported (fail=${fail})`);
    assert.match(open[0].reason, /no longer valid/);
    assert.ok(!s.logs.some((l) => l.code === "grant-spent-elsewhere"));
  }
});

test("design note 8 (Codex PR263-r4): the losing run's grant read fails first; its stop stays owed, and once the read works it is dropped, so the winner's real cause is the report", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  const grantId = await s.job.d.unspentGrant(c.id, new Date(s.now()));
  const p = s.projects.get(P);
  [...s.policyStore.grants].find((g) => g.id === grantId).uses = 1;
  // The loser (another process) is refused approval_required and its grant read times out.
  const loser = new TeardownSweepJob(s.job.d);
  s.hooks.failGrantUsed = true;
  await loser.afterError(p, c.id, grantId, new TeardownError("approval_required", false, "approval needed"));
  assert.equal((await stopCards(s)).length, 0, "the loser raises nothing unchecked");
  assert.equal(loser.grantChecks.size, 1);
  assert.equal(loser.stopsOwed.size, 0);
  s.hooks.failGrantUsed = false;
  // The winner's real stop is then delivered, and the loser's owed stop is dropped when it is checked again.
  await s.job.afterError(p, c.id, grantId, new TeardownError("ownership_mismatch", false, "x"));
  await loser.checkGrants();
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1);
  assert.match(open[0].reason, /could not prove that it owns/);
  assert.equal(loser.stopsOwed.size, 0);
  assert.equal(loser.grantChecks.size, 0);
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-skipped" && l.code === "grant-spent-elsewhere"));
});

test("design note 9 (1) (Codex PR263-r5): a second run of an approval never starts while this process's timed-out run of it is still going", async () => {
  const s = setup({ purgeTimeoutMs: 5 });
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  // The first run waits (e.g. for the project lock) before its policy check, so the grant is still unspent.
  let release;
  const gate = new Promise((r) => { release = r; });
  const runs = [];
  s.job.d.purge = async (projectId, grantId) => { runs.push(grantId); await gate; throw new TeardownError("ownership_mismatch", false, "x"); };
  s.advance(5 * 60_000);
  await s.job.tick(); // times out at 5 ms and keeps running
  assert.equal(runs.length, 1);
  assert.ok(await s.job.d.unspentGrant(c.id, new Date(s.now())), "the grant is still unspent");
  s.advance(5 * 60_000);
  await s.job.tick();
  assert.equal(runs.length, 1, "no second run of the approval");
  assert.ok(s.logs.some((l) => l.msg === "teardown-purge-skipped" && l.code === "purge-running"));
  release();
  await new Promise((r) => setTimeout(r, 20));
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1);
  assert.match(open[0].reason, /could not prove that it owns/);
});

test("design note 9 (2) (Codex PR263-r5): a second stop of the same approval never replaces the owed entry, so the first stop's report is delivered; another approval's stop still replaces it", async () => {
  const s = setup();
  const p = s.projects.get(P);
  const src = stopSource(s);
  let release;
  const gate = new Promise((r) => { release = r; });
  // The first stop's delivery is held in its inventory read when a second stop of the same source arrives.
  s.hooks.beforeCounts = async () => { s.hooks.beforeCounts = null; await gate; };
  const first = s.job.raiseStopped(p, "ownership_mismatch", src);
  await new Promise((r) => setImmediate(r));
  const second = s.job.raiseStopped(p, "approval_required", src);
  release();
  await Promise.all([first, second]);
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1);
  assert.match(open[0].reason, /could not prove that it owns/, "the first stop of the source is the report");
  assert.equal((await stopCards(s)).length, 1, "the second stop writes nothing");
  assert.equal(s.job.stopsOwed.size, 0);
  assert.ok(s.logs.some((l) => l.code === "same-source-owed"));
  // A stop of a newer approval still replaces the report.
  await s.job.raiseStopped(p, "provider_forbidden", stopSource(s));
  const now = await stopCards(s, "pending");
  assert.equal(now.length, 1);
  assert.match(now[0].reason, /refused the delete/);
});

test("design note 8 as amended (b5c-2b pre-review medium): a losing run of a newer approval never displaces an older approval's real stop that is still owed", async () => {
  const s = setup();
  const p = s.projects.get(P);
  // S0's real stop is owed: its first delivery fails.
  const s0 = stopSource(s);
  s.failRaise.n = 1;
  await s.job.raiseStopped(p, "ownership_mismatch", s0);
  assert.equal(s.job.stopsOwed.size, 1);
  assert.equal((await stopCards(s)).length, 0);
  // A newer approval S1: another process spent its grant; this process's run of it is refused approval_required.
  const s1 = stopSource(s);
  s.policyStore.grants.push({ id: "g-s1", approvalId: s1, uses: 1, maxUses: 1, expiresAt: new Date(s.now() + DAY), revokedAt: null });
  await s.job.afterError(p, s1, "g-s1", new TeardownError("approval_required", false, "approval needed"));
  assert.ok(s.logs.some((l) => l.code === "grant-spent-elsewhere"));
  assert.equal(s.job.stopsOwed.get(P)?.source, s0, "S0 is still the owed stop");
  s.advance(5 * 60_000);
  await s.job.tick();
  const open = await stopCards(s, "pending");
  assert.equal(open.length, 1, "S0's real stop is still reported");
  assert.match(open[0].reason, /could not prove that it owns/);
});

test("design note 10 (b5c-2b pre-review r2, medium): a candidate decided late never replaces a newer approval's owed stop; the raise orders them by source", async () => {
  for (const s0Newer of [false, true]) {
    const s = setup();
    const p = s.projects.get(P);
    // S0's run is refused approval_required; its grant was revoked unused, but the read fails, so S0 waits as a candidate.
    const older = stopSource(s);
    const newer = stopSource(s);
    const [s0, s1] = s0Newer ? [newer, older] : [older, newer];
    s.policyStore.grants.push({ id: "g-s0", approvalId: s0, uses: 0, maxUses: 1, expiresAt: new Date(s.now() + DAY), revokedAt: new Date(s.now()) });
    s.hooks.failGrantUsed = true;
    await s.job.afterError(p, s0, "g-s0", new TeardownError("approval_required", false, "approval needed"));
    assert.equal(s.job.grantChecks.size, 1);
    s.hooks.failGrantUsed = false;
    // S1's run here stops (leftover) and its first delivery fails, so S1 is owed when S0's read finally works.
    s.failRaise.n = 1;
    await s.job.raiseStopped(p, "ownership_mismatch", s1);
    assert.equal(s.job.stopsOwed.get(P)?.source, s1);
    await s.job.checkGrants();
    assert.equal(s.job.stopsOwed.get(P)?.source, s1, "the decided candidate leaves S1 owed");
    assert.ok(s.logs.some((l) => l.msg === "teardown-stop-card-held" && l.code === "stop-owed"));
    // The next tick delivers S1, then S0 through the raise, which keeps the newer approval's report.
    s.advance(5 * 60_000);
    await s.job.tick();
    const open = await stopCards(s, "pending");
    assert.equal(open.length, 1, `one open report (s0Newer=${s0Newer})`);
    if (s0Newer) assert.match(open[0].reason, /no longer valid/, "S0 is newer, so its report replaces S1's");
    else assert.match(open[0].reason, /could not prove that it owns/, "S1 is newer, so its report stays and S0 is superseded");
    assert.equal(s.job.grantChecks.size, 0);
    assert.equal(s.job.stopsOwed.size, 0);
  }
});

test("design note 8 as amended: while a candidate waits for its grant read, the project's daily purge card is held back", async () => {
  const s = setup();
  const p = s.projects.get(P);
  const src = stopSource(s);
  s.policyStore.grants.push({ id: "g-w", approvalId: src, uses: 0, maxUses: 1, expiresAt: new Date(s.now() + DAY), revokedAt: new Date(s.now()) });
  s.hooks.failGrantUsed = true;
  await s.job.afterError(p, src, "g-w", new TeardownError("approval_required", false, "approval needed"));
  await s.job.tick();
  assert.equal(s.job.grantChecks.size, 1);
  assert.equal((await s.purgeCards("pending")).length, 0, "no daily card while a stop may still be owed");
});

test("design note 8 relies on this (b5c-2 pre-review low): the purge's policy check on a spent grant answers require_approval and spends nothing", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  const grantId = await s.job.d.unspentGrant(c.id, new Date(s.now()));
  const grant = () => [...s.policyStore.grants].find((g) => g.id === grantId);
  assert.equal(grant().maxUses, 1, "a purge approval grants one use");
  const auth = purgeCardAuthorizer(s.engine, P, grantId, c.createdAt, async () => s.projects.get(P).archivedAt, async () => grant().maxUses);
  assert.equal(await auth("teardown.purge", `project:${P}`), "allow", "the winning run spends the grant");
  assert.equal(grant().uses, 1);
  assert.equal(await auth("teardown.purge", `project:${P}`), "require_approval", "the losing run is refused");
  assert.equal(grant().uses, 1, "the refusal spends nothing");
});

test("design note 11 (Codex PR265-r1): a purge approval's grant has one use whatever maxUses asks, so a duplicate run in another process is refused at the policy check and spends nothing", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await s.approvals.approve(s.session, c.id, { confirmation: `PURGE project:${P}`, maxUses: 100, expiresInHours: 72 });
  const grantId = await s.job.d.unspentGrant(c.id, new Date(s.now()));
  const grant = () => [...s.policyStore.grants].find((g) => g.id === grantId);
  assert.equal(grant().maxUses, 1);
  // Two processes selected the grant before either used it; the project lock runs them one after the other.
  const auth = purgeCardAuthorizer(s.engine, P, grantId, c.createdAt, async () => s.projects.get(P).archivedAt, async () => grant().maxUses);
  assert.equal(await auth("teardown.purge", `project:${P}`), "allow");
  assert.equal(await auth("teardown.purge", `project:${P}`), "require_approval", "the second run deletes nothing");
  assert.equal(grant().uses, 1);
});

test("design note 11 (Codex PR265-r2): the authorizer refuses a multi-use purge grant before the policy check; nothing is spent", async () => {
  const s = setup();
  await s.job.tick();
  const [c] = await s.purgeCards("pending");
  await approve(s, c.id);
  const grantId = await s.job.d.unspentGrant(c.id, new Date(s.now()));
  const grant = () => [...s.policyStore.grants].find((g) => g.id === grantId);
  grant().maxUses = 3; // as issued before design note 11
  const auth = purgeCardAuthorizer(s.engine, P, grantId, c.createdAt, async () => s.projects.get(P).archivedAt, async () => grant().maxUses);
  assert.equal(await auth("teardown.purge", `project:${P}`), "require_approval");
  assert.equal(grant().uses, 0, "the refusal spends nothing");
});

// Design note 12 (Codex PR265-r3): one usable-purge-grant rule for every reader, so a legacy multi-use grant neither
// runs nor counts as queued, on the page wiring and on the store wiring.
for (const storeReads of [false, true]) {
  test(`design note 12 (Codex PR265-r3, storeReads=${storeReads}): a legacy multi-use grant never runs and never blocks the daily run's replacement card`, async () => {
    const s = setup({ storeReads });
    await s.job.tick();
    const [c] = await s.purgeCards("pending");
    await approve(s, c.id);
    const grant = [...s.policyStore.grants].find((g) => g.approvalId === c.id);
    grant.maxUses = 3; // as issued before design note 11
    assert.equal(await s.job.d.unspentGrant(c.id, new Date(s.now())), null, "not a usable purge grant");
    assert.equal(isUsablePurgeGrant(grant, new Date(s.now())), false);
    s.advance(DAY); // the next daily run (the grant lasts 90 days)
    await s.job.tick();
    assert.equal(s.calls.purge.length, 0, "never run");
    assert.equal(s.calls.providerCalls, 0);
    assert.equal(grant.uses, 0);
    assert.equal(s.projects.get(P).stage, "archived");
    const pending = await s.purgeCards("pending");
    assert.equal(pending.length, 1, "the daily run raises a replacement card: the legacy approval is not queued");
    assert.notEqual(pending[0].id, c.id);
  });

  test(`design note 12 (Codex PR265-r3, storeReads=${storeReads}): the early ask is not refused purge-already-approved by a legacy multi-use grant`, async () => {
    const s = early({ storeReads });
    const r = await s.job.askPurge(P);
    assert.equal(r.ok, true);
    await approve(s, r.approvalId);
    assert.deepEqual(await s.job.askPurge(P), { ok: false, code: "purge-already-approved" }, "a usable grant is queued");
    [...s.policyStore.grants].find((g) => g.approvalId === r.approvalId).maxUses = 3; // as issued before design note 11
    const again = await s.job.askPurge(P);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.raised, true);
    assert.notEqual(again.approvalId, r.approvalId);
    assert.equal(s.calls.purge.length, 0);
  });
}
