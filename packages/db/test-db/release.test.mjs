// M3.5-c2 AT11 (docs/modules/M3.5.md): what Postgres itself holds about merges, plans and preview deploys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withTx, rejects, one, fixture, sha } from "./helpers.mjs";

const CHECK = "23514", UNIQUE = "23505";
const DEPLOY = "INSERT INTO deploy (project_id, commit_id, environment, status, review_verdict_id, updated_at) VALUES ($1, $2, $3, $4, $5, now()) RETURNING id";
const MERGE = "INSERT INTO release_merge (project_id, module_id, commit_id, from_sha) VALUES ($1, $2, $3, $4) RETURNING id";
const verdict = (c, commit, round, v) =>
  one(c, "INSERT INTO review_verdict (commit_id, round, reviewer, verdict, summary, raw) VALUES ($1, $2, 'codex', $3, 's', '{}') RETURNING id", [commit, round, v]);

test("AT11 a preview deploy needs a PASS for its own commit", async () => {
  await withTx(async (c) => {
    const f = await fixture(c);
    const other = await one(c, "INSERT INTO commit (project_id, sha) VALUES ($1, $2) RETURNING id", [f.project, sha("b")]);
    const changes = await verdict(c, f.commit, 1, "changes_requested");
    const passOther = await verdict(c, other.id, 1, "pass");
    const pass = await verdict(c, f.commit, 2, "pass");
    const row = (v) => [f.project, f.commit, "preview", "pending", v];
    await rejects(c, DEPLOY, row(null), { code: CHECK, message: /no review verdict/ });
    await rejects(c, DEPLOY, row(changes.id), { code: CHECK, message: /not PASS/ });
    await rejects(c, DEPLOY, row(passOther.id), { code: CHECK, message: /different commit/ });
    const ok = await one(c, DEPLOY, row(pass.id));
    await rejects(c, "UPDATE deploy SET review_verdict_id = NULL WHERE id = $1", [ok.id], { code: CHECK, message: /no review verdict/ });
    await rejects(c, "UPDATE deploy SET commit_id = $2 WHERE id = $1", [ok.id, other.id], { code: CHECK, message: /different commit/ });
  });
});

test("AT11 one running deploy per project and environment", async () => {
  await withTx(async (c) => {
    const f = await fixture(c), g = await fixture(c, "other-project");
    const pass = await verdict(c, f.commit, 1, "pass");
    const passG = await verdict(c, g.commit, 1, "pass");
    const first = await one(c, DEPLOY, [f.project, f.commit, "preview", "pending", pass.id]);
    for (const s of ["pending", "deploying"]) await rejects(c, DEPLOY, [f.project, f.commit, "preview", s, pass.id], { code: UNIQUE });
    await one(c, DEPLOY, [f.project, f.commit, "live", "pending", pass.id]);
    await one(c, DEPLOY, [g.project, g.commit, "preview", "pending", passG.id]);
    for (const s of ["deploying", "failed"]) await c.query("UPDATE deploy SET status = $2 WHERE id = $1", [first.id, s]);
    const second = await one(c, DEPLOY, [f.project, f.commit, "preview", "deploying", pass.id]);
    await rejects(c, "UPDATE deploy SET status = 'deploying' WHERE id = $1", [first.id], { code: UNIQUE });
    await c.query("UPDATE deploy SET status = 'succeeded' WHERE id = $1", [second.id]);
    await one(c, DEPLOY, [f.project, f.commit, "preview", "pending", pass.id]);
  });
});

test("AT11 one open merge per project, of its own module and commit, closed once and never rewritten", async () => {
  await withTx(async (c) => {
    const f = await fixture(c), g = await fixture(c, "other-project");
    const from = sha("0");
    await rejects(c, MERGE, [f.project, f.module, g.commit, from], { code: CHECK, message: /does not belong/ });
    await rejects(c, MERGE, [f.project, g.module, f.commit, from], { code: CHECK, message: /does not belong/ });
    await rejects(c, MERGE, [f.project, f.module, f.commit, "main"], { code: CHECK, constraint: "release_merge_from_sha_valid" });
    await c.query("UPDATE commit SET module_id = $2 WHERE id = $1", [f.commit, f.module]);
    const ms = await one(c, "SELECT milestone_id FROM module WHERE id = $1", [f.module]);
    const b = await one(c, "INSERT INTO module (project_id, milestone_id, key, title, lane, contract_path, updated_at) VALUES ($1, $2, 'M9', 'Other', 1, 'docs/modules/M9.md', now()) RETURNING id", [f.project, ms.milestone_id]);
    await rejects(c, MERGE, [f.project, b.id, f.commit, from], { code: CHECK, message: /does not belong/ });
    await rejects(c, "INSERT INTO release_merge (project_id, module_id, commit_id, from_sha, status, closed_at) VALUES ($1, $2, $3, $4, 'merged', now())", [f.project, f.module, f.commit, from], { code: CHECK, message: /starts open/ });
    const m = await one(c, MERGE, [f.project, f.module, f.commit, from]);
    await rejects(c, MERGE, [f.project, f.module, f.commit, from], { code: UNIQUE });
    await one(c, MERGE, [g.project, g.module, g.commit, from]);
    await rejects(c, "DELETE FROM release_merge WHERE id = $1", [m.id], { code: CHECK, message: /append-only/ });
    await rejects(c, "TRUNCATE release_merge", [], { code: CHECK, message: /append-only/ });
    await rejects(c, "UPDATE release_merge SET from_sha = $2 WHERE id = $1", [m.id, sha("1")], { code: CHECK, message: /only an open merge/ });
    await rejects(c, "UPDATE release_merge SET status = 'merged' WHERE id = $1", [m.id], { code: CHECK, constraint: "release_merge_closed_with_status" });
    await rejects(c, "UPDATE release_merge SET status = 'gone', closed_at = now() WHERE id = $1", [m.id], { code: CHECK, constraint: "release_merge_status_valid" });
    await c.query("UPDATE release_merge SET status = 'merged', closed_at = now() WHERE id = $1", [m.id]);
    await rejects(c, "UPDATE release_merge SET status = 'open', closed_at = NULL WHERE id = $1", [m.id], { code: CHECK, message: /only an open merge/ });
    await one(c, MERGE, [f.project, f.module, f.commit, from]);
  });
});

test("AT11 the plan of a commit is stored once and never changed", async () => {
  await withTx(async (c) => {
    const f = await fixture(c);
    const PLAN = "INSERT INTO release_plan (commit_id, plan) VALUES ($1, $2) RETURNING id";
    await rejects(c, PLAN, [f.commit, ""], { code: CHECK, constraint: "release_plan_plan_size" });
    await rejects(c, PLAN, [f.commit, "x".repeat(2 ** 21 + 1)], { code: CHECK, constraint: "release_plan_plan_size" });
    const p = await one(c, PLAN, [f.commit, "{}"]);
    await rejects(c, PLAN, [f.commit, "{}"], { code: UNIQUE });
    await rejects(c, "UPDATE release_plan SET plan = '[]' WHERE id = $1", [p.id], { code: CHECK, message: /append-only/ });
    await rejects(c, "DELETE FROM release_plan WHERE id = $1", [p.id], { code: CHECK, message: /append-only/ });
    await rejects(c, "TRUNCATE release_plan", [], { code: CHECK, message: /append-only/ });
  });
});

test("the release identity may merge and deploy to preview, and no rule here speaks of live", async () => {
  await withTx(async (c) => {
    const { rows } = await c.query("SELECT actions, principals, effect::text FROM policy_rule WHERE name LIKE 'release-%' ORDER BY name");
    assert.deepEqual(rows, [
      { actions: ["release.update_branch", "release.merge"], principals: ["system:release"], effect: "allow" },
      { actions: ["deploy.preview"], principals: ["system:release"], effect: "allow" },
    ]);
  });
});
