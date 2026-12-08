// GI-3 (DEVOS-143): the Release merge path refuses unless CI is green, Codex PASSed and main is in the head,
// all on the PR's current head SHA, and merges pinned to that SHA (docs/modules/GI-3.md, AT1–AT11).
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKOFF_CAP_MS, CannotRun, DEFAULT_CONFIG, allStatuses, codexPass, backoffMs, githubClient, main, release, rulesetNames, rulesetPins } from "../release/merge.mjs";

const REPO = "kkarnati1980/devos";
const HEAD = "a".repeat(40);
const MAIN = "b".repeat(40);
const OLD = "d".repeat(40);
const TOKEN = "ghp_" + "X".repeat(36);
const WATCHER = { login: "kkarnati1980" };

// A fake GitHub. `state` is mutated per test; every request is recorded.
function fakeGitHub(over = {}) {
  const state = {
    pr: { number: 7, state: "open", draft: false, merged: false, changed_files: 1, base: { ref: "main" }, head: { sha: HEAD, repo: { full_name: REPO } } },
    files: [{ filename: "apps/api/src/x.ts", status: "modified" }],
    comments: [],
    checkRuns: [
      { name: "build", status: "completed", conclusion: "success" },
      { name: "floor-guard", status: "completed", conclusion: "success" },
      { name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" },
      { name: "e2e", status: "completed", conclusion: "skipped" },
    ],
    statuses: [{ context: "codex-review", state: "success", description: "Codex PASS (PR7-r2)", creator: WATCHER, updated_at: "2026-11-12T10:00:00Z" }],
    workflowRuns: [
      { id: 11, workflow_id: 1, name: "ci", run_number: 5, status: "completed", conclusion: "cancelled" },
      { id: 12, workflow_id: 1, name: "ci", run_number: 6, status: "completed", conclusion: "success" },
      { id: 13, workflow_id: 2, name: "db", run_number: 3, status: "completed", conclusion: "success" },
      { id: 14, workflow_id: 3, name: "ci-gate", path: ".github/workflows/ci-gate.yml", check_suite_id: 503, run_number: 1, status: "completed", conclusion: "success" },
    ],
    oldShaStatuses: [{ context: "codex-review", state: "success", description: "Codex PASS (PR7-r1)", creator: WATCHER }],
    mainSha: MAIN,
    compare: "ahead",
    mergeStatus: 200,
    ...over,
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    const path = url.replace("https://api.github.com", "");
    calls.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization, hasSignal: !!init.signal });
    const reply = (status, json) => ({ status, text: async () => JSON.stringify(json) });
    if (state.fail5xx && init.method === "GET" && state.fail5xx-- > 0) return reply(502, {});
    if (path === `/repos/${REPO}/pulls/7` && init.method === "GET") return reply(200, state.pr);
    if (path.startsWith(`/repos/${REPO}/commits/${HEAD}/check-runs`)) {
      const q = new URL(url).searchParams;
      const page = Number(q.get("page"));
      // GI-3b (Codex PR412-r1): as GitHub's default `filter=latest`, `latestHides` keeps only the newest run (highest id)
      // of each name; `filter=all` returns every run. Without `latestHides` every request sees every run.
      let list = state.checkRuns;
      if (state.latestHides && q.get("filter") === "latest") list = list.filter((c) => !list.some((o) => o.name === c.name && o.id > c.id));
      const slice = list.slice((page - 1) * 100, page * 100);
      return reply(200, { total_count: list.length, check_runs: slice });
    }
    const direct = /^\/repos\/kkarnati1980\/devos\/actions\/runs\/(\d+)$/.exec(path);
    if (direct && init.method === "GET" && state.directStatus) return reply(state.directStatus, { message: "no" });
    if (direct && init.method === "GET") return state.directRuns?.[direct[1]] ? reply(200, state.directRuns[direct[1]]) : reply(404, { message: "Not Found" });
    // DEVOS-212: as the real API: the list endpoint carries `creator`; the combined status does not.
    if (path.startsWith(`/repos/${REPO}/commits/${HEAD}/statuses`)) { const pg = Number(new URL(path, "https://x").searchParams.get("page") ?? 1); return reply(200, state.statuses.slice((pg - 1) * 100, pg * 100)); }
    if (path.startsWith(`/repos/${REPO}/commits/${HEAD}/status`)) return reply(200, { total_count: state.statuses.length, statuses: state.statuses.map(({ creator, ...rest }) => rest) });
    // DEVOS-212: as the real API: the list endpoint carries `creator`; the combined status does not.
    if (path.startsWith(`/repos/${REPO}/commits/${OLD}/statuses`)) { const pg = Number(new URL(path, "https://x").searchParams.get("page") ?? 1); return reply(200, state.oldShaStatuses.slice((pg - 1) * 100, pg * 100)); }
    if (path.startsWith(`/repos/${REPO}/commits/${OLD}/status`)) return reply(200, { total_count: 1, statuses: state.oldShaStatuses.map(({ creator, ...rest }) => rest) });
    if (path.startsWith(`/repos/${REPO}/actions/runs?head_sha=${HEAD}`)) return reply(200, { total_count: state.workflowRuns.length, workflow_runs: state.workflowRuns });
    if (path.startsWith(`/repos/${REPO}/pulls/7/files`)) {
      const page = Number(new URL(url).searchParams.get("page"));
      return reply(200, state.files.slice((page - 1) * 100, page * 100));
    }
    if (path.startsWith(`/repos/${REPO}/issues/7/comments`)) {
      const page = Number(new URL(url).searchParams.get("page"));
      return reply(200, state.comments.slice((page - 1) * 100, page * 100));
    }
    if (path === `/repos/${REPO}/git/ref/heads/main`) return reply(200, { object: { sha: state.mainSha } });
    if (path === `/repos/${REPO}/compare/${MAIN}...${HEAD}`) return reply(200, { status: state.compare });
    if (path === `/repos/${REPO}/pulls/7/merge` && init.method === "PUT") {
      if (state.putStatus) {
        if (state.putMerges) state.pr = { ...state.pr, merged: true, state: "closed", merge_commit_sha: "e".repeat(40) };
        return { status: state.putStatus, text: async () => state.putBody ?? "" };
      }
      if (state.putThrows) { if (state.putThrows === "merged") state.pr = { ...state.pr, merged: true, state: "closed", merge_commit_sha: "e".repeat(40) }; throw new TypeError("socket hang up"); }
      return state.mergeStatus === 200 ? reply(200, { merged: true, sha: "c".repeat(40) }) : reply(state.mergeStatus, { message: "Head branch was modified" });
    }
    return reply(404, { message: "not found" });
  };
  const sleeps = [];
  const sleep = async (ms) => { sleeps.push(ms); };
  // DEVOS-148: `netFailures` GETs fail with a network error before the fake answers (one client, one retry setting).
  let netFailures = over.netFailures ?? 0;
  const client = async (url, init) => {
    if (init.method === "GET" && netFailures-- > 0) throw new TypeError("fetch failed");
    return fetchImpl(url, init);
  };
  return { state, calls, fetchImpl, sleep, sleeps, gh: githubClient({ token: TOKEN, fetchImpl: client, retries: 2, sleep }) };
}

const run = (f, extra = {}) => release(f.gh, { repo: REPO, pr: 7, ...extra });
const merges = (f) => f.calls.filter((c) => c.method === "PUT");

test("AT1 all green: merges once, pinned to the evaluated head SHA, merge method merge", async () => {
  const f = fakeGitHub();
  const r = await run(f);
  assert.equal(r.code, 0);
  assert.deepEqual(merges(f).map((c) => c.body), [{ sha: HEAD, merge_method: "merge" }]);
});

test("AT2 no Codex PASS (missing, CHANGES_REQUESTED, pending, or a PASS labelled for another PR): refused, no merge", async () => {
  const cases = [
    [],
    [{ context: "codex-review", state: "failure", description: "Codex CHANGES_REQUESTED (PR7-r2)", creator: WATCHER }],
    [{ context: "codex-review", state: "pending", description: "runner busy", creator: WATCHER }],
    [{ context: "codex-review", state: "success", description: "Codex PASS (PR8-r1)", creator: WATCHER }],
    [{ context: "codex-review", state: "success", description: "looks fine", creator: WATCHER }],
    // A PASS forged by a workflow (GITHUB_TOKEN posts as github-actions[bot]) or with no creator is refused.
    [{ context: "codex-review", state: "success", description: "Codex PASS (PR7-r1)", creator: { login: "github-actions[bot]" } }],
    [{ context: "codex-review", state: "success", description: "Codex PASS (PR7-r1)" }],
  ];
  for (const statuses of cases) {
    const f = fakeGitHub({ statuses });
    const r = await run(f);
    assert.equal(r.code, 1, JSON.stringify(statuses));
    assert.equal(merges(f).length, 0);
  }
});

test("AT3 red or unfinished CI on the head SHA: refused for that result, no merge", async () => {
  // Codex PR412-r2: every fixture carries the green required checks (floor-guard, the in-suite ci-gate), and each
  // assertion names the CI result under test, so AT3 fails if Release stops judging ordinary CI.
  const required = fakeGitHub().state.checkRuns.filter((c) => c.name === "floor-guard" || c.name === "ci-gate");
  const ok = { name: "build", status: "completed", conclusion: "success" };
  assert.equal((await run(fakeGitHub({ checkRuns: [ok, ...required] }))).code, 0, "control: the required checks plus a green build merge");
  const cases = [
    [[{ name: "build", status: "completed", conclusion: "failure" }], /^check "build" concluded failure$/],
    [[ok, { name: "db", status: "in_progress", conclusion: null }], /^check "db" is in_progress$/],
    [[ok, { name: "db", status: "queued", conclusion: null }], /^check "db" is queued$/],
    [[{ name: "build", status: "completed", conclusion: "cancelled" }], /^check "build" concluded cancelled$/],
    [[{ name: "build", status: "completed", conclusion: "timed_out" }], /^check "build" concluded timed_out$/],
    [[{ name: "build", status: "completed", conclusion: "action_required" }], /^check "build" concluded action_required$/],
  ];
  for (const [extra, why] of cases) {
    const f = fakeGitHub({ checkRuns: [...extra, ...required] });
    const r = await run(f);
    assert.equal(r.code, 1, JSON.stringify(extra));
    assert.ok(r.reasons.some((x) => why.test(x)), `${why}: ${r.reasons.join("; ")}`);
    assert.equal(merges(f).length, 0);
  }
  for (const [checkRuns, why] of [[[], /^no CI check runs on the head SHA$/], [[{ name: "e2e", status: "completed", conclusion: "skipped" }], /^no CI check run succeeded$/]]) {
    const f = fakeGitHub({ checkRuns });
    const r = await run(f);
    assert.equal(r.code, 1, JSON.stringify(checkRuns));
    assert.ok(r.reasons.some((x) => why.test(x)), `${why}: ${r.reasons.join("; ")}`);
    assert.equal(merges(f).length, 0);
  }
});

test("AT3b the latest run of a workflow still queued, running or failed refuses; a superseded cancelled run does not", async () => {
  for (const [status, conclusion] of [["queued", null], ["in_progress", null], ["completed", "failure"], ["completed", "cancelled"]]) {
    const runs = [...fakeGitHub().state.workflowRuns, { id: 14, workflow_id: 2, name: "db", run_number: 4, status, conclusion }];
    const f = fakeGitHub({ workflowRuns: runs });
    assert.equal((await run(f)).code, 1, `${status}/${conclusion}`);
    assert.equal(merges(f).length, 0);
  }
  assert.equal((await run(fakeGitHub())).code, 0, "ci run 5 (cancelled) is superseded by run 6 (success)");
  const rerun = [{ id: 11, workflow_id: 1, name: "ci", run_number: 6, run_attempt: 1, status: "completed", conclusion: "failure" },
    { id: 11, workflow_id: 1, name: "ci", run_number: 6, run_attempt: 2, status: "completed", conclusion: "success" },
    { id: 14, workflow_id: 3, name: "ci-gate", path: ".github/workflows/ci-gate.yml", check_suite_id: 503, run_number: 1, status: "completed", conclusion: "success" }]; // GI-3b: the aggregator's own run
  assert.equal((await run(fakeGitHub({ workflowRuns: rerun }))).code, 0, "a successful re-run attempt supersedes the failed attempt");
});

test("AT4 main not an ancestor of the head (behind or diverged): refused, no merge", async () => {
  for (const compare of ["behind", "diverged"]) {
    const f = fakeGitHub({ compare });
    const r = await run(f);
    assert.equal(r.code, 1);
    assert.match(r.reasons.join("\n"), /not in the head/);
    assert.equal(merges(f).length, 0);
  }
});

test("AT5 GC5: a commit after the PASS voids it — the head moved between check and merge, GitHub 409, refused", async () => {
  const f = fakeGitHub({ mergeStatus: 409 });
  const r = await run(f);
  assert.equal(r.code, 1);
  assert.match(r.reasons[0], /head moved/);
  assert.equal(merges(f).length, 1, "the merge PUT is never retried");
  // And a PASS that only exists on the old SHA does not count for the new head: statuses are read per head SHA.
  assert.ok(f.calls.some((c) => c.path.startsWith(`/repos/${REPO}/commits/${HEAD}/statuses?`)));
  // The PASS sits on the old SHA; the PR's head is a new commit with no review yet: refused, and the old SHA is never read.
  const g = fakeGitHub({ statuses: [] });
  const r2 = await run(g);
  assert.equal(r2.code, 1);
  assert.match(r2.reasons.join("\n"), /no codex-review status/);
  assert.ok(!g.calls.some((c) => c.path.includes(OLD)));
  assert.equal(merges(g).length, 0);
});

test("AT5b a merge PUT that fails in flight is read back: merged → exit 0; not merged → exit 2; never retried", async () => {
  const log = () => {};
  const f = fakeGitHub({ putThrows: "merged" });
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: f.fetchImpl, log }), 0);
  assert.equal(merges(f).length, 1);
  const g = fakeGitHub({ putThrows: "lost" });
  const out = [];
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: g.fetchImpl, log: (l) => out.push(l) }), 2);
  assert.equal(merges(g).length, 1);
  assert.match(out.join("\n"), /not merged/);
});

test("AT10 GI-3b: required-checks.json mirrors the main ruleset exactly, and the Release script enforces every entry", () => {
  const listed = DEFAULT_CONFIG.rulesetRequiredChecks;
  assert.ok(Array.isArray(listed), "required-checks.json records the ruleset's required checks");
  // Ruleset 28391256 as read on 2026-12-07 (ADR-0015): codex-review from any source, ci-gate from GitHub Actions (15368).
  assert.deepEqual(listed, [{ context: "codex-review", integrationId: null }, { context: "ci-gate", integrationId: 15368 }], "the recorded list is the ruleset's list, nothing dropped");
  const names = rulesetNames(DEFAULT_CONFIG);
  assert.equal(new Set(names).size, names.length, "no duplicates");
  for (const name of names) {
    assert.ok(name === DEFAULT_CONFIG.codexContext || DEFAULT_CONFIG.requiredCheckRuns.includes(name), `${name} is required by the ruleset but not enforced by merge.mjs`);
  }
  assert.deepEqual([...rulesetPins(DEFAULT_CONFIG)], [["ci-gate", 15368]], "only ci-gate is pinned to an app");
});

test("AT11 GI-3b: a ruleset-pinned check counts only from its app (Codex PR409-r1)", async () => {
  const green = (over) => [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "floor-guard", status: "completed", conclusion: "success" },
    over,
  ];
  // The impostors sit in ci-gate.yml's own suite (503), so the pin in the required-check loop is what refuses them.
  let f = fakeGitHub({ checkRuns: green({ name: "ci-gate", app: { id: 999 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" }) });
  let r = await run(f);
  assert.equal(r.code, 1, "a ci-gate success from another app does not count");
  assert.ok(r.reasons.some((x) => x.includes('required check "ci-gate" has not reported on the head SHA from app 15368')), r.reasons.join("; "));
  assert.equal(merges(f).length, 0);
  f = fakeGitHub({ checkRuns: green({ name: "ci-gate", check_suite: { id: 503 }, status: "completed", conclusion: "success" }) });
  r = await run(f);
  assert.equal(r.code, 1, "a ci-gate success with no app does not count");
  assert.ok(r.reasons.some((x) => x.includes('required check "ci-gate" has not reported on the head SHA from app 15368')), r.reasons.join("; "));
  f = fakeGitHub({ checkRuns: [...green({ name: "ci-gate", app: { id: 999 }, status: "completed", conclusion: "success" }), { name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" }] });
  assert.equal((await run(f)).code, 0, "the GitHub Actions ci-gate counts");
  // Codex PR409-r2: app 15368 is every Actions workflow, so the aggregator's own workflow run must exist and be green.
  const others = fakeGitHub().state.workflowRuns.filter((w) => w.path !== ".github/workflows/ci-gate.yml");
  f = fakeGitHub({ workflowRuns: [...others, { id: 20, workflow_id: 9, name: "ci-gate", path: ".github/workflows/impostor.yml", run_number: 1, status: "completed", conclusion: "success" }] });
  r = await run(f);
  assert.equal(r.code, 1, "a pinned ci-gate check with no run of ci-gate.yml refuses (a same-named job in another workflow)");
  assert.ok(r.reasons.some((x) => x.includes("aggregator workflow .github/workflows/ci-gate.yml has no successful latest run")), r.reasons.join("; "));
  assert.equal(merges(f).length, 0);
  for (const conclusion of ["neutral", "skipped"]) {
    f = fakeGitHub({ workflowRuns: [...others, { id: 21, workflow_id: 3, name: "ci-gate", path: ".github/workflows/ci-gate.yml", check_suite_id: 503, run_number: 1, status: "completed", conclusion }] });
    r = await run(f);
    assert.equal(r.code, 1, `a ci-gate.yml run that concluded ${conclusion} does not prove the aggregator`);
    assert.ok(r.reasons.some((x) => x.includes("aggregator workflow .github/workflows/ci-gate.yml has no successful latest run")), r.reasons.join("; "));
  }
  // Codex PR409-r3: the check and the run are bound by check suite. ci-gate.yml succeeds, but the only successful pinned
  // ci-gate check run belongs to another workflow's suite (or carries no suite): refused, whatever its app.
  const ownRun = fakeGitHub().state.workflowRuns;
  const impostorCheck = (suite) => ({ name: "ci-gate", app: { id: 15368 }, ...(suite === undefined ? {} : { check_suite: { id: suite } }), status: "completed", conclusion: "success" });
  for (const [suite, why] of [[777, "from another workflow's check suite"], [undefined, "with no check suite"], ["503", "with a non-integer suite id"]]) {
    f = fakeGitHub({ checkRuns: green(impostorCheck(suite)), workflowRuns: [...ownRun, { id: 22, workflow_id: 9, name: "impostor", path: ".github/workflows/impostor.yml", check_suite_id: 777, run_number: 1, status: "completed", conclusion: "success" }] });
    r = await run(f);
    assert.equal(r.code, 1, `a green ci-gate.yml run and a pinned ci-gate check ${why} refuse`);
    assert.ok(r.reasons.some((x) => x.includes('no successful "ci-gate" check run belongs to .github/workflows/ci-gate.yml run 14')), r.reasons.join("; "));
    assert.equal(merges(f).length, 0);
  }
  // A ci-gate.yml run without a suite id proves nothing either, even when the check also has none.
  f = fakeGitHub({ checkRuns: green(impostorCheck(undefined)), workflowRuns: ownRun.map((w) => (w.id === 14 ? { ...w, check_suite_id: undefined } : w)) });
  assert.equal((await run(f)).code, 1, "a missing suite id on both sides never matches");
  // The aggregator's own check in its suite counts, even beside a same-named check from another workflow's suite.
  const impostorRun = { id: 22, workflow_id: 9, name: "impostor", path: ".github/workflows/impostor.yml", check_suite_id: 777, run_number: 1, status: "completed", conclusion: "success" };
  const withImpostor = [...ownRun, impostorRun];
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(777)), impostorCheck(503)], workflowRuns: withImpostor });
  assert.equal((await run(f)).code, 0, "the ci-gate check run inside ci-gate.yml's suite proves the aggregator");
  // The check inside the suite must also come from the pinned app: an app-999 check in suite 503 beside a pinned check
  // from another suite proves nothing.
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(777)), { ...impostorCheck(503), app: { id: 999 } }] });
  assert.equal((await run(f)).code, 1, "the in-suite ci-gate check must come from the pinned app");
  // The in-suite check must be a success: a skipped (or neutral) one, listed after a green pinned impostor, refuses.
  for (const conclusion of ["skipped", "neutral"]) {
    f = fakeGitHub({ checkRuns: [...green(impostorCheck(777)), { ...impostorCheck(503), conclusion }] });
    r = await run(f);
    assert.equal(r.code, 1, `a ${conclusion} ci-gate check in ci-gate.yml's suite does not prove the aggregator`);
    assert.ok(r.reasons.some((x) => x.includes('no successful "ci-gate" check run belongs to .github/workflows/ci-gate.yml run 14')), r.reasons.join("; "));
  }
  // Codex PR412-r1 (1): a newer same-named check in another suite, which GitHub's default `filter=latest` returns instead
  // of the aggregator's own, hides nothing: the aggregator's checks are read with `filter=all`.
  const genuine = { id: 100, ...impostorCheck(503) };
  const newerImpostor = { id: 200, ...impostorCheck(777) };
  f = fakeGitHub({ latestHides: true, checkRuns: [...green(newerImpostor), genuine], workflowRuns: withImpostor });
  r = await run(f);
  assert.equal(r.code, 0, `the in-suite ci-gate counts though filter=latest hides it: ${r.reasons.join("; ")}`);
  assert.ok(f.calls.some((c) => c.path.includes("check-runs?check_name=ci-gate&filter=all")), "the aggregator's check runs are read with filter=all");
  // Codex PR412-r1 (2): a skipped or neutral same-named check from another suite, listed first, does not decide the
  // required check: the in-suite one does, so the head passes.
  for (const conclusion of ["skipped", "neutral"]) {
    f = fakeGitHub({ checkRuns: [...green({ ...impostorCheck(777), conclusion }), impostorCheck(503)], workflowRuns: withImpostor });
    r = await run(f);
    assert.equal(r.code, 0, `a ${conclusion} impostor listed first does not refuse: ${r.reasons.join("; ")}`);
  }
  // Codex PR412-r1 (3): the head_sha index does not list ci-gate.yml's run yet. The run is read directly from the
  // check run's details_url and counts only when it is ci-gate.yml's run for this SHA in the check's suite.
  const noIndex = ownRun.filter((w) => w.path !== ".github/workflows/ci-gate.yml");
  const linked = { ...impostorCheck(503), id: 101, details_url: `https://github.com/${REPO}/actions/runs/14/job/9` };
  const run14 = { id: 14, path: ".github/workflows/ci-gate.yml", head_sha: HEAD, check_suite_id: 503, status: "completed", conclusion: "success" };
  f = fakeGitHub({ workflowRuns: noIndex, checkRuns: green(linked), directRuns: { 14: run14 } });
  r = await run(f);
  assert.equal(r.code, 0, `a lagging index is bridged by a direct read: ${r.reasons.join("; ")}`);
  assert.ok(f.calls.some((c) => c.path === `/repos/${REPO}/actions/runs/14`), "the run was read directly");
  for (const [bad, why] of [[{ check_suite_id: 777 }, "another suite"], [{ head_sha: MAIN }, "another SHA"], [{ path: ".github/workflows/impostor.yml" }, "another workflow file"], [{ conclusion: "failure" }, "a failed run"]]) {
    f = fakeGitHub({ workflowRuns: noIndex, checkRuns: green(linked), directRuns: { 14: { ...run14, ...bad } } });
    assert.equal((await run(f)).code, 1, `a directly read run of ${why} does not prove the aggregator`);
  }
  f = fakeGitHub({ workflowRuns: noIndex, checkRuns: green(linked) });
  r = await run(f);
  assert.equal(r.code, 1, "a 404 on the direct read leaves the run unresolved: refused, not guessed");
  assert.ok(r.reasons.some((x) => x.includes("aggregator workflow .github/workflows/ci-gate.yml has no successful latest run")), r.reasons.join("; "));
  // Any other failed direct read cannot run: exit 2, never a merge.
  for (const directStatus of [403, 502]) {
    f = fakeGitHub({ workflowRuns: noIndex, checkRuns: green(linked), directStatus });
    await assert.rejects(run(f), (e) => e instanceof CannotRun && e.message.includes(`HTTP ${directStatus}`), `a direct read answered ${directStatus} cannot run (main exits 2)`);
    assert.equal(merges(f).length, 0);
  }
  // An index path with an @ref suffix is the same file.
  f = fakeGitHub({ workflowRuns: ownRun.map((w) => (w.id === 14 ? { ...w, path: ".github/workflows/ci-gate.yml@refs/pull/7/merge" } : w)) });
  assert.equal((await run(f)).code, 0, "an @ref suffix on the indexed run's path is ignored");
  // Re-run attempts in one suite cost one direct read, so other suites' checks still fit in the 5-read limit.
  const attempts = Array.from({ length: 6 }, (_, i) => ({ ...impostorCheck(777), id: 300 + i, details_url: `https://github.com/${REPO}/actions/runs/22/job/${i}` }));
  f = fakeGitHub({ workflowRuns: noIndex, checkRuns: [...green(linked), ...attempts], directRuns: { 14: run14, 22: { id: 22, path: ".github/workflows/impostor.yml", head_sha: HEAD, check_suite_id: 777, status: "completed", conclusion: "success" } } });
  r = await run(f);
  assert.equal(r.code, 0, `one read per suite: ${r.reasons.join("; ")}`);
  assert.equal(f.calls.filter((c) => c.path === `/repos/${REPO}/actions/runs/22`).length, 1, "suite 777 is read once");
  f = fakeGitHub({ workflowRuns: noIndex, checkRuns: green({ ...linked, details_url: `https://github.com/other/repo/actions/runs/14/job/9` }), directRuns: { 14: run14 } });
  assert.equal((await run(f)).code, 1, "a details_url outside this repo is never read");
  // The newest in-suite check decides (a re-run in the same suite): an older success under a newer failure refuses.
  f = fakeGitHub({ checkRuns: [...green({ ...impostorCheck(503), id: 100 }), { ...impostorCheck(503), id: 101, conclusion: "failure" }] });
  r = await run(f);
  assert.equal(r.code, 1, "the newest ci-gate in the aggregator's suite decides");
  assert.ok(r.reasons.some((x) => x.includes('required check "ci-gate" is failure')), r.reasons.join("; "));
  // A red ci-gate check in the aggregator's own suite refuses, even beside a green impostor.
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(777)), { ...impostorCheck(503), conclusion: "failure" }] });
  assert.equal((await run(f)).code, 1, "a red ci-gate check in ci-gate.yml's suite refuses");
  // Codex PR412-r2 (high), design note "A check run's workflow run is read from GitHub's record of that run, never
  // inferred from the index". The index lists ci-gate.yml run 14 (run_number 1, green); a pinned ci-gate check in a newer
  // suite 504 is not indexed yet. Its run is read directly, and the LATEST run decides.
  const UNRESOLVED = /check suite\(s\) 504 cannot be traced to their workflow run/;
  const newCheck = (conclusion = "success") => ({ ...impostorCheck(504), id: 400, conclusion, details_url: `https://github.com/${REPO}/actions/runs/15/job/1` });
  const run15 = (over = {}) => ({ id: 15, path: ".github/workflows/ci-gate.yml", head_sha: HEAD, check_suite_id: 504, run_number: 2, status: "completed", conclusion: "success", ...over });
  for (const [over, why] of [[{ status: "in_progress", conclusion: null }, "still running"], [{ conclusion: "failure" }, "failed"], [{ conclusion: "cancelled" }, "cancelled"]]) {
    f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), newCheck()], directRuns: { 15: run15(over) } });
    r = await run(f);
    assert.equal(r.code, 1, `an indexed older green run never stands in for a newer unindexed run that ${why}`);
    assert.ok(r.reasons.some((x) => x.includes("aggregator workflow .github/workflows/ci-gate.yml has no successful latest run")), r.reasons.join("; "));
    assert.ok(f.calls.some((c) => c.path === `/repos/${REPO}/actions/runs/15`), "the newer suite's run was read directly although the index lists a ci-gate.yml run");
    assert.equal(merges(f).length, 0);
  }
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), newCheck()], directRuns: { 15: run15() } });
  r = await run(f);
  assert.equal(r.code, 0, `the newer run, green with its green in-suite check, decides: ${r.reasons.join("; ")}`);
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), newCheck("failure")], directRuns: { 15: run15() } });
  r = await run(f);
  assert.equal(r.code, 1, "the newer run's own ci-gate check decides, not the older suite's green one");
  assert.ok(r.reasons.some((x) => x.includes('required check "ci-gate" is failure')), r.reasons.join("; "));
  // A newer suite that cannot be resolved (a 404, a record for another suite or SHA, no link, no suite id) refuses,
  // even with an older green run indexed or read: it may be a newer run of ci-gate.yml.
  for (const [checkOver, direct, why] of [
    [{}, {}, "a 404"],
    [{}, { 15: run15({ check_suite_id: 999 }) }, "a record naming another suite"],
    [{}, { 15: run15({ head_sha: MAIN }) }, "a record for another SHA"],
    [{ details_url: undefined }, { 15: run15() }, "no link"],
    [{ details_url: `https://github.com/other/repo/actions/runs/15/job/1` }, { 15: run15() }, "a link outside this repo"],
  ]) {
    f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), { ...newCheck(), ...checkOver }], directRuns: direct });
    r = await run(f);
    assert.equal(r.code, 1, `an unresolved newer suite (${why}) refuses`);
    assert.ok(r.reasons.some((x) => UNRESOLVED.test(x)), `${why}: ${r.reasons.join("; ")}`);
    assert.equal(merges(f).length, 0);
  }
  // No index entry at all: the newer suite 404s and the older suite resolves green; the older run never stands in.
  f = fakeGitHub({ workflowRuns: noIndex, checkRuns: [...green(linked), newCheck()], directRuns: { 14: run14 } });
  r = await run(f);
  assert.equal(r.code, 1, "an older directly read green run never stands in for an unresolved newer suite");
  assert.ok(r.reasons.some((x) => UNRESOLVED.test(x)), r.reasons.join("; "));
  // A pinned ci-gate check from an unindexed suite with no suite id is unresolved too.
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), impostorCheck(undefined)] });
  r = await run(f);
  assert.equal(r.code, 1, "a pinned ci-gate check with no suite id refuses");
  assert.ok(r.reasons.some((x) => x.includes('check suite(s) (no suite id, "ci-gate") cannot be traced')), r.reasons.join("; "));
  // At most 5 direct reads per evaluation; a sixth unindexed suite stays unresolved, so the head is refused, never guessed.
  const many = Array.from({ length: 6 }, (_, i) => ({ ...impostorCheck(600 + i), id: 500 + i, details_url: `https://github.com/${REPO}/actions/runs/${60 + i}/job/1` }));
  const manyRuns = Object.fromEntries(many.map((c, i) => [60 + i, { id: 60 + i, path: ".github/workflows/impostor.yml", head_sha: HEAD, check_suite_id: 600 + i, status: "completed", conclusion: "success" }]));
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), ...many], directRuns: manyRuns });
  r = await run(f);
  assert.equal(r.code, 1, "beyond the read limit a suite is unresolved");
  assert.equal(f.calls.filter((c) => /\/actions\/runs\/\d+$/.test(c.path)).length, 5, "exactly 5 direct reads");
  assert.ok(r.reasons.some((x) => x.includes("cannot be traced")), r.reasons.join("; "));
  // Pre-review (PR412 r3): a newer ci-gate.yml run whose ci-gate job has not posted yet is seen through its earlier job
  // (kk-answers, from the same app): it is the latest run, still running, so the older green run never decides.
  const kkAnswers = { name: "kk-answers", app: { id: 15368 }, check_suite: { id: 504 }, id: 401, status: "completed", conclusion: "success", details_url: `https://github.com/${REPO}/actions/runs/15/job/2` };
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), kkAnswers], directRuns: { 15: run15({ status: "in_progress", conclusion: null }) } });
  r = await run(f);
  assert.equal(r.code, 1, "a newer ci-gate.yml run seen only through its kk-answers check refuses while it runs");
  assert.ok(r.reasons.some((x) => x.includes("aggregator workflow .github/workflows/ci-gate.yml has no successful latest run")), r.reasons.join("; "));
  f = fakeGitHub({ checkRuns: [...green(impostorCheck(503)), kkAnswers] });
  r = await run(f);
  assert.equal(r.code, 1, "an unresolved suite holding only another job of the pinned app refuses");
  assert.ok(r.reasons.some((x) => UNRESOLVED.test(x)), r.reasons.join("; "));
  // Only an @refs suffix is dropped: a run of a file named ci-gate.yml@x.yml is not the aggregator.
  f = fakeGitHub({ workflowRuns: [...noIndex, { id: 30, workflow_id: 9, name: "ci-gate", path: ".github/workflows/ci-gate.yml@x.yml", check_suite_id: 503, run_number: 1, status: "completed", conclusion: "success" }] });
  r = await run(f);
  assert.equal(r.code, 1, "ci-gate.yml@x.yml is another file");
  assert.ok(r.reasons.some((x) => x.includes("aggregator workflow .github/workflows/ci-gate.yml has no successful latest run")), r.reasons.join("; "));
  // A realistic green head: every job is a GitHub Actions check (app 15368) in an indexed suite. All are traced through
  // the index, with no direct read; and an ordinary red job (build) never spends a direct read, even when its suite lags.
  const actions = (name, suite, conclusion = "success") => ({ name, app: { id: 15368 }, check_suite: { id: suite }, status: "completed", conclusion, details_url: `https://github.com/${REPO}/actions/runs/${suite}/job/1` });
  const realChecks = [actions("build", 701), actions("floor-guard", 702), actions("kk-answers", 503), impostorCheck(503)];
  const realRuns = [...ownRun, { id: 701, workflow_id: 7, name: "ci", path: ".github/workflows/ci.yml", check_suite_id: 701, run_number: 1, status: "completed", conclusion: "success" },
    { id: 702, workflow_id: 8, name: "floor-guard", path: ".github/workflows/floor-guard.yml", check_suite_id: 702, run_number: 1, status: "completed", conclusion: "success" }];
  f = fakeGitHub({ checkRuns: realChecks, workflowRuns: realRuns });
  r = await run(f);
  assert.equal(r.code, 0, `a green head of Actions jobs passes: ${r.reasons.join("; ")}`);
  assert.equal(f.calls.filter((c) => /\/actions\/runs\/\d+$/.test(c.path)).length, 0, "an up-to-date index needs no direct read");
  f = fakeGitHub({ checkRuns: [actions("build", 701, "failure"), ...realChecks.slice(1)], workflowRuns: realRuns });
  r = await run(f);
  assert.equal(r.code, 1, "a red build refuses");
  assert.ok(r.reasons.some((x) => /^check "build" concluded failure$/.test(x)), r.reasons.join("; "));
  assert.equal(f.calls.filter((c) => /\/actions\/runs\/\d+$/.test(c.path)).length, 0, "no direct read for an indexed red build");
});

test("AT6 a required check run (e.g. the CI aggregator or floor guard once listed) must report success", async () => {
  // A config requiring only the floor guard; its ruleset mirror drops ci-gate too, as AT10 keeps the two in step.
  const config = { ...DEFAULT_CONFIG, requiredCheckRuns: ["floor-guard"], rulesetRequiredChecks: [{ context: "codex-review", integrationId: null }] };
  assert.deepEqual(DEFAULT_CONFIG.requiredCheckRuns, ["floor-guard", "ci-gate"], "GI-1b: the floor guard is a required check; GI-3b: so is the ci-gate aggregator (ruleset 28391256)");
  const noGate = fakeGitHub({ checkRuns: [{ name: "build", status: "completed", conclusion: "success" }, { name: "floor-guard", status: "completed", conclusion: "success" }] });
  const noGateR = await run(noGate);
  assert.equal(noGateR.code, 1, "GI-3b: a head without a ci-gate check run is refused under the default config");
  assert.ok(noGateR.reasons.some((x) => x.includes('required check "ci-gate" has not reported on the head SHA from app 15368')), noGateR.reasons.join("; "));
  let f = fakeGitHub({ checkRuns: [{ name: "build", status: "completed", conclusion: "success" }] });
  assert.equal((await run(f, { config })).code, 1, "missing required check");
  f = fakeGitHub({ checkRuns: [{ name: "build", status: "completed", conclusion: "success" }, { name: "floor-guard", status: "completed", conclusion: "skipped" }] });
  assert.equal((await run(f, { config })).code, 1, "a skipped required check is not success");
  f = fakeGitHub({ checkRuns: [{ name: "build", status: "completed", conclusion: "success" }, { name: "floor-guard", status: "completed", conclusion: "success" }] });
  assert.equal((await run(f, { config })).code, 0);
});

test("AT7 not open, draft, wrong base, fork head, or another failing status: refused", async () => {
  const base = fakeGitHub().state.pr;
  const prs = [
    { ...base, state: "closed" },
    { ...base, draft: true },
    { ...base, base: { ref: "dev" } },
    { ...base, head: { sha: HEAD, repo: { full_name: "someone/devos" } } },
    { ...base, head: { sha: HEAD, repo: null } },
  ];
  for (const pr of prs) {
    const f = fakeGitHub({ pr });
    assert.equal((await run(f)).code, 1, JSON.stringify(pr));
    assert.equal(merges(f).length, 0);
  }
  for (const state of ["failure", "error", "pending"]) {
    const f = fakeGitHub({ statuses: [...fakeGitHub().state.statuses, { context: "other", state }] });
    assert.equal((await run(f)).code, 1, state);
  }
});

test("AT8 --dry-run never merges; paginated check runs beyond page 1 are judged", async () => {
  const f = fakeGitHub();
  assert.equal((await run(f, { dryRun: true })).code, 0);
  assert.equal(merges(f).length, 0);
  const many = Array.from({ length: 150 }, (_, i) => ({ name: `job${i}`, status: "completed", conclusion: "success" }));
  many[0] = { name: "floor-guard", status: "completed", conclusion: "success" };
  many[1] = { name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" };
  const ok = fakeGitHub({ checkRuns: many.slice() });
  assert.equal((await run(ok, { dryRun: true })).code, 0, "150 green runs over two pages pass");
  many[140] = { name: "job140", status: "completed", conclusion: "failure" };
  const g = fakeGitHub({ checkRuns: many });
  assert.equal((await run(g)).code, 1, "a failure on page 2 is seen");
});

test("AT9 cannot run → exit 2, never a merge; the token never appears in output; every call has a timeout; GETs retry 5xx", async () => {
  const out = [];
  const log = (l) => out.push(l);
  assert.equal(await main([], { env: { GH_TOKEN: TOKEN }, log }), 2);
  assert.equal(await main(["7", "--repo", "bad repo"], { env: { GH_TOKEN: TOKEN }, log }), 2);
  assert.equal(await main(["7", "--repo", "../.."], { env: { GH_TOKEN: TOKEN }, log }), 2);
  const down = async () => { throw new TypeError("fetch failed"); };
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: down, log, sleep: async () => {} }), 2);
  const f = fakeGitHub({ fail5xx: 2 });
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: f.fetchImpl, log, sleep: f.sleep }), 0, "two 502s on GET are retried");
  assert.ok(f.calls.every((c) => c.hasSignal), "every call carries a timeout signal");
  assert.ok(f.calls.every((c) => c.auth === `Bearer ${TOKEN}`));
  const g = fakeGitHub({ fail5xx: 9 });
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: g.fetchImpl, log, sleep: g.sleep }), 2);
  assert.equal(merges(g).length, 0);
  assert.ok(!out.join("\n").includes(TOKEN), "token never printed");
  assert.ok(out.some((l) => l.startsWith("MERGED PR #7")));
});

test("AT5c Codex PR67-r1: a 5xx or an unreadable 200 on the merge PUT is read back, never reported as a refusal or re-sent", async () => {
  const log = () => {};
  for (const [putStatus, putBody] of [[502, "{}"], [504, ""], [200, "<html>"], [200, "{}"]]) {
    const merged = fakeGitHub({ putStatus, putBody, putMerges: true });
    assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: merged.fetchImpl, log }), 0, `${putStatus} ${putBody}: merged → 0`);
    assert.equal(merges(merged).length, 1);
    const notMerged = fakeGitHub({ putStatus, putBody });
    assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: notMerged.fetchImpl, log }), 2, `${putStatus} ${putBody}: not merged → 2`);
    assert.equal(merges(notMerged).length, 1);
  }
  // A definite refusal (405 not mergeable, 409 head moved) stays exit 1 without a read-back merge claim.
  const refused = fakeGitHub({ putStatus: 405, putBody: JSON.stringify({ message: "Pull Request is not mergeable" }) });
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: refused.fetchImpl, log }), 1);
});

test("DEVOS-148 GET retries wait with bounded exponential backoff and jitter; the merge PUT never waits or retries", async () => {
  // Two 502s, then success: two waits, the first in [250, 500] ms, the second in [500, 1000] ms.
  const f = fakeGitHub({ fail5xx: 2 });
  assert.equal((await run(f)).code, 0);
  assert.equal(f.sleeps.length, 2);
  assert.ok(f.sleeps[0] >= 250 && f.sleeps[0] <= 500, `first wait ${f.sleeps[0]}`);
  assert.ok(f.sleeps[1] >= 500 && f.sleeps[1] <= 1000, `second wait ${f.sleeps[1]}`);
  assert.equal(merges(f).length, 1);
  // A run with no failures never waits.
  const ok = fakeGitHub();
  assert.equal((await run(ok)).code, 0);
  assert.deepEqual(ok.sleeps, []);
  // The PUT is not retried and does not wait, even when it fails in flight.
  const p = fakeGitHub({ putThrows: "merged" });
  assert.equal((await run(p)).code, 0, "read back as merged");
  assert.equal(merges(p).length, 1);
  assert.deepEqual(p.sleeps, []);
  // The schedule: exact bounds at jitter 0 and 1, capped, and a bad random source cannot escape the bounds.
  assert.deepEqual([1, 2, 3].map((a) => backoffMs(a, () => 0)), [250, 500, 1000]);
  assert.deepEqual([1, 2, 3].map((a) => backoffMs(a, () => 1)), [500, 1000, 2000]);
  assert.equal(backoffMs(30, () => 1), BACKOFF_CAP_MS);
  for (const r of [() => -5, () => 7, () => Number.NaN]) {
    const ms = backoffMs(1, r);
    assert.ok(ms >= 250 && ms <= 500, `bounded for ${r}`);
  }
});

test("DEVOS-148 a GET network error is retried after a backoff", async () => {
  const f = fakeGitHub({ netFailures: 1 });
  assert.equal((await release(f.gh, { repo: REPO, pr: 7 })).code, 0);
  assert.equal(f.sleeps.length, 1);
});

// DEVOS-212: allStatuses reads the list endpoint (it carries `creator`), page by page, and codexPass accepts the
// watcher's PASS read through it.
test("DEVOS-212: allStatuses pages the /statuses list and keeps creator; codexPass accepts the watcher's PASS", async () => {
  const pass = { context: "codex-review", state: "success", description: "Codex PASS (PR7-r1)", creator: { login: DEFAULT_CONFIG.codexCreator }, created_at: "2026-11-14T10:00:00Z" };
  const filler = Array.from({ length: 150 }, (_, i) => ({ context: `ci-${i}`, state: "success", creator: { login: "github-actions[bot]" }, created_at: "2026-11-14T09:00:00Z" }));
  const all = [pass, ...filler];
  const paths = [];
  const gh = { get: async (p) => { paths.push(p); const pg = Number(new URL(p, "https://x").searchParams.get("page")); return all.slice((pg - 1) * 100, pg * 100); } };
  const got = await allStatuses(gh, "o/r", "abc");
  assert.equal(got.length, 151);
  assert.deepEqual(paths, ["/repos/o/r/commits/abc/statuses?per_page=100&page=1", "/repos/o/r/commits/abc/statuses?per_page=100&page=2"]);
  assert.deepEqual(codexPass(got, 7), { passLabel: "PR7-r1", reasons: [] });
  // The combined-status shape (no creator) is still refused, and a non-list reply cannot be judged.
  assert.match(codexPass([{ ...pass, creator: undefined }], 7).reasons[0], /unknown account/);
  await assert.rejects(allStatuses({ get: async () => ({ statuses: [] }) }, "o/r", "abc"), CannotRun);
  // Exactly 2,000 statuses are judged; 2,001 are refused rather than judged in part.
  const pager = (n) => ({ get: async (p) => { const pg = Number(new URL(p, "https://x").searchParams.get("page")); return filler.concat(Array(n).fill(filler[0])).slice(0, n).slice((pg - 1) * 100, pg * 100); } });
  assert.equal((await allStatuses(pager(2000), "o/r", "abc")).length, 2000);
  await assert.rejects(allStatuses(pager(2001), "o/r", "abc"), /more than 2,000/);
});

test("K11 (DEVOS-239 part b) the CLI reads KK's answers from Linear with LINEAR_READ_KEY for the PR's issue; without the key it reads none and still judges", async () => {
  const LKEY = "test-linear-key-not-real";
  const SHA40 = HEAD;
  const g = fakeGitHub({ pr: { number: 7, state: "open", draft: false, merged: false, changed_files: 1, base: { ref: "main" }, body: "Fixes DEVOS-7", head: { sha: HEAD, ref: "kishore/devos-7-x", repo: { full_name: REPO } } } });
  const linear = [];
  const fetchImpl = async (url, init) => {
    if (url === "https://api.linear.app/graphql") {
      linear.push({ auth: init.headers.authorization, vars: JSON.parse(init.body).variables });
      const nodes = [{ body: `FLOOR-GUARD KK KEEP fg-9a5389ff38 a.yml:0 ${SHA40}`, url: "https://linear.app/kishoremb/issue/DEVOS-7#c", botActor: null, user: { id: "b9a2ca4d-b88b-4c7b-8526-fde8045b98f7" } }];
      return { status: 200, text: async () => JSON.stringify({ data: { issue: { comments: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } }) };
    }
    return g.fetchImpl(url, init);
  };
  const out = [];
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN, LINEAR_READ_KEY: LKEY }, fetchImpl, log: (l) => out.push(l) }), 0);
  assert.deepEqual(linear.map((c) => c.vars.id), ["DEVOS-7"]);
  assert.equal(linear[0].auth, LKEY);
  assert.match(out.join("\n"), /KK answers: 1 from DEVOS-7/);
  assert.ok(!out.join("\n").includes(LKEY), "the key is never logged");
  const h = fakeGitHub();
  const out2 = [];
  assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: h.fetchImpl, log: (l) => out2.push(l) }), 0);
  assert.match(out2.join("\n"), /KK answers: 0 from no issue \(none read: the PR names no DEVOS issue/);
});
