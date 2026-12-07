// M1.5 `RunStore.finishOpenRun` on MemoryRunStore (M3.4 design note "Only an open run is ended").
// The Postgres twin is in test-db/prisma-store.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRunStore, OPEN_RUN_STATUSES, PrismaRunStore } from "../dist/index.js";

function storeWith(status) {
  const store = new MemoryRunStore();
  store.runs.set("r1", { id: "r1", taskId: "t", projectId: "p", role: "reviewer", model: "codex", attempt: 1, status, maxTurns: 1, maxSeconds: 60, maxCostUsd: 1, turns: 0 });
  return store;
}

test("finishOpenRun ends a queued or running row and reports it", async () => {
  assert.deepEqual([...OPEN_RUN_STATUSES], ["queued", "running"]);
  assert.ok(Object.isFrozen(OPEN_RUN_STATUSES));
  for (const open of ["queued", "running"]) {
    const s = storeWith(open);
    assert.equal(await s.finishOpenRun("r1", "failed", 1, "timeout:x"), true);
    assert.equal(s.runs.get("r1").status, "failed");
    assert.equal(s.runs.get("r1").turns, 1);
    assert.deepEqual(s.finished.get("r1"), { status: "failed", turns: 1, error: "timeout:x" });
  }
});

test("finishOpenRun leaves an ended row as it is and reports false", async () => {
  for (const ended of ["succeeded", "failed", "limit_hit", "cancelled"]) {
    const s = storeWith(ended);
    assert.equal(await s.finishOpenRun("r1", "succeeded", 3), false, ended);
    assert.equal(s.runs.get("r1").status, ended);
    assert.equal(s.runs.get("r1").turns, 0);
    assert.equal(s.finished.has("r1"), false);
  }
});

test("finishOpenRun: of two ends in a row the second reports false and keeps the first (the race is proven on Postgres)", async () => {
  const s = storeWith("running");
  const [a, b] = await Promise.all([s.finishOpenRun("r1", "cancelled", 0), s.finishOpenRun("r1", "succeeded", 1)]);
  assert.deepEqual([a, b], [true, false]);
  assert.equal(s.runs.get("r1").status, "cancelled");
});

test("finishOpenRun: a missing row is false; an open status is refused before any write", async () => {
  const s = storeWith("running");
  assert.equal(await s.finishOpenRun("nope", "succeeded", 0), false);
  for (const bad of ["queued", "running", "bogus"]) {
    await assert.rejects(s.finishOpenRun("r1", bad, 0), /finish-status-not-an-end/);
  }
  assert.equal(s.runs.get("r1").status, "running");
});

test("markRunningIfOpen marks only an open row running and reports it", async () => {
  for (const open of ["queued", "running"]) {
    const s = storeWith(open);
    assert.equal(await s.markRunningIfOpen("r1"), true);
    assert.equal(s.runs.get("r1").status, "running");
  }
  for (const ended of ["succeeded", "failed", "limit_hit", "cancelled"]) {
    const s = storeWith(ended);
    assert.equal(await s.markRunningIfOpen("r1"), false, ended);
    assert.equal(s.runs.get("r1").status, ended);
  }
  assert.equal(await storeWith("queued").markRunningIfOpen("nope"), false);
  const s = storeWith("queued");
  s.failMarkRunningTimes = 1;
  await assert.rejects(s.markRunningIfOpen("r1"), /store-down/);
  assert.equal(s.runs.get("r1").status, "queued");
});

test("Codex PR401-r1: a run id that is not a non-empty string is refused before any write", async () => {
  for (const bad of [undefined, null, "", 7, {}]) {
    const s = storeWith("running");
    await assert.rejects(s.finishOpenRun(bad, "succeeded", 1), /run-id-required/);
    await assert.rejects(s.markRunningIfOpen(bad), /run-id-required/);
    assert.equal(s.runs.get("r1").status, "running");
  }
});

test("Codex PR401-r1: a conditional write that matched more than one row throws inside its transaction; turns must be a count", async () => {
  let rolledBack = 0;
  const fake = {
    async $transaction(fn) {
      const tx = { $queryRaw: async () => [], run: { updateMany: async () => ({ count: 2 }) } };
      try { return await fn(tx); } catch (e) { rolledBack++; throw e; }
    },
  };
  const store = new PrismaRunStore(fake);
  await assert.rejects(store.finishOpenRun("r1", "succeeded", 1), /conditional-update-matched-many/);
  await assert.rejects(store.markRunningIfOpen("r1"), /conditional-update-matched-many/);
  assert.equal(rolledBack, 2);
  for (const bad of [undefined, -1, 1.5, Number.NaN]) {
    await assert.rejects(store.finishOpenRun("r1", "succeeded", bad), /turns-not-a-count/);
    await assert.rejects(new MemoryRunStore().finishOpenRun("r1", "succeeded", bad), /turns-not-a-count/);
  }
});

test("markRunningIfOpen keeps the first start time", async () => {
  const s = storeWith("queued");
  assert.equal(await s.markRunningIfOpen("r1"), true);
  const t = s.startedAt.get("r1");
  assert.equal(typeof t, "number");
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await s.markRunningIfOpen("r1"), true);
  assert.equal(s.startedAt.get("r1"), t);
  assert.equal(await storeWith("cancelled").markRunningIfOpen("r1"), false);
});

test("finishOpenRun: a store failure throws and writes nothing", async () => {
  const s = storeWith("running");
  s.failFinishOpenTimes = 1;
  await assert.rejects(s.finishOpenRun("r1", "succeeded", 1), /store-down/);
  assert.equal(s.runs.get("r1").status, "running");
  assert.equal(await s.finishOpenRun("r1", "succeeded", 1), true);
});
