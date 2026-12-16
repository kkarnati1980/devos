// M3.5-d1 (docs/modules/M3.5.md, decision 5; AT12b): the stored plan of a commit, on real Postgres.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaPlanStore } from "../dist/preview-plan.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());
const mk = () => { const slug = `m35d1-${randomBytes(4).toString("hex")}`; return db.project.create({ data: { slug, name: slug, stage: "building" } }); };
const plan = (n) => JSON.stringify({ entries: [], dropped: [], n });

test("AT12b: the first plan of a commit stays its plan, also when two are fixed at once, and each project has its own", async () => {
  const store = new PrismaPlanStore(db, 5000);
  const [a, b] = [await mk(), await mk()];
  const sha = randomBytes(20).toString("hex");
  assert.equal(await store.of(a.id, sha), null);
  assert.equal(await store.fix(a.id, sha, plan(1)), plan(1));
  assert.equal(await store.fix(a.id, sha, plan(2)), plan(1));
  assert.equal(await store.of(a.id, sha), plan(1));
  assert.equal(await store.of(b.id, sha), null);
  const other = randomBytes(20).toString("hex");
  const got = await Promise.all([1, 2, 3, 4].map((n) => store.fix(b.id, other, plan(n))));
  assert.equal(new Set(got).size, 1);
  assert.equal(await store.of(b.id, other), got[0]);
  await assert.rejects(async () => store.of(a.id, "main"), { message: "preview-plan-sha-invalid" });
});
