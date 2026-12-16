// M3.3-c2-b-2b (docs/modules/M3.3.md, decision 18): what Postgres itself refuses on test_output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fixture, one, rejects, withTx } from "./helpers.mjs";

test("M3.3 decision 18: an output is at most 1 MiB and never changes; a retention job may remove it", async () => {
  await withTx(async (c) => {
    const { project } = await fixture(c);
    const SQL = "INSERT INTO test_output (id, project_id, body) VALUES (gen_random_uuid(), $1, repeat($2, $3::int)) RETURNING id";
    const o = await one(c, SQL, [project, "é", 524_288]);
    await rejects(c, SQL, [project, "é", 524_289], { constraint: "test_output_body_bounded" });
    await rejects(c, "UPDATE test_output SET body = '' WHERE id = $1", [o.id], { message: /append-only/ });
    assert.equal((await one(c, "DELETE FROM test_output WHERE id = $1 RETURNING id", [o.id])).id, o.id);
  });
});
