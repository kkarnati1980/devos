// M3.3-c2-b-2d (docs/modules/M3.3.md, decision 20): PrismaTesterRows against real Postgres.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaTesterRows } from "../dist/tester-runtime.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const mk = (data) => {
  const slug = `m33d-${randomBytes(4).toString("hex")}`;
  return db.project.create({ data: { slug, name: slug, ...data } });
};

test("mayRun: only a provisioned project that is not paused, archived or purged", async () => {
  const rows = new PrismaTesterRows(db, 5000);
  for (const stage of ["building", "preview", "live"]) assert.equal(await rows.mayRun((await mk({ stage })).id), true, stage);
  for (const data of [{}, { stage: "provisioning" }, { stage: "archived" }, { stage: "purged" }, { stage: "building", pausedAt: new Date() }, { stage: "building", archivedAt: new Date() }]) {
    assert.equal(await rows.mayRun((await mk(data)).id), false, JSON.stringify(data));
  }
  assert.equal(await rows.mayRun("11111111-1111-4111-8111-111111111111"), false);
});

test("repo: the project's one live repository, never another project's or a deleted one", async () => {
  const rows = new PrismaTesterRows(db, 5000);
  const [a, b] = [await mk({ stage: "building" }), await mk({ stage: "building" })];
  const add = (p, data) => { const externalId = `kk/devos-${randomBytes(6).toString("hex")}`; return db.resource.create({ data: { projectId: p.id, provider: "github", kind: "repo", externalId, name: externalId, ...data } }); };
  await add(b, {});
  await assert.rejects(rows.repo(a.id), { message: "tester-repo-unknown" });
  await add(a, { deletedAt: new Date() });
  await add(a, { kind: "deploy_key" });
  await assert.rejects(rows.repo(a.id), { message: "tester-repo-unknown" });
  const own = await add(a, {});
  assert.equal(await rows.repo(a.id), own.externalId);
  await add(a, {});
  await assert.rejects(rows.repo(a.id), { message: "tester-repo-unknown" }, "two leave no way to choose");
});
