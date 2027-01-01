// M1.5 against real Postgres 17 through the M1.1 Prisma client and the M1.7 PrismaPolicyStore
// (workflow run-engine-db). Proves the store works with the M1.1 triggers and checks.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PolicyEngine, PrismaPolicyStore } from "@devos/policy";
import { ClaudeAgentSdkAdapter, PrismaRunStore, RunEngine } from "../dist/index.js";
import { fakeQuery, runFixture } from "./helpers.mjs";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());
const KEY = randomBytes(32);
const policyFor = (budgets = []) => new PolicyEngine({ store: new PrismaPolicyStore(db), hmacKey: KEY, budgets });

test("DB: a run stores gapless events, per-turn telemetry with the tag, cost and a reconciled reservation", async () => {
  const f = await runFixture(db);
  const engine = new RunEngine({ store: new PrismaRunStore(db), policy: policyFor(), adapterFor: () => new ClaudeAgentSdkAdapter({ query: fakeQuery({ turns: 2 }) }) });
  const out = await engine.execute({ runId: f.runId, provider: "anthropic", prompt: "x", cwd: ".", tag: "standard_selection" });
  assert.equal(out.status, "succeeded");
  const evs = await db.runEvent.findMany({ where: { runId: f.runId }, orderBy: { seq: "asc" } });
  evs.forEach((e, i) => assert.equal(e.seq, i + 1));
  assert.equal(evs.at(-1).type, "done");
  const tel = await db.runTelemetry.findMany({ where: { runId: f.runId }, orderBy: { turn: "asc" } });
  assert.deepEqual(tel.map((t) => [t.turn, t.inputTokens, t.toolResultBytes, t.tag]), [[1, 100, 0, "standard_selection"], [2, 100, 64, "standard_selection"]]);
  const cost = await db.costEntry.findMany({ where: { runId: f.runId } });
  assert.equal(cost.length, 1);
  assert.equal(String(cost[0].usd), "0.12");
  const res = await db.budgetReservation.findMany({ where: { runId: f.runId } });
  assert.equal(res.length, 1);
  assert.equal(res[0].status, "reconciled");
  const run = await db.run.findUnique({ where: { id: f.runId } });
  assert.equal(run.status, "succeeded");
  assert.equal(run.turns, 2);
});

test("DB: a killed run resumes from its checkpoint; the gapless trigger accepts the continued seq", async () => {
  const f = await runFixture(db);
  const real = new PrismaRunStore(db);
  let n = 0;
  const dying = Object.create(real);
  dying.appendEvent = async (e) => {
    if (++n >= 7) throw new Error("worker-killed");
    return real.appendEvent(e);
  };
  const calls = [];
  await assert.rejects(new RunEngine({ store: dying, policy: policyFor(), adapterFor: () => new ClaudeAgentSdkAdapter({ query: fakeQuery({ turns: 2, calls }) }) }).execute({ runId: f.runId, provider: "anthropic", prompt: "x", cwd: "." }), /worker-killed/);
  const cp = await db.checkpoint.findFirst({ where: { runId: f.runId }, orderBy: { seq: "desc" } });
  assert.ok(cp.data.turn >= 1);
  const out = await new RunEngine({ store: real, policy: policyFor(), adapterFor: () => new ClaudeAgentSdkAdapter({ query: fakeQuery({ turns: 1, calls }) }) }).execute({ runId: f.runId, provider: "anthropic", prompt: "x", cwd: "." });
  assert.equal(out.status, "succeeded");
  assert.equal(calls[1].options.resume, "sess-db");
  const evs = await db.runEvent.findMany({ where: { runId: f.runId }, orderBy: { seq: "asc" } });
  evs.forEach((e, i) => assert.equal(e.seq, i + 1));
  assert.ok(evs.some((e) => e.payload.state === "resumed"));
  assert.equal((await db.run.findUnique({ where: { id: f.runId } })).turns, cp.data.turn + 1);
});

test("DB: a budget stop records budget_exceeded (not an attempt), pauses the project and raises a card", async () => {
  const f = await runFixture(db);
  const engine = new RunEngine({ store: new PrismaRunStore(db), policy: policyFor([{ id: `cap-${f.projectId}`, projectId: f.projectId, maxCostUsd: 1, maxTokens: 10_000_000 }]), adapterFor: () => new ClaudeAgentSdkAdapter({ query: fakeQuery() }) });
  const out = await engine.execute({ runId: f.runId, provider: "anthropic", prompt: "x", cwd: "." });
  assert.equal(out.status, "limit_hit");
  const errs = await db.runError.findMany({ where: { runId: f.runId } });
  assert.deepEqual(errs.map((e) => [e.type, e.countsAsAttempt]), [["budget_exceeded", false]]);
  assert.ok((await db.project.findUnique({ where: { id: f.projectId } })).pausedAt);
  const cards = await db.approval.findMany({ where: { projectId: f.projectId } });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].status, "pending");
  assert.equal(cards[0].gate, "destructive_or_spend");
  assert.ok(await db.checkpoint.findFirst({ where: { runId: f.runId } }));
  assert.equal((await db.run.findUnique({ where: { id: f.runId } })).status, "limit_hit");
});

test("DB: finishOpenRun ends only an open row, in one conditional write, and reports whether it applied", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  assert.equal(await store.finishOpenRun(f.runId, "failed", 1, "timeout:review"), true);
  let run = await db.run.findUnique({ where: { id: f.runId } });
  assert.equal(run.status, "failed");
  assert.equal(run.turns, 1);
  assert.equal(run.error, "timeout:review");
  assert.ok(run.endedAt);
  const endedAt = run.endedAt.getTime();
  assert.equal(await store.finishOpenRun(f.runId, "succeeded", 2), false);
  run = await db.run.findUnique({ where: { id: f.runId } });
  assert.deepEqual([run.status, run.turns, run.error, run.endedAt.getTime()], ["failed", 1, "timeout:review", endedAt]);

  // A row cancelled by another actor keeps its end.
  const g = await runFixture(db);
  await db.run.update({ where: { id: g.runId }, data: { status: "running" } });
  await store.finishRun(g.runId, "cancelled", 0, "cancelled:kk");
  assert.equal(await store.finishOpenRun(g.runId, "succeeded", 1), false);
  assert.equal((await db.run.findUnique({ where: { id: g.runId } })).status, "cancelled");

  // Two concurrent ends of one running row: exactly one applies.
  const h = await runFixture(db);
  await db.run.update({ where: { id: h.runId }, data: { status: "running" } });
  const res = await Promise.all([store.finishOpenRun(h.runId, "succeeded", 1), store.finishOpenRun(h.runId, "limit_hit", 1, "limit:timeout")]);
  assert.equal(res.filter(Boolean).length, 1);
  const end = (await db.run.findUnique({ where: { id: h.runId } })).status;
  assert.equal(end, res[0] ? "succeeded" : "limit_hit");

  // markRunningIfOpen: an open row is marked running once (its first startedAt kept); an ended row is left as it is.
  const m = await runFixture(db);
  assert.equal(await store.markRunningIfOpen(m.runId), true);
  const started = (await db.run.findUnique({ where: { id: m.runId } })).startedAt;
  assert.ok(started);
  assert.equal(await store.markRunningIfOpen(m.runId), true);
  assert.equal((await db.run.findUnique({ where: { id: m.runId } })).startedAt.getTime(), started.getTime());
  await store.finishRun(m.runId, "cancelled", 0, "cancelled:kk");
  assert.equal(await store.markRunningIfOpen(m.runId), false);
  assert.equal((await db.run.findUnique({ where: { id: m.runId } })).status, "cancelled");
  // A resumed run (open, startedAt already set) keeps that time; a missing row is false.
  const r = await runFixture(db);
  const t0 = new Date("2026-01-01T00:00:00Z");
  await db.run.update({ where: { id: r.runId }, data: { status: "queued", startedAt: t0 } });
  assert.equal(await store.markRunningIfOpen(r.runId), true);
  assert.equal((await db.run.findUnique({ where: { id: r.runId } })).startedAt.getTime(), t0.getTime());
  assert.equal(await store.markRunningIfOpen("00000000-0000-0000-0000-000000000000"), false);

  // Codex PR401-r1: an undefined or empty id is refused before any write, so no other open run is touched.
  const other = await runFixture(db);
  await db.run.update({ where: { id: other.runId }, data: { status: "running" } });
  for (const bad of [undefined, ""]) {
    await assert.rejects(store.finishOpenRun(bad, "cancelled", 0), /run-id-required/);
    await assert.rejects(store.markRunningIfOpen(bad), /run-id-required/);
    // PR537-r3: markRunning and finishRun are conditional updateMany calls too.
    await assert.rejects(store.markRunning(bad), /run-id-required/);
    await assert.rejects(store.finishRun(bad, "succeeded", 0), /run-id-required/);
  }
  assert.equal((await db.run.findUnique({ where: { id: other.runId } })).status, "running");

  // An open status is refused before any write; a missing row is false.
  await assert.rejects(store.finishOpenRun(f.runId, "running", 0), /finish-status-not-an-end/);
  assert.equal(await store.finishOpenRun("00000000-0000-0000-0000-000000000000", "succeeded", 0), false);
});

test("DB: addCostOnce inserts a run's cost_entry once; concurrent calls for one run write one row (AT13)", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  const row = (fx, usd) => ({ projectId: fx.projectId, runId: fx.runId, provider: "openai", model: "codex", role: "reviewer", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, usd });
  // Five concurrent calls, each in its own transaction: the per-run lock lets exactly one insert.
  // Repeated over fresh runs, so a lock-less regression is caught on almost every CI run.
  for (let i = 0; i < 5; i++) {
    const fr = i === 0 ? f : await runFixture(db);
    const res = await Promise.all([0.12, 0.2, 0.3, 0.4, 0.5].map((usd) => store.addCostOnce(row(fr, usd))));
    assert.equal(res.filter(Boolean).length, 1);
    assert.equal((await db.costEntry.findMany({ where: { runId: fr.runId } })).length, 1);
  }
  assert.equal(await store.addCostOnce(row(f, 0.9)), false);
  assert.equal((await db.costEntry.findMany({ where: { runId: f.runId } })).length, 1);

  // A run with a cost_entry from addCost gets no second row.
  const g = await runFixture(db);
  await store.addCost(row(g, 0.3));
  assert.equal(await store.addCostOnce(row(g, 0.12)), false);
  assert.equal((await db.costEntry.findMany({ where: { runId: g.runId } })).length, 1);

  // A failed insert writes nothing, and the next call inserts.
  const h = await runFixture(db);
  await assert.rejects(store.addCostOnce({ ...row(h, 0.12), projectId: "not-a-uuid" }));
  assert.equal(await db.costEntry.count({ where: { runId: h.runId } }), 0);
  assert.equal(await store.addCostOnce(row(h, 0.12)), true);
  assert.equal(String((await db.costEntry.findFirst({ where: { runId: h.runId } })).usd), "0.12");

  // A missing run id is refused before any write.
  const before = await db.costEntry.count();
  for (const bad of [undefined, ""]) await assert.rejects(store.addCostOnce({ ...row(h, 0.1), runId: bad }), /run-id-required/);
  assert.equal(await db.costEntry.count(), before);
});

/**
 * Holds run `runId`'s addCostOnce lock (lower-case spelling) in its own transaction until `release()`; `commitRow`, if
 * given, is inserted by the holder just before it commits. Resolves once the lock is held.
 */
async function holdCostLock(runId, commitRow) {
  let release;
  const gate = new Promise((r) => { release = r; });
  let locked;
  const held = new Promise((r) => { locked = r; });
  const done = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('devos:cost_entry_once:' || (${runId.toLowerCase()}::uuid)::text, 0))`;
    locked();
    await gate;
    if (commitRow) await tx.costEntry.create({ data: commitRow });
  }, { timeout: 10_000, maxWait: 10_000 });
  // A holder that fails before it holds the lock fails the test instead of hanging it.
  await Promise.race([held, done.then(() => { throw new Error("holder-ended-before-lock"); })]);
  let released = null;
  return { release: () => { if (!released) { release(); released = done; } return released; } };
}
/** True once some call is waiting (ungranted) on an advisory lock, polled from pg_locks; false after `ms`. */
async function waitingOnLock(ms = 5_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
    if (n > 0) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test("DB: addCostOnce waits on one lock per run, whatever the id's spelling, and sees the holder's committed row (Codex PR410-r1)", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  const other = await runFixture(db);
  const row = (fx, usd) => ({ projectId: fx.projectId, runId: fx.runId, provider: "openai", model: "codex", role: "reviewer", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, usd });
  const holder = await holdCostLock(f.runId, { projectId: f.projectId, runId: f.runId, provider: "openai", model: "codex", role: "reviewer", usd: "0.30" });
  // The same run spelt in upper case waits for the lock; another run does not.
  try {
    const waiting = store.addCostOnce({ ...row(f, 0.12), runId: f.runId.toUpperCase() });
    waiting.catch(() => {});
    assert.equal(await store.addCostOnce(row(other, 0.12)), true);
    assert.equal(await waitingOnLock(), true);
    await holder.release();
    // Once the holder commits its row, the waiter's check sees it: no second row.
    assert.equal(await waiting, false);
    assert.equal(await db.costEntry.count({ where: { runId: f.runId } }), 1);
  } finally {
    await holder.release().catch(() => {});
  }
});

test("DB: addCostOnce reads committed rows after the lock even when the session default is SERIALIZABLE (Codex PR410-r1)", async () => {
  const u = new URL(url);
  u.searchParams.set("options", "-c default_transaction_isolation=serializable");
  const strict = createDb(u.toString());
  try {
    const [{ v }] = await strict.$queryRaw`SELECT current_setting('default_transaction_isolation') AS v`;
    assert.equal(v, "serializable");
    const store = new PrismaRunStore(strict);
    const f = await runFixture(db);
    const holder = await holdCostLock(f.runId, { projectId: f.projectId, runId: f.runId, provider: "openai", model: "codex", role: "reviewer", usd: "0.30" });
    try {
      const waiting = store.addCostOnce({ projectId: f.projectId, runId: f.runId, provider: "openai", model: "codex", role: "reviewer", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, usd: 0.12 });
      waiting.catch(() => {});
      // The waiter's snapshot (were it taken at its first statement) predates the holder's commit.
      assert.equal(await waitingOnLock(), true);
      await holder.release();
      assert.equal(await waiting, false);
      assert.equal(await db.costEntry.count({ where: { runId: f.runId } }), 1);
    } finally {
      await holder.release().catch(() => {});
    }
  } finally {
    await strict.$disconnect();
  }
});

test("DB: addTelemetryOnce and recordErrorOnce insert once per run (telemetry per turn); concurrent calls write one row (AT14)", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  const u = (turn, inputTokens) => ({ turn, inputTokens, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: inputTokens, tag: "review" });
  // Five concurrent calls each, in separate transactions: the per-run locks let exactly one of each insert.
  const t = await Promise.all([10, 11, 12, 13, 14].map((n) => store.addTelemetryOnce(f.runId, u(1, n))));
  assert.equal(t.filter(Boolean).length, 1);
  assert.equal((await db.runTelemetry.findMany({ where: { runId: f.runId } })).length, 1);
  assert.equal(await store.addTelemetryOnce(f.runId, u(2, 5)), true);
  assert.equal(await store.addTelemetryOnce(f.runId, u(1, 5)), false);
  assert.equal((await db.runTelemetry.findMany({ where: { runId: f.runId } })).length, 2);
  const e = await Promise.all(["a", "b", "c", "d", "e"].map((m) => store.recordErrorOnce(f.runId, "timeout", m, false, true)));
  assert.equal(e.filter(Boolean).length, 1);
  assert.equal((await db.runError.findMany({ where: { runId: f.runId } })).length, 1);

  // A row from the plain writes counts; another run is not blocked.
  const g = await runFixture(db);
  await store.addTelemetry(g.runId, u(1, 3));
  await store.recordError(g.runId, "internal", "x", false, true);
  assert.equal(await store.addTelemetryOnce(g.runId, u(1, 4)), false);
  assert.equal(await store.recordErrorOnce(g.runId, "timeout", "y", false, true), false);
  assert.equal((await db.runTelemetry.findMany({ where: { runId: g.runId } })).length, 1);
  assert.equal((await db.runError.findMany({ where: { runId: g.runId } })).length, 1);
  const h = await runFixture(db);
  assert.equal(await store.addTelemetryOnce(h.runId, u(1, 4)), true);
  assert.equal(await store.recordErrorOnce(h.runId, "timeout", "y", false, true), true);

  // A missing run id, a bad turn and a non-attempt counted as an attempt are refused before any write, the last one also
  // for a run that already has an error row (h).
  const before = [await db.runTelemetry.count(), await db.runError.count()];
  for (const bad of [undefined, ""]) {
    await assert.rejects(store.addTelemetryOnce(bad, u(1, 1)), /run-id-required/);
    await assert.rejects(store.recordErrorOnce(bad, "timeout", "z", false, true), /run-id-required/);
  }
  for (const turn of [undefined, -1]) await assert.rejects(store.addTelemetryOnce(h.runId, { ...u(1, 1), turn }), /turn-not-a-count/);
  await assert.rejects(store.recordErrorOnce(h.runId, "policy_denied", "z", false, true), /run_error_not_an_attempt/);
  const k = await runFixture(db);
  await assert.rejects(store.recordErrorOnce(k.runId, "budget_exceeded", "z", false, true), /run_error_not_an_attempt/);
  assert.deepEqual([await db.runTelemetry.count(), await db.runError.count()], before);
});

/** Holds advisory lock `key` for run `runId` (lower-case spelling) in its own transaction until `release()`; `commit(tx)` runs just before it commits. */
async function holdOnceLock(key, runId, commit, suffix = "") {
  let release;
  const gate = new Promise((r) => { release = r; });
  let locked;
  const held = new Promise((r) => { locked = r; });
  const done = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key} || (${runId.toLowerCase()}::uuid)::text || ${suffix}, 0))`;
    locked();
    await gate;
    await commit(tx);
  }, { timeout: 10_000, maxWait: 10_000 });
  await Promise.race([held, done.then(() => { throw new Error("holder-ended-before-lock"); })]);
  let released = null;
  return { release: () => { if (!released) { release(); released = done; } return released; } };
}

test("DB: addTelemetryOnce and recordErrorOnce wait on their per-run lock, whatever the id's spelling, and see the holder's row under a SERIALIZABLE default (AT14)", async () => {
  const u = new URL(url);
  u.searchParams.set("options", "-c default_transaction_isolation=serializable");
  const strict = createDb(u.toString());
  try {
    const [{ v }] = await strict.$queryRaw`SELECT current_setting('default_transaction_isolation') AS v`;
    assert.equal(v, "serializable");
    const store = new PrismaRunStore(strict);
    const usage = { turn: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 1, tag: "review" };
    const cases = [
      ["devos:run_telemetry_once:", ":1", (id) => store.addTelemetryOnce(id, usage), (tx, id) => tx.runTelemetry.create({ data: { runId: id, turn: 1, inputTokens: 2, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 2 } }), (id) => db.runTelemetry.count({ where: { runId: id } })],
      ["devos:run_error_once:", "", (id) => store.recordErrorOnce(id, "timeout", "w", false, true), (tx, id) => tx.runError.create({ data: { runId: id, type: "timeout", message: "h", retryable: false, countsAsAttempt: true } }), (id) => db.runError.count({ where: { runId: id } })],
    ];
    for (const [key, suffix, call, insert, count] of cases) {
      const f = await runFixture(db);
      const other = await runFixture(db);
      const holder = await holdOnceLock(key, f.runId, (tx) => insert(tx, f.runId), suffix);
      try {
        // The same run spelt in upper case waits for the lock; another run does not.
        const waiting = call(f.runId.toUpperCase());
        waiting.catch(() => {});
        assert.equal(await call(other.runId), true);
        assert.equal(await waitingOnLock(), true);
        await holder.release();
        assert.equal(await waiting, false, key);
        assert.equal(await count(f.runId), 1, key);
      } finally {
        await holder.release().catch(() => {});
      }
    }
  } finally {
    await strict.$disconnect();
  }
});

test("DB: a held telemetry lock for one turn never blocks another turn of the same run (Codex PR420-r1/r2, AT14)", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  const u = (turn) => ({ turn, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 1, tag: "review" });
  const holder = await holdOnceLock("devos:run_telemetry_once:", f.runId, async () => {}, ":1");
  try {
    assert.equal(await store.addTelemetryOnce(f.runId, u(2)), true);
    const waiting = store.addTelemetryOnce(f.runId, u(1));
    waiting.catch(() => {});
    assert.equal(await waitingOnLock(), true);
    await holder.release();
    assert.equal(await waiting, true);
  } finally {
    await holder.release().catch(() => {});
  }
  assert.equal(await db.runTelemetry.count({ where: { runId: f.runId } }), 2);
});

test("DB: an insert that fails after the lock writes nothing, and a later valid call inserts (Codex PR420-r2 low, AT14)", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  const missing = "00000000-0000-4000-8000-000000000001";
  const u = { turn: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: 1, tag: "review" };
  // No run row: the lock is taken and the check passes, then the insert fails on the foreign key and rolls back.
  const before = [await db.runTelemetry.count(), await db.runError.count()];
  await assert.rejects(store.addTelemetryOnce(missing, u));
  await assert.rejects(store.recordErrorOnce(missing, "timeout", "x", false, true));
  assert.deepEqual([await db.runTelemetry.count(), await db.runError.count()], before);
  // The same run after a failure inside its own lock: a tag the database's format check refuses fails the insert after the
  // lock and the check, rolls back and releases that run's lock, and the next valid call for the same run and turn inserts.
  await assert.rejects(store.addTelemetryOnce(f.runId, { ...u, tag: "Bad Tag" }));
  assert.equal(await db.runTelemetry.count({ where: { runId: f.runId } }), 0);
  assert.equal(await store.addTelemetryOnce(f.runId, u), true);
  assert.equal(await store.recordErrorOnce(f.runId, "timeout", "x", false, true), true);
  // `cancelled` counted as an attempt is refused before the lock, whether or not the run has a row.
  await assert.rejects(store.recordErrorOnce(f.runId, "cancelled", "x", false, true), /run_error_not_an_attempt/);
  const g = await runFixture(db);
  await assert.rejects(store.recordErrorOnce(g.runId, "cancelled", "x", false, true), /run_error_not_an_attempt/);
  assert.equal(await db.runError.count({ where: { runId: g.runId } }), 0);
});

/** Runs `write(tx)` in its own transaction and holds it uncommitted until `release()` (a stop in flight). */
async function holdWrite(write) {
  let release;
  const gate = new Promise((r) => { release = r; });
  let wrote;
  const held = new Promise((r) => { wrote = r; });
  const done = db.$transaction(async (tx) => {
    await write(tx);
    wrote();
    await gate;
  }, { timeout: 10_000, maxWait: 10_000 });
  await Promise.race([held, done.then(() => { throw new Error("holder-ended-before-write"); })]);
  let released = null;
  return { release: () => { if (!released) { release(); released = done; } return released; } };
}
/** True once some statement waits on a row lock (a transaction id it must wait for). */
async function waitingOnRow(ms = 5_000, min = 1) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const [{ n }] = await db.$queryRaw`SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE locktype IN ('transactionid', 'tuple') AND NOT granted`;
    if (n >= min) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
const claimMarker = (runId, token = "d-1") => ({ runId, seq: 1, ts: Date.now(), type: "status", payload: { step: "review-calling", delivery: token } });
const claimEvent = (runId, seq = 2, by = "d-1") => ({ runId, seq, ts: Date.now(), type: "status", payload: { step: "review-sending", by } });
const CLAIM_OWNER = { key: "delivery", token: "d-1" };

test("DB: claimSend appends only for an open, unpaused run whose newest event is the owner's (AT15)", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  await store.appendEvent(claimMarker(f.runId));
  assert.equal(await store.claimSend(claimEvent(f.runId, 2, "x"), { key: "delivery", token: "d-2" }), "not_owner");
  assert.equal(await store.claimSend(claimEvent(f.runId, 3), CLAIM_OWNER), "not_owner");
  assert.equal(await store.claimSend(claimEvent(f.runId), CLAIM_OWNER), "claimed");
  assert.equal(await store.lastEventSeq(f.runId), 2);
  assert.equal((await store.lastEvent(f.runId)).payload.step, "review-sending");

  const ended = await runFixture(db);
  await store.appendEvent(claimMarker(ended.runId));
  assert.equal(await store.finishOpenRun(ended.runId, "cancelled", 0), true);
  assert.equal(await store.claimSend(claimEvent(ended.runId), CLAIM_OWNER), "stopped");
  const paused = await runFixture(db);
  await store.appendEvent(claimMarker(paused.runId));
  await store.pauseProject(paused.projectId);
  assert.equal(await store.claimSend(claimEvent(paused.runId), CLAIM_OWNER), "paused");
  assert.equal(await store.claimSend(claimEvent("00000000-0000-4000-8000-000000000000"), CLAIM_OWNER), "missing");
  for (const id of [ended.runId, paused.runId]) assert.equal(await store.lastEventSeq(id), 1);
  await assert.rejects(store.claimSend(claimEvent(""), CLAIM_OWNER), /run-id-required/);
});

test("DB: a stop in flight when the claim starts makes it wait, and the claim then sees the stop (AT15)", async () => {
  const store = new PrismaRunStore(db);
  const stops = [
    ["cancel", (tx, f) => tx.run.update({ where: { id: f.runId }, data: { status: "cancelled" } }), "stopped"],
    ["limit stop", (tx, f) => tx.run.update({ where: { id: f.runId }, data: { status: "limit_hit" } }), "stopped"],
    ["pause", (tx, f) => tx.project.update({ where: { id: f.projectId }, data: { pausedAt: new Date() } }), "paused"],
  ];
  for (const [name, write, expected] of stops) {
    const f = await runFixture(db);
    await store.appendEvent(claimMarker(f.runId));
    const holder = await holdWrite((tx) => write(tx, f));
    try {
      const claiming = store.claimSend(claimEvent(f.runId), CLAIM_OWNER);
      claiming.catch(() => {});
      assert.equal(await waitingOnRow(), true, name);
      await holder.release();
      assert.equal(await claiming, expected, name);
      assert.equal(await store.lastEventSeq(f.runId), 1, name);
    } finally {
      await holder.release().catch(() => {});
    }
  }
});

/** Holds the real `claimSend` between its lock and its commit (the `onClaimLocked` hook); `locked` resolves there. */
function holdClaim(store, f, event = claimEvent(f.runId), owner = CLAIM_OWNER) {
  let locked;
  const atLock = new Promise((r) => { locked = r; });
  let release;
  const gate = new Promise((r) => { release = r; });
  store.onClaimLocked = async () => { locked(); await gate; };
  const claiming = store.claimSend(event, owner);
  claiming.catch(() => {});
  return { atLock: Promise.race([atLock, claiming.then(() => { throw new Error("claim-ended-before-lock"); })]), claiming, release: () => { release(); return claiming; } };
}

test("DB: a stop that starts while a claim holds its lock waits until the claim commits (AT15, Codex PR502-r1 (2))", async () => {
  const store = new PrismaRunStore(db);
  const other = new PrismaRunStore(db);
  const f = await runFixture(db);
  await store.appendEvent(claimMarker(f.runId));
  const held = holdClaim(store, f);
  try {
    await held.atLock;
    const cancelling = other.finishOpenRun(f.runId, "cancelled", 0);
    const pausing = other.pauseProject(f.projectId);
    cancelling.catch(() => {});
    pausing.catch(() => {});
    // Both stops wait on the claim's own transaction: two waiting sessions, neither write visible yet.
    assert.equal(await waitingOnRow(5_000, 2), true);
    assert.equal((await db.run.findUnique({ where: { id: f.runId } })).status, "queued");
    assert.equal((await db.project.findUnique({ where: { id: f.projectId } })).pausedAt, null);
    assert.equal(await held.release(), "claimed");
    assert.equal(await cancelling, true);
    await pausing;
    assert.equal(await store.lastEventSeq(f.runId), 2);
    assert.notEqual((await db.project.findUnique({ where: { id: f.projectId } })).pausedAt, null);
  } finally {
    store.onClaimLocked = null;
    await held.release().catch(() => {});
  }
});

test("DB: a claim judges and appends to the run it locked, whatever the caller changes while it waits (AT15, Codex PR502-r1 (1))", async () => {
  const store = new PrismaRunStore(db);
  const open = await runFixture(db);
  const ended = await runFixture(db);
  await store.appendEvent(claimMarker(open.runId));
  await store.appendEvent(claimMarker(ended.runId));
  assert.equal(await store.finishOpenRun(ended.runId, "cancelled", 0), true);
  const event = claimEvent(open.runId);
  const owner = { ...CLAIM_OWNER };
  const held = holdClaim(store, open, event, owner);
  try {
    await held.atLock;
    event.runId = ended.runId;
    event.payload.step = "changed";
    owner.token = "other";
    assert.equal(await held.release(), "claimed");
    assert.equal(await store.lastEventSeq(open.runId), 2);
    assert.equal((await store.lastEvent(open.runId)).payload.step, "review-sending");
    assert.equal(await store.lastEventSeq(ended.runId), 1);
  } finally {
    store.onClaimLocked = null;
    await held.release().catch(() => {});
  }
});

test("DB: two concurrent claims at one seq append one event (AT15)", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  await store.appendEvent(claimMarker(f.runId));
  const r = await Promise.allSettled([store.claimSend(claimEvent(f.runId, 2, "a"), CLAIM_OWNER), store.claimSend(claimEvent(f.runId, 2, "b"), CLAIM_OWNER)]);
  const claimed = r.filter((x) => x.status === "fulfilled" && x.value === "claimed").length;
  assert.equal(claimed, 1);
  const other = r.find((x) => !(x.status === "fulfilled" && x.value === "claimed"));
  // Codex PR502-r2 (2): the loser is refused by AT15's own causes only: not the owner, or the (run_id, seq) unique key.
  assert.ok(other.status === "fulfilled" ? other.value === "not_owner" : other.reason?.code === "P2002" || /run_event_run_id_seq/.test(String(other.reason?.message)), String(other.reason ?? other.value));
  assert.equal(await store.lastEventSeq(f.runId), 2);
});

test("DB: AT16 cancelProjectRuns ends only the project's open runs; a start or a finish never undoes it", async () => {
  const store = new PrismaRunStore(db);
  const f = await runFixture(db);
  const other = await runFixture(db);
  assert.equal(await store.isRunStopped(f.runId), false);
  assert.equal(await store.markRunning(f.runId), true);
  const startedAt = (await db.run.findUnique({ where: { id: f.runId } })).startedAt.getTime();
  assert.equal(await store.markRunning(f.runId), true);
  assert.equal((await db.run.findUnique({ where: { id: f.runId } })).startedAt.getTime(), startedAt, "the first start is kept");
  assert.equal(await store.cancelProjectRuns(f.projectId, "project-archived"), 1);
  assert.equal(await store.cancelProjectRuns(f.projectId, "project-archived"), 0);
  const cut = await db.run.findUnique({ where: { id: f.runId } });
  assert.deepEqual([cut.status, cut.error], ["cancelled", "cancelled:project-archived"]);
  assert.ok(cut.endedAt);
  assert.equal((await db.run.findUnique({ where: { id: other.runId } })).status, "queued", "no other project's run");
  assert.equal(await store.isRunStopped(f.runId), true);
  assert.equal(await store.markRunning(f.runId), false);
  // As the engine ends a stopped run: its error first, then the end.
  await store.recordErrorOnce(f.runId, "cancelled", "stopped", false, false);
  await new Promise((r) => setTimeout(r, 5));
  await store.finishRun(f.runId, "succeeded", 3);
  const after = await db.run.findUnique({ where: { id: f.runId } });
  assert.deepEqual([after.status, after.turns, after.error], ["cancelled", 3, "cancelled:project-archived"]);
  const [failure] = await db.runError.findMany({ where: { runId: f.runId } });
  assert.ok(failure.createdAt < after.endedAt && cut.endedAt < after.endedAt, "the end is later than the error, so M3.6 reads the run as settled");
  const nobody = "00000000-0000-0000-0000-000000000000";
  assert.equal(await store.isRunStopped(nobody), false);
  assert.equal(await store.markRunning(nobody), false);
  await assert.rejects(store.finishRun(nobody, "succeeded", 0));

  // The project's stage alone stops a run.
  assert.equal(await store.isRunStopped(other.runId), false);
  await db.project.update({ where: { id: other.projectId }, data: { stage: "archived" } });
  assert.equal(await store.isRunStopped(other.runId), true);
});

test("DB: AT16 a running run ends cancelled, with its money settled, when another store cancels its project's runs", async () => {
  const f = await runFixture(db);
  let aborted = false; let running = false; // the runtime itself: the row says so before the runtime starts
  const hang = ({ options }) => (async function* () {
    yield { type: "system", subtype: "init", session_id: "s" };
    await new Promise((_, reject) => {
      options.abortController.signal.addEventListener("abort", () => { aborted = true; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
      running = true;
    });
  })();
  const p = new RunEngine({ store: new PrismaRunStore(db), policy: policyFor(), adapterFor: () => new ClaudeAgentSdkAdapter({ query: hang }), stopPollMs: 50 }).execute({ runId: f.runId, provider: "anthropic", prompt: "x", cwd: "." });
  for (let i = 0; i < 400 && !running; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(running, true, "the runtime runs before the stop");
  assert.equal(await new PrismaRunStore(db).cancelProjectRuns(f.projectId, "project-archived"), 1);
  assert.equal((await p).status, "cancelled");
  assert.equal(aborted, true);
  assert.equal((await db.run.findUnique({ where: { id: f.runId } })).status, "cancelled");
  assert.equal((await db.budgetReservation.findFirst({ where: { runId: f.runId } })).status, "released");
});
