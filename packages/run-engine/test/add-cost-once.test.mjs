// M1.5 AT13: RunStore.addCostOnce inserts a run's cost_entry only while the run has none, as one
// step that concurrent calls cannot interleave (M3.4 design note "Each write is done once by the
// store, and each answer is built once from the log"). The Postgres twin is in
// test-db/prisma-store.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore } from "../dist/index.js";

const cost = (runId, usd = 0.12) => ({ projectId: "p", runId, provider: "openai", model: "codex", role: "reviewer", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, usd });

test("two concurrent addCostOnce calls for one run: exactly one inserts, the other reports false", async () => {
  const s = new MemoryRunStore();
  const res = await Promise.all([s.addCostOnce(cost("r1", 0.12)), s.addCostOnce(cost("r1", 0.5))]);
  assert.deepEqual(res, [true, false]);
  assert.equal(s.costs.filter((c) => c.runId === "r1").length, 1);
  assert.equal(await s.runCostUsd("r1"), 0.12);
});

test("a run that already has a cost_entry (from addCost or addCostOnce) gets no second row", async () => {
  const s = new MemoryRunStore();
  await s.addCost(cost("r1", 0.3));
  assert.equal(await s.addCostOnce(cost("r1", 0.12)), false);
  assert.equal(await s.addCostOnce(cost("r2", 0.12)), true);
  assert.equal(await s.addCostOnce(cost("r2", 0.12)), false);
  assert.deepEqual(s.costs.map((c) => [c.runId, c.usd]), [["r1", 0.3], ["r2", 0.12]]);
});

test("other runs do not block each other; a missing run id is refused before any write", async () => {
  const s = new MemoryRunStore();
  assert.deepEqual(await Promise.all([s.addCostOnce(cost("r1")), s.addCostOnce(cost("r2"))]), [true, true]);
  for (const bad of [undefined, ""]) await assert.rejects(s.addCostOnce(cost(bad)), /run-id-required/);
  assert.equal(s.costs.length, 2);
});

test("a failed addCostOnce writes nothing, and the next call inserts", async () => {
  const s = new MemoryRunStore();
  s.failAddCostOnceTimes = 1;
  await assert.rejects(s.addCostOnce(cost("r1")), /store-down/);
  assert.equal(s.costs.length, 0);
  assert.equal(await s.addCostOnce(cost("r1")), true);
  assert.equal(s.costs.length, 1);
});
