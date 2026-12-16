// S6-c2-a (docs/modules/S6.md, decision 16; AT17): what Postgres itself refuses on readiness_report.
import { test } from "node:test";
import { fixture, one, rejects, withTx } from "./helpers.mjs";

test("AT17 (S6): a report is green or red, at most 200,000 characters, one per commit, and never changes or goes", async () => {
  await withTx(async (c) => {
    const { project } = await fixture(c);
    const commit = async (d) => (await one(c, "INSERT INTO commit (project_id, sha) VALUES ($1, $2) RETURNING id", [project, d.repeat(40)])).id;
    const SQL = "INSERT INTO readiness_report (commit_id, result, body) VALUES ($1, $2, repeat('é', $3::int)) RETURNING commit_id";
    const [a, b] = [await commit("7"), await commit("8")];
    await one(c, SQL, [a, "green", 200_000]);
    await rejects(c, SQL, [a, "green", 2], { constraint: "readiness_report_commit_id_key" });
    await rejects(c, SQL, [b, "red", 200_001], { constraint: "readiness_report_body_size" });
    await rejects(c, SQL, [b, "incomplete", 2], { constraint: "readiness_report_result_valid" });
    for (const sql of ["UPDATE readiness_report SET result = 'red'", "DELETE FROM readiness_report", "TRUNCATE readiness_report"]) await rejects(c, sql, [], { message: /append-only/ });
  });
});
