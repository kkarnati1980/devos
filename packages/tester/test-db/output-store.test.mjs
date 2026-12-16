// M3.3-c2-b-2b AT9d (docs/modules/M3.3.md): the Tester's output store on real Postgres through the M1.1 client (api-db workflow).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createDb } from "@devos/db";
import { PrismaEvidenceStore, PrismaOutputStore, evidenceFor, testPlan } from "../dist/index.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());
const store = new PrismaOutputStore(db, 5000);
const mk = async () => { const slug = `m33o-${randomBytes(4).toString("hex")}`; return (await db.project.create({ data: { slug, name: slug } })).id; };
const is = (code) => (e) => e.code === code && e.message === code;

test("AT9d: what is stored comes back by its reference, for its own project only", async () => {
  const [a, b, run] = [await mk(), await mk(), randomUUID()];
  const text = "ok 1 - ünï €\n\tnot ok 2 \u001b[31mred\u001b[0m\n'; DROP TABLE test_output; --";
  const ref = await store.save(a, run, text);
  assert.equal(await store.read(a, ref), text);
  assert.equal(await store.read(b, ref), null);
  assert.equal(await store.read(a, `output:${randomUUID()}`), null);
  // It is a reference that evidence accepts.
  const [entry] = testPlan({ contractTests: JSON.stringify([{ id: "AT1", command: ["node", "--test"], cwd: ".", requirementIds: ["FR-1"] }]), selected: [] }).entries;
  const row = evidenceFor(randomBytes(20).toString("hex"), JSON.stringify(entry), JSON.stringify({ exitCode: 0, timedOut: false, outputRef: ref }));
  assert.equal(row.outputRef, ref);
  await new PrismaEvidenceStore(db, 5000).record(a, JSON.stringify(row));
  // A second output for the same run is refused; the first stays.
  await assert.rejects(store.save(a, run, "other"), is("output-store-error"));
  assert.equal(await store.read(a, ref), text);
  assert.equal(await store.read(a, await store.save(a, randomUUID(), "")), "");
});

test("AT9d: a NUL costs no output, also at the cap; a text over the cap and bad ids are refused", async () => {
  const a = await mk();
  const max = `${"x\0€".repeat(209_715)}y`;
  assert.equal(Buffer.byteLength(max), 1024 * 1024);
  assert.equal(await store.read(a, await store.save(a, randomUUID(), max)), max.replaceAll("\0", " "));
  await assert.rejects(store.save(a, randomUUID(), `${max}z`), is("output-invalid"));
  await assert.rejects(store.save("x", randomUUID(), ""), is("output-invalid"));
  await assert.rejects(store.save(a, "x", ""), is("output-invalid"));
  await assert.rejects(store.read(a, "artifact:1"), is("output-invalid"));
  await assert.rejects(store.save(randomUUID(), randomUUID(), ""), is("output-store-error"), "no such project");
});
