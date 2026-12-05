// DEVOS-286 M3.4-b (docs/modules/M3.4.md, AT7): the review_verdict table and PrismaReviewVerdictStore against real
// Postgres (api-db workflow), on M1.1's review tables (part b adds no migration).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaReviewVerdictStore } from "../dist/review-verdicts.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const sha = () => randomBytes(20).toString("hex");
const finding = (severity) => ({ severity, file: "src/x.ts", line: 3, evidence: "e", consequence: "c" });
const pass = (s) => ({ verdict: "PASS", sha: s, summary: "fine", findings: [] });
const cr = (s) => ({ verdict: "CHANGES_REQUESTED", sha: s, summary: "fix", findings: [finding("high")] });
const mk = async () => { const slug = `m34b-${randomBytes(4).toString("hex")}`; return db.project.create({ data: { slug, name: slug } }); };
const input = (p, head, round, verdict) => ({ projectId: p.id, headSha: head, round, verdict });

test("AT7: a verdict is read back only for its own (project, head); a second store of a round is refused; other projects unchanged", async () => {
  const store = new PrismaReviewVerdictStore(db, 3000);
  const a = await mk();
  const b = await mk();
  const h1 = sha();
  const h2 = sha();
  await store.record(input(a, h1, 0, cr(h1)));
  await store.record(input(a, h1, 1, pass(h1)));
  await store.record(input(b, h2, 0, pass(h2)));

  // The newest round for exactly (project, head), with its findings stored in review_finding (M1.1).
  const got = await store.latest(a.slug, h1);
  assert.equal(got.round, 1);
  assert.deepEqual(got.verdict, pass(h1));
  assert.ok(got.createdAt instanceof Date);
  const first = await db.reviewVerdict.findFirst({ where: { round: 1, commit: { projectId: a.id, sha: h1 } }, include: { findings: true } });
  assert.equal(first.verdict, "changes_requested");
  assert.equal(first.reviewer, "codex");
  assert.deepEqual(first.findings.map((f) => f.severity), ["high"]);
  // Codex PR348-r1 (AT7 "kind" = reviewer): an Opus tie-break row on the same commit, at a later round, never shows as
  // the Codex verdict.
  const commit = await db.commit.findUnique({ where: { projectId_sha: { projectId: a.id, sha: h1 } }, select: { id: true } });
  await db.reviewVerdict.create({ data: { commitId: commit.id, round: 9, reviewer: "opus_tiebreak", verdict: "changes_requested", summary: "opus", raw: cr(h1) } });
  const still = await store.latest(a.slug, h1);
  assert.equal(still.round, 1);
  assert.deepEqual(still.verdict, pass(h1));
  // Another head of the same project, another project's head: never this verdict; an unknown project is null.
  assert.equal(await store.latest(a.slug, h2), "none");
  assert.equal(await store.latest(b.slug, h1), "none");
  assert.equal(await store.latest(`m34b-none-${randomBytes(3).toString("hex")}`, h1), null);

  // A second store of the same round is refused and changes nothing; another project's rows are unchanged.
  const before = await db.reviewVerdict.findMany({ where: { commit: { projectId: b.id } }, include: { findings: true } });
  await assert.rejects(store.record(input(a, h1, 1, cr(h1))), (e) => e.code === "review-verdict-exists");
  assert.deepEqual((await store.latest(a.slug, h1)).verdict, pass(h1));
  assert.equal(await db.reviewVerdict.count({ where: { commit: { projectId: a.id }, reviewer: "codex" } }), 2);
  assert.equal(await db.reviewFinding.count({ where: { reviewVerdict: { commit: { projectId: a.id } } } }), 1, "the refused store wrote no finding");
  assert.deepEqual(await db.reviewVerdict.findMany({ where: { commit: { projectId: b.id } }, include: { findings: true } }), before);
  // One commit row per (project, head), shared by its rounds.
  assert.equal(await db.commit.count({ where: { projectId: a.id, sha: h1 } }), 1);

  // A verdict for another SHA than its head is refused before the database.
  await assert.rejects(store.record(input(a, h2, 0, pass(h1))), (e) => e.code === "review-verdict-invalid");
  assert.equal(await db.commit.count({ where: { projectId: a.id, sha: h2 } }), 0);
});
