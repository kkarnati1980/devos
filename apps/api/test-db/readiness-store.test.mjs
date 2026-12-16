// S6-c2-a (docs/modules/S6.md, decisions 8 and 16; AT17): the stored readiness report, on real Postgres.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { FLOOR_CHECKS, LIVE_CHECKS, readinessReport } from "@devos/readiness";
import { PrismaReadinessStore } from "../dist/readiness-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());
const mk = () => { const slug = `s6c2a-${randomBytes(4).toString("hex")}`; return db.project.create({ data: { slug, name: slug, stage: "building" } }); };
const checks = FLOOR_CHECKS.map((id) => ({ id, module: id.slice(0, 2), level: "floor", how: "auto" }));
const ran = checks.filter((c) => !LIVE_CHECKS.includes(c.id));
const report = (sha, { fail = null, left = null, reason = "not needed: \u0000 é" } = {}) => readinessReport({
  sha, standard: "1.0.0", checks, unselected: [{ module: "SM-01", reason }],
  results: ran.filter((c) => c.id !== left).map((c) => ({ check: c.id, sha, ok: c.id !== fail, evidence: `output:${c.id}` })),
});

test("AT17: a commit keeps its first report; the same one again stores nothing, another one is refused, an incomplete one is not stored", async () => {
  const store = new PrismaReadinessStore(db, 5000);
  const [a, b] = [await mk(), await mk()];
  const sha = randomBytes(20).toString("hex");
  assert.equal(await store.of(a.id, sha), null);
  assert.equal(await store.save(a.id, report(sha, { left: "F1-2" })), "incomplete");
  assert.equal(await store.of(a.id, sha), null);
  assert.equal(await store.save(a.id, report(sha)), "stored");
  assert.equal(await store.save(a.id, report(sha)), "same");
  assert.equal(await store.save(a.id, report(sha, { fail: "F2-1" })), "differs");
  assert.equal(await store.save(a.id, report(sha, { left: "F1-2" })), "incomplete");
  assert.deepEqual(await store.of(a.id, sha), report(sha));
  assert.equal(await store.of(b.id, sha), null);
  assert.equal(await store.save(b.id, report(sha, { fail: "F2-1" })), "stored"); // each project has its own commits
  assert.equal((await store.of(b.id, sha)).result, "red");
  const rows = await db.$queryRaw`SELECT count(*)::int AS n FROM "readiness_report" r JOIN "commit" c ON c.id = r.commit_id WHERE c.sha = ${sha}`;
  assert.equal(rows[0].n, 2);
});

test("AT17: of reports saved at once one is stored, and every other caller is told how its own compares", async () => {
  const store = new PrismaReadinessStore(db, 5000);
  const p = await mk(), sha = randomBytes(20).toString("hex");
  const said = await Promise.all([null, null, "F2-1", "F2-1"].map((fail) => store.save(p.id, report(sha, { fail }))));
  assert.deepEqual([...said].sort(), ["differs", "differs", "same", "stored"]);
  await assert.rejects(async () => store.of(p.id, "main"), { message: "readiness-store-sha-invalid" });
});
