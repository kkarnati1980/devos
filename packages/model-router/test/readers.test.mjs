// M3.6-b2 acceptance test AT16 (docs/modules/M3.6.md rules 18-20): the readers turn run, run_error, artifact,
// app_settings and cost_entry rows into the JSON text the lanes read, and the text passes the b1-i boundary.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readHistoryJson, readConfigJson, spendByRole } from "../dist/readers.js";
import { readHistory, readConfig } from "../dist/lane-input.js";
import { decideNext, countsAsAttempt, DEFAULT_CONFIG } from "../dist/index.js";

const E = "2026-12-13T00:00:10.000Z";
const fake = (over = {}) => {
  fake.last = undefined; fake.pages = 0;
  const inner = {
    $queryRaw: async (strings, ...v) => { (fake.raw ??= []).push([strings.join("?"), ...v]); return []; },
    run: { findMany: async (a) => {
      fake.last ??= a; fake.pages = (fake.pages ?? 0) + 1;
      let rs = over.runs ?? [];
      if (a.cursor) rs = rs.slice(rs.findIndex((r) => r.id === a.cursor.id) + 1);
      return rs.slice(0, a.take ?? rs.length);
    } },
    appSettings: { findFirst: async () => over.settings ?? null },
    costEntry: { groupBy: async (a) => { fake.group = a; return over.costs ?? []; } },
  };
  return { $transaction: async (fn, o) => { fake.tx = o; return fn(inner); } };
};

test("AT16 history: finished runs oldest first, counted error wins, text passes the boundary and decideNext", async () => {
  const db = fake({ runs: [
    { id: "r1", status: "failed", model: "claude-sonnet-5-5", endedAt: E, errors: [{ type: "provider_error", message: "boom", countsAsAttempt: true, createdAt: "2026-12-13T00:00:05.000Z" }], artifacts: [{ storagePath: "runs/r1/log" }] },
    { id: "r2", status: "failed", model: "claude-sonnet-5-5", endedAt: E, errors: [{ type: "rate_limited", message: "slow", countsAsAttempt: false, createdAt: "2026-12-13T00:00:05.000Z" }, { type: "internal", message: "bad", countsAsAttempt: true, createdAt: "2026-12-13T00:00:05.000Z" }], artifacts: [] },
    { id: "r3", status: "succeeded", model: "claude-opus-5-5", endedAt: E, errors: [], artifacts: [] },
  ] });
  const text = await readHistoryJson(db, "t1");
  assert.deepEqual(fake.last.where, { taskId: "t1" });
  assert.deepEqual(fake.last.orderBy, [{ attempt: "asc" }, { createdAt: "asc" }, { id: "asc" }]);
  assert.deepEqual(fake.last.select.errors.orderBy, [{ createdAt: "asc" }, { id: "asc" }]);
  assert.deepEqual(fake.last.select.artifacts.orderBy, [{ createdAt: "asc" }, { id: "asc" }]);
  const h = readHistory(text);
  assert.deepEqual(h.map((r) => r.runId), ["r1", "r2", "r3"]);
  assert.equal(h[0].errorType, "provider_error");
  assert.deepEqual(h[0].artifacts, ["runs/r1/log"]);
  assert.equal(h[1].errorType, "internal", "the newest error decides");
  assert.deepEqual(h[1].errors, ["slow", "bad"], "every message, oldest first");
  assert.equal(h[2].errorType, undefined);
  assert.equal(decideNext({ taskId: "t1", role: "builder" }, h.slice(0, 2)).kind, "run");
  assert.equal(decideNext({ taskId: "t1", role: "builder" }, h).kind, "done");
});

test("AT16 history: a later policy or budget stop on a retried run is the run's error type, not an earlier counted one", async () => {
  const t = await readHistoryJson(fake({ runs: [{ id: "r", status: "failed", model: "m", endedAt: E, errors: [{ type: "internal", message: "a", countsAsAttempt: true, createdAt: "2026-12-13T00:00:05.000Z" }, { type: "policy_denied", message: "b", countsAsAttempt: false, createdAt: "2026-12-13T00:00:05.000Z" }], artifacts: [] }] }), "t");
  assert.equal(readHistory(t)[0].errorType, "policy_denied");
});

test("AT16 history: a late budget stop on a retried limit_hit run reaches decideNext as a budget pause", async () => {
  const t = await readHistoryJson(fake({ runs: [{ id: "r", status: "limit_hit", model: "m", endedAt: E, errors: [{ type: "internal", message: "a", countsAsAttempt: true, createdAt: "2026-12-13T00:00:05.000Z" }, { type: "budget_exceeded", message: "cap", countsAsAttempt: false, createdAt: "2026-12-13T00:00:05.000Z" }], artifacts: [] }] }), "t");
  const h = readHistory(t);
  assert.equal(h[0].errorType, "budget_exceeded");
  assert.deepEqual(decideNext({ taskId: "t", role: "builder" }, h), { kind: "paused", reason: "budget_exceeded", runId: "r" });
});

test("AT16 reads run in a bounded transaction (ADR-0011 §9)", async () => {
  fake.raw = [];
  await readHistoryJson(fake(), "t");
  assert.deepEqual(fake.tx, { timeout: 10_000, maxWait: 10_000, isolationLevel: "RepeatableRead" });
  assert.match(fake.raw[0][0], /set_config\('statement_timeout', \?, true\)/);
  assert.equal(fake.raw[0][1], "5000");
  fake.raw = [];
  await readConfigJson(fake()); await spendByRole(fake(), "p");
  assert.equal(fake.raw.length, 2, "each reader sets its own statement timeout");
});

test("AT16 history: bad arguments and too many runs are refused; an uncounted-only run keeps its newest error", async () => {
  await assert.rejects(() => readHistoryJson(fake(), ""), TypeError);
  await assert.rejects(() => readHistoryJson(fake({ runs: Array.from({ length: 10_001 }, (_, i) => ({ id: `z${i}`, status: "succeeded", model: "m", endedAt: E, errors: [], artifacts: [] })) }), "t"), RangeError);
  const t = await readHistoryJson(fake({ runs: [{ id: "r", status: "limit_hit", model: "m", endedAt: E, errors: [{ type: "timeout", message: "t", countsAsAttempt: false, createdAt: "2026-12-13T00:00:05.000Z" }], artifacts: [] }] }), "t");
  assert.equal(readHistory(t)[0].errorType, "timeout");
});

test("AT16 config: deadlockAttempts from app_settings reaches readConfig; no row gives undefined (defaults)", async () => {
  assert.equal(await readConfigJson(fake()), undefined);
  const cfg = readConfig(await readConfigJson(fake({ settings: { deadlockAttempts: 4 } })));
  assert.equal(cfg.deadlockAttempts, 4);
  assert.deepEqual(cfg.roles, DEFAULT_CONFIG.roles);
  assert.equal(readConfig(await readConfigJson(fake())), DEFAULT_CONFIG);
});

test("AT16 spend: per role totals, unknown roles skipped, empty roles are 0", async () => {
  const s = await spendByRole(fake({ costs: [{ role: "builder", _sum: { usd: "1.250000" } }, { role: "tester", _sum: { usd: null } }, { role: "ghost", _sum: { usd: "9" } }, { role: "chief", _sum: { usd: "-1" } }, { role: "analyst", _sum: { usd: "NaN" } }] }), "p1");
  assert.deepEqual(fake.group, { by: ["role"], where: { projectId: "p1" }, _sum: { usd: true } }, "one project, grouped by role, summing usd");
  assert.equal(s.builder, 1.25);
  assert.equal(s.tester, 0);
  assert.equal(Object.hasOwn(s, "ghost"), false);
  assert.equal(s.chief, 0, "a negative sum is skipped");
  assert.equal(s.analyst, 0, "a non-finite sum is skipped");
  await assert.rejects(() => spendByRole(fake(), ""), TypeError);
});

test("AT16 history 18b/18c: a mid-retry run (error newer than ended_at, or no ended_at) defers the whole history; only settled runs are read", async () => {
  const late = [{ type: "internal", message: "retry", countsAsAttempt: true, createdAt: "2026-12-13T00:00:30.000Z" }];
  const within = [{ type: "internal", message: "ok", countsAsAttempt: true, createdAt: "2026-12-13T00:00:09.999Z" }];
  const settledRuns = [
    { id: "skew", status: "failed", model: "m", endedAt: E, errors: within, artifacts: [] },
    { id: "ok", status: "succeeded", model: "m", endedAt: E, errors: [], artifacts: [] },
  ];
  // 18c: a task with one settled and one mid-retry run, and a task whose only run is mid-retry, both defer.
  assert.equal(await readHistoryJson(fake({ runs: [{ id: "mid", status: "failed", model: "m", endedAt: E, errors: late, artifacts: [] }, ...settledRuns] }), "t"), undefined);
  assert.equal(await readHistoryJson(fake({ runs: [{ id: "open", status: "failed", model: "m", endedAt: null, errors: [], artifacts: [] }] }), "t"), undefined);
  assert.equal(await readHistoryJson(fake({ runs: [] }), "t"), undefined);
  const t = await readHistoryJson(fake({ runs: settledRuns }), "t");
  assert.deepEqual(readHistory(t).map((r) => r.runId), ["skew", "ok"]);
  assert.equal(fake.last.select.endedAt, true);
  assert.equal(fake.last.select.errors.select.createdAt, true);
});

test("AT16 history 18b/18c: a retry error even 2 s after ended_at is mid-retry (defer); the 10 000 cap counts settled runs only", async () => {
  const near = [{ type: "budget_exceeded", message: "cap", countsAsAttempt: false, createdAt: "2026-12-13T00:00:12.000Z" }];
  assert.equal(await readHistoryJson(fake({ runs: [{ id: "near", status: "failed", model: "m", endedAt: E, errors: near, artifacts: [] }] }), "t"), undefined);
  const mk = (i) => ({ id: `x${i}`, status: "succeeded", model: "m", endedAt: E, errors: [], artifacts: [] });
  const open = { id: "o", status: "failed", model: "m", endedAt: null, errors: [], artifacts: [] };
  const full = await readHistoryJson(fake({ runs: Array.from({ length: 10_000 }, (_, i) => mk(i)) }), "t");
  assert.equal(JSON.parse(full).length, 10_000);
  assert.equal(await readHistoryJson(fake({ runs: [open, ...Array.from({ length: 10_000 }, (_, i) => mk(i))] }), "t"), undefined);
  await assert.rejects(() => readHistoryJson(fake({ runs: Array.from({ length: 10_001 }, (_, i) => mk(i)) }), "t"), RangeError);
});

test("AT16 history 18b: equal timestamps are unsettled; 10 001 settled rows behind an unsettled first page still raise RangeError; pages follow the cursor", async () => {
  const eq = [{ type: "internal", message: "x", countsAsAttempt: true, createdAt: E }];
  assert.equal(await readHistoryJson(fake({ runs: [{ id: "eq", status: "failed", model: "m", endedAt: E, errors: eq, artifacts: [] }] }), "t"), undefined);
  const mk = (i) => ({ id: `y${i}`, status: "succeeded", model: "m", endedAt: E, errors: [], artifacts: [] });
  const open = Array.from({ length: 1000 }, (_, i) => ({ id: `o${i}`, status: "failed", model: "m", endedAt: null, errors: [], artifacts: [] }));
  await assert.rejects(() => readHistoryJson(fake({ runs: [...open, ...Array.from({ length: 10_001 }, (_, i) => mk(i))] }), "t"), RangeError);
  const db = fake({ runs: Array.from({ length: 2500 }, (_, i) => mk(i)) });
  assert.equal(JSON.parse(await readHistoryJson(db, "t")).length, 2500);
  assert.equal(fake.pages, 3);
});

test("AT16 history 18c: a run that is running or queued (reopened by markRunning with ended_at kept or cleared) defers the whole history; the query reads every run of the task", async () => {
  const reopened = { id: "re", status: "running", model: "m", endedAt: E, errors: [], artifacts: [] };
  const ok = { id: "ok", status: "succeeded", model: "m", endedAt: E, errors: [], artifacts: [] };
  assert.equal(await readHistoryJson(fake({ runs: [ok, reopened] }), "t"), undefined);
  assert.deepEqual(fake.last.where, { taskId: "t" });
  const cleared = { id: "cl", status: "running", model: "m", endedAt: null, errors: [], artifacts: [] };
  assert.equal(await readHistoryJson(fake({ runs: [ok, cleared] }), "t"), undefined, "M1.5's reopen clears ended_at");
  assert.equal(await readHistoryJson(fake({ runs: [ok, { ...cleared, id: "q", status: "queued" }] }), "t"), undefined);
  assert.equal(JSON.parse(await readHistoryJson(fake({ runs: [ok] }), "t")).length, 1);
});

test("AT16 history 18d: the reader does not look at run events; an error with no time is unsettled; the run row alone decides", async () => {
  const done = { id: "d", status: "failed", model: "m", endedAt: E, errors: [{ type: "internal", message: "a", countsAsAttempt: true, createdAt: "2026-12-13T00:00:05.000Z" }], artifacts: [] };
  assert.equal(JSON.parse(await readHistoryJson(fake({ runs: [done] }), "t")).length, 1);
  assert.ok(!("events" in fake.last.select));
  const notime = { ...done, id: "n", errors: [{ type: "internal", message: "a", countsAsAttempt: true }] };
  assert.equal(await readHistoryJson(fake({ runs: [notime] }), "t"), undefined);
  const nulltime = { ...done, id: "z", errors: [{ type: "internal", message: "a", countsAsAttempt: true, createdAt: null }] };
  assert.equal(await readHistoryJson(fake({ runs: [nulltime] }), "t"), undefined);
});

test("AT16 config 18d: deadlockAttempts must be a finite integer (a decimal string of one is accepted); anything else defers", async () => {
  for (const bad of [1.5, "x", "", "  ", "0x10", "1e2", null, NaN, Infinity, undefined, true]) assert.equal(await readConfigJson(fake({ settings: { deadlockAttempts: bad } })), undefined, String(bad));
  assert.equal(JSON.parse(await readConfigJson(fake({ settings: { deadlockAttempts: "3" } }))).deadlockAttempts, 3);
});

test("AT16 history 18e: settlement facts only; every error's time is checked; a failed run with only run.error is reported as a counted internal; shape and length are the boundary's", async () => {
  const ok = { id: "ok", status: "succeeded", model: "m", endedAt: E, errors: [], artifacts: [] };
  const err = { type: "internal", message: "a", countsAsAttempt: true, createdAt: "2026-12-13T00:00:05.000Z" };
  // an earlier error with no time, a boolean time, or a time not earlier than ended_at defers, even when the newest error is fine
  for (const bad of [{ ...err, createdAt: undefined }, { ...err, createdAt: true }, { ...err, createdAt: E }]) {
    assert.equal(await readHistoryJson(fake({ runs: [ok, { ...ok, id: "b", status: "failed", errors: [bad, err] }] }), "t"), undefined);
  }
  assert.ok("error" in fake.last.select);
  // a failed run with no run_error row: reported, counted, and decideNext escalates on it
  const t = await readHistoryJson(fake({ runs: [{ ...ok, id: "nf", status: "failed", error: "runner crashed" }] }), "t");
  const h = JSON.parse(t);
  assert.deepEqual(h, [{ runId: "nf", status: "failed", model: "m", errorType: "internal", errors: ["runner crashed"] }]);
  assert.equal(readHistory(t).length, 1);
  assert.equal(readHistory(t)[0].errorType, "internal");
  const noReason = JSON.parse(await readHistoryJson(fake({ runs: [{ ...ok, id: "nr", status: "failed" }] }), "t"));
  assert.equal(noReason[0].errorType, "internal");
  assert.ok(!("errors" in noReason[0]));
  // 18f: a budget pause the analyst runner closed with no run_error row is `budget_exceeded` (not an attempt); an abandoned run stays a counted internal
  const paused = await readHistoryJson(fake({ runs: [{ ...ok, id: "pz", status: "failed", error: "analyst-run-paused" }] }), "t");
  assert.equal(JSON.parse(paused)[0].errorType, "budget_exceeded");
  assert.equal(countsAsAttempt(readHistory(paused)[0]), false);
  const aband = await readHistoryJson(fake({ runs: [{ ...ok, id: "ab", status: "failed", error: "analyst-run-abandoned" }] }), "t");
  assert.equal(countsAsAttempt(readHistory(aband)[0]), true);
  // an impossible calendar date defers
  for (const bad of ["2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z"]) assert.equal(await readHistoryJson(fake({ runs: [{ ...ok, id: "cd", endedAt: bad }] }), "t"), undefined, bad);
  // leap days: 29 Feb is real in 2024 and in year 0004 (Date.UTC would map that year to 1904), and not in 2026 or year 0100
  for (const good of ["2024-02-29T00:00:00Z", "0004-02-29T00:00:00Z"]) assert.equal(JSON.parse(await readHistoryJson(fake({ runs: [{ ...ok, id: "ld", endedAt: good }] }), "t")).length, 1, good);
  for (const bad of ["2026-02-29T00:00:00Z", "0100-02-29T00:00:00Z"]) assert.equal(await readHistoryJson(fake({ runs: [{ ...ok, id: "ld", endedAt: bad }] }), "t"), undefined, bad);
  // a long model string is reported as read; the boundary refuses it, and the reader does not defer on it
  const long = await readHistoryJson(fake({ runs: [{ ...ok, id: "lm", model: "x".repeat(300) }] }), "t");
  assert.equal(JSON.parse(long)[0].model.length, 300);
  assert.throws(() => readHistory(long), (e) => e.code === "bad_input");
  // missing or null lists are read as empty, never a crash
  assert.equal(JSON.parse(await readHistoryJson(fake({ runs: [{ ...ok, id: "ne", errors: null, artifacts: undefined }] }), "t")).length, 1);
  // a non-ISO end time (a local-zone date, a bare number) defers; an ISO string with an offset and a Date are settled
  for (const bad of ["12/13/2026", "12", "2026-12-13", 5]) assert.equal(await readHistoryJson(fake({ runs: [{ ...ok, id: "bt", endedAt: bad }] }), "t"), undefined, String(bad));
  assert.equal(JSON.parse(await readHistoryJson(fake({ runs: [{ ...ok, id: "o1", endedAt: "2026-12-13T05:30:10+05:30" }, { ...ok, id: "o2", endedAt: new Date(E) }] }), "t")).length, 2);
  // a non-finished status is still in flight
  assert.equal(await readHistoryJson(fake({ runs: [{ ...ok, id: "q", status: "queued" }] }), "t"), undefined);
  assert.equal(JSON.parse(await readHistoryJson(fake({ runs: [ok, { ...ok, id: "g", errors: [err] }] }), "t")).length, 2);
});
