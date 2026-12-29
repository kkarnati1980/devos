// S5-c2-c2-b-2 (docs/modules/S5.md, rule 23; AT-c13, AT-c14) on Postgres: which text is read for a project's repo, and the
// commit written to its approved version.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaProvisioningRows } from "../dist/provision-runtime.js";
import { PrismaRequirementsStore } from "../dist/requirements-store.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());
const rows = new PrismaProvisioningRows(db, 5000);
const store = new PrismaRequirementsStore(db, 5000);

async function project() {
  const slug = `s5c2-${randomBytes(6).toString("hex")}`;
  return db.project.create({ data: { slug, name: slug, continuousRun: false, preflightState: "approved" } });
}
const draft = (p, text) => store.saveAnalysis({ projectId: p.id, expectedStage: "intake", spec: { sourceFormat: "paste", originalName: null, fileSha256: "a".repeat(64), text: "x" }, requirements: [], milestones: [], repoPath: "docs/requirements.md", content: () => text });
const docs = (p) => db.requirementsDoc.findMany({ where: { projectId: p.id }, orderBy: { version: "asc" }, select: { status: true, commitSha: true } });
const journal = (p, data) => db.provisionStep.create({ data: { projectId: p.id, key: "github/project_files", provider: "github", kind: "project_files", ...data } });

test("AT-c13: only the approved version's own text is read; a draft, a superseded version and a version with no text give none", async () => {
  const p = await project();
  await draft(p, "# v1\n");
  const v2 = await draft(p, "# v2 — café\n");
  assert.equal(await rows.approvedText(p.id), null, "nothing is approved yet");
  assert.equal(await store.approveDoc(v2.docId), true);
  assert.equal(await rows.approvedText(p.id), "# v2 — café\n");
  const old = await project();
  const { docId } = await draft(old, null);
  await store.approveDoc(docId);
  assert.equal(await rows.approvedText(old.id), null);
});

test("AT-c14: the move to building writes the step's commit to the approved version, once", async () => {
  const p = await project();
  await draft(p, "# v1\n");
  await store.approveDoc((await draft(p, "# v2\n")).docId);
  const sha = "c".repeat(40);
  await journal(p, { status: "done", externalId: sha });
  await rows.markBuilding(p.id);
  const want = [{ status: "superseded", commitSha: null }, { status: "approved", commitSha: sha }];
  assert.deepEqual((await docs(p)).map((d) => ({ ...d, status: String(d.status) })), want);
  // A second run of the step after a repair of the project: the commit that started the build stays.
  await db.project.update({ where: { id: p.id }, data: { stage: "provisioning" } });
  await db.provisionStep.updateMany({ where: { projectId: p.id }, data: { externalId: "d".repeat(40) } });
  await rows.markBuilding(p.id);
  assert.equal((await docs(p))[1].commitSha, sha);
});

test("AT-c14: a step that is not done, or a project that does not move, writes no commit", async () => {
  const p = await project();
  await store.approveDoc((await draft(p, "# v1\n")).docId);
  await journal(p, { status: "failed", externalId: "e".repeat(40) });
  // Codex PR539-r1: an approved version with no recorded commit refuses the move; the project stays in provisioning.
  await assert.rejects(rows.markBuilding(p.id), /not recorded/);
  assert.equal(String((await db.project.findUnique({ where: { id: p.id } })).stage), "provisioning");
  // Recovery: once the step is done again, the next tick moves the project and writes the commit.
  const back = "a".repeat(40);
  await journal(p, { status: "done", externalId: back });
  await rows.markBuilding(p.id);
  assert.equal(String((await db.project.findUnique({ where: { id: p.id } })).stage), "building");
  assert.equal((await docs(p))[0].commitSha, back);
  assert.equal((await docs(p))[0].commitSha, null);
  await db.provisionStep.deleteMany({ where: { projectId: p.id } });
  await assert.rejects(rows.markBuilding(p.id), /not recorded/);
  assert.equal(String((await db.project.findUnique({ where: { id: p.id } })).stage), "provisioning");
  const q = await project();
  await store.approveDoc((await draft(q, "# v1\n")).docId);
  await journal(q, { status: "done", externalId: "f".repeat(40) });
  await db.project.update({ where: { id: q.id }, data: { pausedAt: new Date() } });
  await rows.markBuilding(q.id);
  assert.equal((await docs(q))[0].commitSha, null);
});
