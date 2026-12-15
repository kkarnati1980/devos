// M3.3-c1 (docs/modules/M3.3.md, decision 10): what Postgres itself refuses on the Tester's rows of test_evidence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, one, rejects, withTx } from "./helpers.mjs";

const SQL = `INSERT INTO test_evidence (commit_id, "check", command, exit_code, passed, provenance, test_id, evidence_row)
  VALUES ($1, $2::check_kind, 'x', $3, $4, $5::provenance, $6, $7) RETURNING id`;
const tester = (commit, over = {}) => {
  const r = { check: "acceptance", exit: 0, passed: true, provenance: "tool_result", id: "at1", row: "{}", ...over };
  return [commit, r.check, r.exit, r.passed, r.provenance, r.id, r.row];
};

test("M3.3 decision 10: a pass needs exit code 0; only a failed Tester row may have none; the row's shape is fixed", async () => {
  await withTx(async (c) => {
    const { commit } = await fixture(c);
    const shape = { constraint: "test_evidence_tester_row" };
    await rejects(c, SQL, tester(commit, { exit: 1 }), shape);
    await rejects(c, SQL, tester(commit, { exit: null }), shape);
    await rejects(c, SQL, tester(commit, { id: "AT1" }), shape);
    await rejects(c, SQL, tester(commit, { check: "unit" }), shape);
    await rejects(c, SQL, tester(commit, { provenance: "agent_output" }), shape);
    await rejects(c, SQL, tester(commit, { row: null }), shape);
    await rejects(c, SQL, tester(commit, { id: null }), shape);
    // Every other row still needs an exit code, as before.
    await rejects(c, SQL, tester(commit, { id: null, row: null, exit: null, passed: false }), { constraint: "test_evidence_exit_code_known" });
    await one(c, SQL, tester(commit, { exit: null, passed: false }));
    await rejects(c, SQL, tester(commit), { constraint: "test_evidence_commit_id_test_id_key" });
    // Two rows that name no test are not limited to one per commit.
    await one(c, SQL, tester(commit, { id: null, row: null }));
    await one(c, SQL, tester(commit, { id: null, row: null }));
  });
});

test("M3.3 decision 10: a Tester row is never updated, deleted or truncated, and no other row becomes one", async () => {
  await withTx(async (c) => {
    const { commit } = await fixture(c);
    const t = await one(c, SQL, tester(commit, { exit: 1, passed: false }));
    const other = await one(c, SQL, tester(commit, { id: null, row: null }));
    const no = { message: /append-only/ };
    await rejects(c, "UPDATE test_evidence SET passed = true, exit_code = 0 WHERE id = $1", [t.id], no);
    await rejects(c, "UPDATE test_evidence SET test_id = NULL, evidence_row = NULL WHERE id = $1", [t.id], no);
    await rejects(c, "DELETE FROM test_evidence WHERE id = $1", [t.id], no);
    await rejects(c, "TRUNCATE test_evidence", [], no);
    await rejects(c, "UPDATE test_evidence SET test_id = 'at2', evidence_row = '{}' WHERE id = $1", [other.id], no);
    // M1.1's own rows keep M1.1's rules.
    await one(c, "UPDATE test_evidence SET source_ref = 's' WHERE id = $1 RETURNING id", [other.id]);
    await one(c, "DELETE FROM test_evidence WHERE id = $1 RETURNING id", [other.id]);
    assert.equal((await one(c, "SELECT count(*)::int AS n FROM test_evidence WHERE commit_id = $1", [commit])).n, 1);
  });
});
