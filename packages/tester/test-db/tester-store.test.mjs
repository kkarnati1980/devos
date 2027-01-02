// M3.3-c1 AT8 (docs/modules/M3.3.md): the Tester's evidence store on real Postgres through the M1.1 client (api-db workflow).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaEvidenceStore, evidenceFor, moduleStatus, testPlan } from "../dist/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const store = new PrismaEvidenceStore(db, 5000);
const sha = () => randomBytes(20).toString("hex");
const mk = async () => { const slug = `m33c-${randomBytes(4).toString("hex")}`; return (await db.project.create({ data: { slug, name: slug } })).id; };
// The second test's argument holds a lone surrogate: JSON text carries it as an escape, jsonb would refuse it.
const plan = testPlan({
  contractTests: JSON.stringify([
    { id: "AT1", command: ["node", "--test"], cwd: ".", requirementIds: ["FR-1"] },
    { id: "AT2", command: ["pnpm", "test", "a\u0001b\ud800"], cwd: ".", requirementIds: ["FR-2"] },
  ]),
  selected: [],
});
const [at1, at2] = plan.entries;
const row = (head, entry, result) => JSON.stringify(evidenceFor(head, JSON.stringify(entry), JSON.stringify(result)));
const ok = { exitCode: 0, timedOut: false };
const is = (code) => (e) => e.code === code;
const rowsOf = (projectId) => db.testEvidence.findMany({ where: { commit: { projectId } }, orderBy: { testId: "asc" } });

test("AT8: one row per (commit, test) with provenance tool_result; a second store is refused; other projects unchanged", async () => {
  const [a, b, head, other] = [await mk(), await mk(), sha(), sha()];
  await store.record(b, row(head, at1, ok));
  const before = await rowsOf(b);

  const first = row(head, at1, { exitCode: 1, timedOut: false, outputRef: "artifact:1" });
  await store.record(a, first);
  // A re-run that passes never replaces a failure on the same SHA (decision 6), also when the id differs only in case.
  await assert.rejects(store.record(a, row(head, at1, ok)), is("evidence-exists"));
  await assert.rejects(store.record(a, row(head, { ...at1, id: "at1" }, ok)), is("evidence-exists"));
  // A timeout has no exit code and is stored as not passed; an exit code too large for the column too.
  const second = row(head, at2, { exitCode: null, timedOut: true });
  await store.record(a, second);
  await store.record(a, row(other, at1, { exitCode: 2 ** 40, timedOut: false }));

  const rows = (await rowsOf(a)).filter((r) => r.evidenceRow.includes(head));
  assert.deepEqual(rows.map((r) => [r.testId, r.check, r.provenance, r.passed, r.exitCode, r.outputRef]), [
    ["at1", "acceptance", "tool_result", false, 1, "artifact:1"],
    ["at2", "acceptance", "tool_result", false, null, null],
  ]);
  assert.deepEqual(JSON.parse(rows[1].command), at2.command);
  assert.equal(await db.commit.count({ where: { projectId: a, sha: head } }), 1);

  // Read back: exactly the texts written, for exactly this project and commit.
  assert.equal(await store.evidenceOn(a, head), `[${first},${second}]`);
  assert.equal(JSON.parse(await store.evidenceOn(a, other))[0].exitCode, 2 ** 40);
  assert.equal(await store.evidenceOn(a, sha()), "[]");
  assert.deepEqual(await rowsOf(b), before);
});

test("AT8: moduleStatus decides from the stored rows", async () => {
  const [p, head] = [await mk(), sha()];
  const status = async () => moduleStatus(head, JSON.stringify(plan), await store.evidenceOn(p, head));
  assert.deepEqual(await status(), { status: "blocked", reason: "tests-failing", failing: [], missing: ["AT1", "AT2"] });
  await store.record(p, row(head, at1, ok));
  assert.deepEqual((await status()).missing, ["AT2"]);
  await store.record(p, row(head, at2, ok));
  assert.deepEqual(await status(), { status: "green" });
});

test("AT8: two stores of one test at once: one row, and the other is refused", async () => {
  const [p, head] = [await mk(), sha()];
  const got = await Promise.allSettled([store.record(p, row(head, at1, ok)), store.record(p, row(head, at1, { exitCode: 1, timedOut: false }))]);
  assert.deepEqual(got.map((g) => g.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(got.find((g) => g.status === "rejected").reason.code, "evidence-exists");
  assert.equal((await rowsOf(p)).length, 1);
});

test("AT8: bad input is refused before the database; an unknown project is a store error", async () => {
  const [p, head] = [await mk(), sha()];
  const good = row(head, at1, ok);
  for (const bad of ["", "{}", ` ${good}`, good.replace('"tool_result"', '"agent_output"'), good.replace('"exitCode":0', '"exitCode":1'), JSON.parse(good)]) {
    await assert.rejects(store.record(p, bad), is("evidence-invalid"));
  }
  await assert.rejects(store.record("nope", good), is("evidence-invalid"));
  await assert.rejects(store.evidenceOn(p, head.toUpperCase().replace(/^./, "G")), is("evidence-invalid"));
  assert.equal(await db.commit.count({ where: { projectId: p } }), 0);
  await assert.rejects(store.record("00000000-0000-4000-8000-000000000000", good), is("evidence-store-error"));
});
