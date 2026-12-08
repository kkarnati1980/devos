// M1.5 AT14: RunStore.addTelemetryOnce and recordErrorOnce insert a run's telemetry row (per turn) and its run_error row
// only while the run has none, as one step that concurrent calls cannot interleave (M3.4-c2-a-v6-2a: a review delivery
// suspended past its lease must not write a second telemetry or error row after a redelivery finished the run). The
// Postgres twin is in test-db/prisma-store.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore } from "../dist/index.js";

const usage = (turn = 1, inputTokens = 10) => ({ turn, inputTokens, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, contextTokens: inputTokens, tag: "review" });

test("two concurrent addTelemetryOnce calls for one run and turn: exactly one inserts, the other reports false", async () => {
  const s = new MemoryRunStore();
  assert.deepEqual(await Promise.all([s.addTelemetryOnce("r1", usage(1, 10)), s.addTelemetryOnce("r1", usage(1, 99))]), [true, false]);
  assert.deepEqual(s.telemetry.map((t) => [t.runId, t.turn, t.inputTokens]), [["r1", 1, 10]]);
});

test("addTelemetryOnce: a row from addTelemetry counts; another turn or run is inserted; a bad run id is refused", async () => {
  const s = new MemoryRunStore();
  await s.addTelemetry("r1", usage(1));
  assert.equal(await s.addTelemetryOnce("r1", usage(1)), false);
  assert.equal(await s.addTelemetryOnce("r1", usage(2)), true);
  assert.equal(await s.addTelemetryOnce("r2", usage(1)), true);
  for (const bad of [undefined, ""]) await assert.rejects(s.addTelemetryOnce(bad, usage(1)), /run-id-required/);
  for (const turn of [undefined, -1, 1.5, "1", 2 ** 31]) await assert.rejects(s.addTelemetryOnce("r3", { ...usage(1), turn }), /turn-not-a-count/);
  for (const bad of [{ inputTokens: -1 }, { outputTokens: Number.NaN }, { contextTokens: 2 ** 31 }, { toolResultBytes: -5 }]) await assert.rejects(s.addTelemetryOnce("r3", { ...usage(1), ...bad }), /usage-not-a-count/);
  assert.deepEqual(s.telemetry.map((t) => [t.runId, t.turn]), [["r1", 1], ["r1", 2], ["r2", 1]]);
});

test("a failed addTelemetryOnce writes nothing, and the next call inserts", async () => {
  const s = new MemoryRunStore();
  s.failAddTelemetryOnceTimes = 1;
  await assert.rejects(s.addTelemetryOnce("r1", usage()), /store-down/);
  assert.equal(s.telemetry.length, 0);
  assert.equal(await s.addTelemetryOnce("r1", usage()), true);
  assert.equal(s.telemetry.length, 1);
});

test("two concurrent recordErrorOnce calls for one run: exactly one inserts, the other reports false", async () => {
  const s = new MemoryRunStore();
  const res = await Promise.all([s.recordErrorOnce("r1", "timeout", "a", false, true), s.recordErrorOnce("r1", "provider_error", "b", false, true)]);
  assert.deepEqual(res, [true, false]);
  assert.deepEqual(s.errors.map((e) => [e.runId, e.type, e.message]), [["r1", "timeout", "a"]]);
});

test("recordErrorOnce: a row from recordError counts; other runs are not blocked; bad input writes nothing", async () => {
  const s = new MemoryRunStore();
  await s.recordError("r1", "internal", "x", false, true);
  assert.equal(await s.recordErrorOnce("r1", "timeout", "y", false, true), false);
  assert.equal(await s.recordErrorOnce("r2", "timeout", "y", false, true), true);
  for (const bad of [undefined, ""]) await assert.rejects(s.recordErrorOnce(bad, "timeout", "z", false, true), /run-id-required/);
  await assert.rejects(s.recordErrorOnce("r3", "policy_denied", "z", false, true), /run_error_not_an_attempt/);
  // Refused even for a run that already has a row (the check comes before the existence check).
  await assert.rejects(s.recordErrorOnce("r1", "budget_exceeded", "z", false, true), /run_error_not_an_attempt/);
  s.failRecordErrorOnceTimes = 1;
  await assert.rejects(s.recordErrorOnce("r4", "timeout", "z", false, true), /store-down/);
  assert.deepEqual(s.errors.map((e) => e.runId), ["r1", "r2"]);
  assert.equal(await s.recordErrorOnce("r4", "timeout", "z", false, true), true);
});

test("Codex PR420-r2: addTelemetryOnce reads the caller's value once, and no key of it can change the row's run", async () => {
  const s = new MemoryRunStore();
  await s.addTelemetry("r1", usage(2));
  let reads = 0;
  const shifting = { ...usage(1) };
  Object.defineProperty(shifting, "turn", { enumerable: true, get: () => (++reads === 1 ? 1 : 2) });
  assert.equal(await s.addTelemetryOnce("r1", shifting), true);
  assert.equal(reads, 1);
  assert.deepEqual(s.telemetry.map((t) => [t.runId, t.turn]), [["r1", 2], ["r1", 1]]);
  // A value carrying a runId (a telemetry row, say) still writes to the checked run.
  assert.equal(await s.addTelemetryOnce("r2", { ...usage(1), runId: "r9" }), true);
  assert.equal(await s.addTelemetryOnce("r2", { ...usage(1), runId: "r9" }), false);
  assert.deepEqual(s.telemetry.filter((t) => t.runId !== "r1").map((t) => [t.runId, t.turn]), [["r2", 1]]);
});

test("Codex PR420-r1/r2: recordErrorOnce refuses every non-attempt type counted as an attempt, cancelled included", async () => {
  const s = new MemoryRunStore();
  for (const type of ["policy_denied", "budget_exceeded", "cancelled"]) await assert.rejects(s.recordErrorOnce("r1", type, "x", false, true), /run_error_not_an_attempt/, type);
  assert.equal(await s.recordErrorOnce("r1", "cancelled", "x", false, false), true);
  await assert.rejects(s.recordErrorOnce("r1", "cancelled", "x", false, true), /run_error_not_an_attempt/);
  assert.deepEqual(s.errors.map((e) => [e.runId, e.type, e.countsAsAttempt]), [["r1", "cancelled", false]]);
});
