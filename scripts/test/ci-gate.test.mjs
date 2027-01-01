// CI-T-b (DEVOS-152): ci-gate acceptance tests AT1–AT12, AT14 (docs/modules/CI-T-b.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { attributeRuns, checkOwners, deadlineFetch, DeadlineReached, floorGuardOnly, evaluate, expectedChecks, expectedFromWorkflow, expectedUnion, GateError, listPrWorkflowRuns, listRuns, resolveMissingSuites, UNRESOLVED, waitForChecks } from "../ci/ci-gate.mjs";

const run = (id, name, status, conclusion, suite = `s-${name}`, workflow = "w.yml") => ({ id, name, status, conclusion, suite, workflow });
// Every expected name owned by w.yml, the workflow file `run()` attributes to by default.
const own = (names) => new Map(names.map((n) => [n, "w.yml"]));
const wf = (pr, jobs = { a: { "runs-on": "x" } }) => ({ on: { pull_request: pr }, jobs });

test("AT1: every expected check succeeded passes; any failure, cancel, timeout or skip fails at once", () => {
  const ok = [run(1, "a", "completed", "success"), run(2, "b", "completed", "success")];
  assert.equal(evaluate(["a", "b"], ok, own(["a", "b"])).state, "success");
  for (const c of ["failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", "stale", null]) {
    const v = evaluate(["a", "b"], [run(1, "a", "completed", c), run(2, "b", "in_progress", null)], own(["a", "b"]));
    assert.equal(v.state, "failure", `conclusion ${c} must fail`);
    assert.deepEqual(v.failed, [`a=${c}`]);
  }
});

test("AT2: a check that has not reported keeps the gate waiting; past the deadline it fails", async () => {
  assert.equal(evaluate(["a", "b"], [run(1, "a", "completed", "success")], own(["a", "b"])).state, "pending");
  assert.equal(evaluate(["a"], [run(1, "a", "queued", null)], own(["a"])).state, "pending");
  let t = 0;
  const v = await waitForChecks({ expected: ["a", "b"], owners: own(["a", "b"]), read: async () => [run(1, "a", "completed", "success")], deadlineMs: 60_000, intervalMs: 20_000, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(v.state, "failure");
  assert.deepEqual(v.failed, ["b=not-finished-in-time"]);
  // It finishes as soon as the last check passes.
  let reads = 0;
  const w = await waitForChecks({ expected: ["a"], owners: own(["a"]), read: async () => (++reads < 3 ? [run(1, "a", "in_progress", null)] : [run(1, "a", "completed", "success")]), deadlineMs: 60_000, intervalMs: 1, now: () => 0, sleep: async () => {} });
  assert.equal(w.state, "success");
  assert.equal(reads, 3);
});

test("AT3: path filters, types, job if:, matrices, reusable workflows and branch globs fail closed", () => {
  const bad = [
    wf({ branches: ["main"], paths: ["apps/**"] }),
    wf({ "paths-ignore": ["docs/**"] }),
    wf({ types: ["labeled"] }),
    wf({}, { a: { "runs-on": "x", if: "github.actor == 'x'" } }),
    wf({}, { a: { "runs-on": "x", strategy: { matrix: { n: [1, 2] } } } }),
    wf({}, { a: { uses: "./.github/workflows/x.yml" } }),
    wf({}, { a: { "runs-on": "x", name: "build ${{ matrix.n }}" } }),
    wf({ branches: ["release/*"] }),
  ];
  for (const w of bad) assert.throws(() => expectedFromWorkflow("x.yml", w, "main"), GateError);
});

test("AT4: the newest run of a re-run check counts", () => {
  assert.equal(evaluate(["a"], [run(5, "a", "completed", "failure"), run(9, "a", "completed", "success")], own(["a"])).state, "success");
  assert.equal(evaluate(["a"], [run(9, "a", "completed", "failure"), run(5, "a", "completed", "success")], own(["a"])).state, "failure");
  assert.equal(evaluate(["a"], [run(5, "a", "completed", "success"), run(9, "a", "in_progress", null)], own(["a"])).state, "pending");
});

test("AT5: the gate never expects itself; push-only and other-branch workflows are not expected; checks are named by job name or id", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-gate-"));
  writeFileSync(join(dir, "ci-gate.yml"), "on:\n  pull_request:\njobs:\n  ci-gate:\n    runs-on: x\n");
  writeFileSync(join(dir, "push.yml"), "on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: x\n");
  writeFileSync(join(dir, "other.yml"), "on:\n  pull_request:\n    branches: [release]\njobs:\n  rel:\n    runs-on: x\n");
  writeFileSync(join(dir, "ci.yml"), "on:\n  pull_request:\n    branches: [main]\njobs:\n  build:\n    runs-on: x\n  named:\n    name: Lint all\n    runs-on: x\n");
  writeFileSync(join(dir, "list.yml"), "on: [push, pull_request]\njobs:\n  e2e:\n    runs-on: x\n");
  assert.deepEqual(expectedChecks(dir, "main"), ["build", "Lint all", "e2e"]);
  assert.deepEqual(expectedFromWorkflow("x.yml", wf({ "branches-ignore": ["main"] }), "main"), []);
  // An empty set or two jobs with one check name are errors, never a pass.
  const empty = mkdtempSync(join(tmpdir(), "ci-gate-"));
  assert.throws(() => expectedChecks(empty, "main"), GateError);
  writeFileSync(join(dir, "dup.yml"), "on: pull_request\njobs:\n  build:\n    runs-on: x\n");
  assert.throws(() => expectedChecks(dir, "main"), /same check name: build/);
});

test("the repo's own workflows parse: every PR job is expected, and the gate is not", () => {
  const names = expectedChecks(".github/workflows", "main");
  // Exact list: adding or renaming a PR check must update this test (and the ruleset notes) on purpose.
  assert.deepEqual([...names].sort(), ["api-db", "build", "compose-smoke", "dashboard-e2e", "db", "floor-guard", "licence-check", "linear-sync-db", "pass-rule", "policy-db", "provision-db", "run-engine-db", "script-tests-1", "script-tests-2", "script-tests-3", "secret-scan", "security-selftest", "teardown-db", "vuln-scan"]);
  assert.ok(!names.includes("ci-gate"));
});

test("CLI: missing inputs or a bad workflow exit 2, never 0", () => {
  const exit = (env) => {
    try {
      execFileSync(process.execPath, ["scripts/ci/ci-gate.mjs"], { env: { PATH: process.env.PATH, ...env }, stdio: "pipe" });
      return 0;
    } catch (e) {
      return e.status;
    }
  };
  assert.equal(exit({}), 2);
  const dir = mkdtempSync(join(tmpdir(), "ci-gate-"));
  mkdirSync(join(dir, "wf"));
  writeFileSync(join(dir, "wf", "a.yml"), "on:\n  pull_request:\n    paths: [x]\njobs:\n  a:\n    runs-on: x\n");
  assert.equal(exit({ GITHUB_REPOSITORY: "o/r", GATE_SHA: "a".repeat(40), GATE_BASE: "main", GITHUB_TOKEN: "t", GATE_WORKFLOWS_DIR: join(dir, "wf") }), 2);
});

test("AT7: a PR that deletes or narrows a check main runs fails at once; added checks are expected", () => {
  const base = mkdtempSync(join(tmpdir(), "ci-gate-base-"));
  const head = mkdtempSync(join(tmpdir(), "ci-gate-head-"));
  writeFileSync(join(base, "sec.yml"), "on: pull_request\njobs:\n  secret-scan:\n    runs-on: x\n");
  writeFileSync(join(base, "ci.yml"), "on: pull_request\njobs:\n  build:\n    runs-on: x\n");
  writeFileSync(join(head, "ci.yml"), "on: pull_request\njobs:\n  build:\n    runs-on: x\n  extra:\n    runs-on: x\n");
  writeFileSync(join(head, "sec.yml"), "on:\n  pull_request:\n    branches: [release]\njobs:\n  secret-scan:\n    runs-on: x\n");
  assert.throws(() => expectedUnion(base, head, "main"), /removes or narrows checks main runs: secret-scan/);
  writeFileSync(join(head, "sec.yml"), "on: pull_request\njobs:\n  secret-scan:\n    runs-on: x\n");
  assert.deepEqual(expectedUnion(base, head, "main"), ["build", "extra", "secret-scan"]);
  assert.throws(() => expectedUnion(join(base, "missing"), head, "main"), GateError);
  // Codex PR73-r3: an absent or empty base input fails closed instead of skipping the base comparison.
  for (const missing of [undefined, "", "   "]) assert.throws(() => expectedUnion(missing, head, "main"), /GATE_BASE_WORKFLOWS_DIR .* is required/);
});

test("AT8: check runs are read page by page, only from GitHub Actions, with bounded retries that fail closed", async () => {
  const mk = (id, name, slug = "github-actions") => ({ id, name, status: "completed", conclusion: "success", app: { slug } });
  const pages = { 1: Array.from({ length: 100 }, (_, i) => mk(i + 1, `j${i}`)), 2: [mk(101, "last"), mk(102, "secret-scan", "evil-app")] };
  const urls = [];
  const ok = async (url) => { urls.push(url); const p = Number(new URL(url).searchParams.get("page")); return { ok: true, status: 200, text: async () => JSON.stringify(({ total_count: 102, check_runs: pages[p] })) }; };
  const runs = await listRuns("https://api.example", "o/r", "a".repeat(40), "t", ok, async () => {});
  assert.equal(runs.length, 101, "the other app's run is ignored");
  assert.ok(!runs.some((r) => r.name === "secret-scan"));
  assert.equal(urls.length, 2);
  assert.ok(urls.every((u) => new URL(u).searchParams.get("filter") === "all"), "every run is read, not only the latest per name (PR73-r1)");
  let calls = 0;
  const flaky = async () => (++calls < 3 ? { ok: false, status: 502 } : { ok: true, status: 200, text: async () => JSON.stringify(({ total_count: 1, check_runs: [mk(1, "a")] })) });
  assert.equal((await listRuns("https://api.example", "o/r", "s", "t", flaky, async () => {})).length, 1);
  calls = 0;
  const down = async () => { calls++; throw new Error("reset"); };
  await assert.rejects(listRuns("https://api.example", "o/r", "s", "t", down, async () => {}), GateError);
  assert.equal(calls, 3, "three attempts, then exit 2");
  calls = 0;
  const denied = async () => { calls++; return { ok: false, status: 403 }; };
  await assert.rejects(listRuns("https://api.example", "o/r", "s", "t", denied, async () => {}), /HTTP 403/);
  assert.equal(calls, 1, "a 4xx is not retried");
});

test("AT9: run through a symlinked path with a space, the CLI still runs main() and exits 2 on missing inputs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ci gate %20 "));
  cpSync("scripts/ci/ci-gate.mjs", join(dir, "real.mjs"));
  symlinkSync(join(process.cwd(), "node_modules"), join(dir, "node_modules"));
  symlinkSync(join(dir, "real.mjs"), join(dir, "link.mjs"));
  let status = 0;
  try {
    execFileSync(process.execPath, [join(dir, "link.mjs")], { env: { PATH: process.env.PATH }, stdio: "pipe" });
  } catch (e) {
    status = e.status;
  }
  assert.equal(status, 2);
});

test("AT10: two PR workflow runs of the owning file on one SHA fail the name; a re-run in the same suite counts", () => {
  const real = run(5, "secret-scan", "completed", "failure", "suite-security");
  const again = run(9, "secret-scan", "completed", "success", "suite-reopened");
  const v = evaluate(["secret-scan"], [real, again], own(["secret-scan"]));
  assert.equal(v.state, "failure");
  assert.deepEqual(v.failed, ["secret-scan=reported-by-more-than-one-workflow-run"]);
  // A re-run inside the same workflow run keeps its suite and is fine.
  assert.equal(evaluate(["secret-scan"], [real, run(9, "secret-scan", "completed", "success", "suite-security")], own(["secret-scan"])).state, "success");
});

test("AT11 (Codex PR73-r4): an unrelated workflow's same-named run never satisfies, or blocks, the expected check", () => {
  const owners = new Map([["secret-scan", "security.yml"]]);
  // A push-only workflow (no PR workflow run, so workflow=null) reports success before the PR check exists.
  const pushFirst = run(3, "secret-scan", "completed", "success", "suite-push", null);
  assert.equal(evaluate(["secret-scan"], [pushFirst], owners).state, "pending");
  // Another PR workflow file with a job of the same name does not count either.
  const otherPr = run(4, "secret-scan", "completed", "success", "suite-other", "other.yml");
  assert.equal(evaluate(["secret-scan"], [pushFirst, otherPr], owners).state, "pending");
  // The real PR check decides: its failure fails the gate even though the unrelated runs succeeded …
  const realFail = run(5, "secret-scan", "completed", "failure", "suite-security", "security.yml");
  assert.deepEqual(evaluate(["secret-scan"], [pushFirst, otherPr, realFail], owners).failed, ["secret-scan=failure"]);
  // … and its success passes, with the unrelated runs ignored rather than flagged.
  const realOk = run(5, "secret-scan", "completed", "success", "suite-security", "security.yml");
  assert.equal(evaluate(["secret-scan"], [pushFirst, realOk], owners).state, "success");
  // An expected name no workflow owns, or a missing map, is an error, never a pass.
  assert.throws(() => evaluate(["secret-scan"], [realOk], new Map()), GateError);
  assert.throws(() => evaluate(["secret-scan"], [realOk]), GateError);
});

test("AT12 (Codex PR73-r4): check runs are tied to the head SHA's pull_request workflow runs", async () => {
  const sha = "b".repeat(40);
  const wr = (suite, path, event = "pull_request", head = sha) => ({ check_suite_id: suite, path, event, head_sha: head });
  const urls = [];
  const fetchOk = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(({ total_count: 4, workflow_runs: [wr(11, ".github/workflows/security.yml"), wr(12, ".github/workflows/deploy.yml", "push"), wr(13, ".github/workflows/ci.yml", "pull_request", "c".repeat(40)), wr(14, ".github/workflows/ci.yml@refs/heads/main")] })) };
  };
  const suites = await listPrWorkflowRuns("https://api.example", "o/r", sha, "t", fetchOk, async () => {});
  assert.deepEqual([...suites.entries()], [["11", "security.yml"], ["14", "ci.yml"]], "push runs and other SHAs are dropped");
  const q = new URL(urls[0]).searchParams;
  assert.equal(q.get("head_sha"), sha);
  assert.equal(q.get("event"), "pull_request");
  const tagged = attributeRuns([run(1, "secret-scan", "completed", "success", 11, undefined), run(2, "secret-scan", "completed", "success", 12, undefined)], suites);
  assert.deepEqual(tagged.map((r) => r.workflow), ["security.yml", null]);
  // Paging past 100 runs, with a 5xx retried on the way.
  let n = 0;
  const paged = async (url) => {
    if (++n === 1) return { ok: false, status: 502 };
    const p = Number(new URL(url).searchParams.get("page"));
    const list = p === 1 ? Array.from({ length: 100 }, (_, i) => wr(100 + i, `.github/workflows/w${i}.yml`)) : [wr(999, ".github/workflows/last.yml")];
    return { ok: true, status: 200, text: async () => JSON.stringify(({ total_count: 101, workflow_runs: list })) };
  };
  const many = await listPrWorkflowRuns("https://api.example", "o/r", sha, "t", paged, async () => {});
  assert.equal(many.size, 101);
  assert.equal(many.get("999"), "last.yml");
  // A bad body or a 4xx fails closed (exit 2).
  await assert.rejects(listPrWorkflowRuns("https://api.example", "o/r", sha, "t", async () => ({ ok: true, status: 200, text: async () => JSON.stringify(({})) }), async () => {}), GateError);
  await assert.rejects(listPrWorkflowRuns("https://api.example", "o/r", sha, "t", async () => ({ ok: false, status: 403 }), async () => {}), /workflow-runs read failed: HTTP 403/);
  // checkOwners maps each expected name to its file; the repo's real set is owned file by file.
  const owners = checkOwners(".github/workflows", "main");
  assert.equal(owners.size, 19); // DEVOS-325: + script-tests-1..3
  assert.ok([...owners.values()].every((f) => /\.ya?ml$/.test(f) && f !== "ci-gate.yml"));
});

test("AT14 (DEVOS-197): suites the head_sha index has not listed are attributed by a direct, verified workflow-run read", async () => {
  const sha = "d".repeat(40);
  const link = (runId, repo = "o/r") => `https://github.com/${repo}/actions/runs/${runId}/job/1`;
  const cr = (id, name, suite, details) => ({ id, name, status: "completed", conclusion: "success", suite, details });
  const records = {
    101: { check_suite_id: 11, event: "pull_request", head_sha: sha, path: ".github/workflows/security.yml" },
    102: { check_suite_id: 12, event: "push", head_sha: sha, path: ".github/workflows/deploy.yml" },
    103: { check_suite_id: 13, event: "pull_request", head_sha: "e".repeat(40), path: ".github/workflows/ci.yml" },
    104: { check_suite_id: 99, event: "pull_request", head_sha: sha, path: ".github/workflows/ci.yml" },
  };
  const urls = [];
  const direct = async (url) => {
    urls.push(url);
    const id = new URL(url).pathname.split("/").pop();
    return { ok: true, status: 200, text: async () => JSON.stringify(records[id]) };
  };
  // The PR #303 case: the index is empty while every check has finished.
  const runs = [
    cr(1, "secret-scan", 11, link(101)), cr(2, "vuln-scan", 11, link(101)), // one read for the suite
    cr(3, "deploy", 12, link(102)), // a push run: stays unattributed
    cr(4, "build", 13, link(103)), // another SHA's run: stays unattributed
    cr(5, "lint", 14, link(104)), // a link naming another suite's run: not trusted
    cr(6, "test", 15, link(105, "evil/r")), cr(7, "x", 16, "not a url"), cr(8, "y", 17, null), // no usable run id
    cr(9, "z", 18, link(101).replace("https://github.com", "https://evil.example")), // another host
  ];
  const cache = new Map();
  const suites = await resolveMissingSuites("https://api.example", "o/r", sha, runs, new Map(), "t", direct, async () => {}, cache);
  // Read answers: a PR run of this SHA is attributed; a push run and another SHA's run are known not to be (null).
  // No answer (a link naming another suite's run, another repo or host, no usable link): UNRESOLVED.
  const U = UNRESOLVED;
  assert.deepEqual([...suites.entries()], [["11", "security.yml"], ["14", U], ["15", U], ["16", U], ["17", U], ["18", U]]);
  assert.deepEqual(urls.map((u) => new URL(u).pathname), ["/repos/o/r/actions/runs/101", "/repos/o/r/actions/runs/102", "/repos/o/r/actions/runs/103", "/repos/o/r/actions/runs/104"]);
  const tagged = attributeRuns(runs, suites);
  assert.deepEqual(tagged.map((r) => r.workflow), ["security.yml", "security.yml", null, null, U, U, U, U, U]);
  const owners = new Map([["secret-scan", "security.yml"], ["vuln-scan", "security.yml"], ["build", "ci.yml"], ["lint", "ci.yml"]]);
  // The resolved checks pass; one with no answer stays pending (so the deadline still fails closed), never passes.
  assert.equal(evaluate(["secret-scan", "vuln-scan"], tagged, owners).state, "success");
  assert.deepEqual(evaluate(["secret-scan", "build"], tagged, owners).pending, ["build"]);
  assert.deepEqual(evaluate(["lint"], tagged, owners).pending, ["lint"]);
  // Pre-review L1: an unresolved second suite of an expected name (e.g. a reopen, AT10) holds it pending, even when
  // the resolved suite is green, so it can never be hidden; a cached "not a PR run" answer does not hold it.
  const twoSuites = [cr(1, "secret-scan", 11, link(101)), cr(20, "secret-scan", 21, null)];
  const s2 = await resolveMissingSuites("https://api.example", "o/r", sha, twoSuites, new Map(), "t", direct, async () => {});
  assert.deepEqual(evaluate(["secret-scan"], attributeRuns(twoSuites, s2), owners).pending, ["secret-scan"]);
  const withPush = [cr(1, "secret-scan", 11, link(101)), cr(21, "secret-scan", 12, link(102))];
  const s3 = await resolveMissingSuites("https://api.example", "o/r", sha, withPush, new Map(), "t", direct, async () => {});
  assert.equal(evaluate(["secret-scan"], attributeRuns(withPush, s3), owners).state, "success");
  // A suite with one unusable and one usable link is read through the usable one, whatever the order.
  for (const order of [[cr(30, "a", 11, null), cr(31, "b", 11, link(101))], [cr(31, "b", 11, link(101)), cr(30, "a", 11, null)]]) {
    assert.deepEqual([...(await resolveMissingSuites("https://api.example", "o/r", sha, order, new Map(), "t", direct, async () => {})).entries()], [["11", "security.yml"]]);
  }
  // Later polls use the cache for read answers (positive and negative), but re-read the untrusted mismatch.
  urls.length = 0;
  const again = await resolveMissingSuites("https://api.example", "o/r", sha, runs, new Map(), "t", direct, async () => {}, cache);
  assert.deepEqual([...again.entries()], [["11", "security.yml"], ["14", U], ["15", U], ["16", U], ["17", U], ["18", U]]);
  assert.deepEqual(urls.map((u) => new URL(u).pathname), ["/repos/o/r/actions/runs/104"]);
  // A suite the index already lists is not read again.
  urls.length = 0;
  await resolveMissingSuites("https://api.example", "o/r", sha, [cr(1, "secret-scan", 11, link(101))], new Map([["11", "security.yml"]]), "t", direct, async () => {});
  assert.equal(urls.length, 0);
  // A failed or malformed read fails closed (exit 2), as for the index.
  const one = [cr(1, "secret-scan", 11, link(101))];
  await assert.rejects(resolveMissingSuites("https://api.example", "o/r", sha, one, new Map(), "t", async () => ({ ok: false, status: 404 }), async () => {}), /workflow-run read failed: HTTP 404/);
  await assert.rejects(resolveMissingSuites("https://api.example", "o/r", sha, one, new Map(), "t", async () => ({ ok: true, status: 200, text: async () => JSON.stringify(({})) }), async () => {}), GateError);
  // Codex PR304-r1 (1): a matching check_suite_id with event, head_sha or path missing is malformed (exit 2), never
  // cached as "not a PR run".
  for (const drop of ["event", "head_sha", "path"]) {
    const body = { ...records[101] };
    delete body[drop];
    const c = new Map();
    await assert.rejects(resolveMissingSuites("https://api.example", "o/r", sha, one, new Map(), "t", async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }), async () => {}, c), /workflow-run read returned an unexpected body/);
    assert.equal(c.has("11"), false);
  }
  // Codex PR304-r1 (2): a verified owning run that failed fails at once, even while an unresolved suite reports the
  // same name; the unresolved suite holds only a success pending.
  const failedRun = [{ ...cr(40, "secret-scan", 11, link(101)), conclusion: "failure" }, cr(41, "secret-scan", 21, null)];
  const s4 = await resolveMissingSuites("https://api.example", "o/r", sha, failedRun, new Map(), "t", direct, async () => {});
  const v4 = evaluate(["secret-scan"], attributeRuns(failedRun, s4), owners);
  assert.equal(v4.state, "failure");
  assert.deepEqual(v4.failed, ["secret-scan=failure"]);
  // Codex PR304-r2: a check run with no suite id is unresolved: it holds its name pending beside a green verified
  // suite (with or without the index), and is never ignored.
  for (const noSuite of [null, undefined]) {
    const mixed = [cr(1, "secret-scan", 11, link(101)), cr(50, "secret-scan", noSuite, link(101))];
    const s5 = await resolveMissingSuites("https://api.example", "o/r", sha, mixed, new Map(), "t", direct, async () => {});
    assert.deepEqual(evaluate(["secret-scan"], attributeRuns(mixed, s5), owners).pending, ["secret-scan"]);
    assert.deepEqual(evaluate(["secret-scan"], attributeRuns(mixed, new Map([["11", "security.yml"]])), owners).pending, ["secret-scan"]);
  }
  // Codex PR304-r3 (a): a suite that reports no expected name is never read, so its 404 cannot block a green PR.
  const notFound = async (url) => { if (url.endsWith("/202")) return { ok: false, status: 404 }; return direct(url); };
  const unrelated = [cr(60, "secret-scan", 11, link(101)), cr(61, "label-sync", 22, link(202))];
  const s6 = await resolveMissingSuites("https://api.example", "o/r", sha, unrelated, new Map(), "t", notFound, async () => {}, new Map(), undefined, { wanted: new Set(["secret-scan"]) });
  assert.deepEqual([...s6.entries()], [["11", "security.yml"]]);
  assert.equal(evaluate(["secret-scan"], attributeRuns(unrelated, s6), owners).state, "success");
  // Without `wanted` (every name relevant), the same 404 still fails closed (exit 2).
  await assert.rejects(resolveMissingSuites("https://api.example", "o/r", sha, unrelated, new Map(), "t", notFound, async () => {}), /HTTP 404/);
  // A suite reporting an expected name and an unexpected one is still read.
  const both = [cr(62, "label-sync", 11, link(101)), cr(63, "secret-scan", 11, link(101))];
  assert.deepEqual([...(await resolveMissingSuites("https://api.example", "o/r", sha, both, new Map(), "t", direct, async () => {}, new Map(), undefined, { wanted: new Set(["secret-scan"]) })).entries()], [["11", "security.yml"]]);
  // Codex PR304-r3 (b): the deadline is checked before each direct read. Past it no read is made, and every suite
  // still unread is unresolved (not cached), so its names stay pending.
  let clock = 0;
  const reads = [];
  const late = [cr(70, "secret-scan", 11, link(101)), cr(71, "lint", 31, link(301))];
  const recs = { ...records, 301: { check_suite_id: 31, event: "pull_request", head_sha: sha, path: ".github/workflows/ci.yml" } };
  const slowRecs = async (url) => { reads.push(url); clock += 10; const id = new URL(url).pathname.split("/").pop(); return { ok: true, status: 200, text: async () => JSON.stringify(recs[id]) }; };
  const c7 = new Map();
  const s7 = await resolveMissingSuites("https://api.example", "o/r", sha, late, new Map(), "t", slowRecs, async () => {}, c7, undefined, { wanted: new Set(["secret-scan", "lint"]), deadline: 5, now: () => clock });
  assert.equal(reads.length, 1, "no read starts after the deadline");
  assert.equal(s7.get("11"), "security.yml");
  assert.equal(s7.get("31"), UNRESOLVED);
  assert.equal(c7.has("31"), false);
  assert.deepEqual(evaluate(["secret-scan", "lint"], attributeRuns(late, s7), new Map([["secret-scan", "security.yml"], ["lint", "ci.yml"]])).pending, ["lint"]);
  // waitForChecks passes its deadline to the read. Time is liveness only: a verdict is judged on the runs it read,
  // so a read that ends after the deadline still reports what it found (success or a named failure).
  let t = 0;
  let seenEnd = null;
  const after = await waitForChecks({ expected: ["a"], owners: own(["a"]), read: async (end) => { seenEnd = end; t += 70_000; return [run(1, "a", "completed", "success")]; }, deadlineMs: 60_000, intervalMs: 1, now: () => t, sleep: async () => {} });
  assert.equal(seenEnd, 60_000);
  assert.equal(after.state, "success");
  t = 0;
  const lateFail = await waitForChecks({ expected: ["a"], owners: own(["a"]), read: async () => { t += 70_000; return [run(1, "a", "completed", "failure")]; }, deadlineMs: 60_000, intervalMs: 1, now: () => t, sleep: async () => {} });
  assert.deepEqual(lateFail.failed, ["a=failure"]);
  assert.equal(floorGuardOnly(evaluate(["floor-guard"], [run(1, "floor-guard", "completed", "failure")], own(["floor-guard"]))), true, "a lone verified floor-guard failure is disposable");
  // Codex PR304-r4 (1): an unresolved suite beside a known failure of the same name keeps the name pending, so the
  // floor-guard disposition cannot apply.
  const guardHeld = [run(1, "floor-guard", "completed", "failure"), { ...run(2, "floor-guard", "completed", "success", "s-x"), workflow: UNRESOLVED }];
  const vh = evaluate(["floor-guard"], guardHeld, own(["floor-guard"]));
  assert.equal(vh.state, "failure");
  assert.deepEqual(vh.failed, ["floor-guard=failure"]);
  assert.deepEqual(vh.pending, ["floor-guard"]);
  assert.equal(floorGuardOnly(vh), false);
  // Codex PR304-r4 (3): no poll starts at or after the deadline (the sleep is cut short), and a read that reaches
  // the deadline ends the wait with the last verdict expired.
  t = 0;
  const starts = [];
  const cut = await waitForChecks({ expected: ["a"], owners: own(["a"]), read: async () => { starts.push(t); return [run(1, "a", "in_progress", null)]; }, deadlineMs: 50_000, intervalMs: 20_000, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.ok(starts.every((x) => x < 50_000), `poll starts ${starts}`);
  assert.deepEqual(starts, [0, 20_000, 40_000]);
  assert.deepEqual(cut.failed, ["a=not-finished-in-time"]);
  t = 0;
  let n = 0;
  const reached = await waitForChecks({ expected: ["a"], owners: own(["a"]), read: async () => { if (++n === 2) throw new DeadlineReached("x"); return [run(1, "a", "in_progress", null)]; }, deadlineMs: 50_000, intervalMs: 1, now: () => t, sleep: async () => {} });
  assert.equal(reached.state, "failure");
  assert.deepEqual(reached.failed, ["a=not-finished-in-time"]);
  // deadlineFetch refuses to start an attempt at or after the deadline, and readPage (via listRuns) does not retry it.
  let clk = 0;
  let calls = 0;
  const base = async () => { calls++; clk = 100; return { ok: false, status: 503 }; };
  await assert.rejects(listRuns("https://api.example", "o/r", sha, "t", deadlineFetch(base, 100, () => clk), async () => {}), DeadlineReached);
  assert.equal(calls, 1, "only the attempt started before the deadline ran");
  // Pre-review L2: a suite id that is not a positive whole number is a malformed body (exit 2), not an unresolved suite.
  for (const bad of [{}, "11", 0, 1.5]) {
    const body = { check_suite_id: bad, event: "pull_request", head_sha: sha, path: ".github/workflows/security.yml" };
    await assert.rejects(resolveMissingSuites("https://api.example", "o/r", sha, [cr(80, "secret-scan", 11, link(101))], new Map(), "t", async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) }), async () => {}), /workflow-run read returned an unexpected body/);
  }
  // Codex PR306-r1 (2): a body with only a (different) suite id is malformed (exit 2), not a wrong-suite answer.
  await assert.rejects(resolveMissingSuites("https://api.example", "o/r", sha, [cr(81, "secret-scan", 11, link(101))], new Map(), "t", async () => ({ ok: true, status: 200, text: async () => JSON.stringify(({ check_suite_id: 99 })) }), async () => {}), /workflow-run read returned an unexpected body/);
  // Codex PR306-r1 (1): a direct read cut off by the deadline (a 503, then the deadline before its retry) leaves only
  // its suite unresolved; a verified failure read earlier in the same poll is still reported by name.
  let dclk = 0;
  const recs2 = { ...records, 302: { check_suite_id: 32, event: "pull_request", head_sha: sha, path: ".github/workflows/ci.yml" } };
  const cutOff = deadlineFetch(async (url) => {
    const id = new URL(url).pathname.split("/").pop();
    if (id === "302") return { ok: true, status: 200, text: async () => JSON.stringify(recs2[id]) };
    dclk = 100; return { ok: false, status: 503 };
  }, 100, () => dclk);
  const mixedLate = [{ ...cr(90, "lint", 32, link(302)), conclusion: "failure" }, cr(91, "secret-scan", 11, link(101))];
  const s8 = await resolveMissingSuites("https://api.example", "o/r", sha, mixedLate, new Map(), "t", cutOff, async () => {}, new Map(), undefined, { wanted: new Set(["lint", "secret-scan"]) });
  assert.equal(s8.get("32"), "ci.yml");
  assert.equal(s8.get("11"), UNRESOLVED);
  const v8 = evaluate(["lint", "secret-scan"], attributeRuns(mixedLate, s8), new Map([["lint", "ci.yml"], ["secret-scan", "security.yml"]]));
  assert.deepEqual(v8.failed, ["lint=failure"]);
  assert.deepEqual(v8.pending, ["secret-scan"]);
  // Codex PR306-r2: a 200 whose body is not valid JSON is an answer, not a network error. It exits 2 at once and is
  // never retried into a later valid answer that could attribute the suite — for the direct read and the index reads.
  let bad = 0;
  const thenGood = async (url) => {
    if (++bad === 1) return { ok: true, status: 200, text: async () => "{not json" };
    return direct(url);
  };
  await assert.rejects(resolveMissingSuites("https://api.example", "o/r", sha, [cr(82, "secret-scan", 11, link(101))], new Map(), "t", thenGood, async () => {}), /workflow-run read returned an unexpected body/);
  assert.equal(bad, 1, "the malformed 200 was not retried");
  bad = 0;
  await assert.rejects(listRuns("https://api.example", "o/r", sha, "t", thenGood, async () => {}), /check-runs read returned an unexpected body/);
  bad = 0;
  await assert.rejects(listPrWorkflowRuns("https://api.example", "o/r", sha, "t", thenGood, async () => {}), /workflow-runs read returned an unexpected body/);
  assert.equal(bad, 1);
  // A body cut off mid-read (the transport fails while reading bytes) is still a retryable network error.
  let bodyCut = 0;
  const cutThenGood = async (url) => (++bodyCut === 1 ? { ok: true, status: 200, text: async () => { throw new TypeError("terminated"); } } : direct(url));
  const s9 = await resolveMissingSuites("https://api.example", "o/r", sha, [cr(83, "secret-scan", 11, link(101))], new Map(), "t", cutThenGood, async () => {});
  assert.equal(s9.get("11"), "security.yml");
  assert.equal(bodyCut, 2);
  // listRuns carries details_url so the run id can be read.
  const page = async () => ({ ok: true, status: 200, text: async () => JSON.stringify(({ total_count: 1, check_runs: [{ id: 1, name: "a", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 11 }, details_url: link(101) }] })) });
  assert.equal((await listRuns("https://api.example", "o/r", sha, "t", page, async () => {}))[0].details, link(101));
});
