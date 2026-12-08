// GI-3 (DEVOS-143): the Release merge path refuses unless CI is green, Codex PASSed and main is in the head,
// all on the PR's current head SHA, and merges pinned to that SHA (docs/modules/GI-3.md, AT1–AT11).
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKOFF_CAP_MS, CannotRun, DEFAULT_CONFIG, allStatuses, codexPass, backoffMs, githubClient, main, release, rulesetNames, rulesetPins } from "../release/merge.mjs";
import { KEY_ENV as KK_KEY_ENV } from "../release/kk-source.mjs";

const REPO = "kkarnati1980/devos";
const HEAD = "a".repeat(40);
const MAIN = "b".repeat(40);
const OLD = "d".repeat(40);
const TOKEN = "ghp_" + "X".repeat(36);
const WATCHER = { login: "kkarnati1980" };

// A fake GitHub. `state` is mutated per test; every request is recorded.
function fakeGitHub(over = {}) {
  const state = {
    pr: { number: 7, state: "open", draft: false, merged: false, mergeable_state: "clean", changed_files: 1, base: { ref: "main" }, head: { sha: HEAD, repo: { full_name: REPO } } },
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
      // Codex PR414-r1: as GitHub's default `filter=latest`, `latestHides` keeps only the newest run (highest id) of each
      // name; `filter=all` returns every run. Without `latestHides` every request sees every run.
      // Codex PR417-r1: `checkRunsAll`, when set, is what the `filter=all` listing returns (the two reads disagree).
      let list = state.checkRunsAll && q.get("filter") === "all" ? state.checkRunsAll : state.checkRuns;
      // Codex PR417-r2: `checkRunsAllReply`, when set, is the raw reply of the `filter=all` listing (malformed or short).
      if (state.checkRunsAllReply && q.get("filter") === "all") return reply(200, state.checkRunsAllReply);
      // Design note "One listing reader" (Codex PR417-r3): `checkRunsAllPages[page - 1]`, when set, is the raw reply of
      // that page of the `filter=all` listing (a total that changes between pages, or more rows than the total).
      if (state.checkRunsAllPages && q.get("filter") === "all") return reply(200, state.checkRunsAllPages[page - 1] ?? { total_count: 0, check_runs: [] });
      // `checkRunsAllReads[n][page - 1]`, when set, is that page of the n-th whole read of the `filter=all` listing (the
      // listing shifts between two reads; the last read repeats).
      if (state.checkRunsAllReads && q.get("filter") === "all") {
        if (page === 1) state.allReadN = (state.allReadN ?? -1) + 1;
        const pages = state.checkRunsAllReads[Math.min(state.allReadN, state.checkRunsAllReads.length - 1)];
        return reply(200, pages[page - 1] ?? { total_count: 0, check_runs: [] });
      }
      if (state.latestHides && q.get("filter") === "latest") list = list.filter((c) => !list.some((o) => o.name === c.name && o.id > c.id));
      // Codex PR416-r2: as GitHub documents it, `filter=latest` by completed_at: a run that finished later hides the other.
      if (state.latestByCompleted && q.get("filter") === "latest") list = list.filter((c) => !list.some((o) => o.name === c.name && (o.completed_at ?? "") > (c.completed_at ?? "")));
      const slice = list.slice((page - 1) * 100, page * 100);
      return reply(200, { total_count: list.length, check_runs: slice });
    }
    // DEVOS-212: as the real API: the list endpoint carries `creator`; the combined status does not.
    if (path.startsWith(`/repos/${REPO}/commits/${HEAD}/statuses`)) { const pg = Number(new URL(path, "https://x").searchParams.get("page") ?? 1); return reply(200, state.statuses.slice((pg - 1) * 100, pg * 100)); }
    if (path.startsWith(`/repos/${REPO}/commits/${HEAD}/status`)) return reply(200, { total_count: state.statuses.length, statuses: state.statuses.map(({ creator, ...rest }) => rest) });
    // DEVOS-212: as the real API: the list endpoint carries `creator`; the combined status does not.
    if (path.startsWith(`/repos/${REPO}/commits/${OLD}/statuses`)) { const pg = Number(new URL(path, "https://x").searchParams.get("page") ?? 1); return reply(200, state.oldShaStatuses.slice((pg - 1) * 100, pg * 100)); }
    if (path.startsWith(`/repos/${REPO}/commits/${OLD}/status`)) return reply(200, { total_count: 1, statuses: state.oldShaStatuses.map(({ creator, ...rest }) => rest) });
    if (path.startsWith(`/repos/${REPO}/actions/runs?head_sha=${HEAD}`) && state.workflowRunsReply) return reply(200, state.workflowRunsReply);
    // `workflowRunsReads[n][page - 1]`, when set, is that page of the n-th whole read of the workflow-run listing.
    if (path.startsWith(`/repos/${REPO}/actions/runs?head_sha=${HEAD}`) && state.workflowRunsReads) {
      const pg = Number(new URL(url).searchParams.get("page"));
      if (pg === 1) state.wfReadN = (state.wfReadN ?? -1) + 1;
      const pages = state.workflowRunsReads[Math.min(state.wfReadN, state.workflowRunsReads.length - 1)];
      return reply(200, pages[pg - 1] ?? { total_count: 0, workflow_runs: [] });
    }
    if (path.startsWith(`/repos/${REPO}/actions/runs?head_sha=${HEAD}`) && state.workflowRunsPages) { const pg = Number(new URL(url).searchParams.get("page")); return reply(200, state.workflowRunsPages[pg - 1] ?? { total_count: 0, workflow_runs: [] }); }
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
  // Codex PR414-r2: a re-opened PR's superseded run left a cancelled pinned ci-gate in its old suite; the newer green
  // ci-gate decides, as the ruleset judges it.
  const reopened = [{ name: "build", status: "completed", conclusion: "success" }, { name: "floor-guard", status: "completed", conclusion: "success" },
    { id: 100, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 400 }, status: "completed", conclusion: "cancelled" },
    { id: 200, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" }];
  const ro = await run(fakeGitHub({ latestHides: true, checkRuns: reopened }));
  assert.equal(ro.code, 0, `a superseded cancelled pinned ci-gate does not block: ${ro.reasons.join("; ")}`);
  // Codex PR416-r1: `filter=latest` orders by completed_at, so the superseded run that finished cancelling after its
  // replacement can be the one it lists. The fake without `latestHides` lists both on every read; the newest by id decides.
  const late = await run(fakeGitHub({ checkRuns: reopened.map((c) => (c.id === 100 ? { ...c, completed_at: "2026-11-13T10:00:00Z" } : c.id === 200 ? { ...c, completed_at: "2026-11-13T09:00:00Z" } : c)) }));
  assert.equal(late.code, 0, `a superseded run listed by filter=latest does not block: ${late.reasons.join("; ")}`);
  // A same-named red ci-gate from another app is still judged by the general loop.
  const foreign = await run(fakeGitHub({ checkRuns: [...reopened.slice(0, 2), reopened[3], { id: 300, name: "ci-gate", app: { id: 999 }, status: "completed", conclusion: "failure" }] }));
  // Codex PR416-r2: when the accepted pinned replacement is the only success, "no CI check run succeeded" does not fire.
  const only = await run(fakeGitHub({ checkRuns: [{ name: "build", status: "completed", conclusion: "skipped" }, { name: "floor-guard", status: "completed", conclusion: "neutral" },
    { id: 100, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 400 }, completed_at: "2026-11-13T10:00:00Z", status: "completed", conclusion: "cancelled" },
    { id: 200, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, completed_at: "2026-11-13T09:00:00Z", status: "completed", conclusion: "success" }], latestByCompleted: true }));
  assert.ok(!only.reasons.includes("no CI check run succeeded"), only.reasons.join("; "));
  assert.ok(!only.reasons.some((x) => x.includes('"ci-gate"')), `the accepted replacement decides: ${only.reasons.join("; ")}`);
  assert.equal(foreign.code, 1, "another app's red ci-gate refuses");
  assert.ok(foreign.reasons.includes('check "ci-gate" concluded failure'), foreign.reasons.join("; "));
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

test("AT11 GI-3b: a ruleset-pinned check counts only from its app, and its newest run must succeed; eligibility is GitHub's, AT12 (Codex PR409-r1, PR414-r1, PR414-r2)", async () => {
  const green = (...over) => [
    { name: "build", status: "completed", conclusion: "success" },
    { name: "floor-guard", status: "completed", conclusion: "success" },
    ...over,
  ];
  const pinned = (over = {}) => ({ name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success", ...over });
  const PIN_MISSING = 'required check "ci-gate" has not reported on the head SHA from app 15368';
  let f = fakeGitHub({ checkRuns: green(pinned({ app: { id: 999 } })) });
  let r = await run(f);
  assert.equal(r.code, 1, "a ci-gate success from another app does not count");
  assert.ok(r.reasons.some((x) => x.includes(PIN_MISSING)), r.reasons.join("; "));
  assert.equal(merges(f).length, 0);
  f = fakeGitHub({ checkRuns: green(pinned({ app: undefined })) });
  r = await run(f);
  assert.equal(r.code, 1, "a ci-gate success with no app does not count");
  assert.ok(r.reasons.some((x) => x.includes(PIN_MISSING)), r.reasons.join("; "));
  f = fakeGitHub({ checkRuns: green(pinned({ app: { id: 999 } }), pinned()) });
  r = await run(f);
  assert.equal(r.code, 0, `the GitHub Actions ci-gate counts; another app's run is ignored: ${r.reasons.join("; ")}`);
  // Codex PR414-r2: the newest pinned run (highest id) decides, in any listing order and in any suite. A bad newest run
  // refuses; a bad older run, in this suite or another, is superseded. Read with `filter=all`, so `filter=latest` never chooses.
  for (const bad of [{ conclusion: "skipped" }, { conclusion: "neutral" }, { conclusion: "failure" }, { conclusion: "cancelled" }, { status: "in_progress", conclusion: null }]) {
    for (const order of ["first", "last"]) {
      for (const suite of [503, 777]) {
        const newer = pinned({ id: 300, check_suite: { id: suite }, ...bad });
        f = fakeGitHub({ latestHides: true, checkRuns: order === "first" ? green(newer, pinned({ id: 200 })) : green(pinned({ id: 200 }), newer) });
        r = await run(f);
        assert.equal(r.code, 1, `newest ${JSON.stringify(bad)} in suite ${suite}, listed ${order}`);
        assert.ok(r.reasons.includes(`required check "ci-gate" is ${bad.conclusion ?? "in_progress"}, not success`), r.reasons.join("; "));
        assert.equal(merges(f).length, 0);
        const older = pinned({ id: 100, check_suite: { id: suite }, ...bad });
        f = fakeGitHub({ latestHides: true, checkRuns: order === "first" ? green(older, pinned({ id: 200 })) : green(pinned({ id: 200 }), older) });
        r = await run(f);
        assert.equal(r.code, 0, `older ${JSON.stringify(bad)} in suite ${suite}, listed ${order}, is superseded: ${r.reasons.join("; ")}`);
        assert.ok(f.calls.some((c) => c.path.includes("check-runs?check_name=ci-gate&filter=all")), "read with filter=all");
      }
    }
  }
  // Runs that tie for newest (no ids) must all succeed: fail closed when the order cannot be known.
  f = fakeGitHub({ checkRuns: green(pinned(), pinned({ check_suite: { id: 777 }, conclusion: "skipped" })) });
  r = await run(f);
  assert.equal(r.code, 1, "two pinned runs with no id: both must succeed");
  assert.ok(r.reasons.includes('required check "ci-gate" is skipped, not success'), r.reasons.join("; "));
  // A pinned run with no id is never outranked by one with an id: it must succeed too.
  f = fakeGitHub({ checkRuns: green(pinned({ id: 200 }), pinned({ check_suite: { id: 777 }, conclusion: "neutral" })) });
  r = await run(f);
  assert.equal(r.code, 1, "a pinned run with no id beside a newer-id green one");
  assert.ok(r.reasons.includes('required check "ci-gate" is neutral, not success'), r.reasons.join("; "));
  // Another app's newer run never decides: the newest run *from the pinned app* does.
  f = fakeGitHub({ checkRuns: green(pinned({ id: 200, conclusion: "skipped" }), pinned({ id: 900, app: { id: 999 } })) });
  r = await run(f);
  assert.equal(r.code, 1, "another app's newer green ci-gate does not replace the pinned app's skipped one");
  assert.ok(r.reasons.includes('required check "ci-gate" is skipped, not success'), r.reasons.join("; "));
  // A realistic green head of GitHub Actions jobs merges, and Release reads no workflow run by id (it judges listings only).
  const actions = (name, suite) => ({ name, app: { id: 15368 }, check_suite: { id: suite }, status: "completed", conclusion: "success", details_url: `https://github.com/${REPO}/actions/runs/${suite}/job/1` });
  f = fakeGitHub({ checkRuns: [actions("build", 701), actions("floor-guard", 702), actions("kk-answers", 503), actions("ci-gate", 503)] });
  r = await run(f);
  assert.equal(r.code, 0, r.reasons.join("; "));
  assert.equal(f.calls.filter((c) => /\/actions\/runs\/\d+$/.test(c.path)).length, 0, "no direct run read");
});

test("AT12 GI-3b: GitHub's own verdict under the main ruleset decides eligibility; Release never rebuilds it (Codex PR414-r3)", async () => {
  const base = fakeGitHub().state.pr;
  for (const state of ["clean", "has_hooks", "unstable"]) {
    const r = await run(fakeGitHub({ pr: { ...base, mergeable_state: state } }));
    assert.equal(r.code, 0, `${state}: ${r.reasons.join("; ")}`);
  }
  // "unstable" (a non-required check or status not passing) is GitHub's verdict only on the ruleset: step 1 still refuses
  // the red non-required check itself.
  const unstable = fakeGitHub({ pr: { ...base, mergeable_state: "unstable" }, checkRuns: [...fakeGitHub().state.checkRuns, { name: "e2e", status: "completed", conclusion: "failure" }] });
  const ur = await run(unstable);
  assert.equal(ur.code, 1, "unstable with a red non-required check");
  assert.ok(ur.reasons.includes('check "e2e" concluded failure'), ur.reasons.join("; "));
  assert.equal(merges(unstable).length, 0);
  for (const state of ["blocked", "behind", "dirty", "draft", "something-new"]) {
    const f = fakeGitHub({ pr: { ...base, mergeable_state: state } });
    const r = await run(f);
    assert.equal(r.code, 1, state);
    assert.ok(r.reasons.includes(`GitHub reports the PR as "${state}" under the main ruleset (mergeable_state), not mergeable`), r.reasons.join("; "));
    assert.equal(merges(f).length, 0);
  }
  for (const state of ["unknown", null, undefined]) {
    const f = fakeGitHub({ pr: { ...base, mergeable_state: state } });
    const r = await run(f);
    assert.equal(r.code, 1, String(state));
    assert.ok(r.reasons.includes("GitHub has not computed whether the PR is mergeable yet (mergeable_state unknown); run again shortly"), r.reasons.join("; "));
    assert.equal(merges(f).length, 0);
  }
  // Codex PR416-r1: GitHub's refusal is returned before any further read, so a failing later endpoint cannot turn it into
  // "cannot run" (exit 2): blocked with a persistent 502 on check-runs is still exit 1 with the exact reason, dry run or not.
  // Codex PR416-r3: step 0 is decided from the first read alone, so with a Linear key set and a PR naming a DEVOS issue
  // the CLI still sends exactly one request (the PR read) to any host before it refuses; every other request fails.
  for (const extra of [["--dry-run"], []]) {
    for (const withLinear of [false, true]) {
      const pr = { ...base, mergeable_state: "blocked", ...(withLinear ? { body: "Fixes DEVOS-7", head: { ...base.head, ref: "kishore/devos-7-x" } } : {}) };
      const g = fakeGitHub({ pr });
      const requests = [];
      const broken = async (url, init) => {
        requests.push(`${init?.method ?? "GET"} ${String(url)}`);
        if (requests.length === 1 && /api\.github\.com\/repos\/[^/]+\/[^/]+\/pulls\/7$/.test(String(url))) return g.fetchImpl(url, init);
        return { status: 502, text: async () => "{}", json: async () => ({}) };
      };
      const out = [];
      const env = { GH_TOKEN: TOKEN, ...(withLinear ? { [KK_KEY_ENV]: "lin_test_key" } : {}) };
      assert.equal(await main(["7", ...extra], { env, fetchImpl: broken, log: (l) => out.push(l), sleep: async () => {} }), 1, `blocked, args ${extra}, linear ${withLinear}`);
      assert.ok(out.some((l) => l.includes('GitHub reports the PR as "blocked" under the main ruleset (mergeable_state), not mergeable')), out.join("\n"));
      assert.deepEqual(requests.length, 1, `exactly one request before the refusal: ${requests.join(", ")}`);
      assert.ok(!out.some((l) => l.startsWith("KK answers")), "Linear is not consulted before step 0 passes");
      assert.equal(merges(g).length, 0);
    }
  }
  // evaluate()'s own early return (Codex PR416-r1), for a library caller of release() without prData: one read, exit code 1.
  {
    const g = fakeGitHub({ pr: { ...base, mergeable_state: "blocked" } });
    const calls = [];
    const gh = { get: async (path) => { calls.push(path); if (calls.length === 1) return g.state.pr; throw new Error("later read fails"); },
      put: async () => { throw new Error("no merge"); } };
    const r = await release(gh, { repo: REPO, pr: 7 });
    assert.equal(r.code, 1);
    assert.deepEqual(r.reasons, ['GitHub reports the PR as "blocked" under the main ruleset (mergeable_state), not mergeable']);
    assert.equal(calls.length, 1, calls.join(", "));
  }
  // Codex PR417-r1: every step-0 reason is final. A closed, draft, wrong-base or fork-headed PR that GitHub reports "clean"
  // is refused from the first read alone: one request through the CLI (Linear key set), one read through release().
  const cleanRefusals = [
    [{ ...base, base: { ref: "dev" } }, "base is dev, not main"],
    [{ ...base, draft: true }, "PR is a draft"],
    [{ ...base, state: "closed" }, "PR is closed, not open"],
    [{ ...base, head: { ...base.head, repo: { full_name: "someone/fork" } } }, "head is in someone/fork, not kkarnati1980/devos"],
  ];
  for (const [pr, reason] of cleanRefusals) {
    const g = fakeGitHub({ pr: { ...pr, mergeable_state: "clean", body: "Fixes DEVOS-7" } });
    const requests = [];
    const broken = async (url, init) => {
      requests.push(String(url));
      if (requests.length === 1) return g.fetchImpl(url, init);
      return { status: 502, text: async () => "{}", json: async () => ({}) };
    };
    const out = [];
    assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN, [KK_KEY_ENV]: "lin_test_key" }, fetchImpl: broken, log: (l) => out.push(l), sleep: async () => {} }), 1, reason);
    assert.ok(out.some((l) => l.includes(reason)), out.join("\n"));
    assert.equal(requests.length, 1, `${reason}: ${requests.join(", ")}`);
    const calls = [];
    const gh = { get: async (path) => { calls.push(path); if (calls.length === 1) return g.state.pr; throw new Error("later read fails"); }, put: async () => { throw new Error("no merge"); } };
    const r = await release(gh, { repo: REPO, pr: 7 });
    assert.equal(r.code, 1, reason);
    assert.ok(r.reasons.includes(reason), r.reasons.join("; "));
    assert.equal(calls.length, 1, calls.join(", "));
  }
  // Codex PR417-r1: the CLI judges step 0 again on a PR read taken after its Linear lookup, so a PR retargeted during the
  // lookup (same head SHA) is refused and no merge is sent.
  // Codex PR417-r2: with a Linear key and a linked issue, the order is pinned: PR read, Linear, PR read; the PR is
  // retargeted while the Linear lookup is answered.
  {
    const g = fakeGitHub({ pr: { ...base, body: "Fixes DEVOS-7", head: { ...base.head, ref: "kishore/devos-7-x" } } });
    const order = [];
    const retarget = async (url, init) => {
      const u = String(url);
      if (u.startsWith("https://api.linear.app/")) {
        order.push("linear");
        g.state.pr = { ...g.state.pr, base: { ref: "release" } };
        return { status: 200, text: async () => JSON.stringify({ data: { issue: null } }), json: async () => ({ data: { issue: null } }) };
      }
      if (/\/pulls\/7$/.test(u) && init.method === "GET") order.push("pr");
      return g.fetchImpl(url, init);
    };
    const out = [];
    assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN, [KK_KEY_ENV]: "lin_test_key" }, fetchImpl: retarget, log: (l) => out.push(l), sleep: async () => {} }), 1);
    assert.ok(out.some((l) => l.includes("base is release, not main")), out.join("\n"));
    const firstLinear = order.indexOf("linear");
    assert.ok(order[0] === "pr" && firstLinear > 0 && order.lastIndexOf("pr") > firstLinear, `PR read, Linear, then PR read again: ${order.join(", ")}`);
    assert.equal(merges(g).length, 0);
  }
  // Codex PR414-r3: a green ci-gate that the ruleset does not count (a workflow_dispatch job, or one in a superseded suite)
  // is listed for the head and looks green to every listing Release reads; GitHub says "blocked", so Release refuses, and
  // the dry run does not report it ready.
  const ineligible = [{ name: "build", status: "completed", conclusion: "success" }, { name: "floor-guard", status: "completed", conclusion: "success" },
    { id: 900, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 990 }, status: "completed", conclusion: "success" }];
  for (const dryRun of [true, false]) {
    const f = fakeGitHub({ checkRuns: ineligible, pr: { ...base, mergeable_state: "blocked" } });
    const r = await run(f, { dryRun });
    assert.equal(r.code, 1, `dryRun=${dryRun}`);
    assert.deepEqual(r.reasons, ['GitHub reports the PR as "blocked" under the main ruleset (mergeable_state), not mergeable']);
    assert.equal(merges(f).length, 0);
  }
});

test("AT11 GI-3b: a newer failed pinned run seen in either listing is never hidden by the other (Codex PR417-r1)", async () => {
  const green = [{ name: "build", status: "completed", conclusion: "success" }, { name: "floor-guard", status: "completed", conclusion: "success" }];
  const older = { id: 901, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" };
  const newer = { id: 902, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 504 }, status: "completed", conclusion: "failure" };
  for (const dryRun of [true, false]) {
    // The general listing shows the newer failed run; the filter=all listing returns only the older success.
    const f = fakeGitHub({ checkRuns: [...green, newer], checkRunsAll: [...green, older] });
    const r = await run(f, { dryRun });
    assert.equal(r.code, 1, `dryRun=${dryRun}`);
    assert.ok(r.reasons.includes('required check "ci-gate" is failure, not success'), r.reasons.join("; "));
    assert.equal(merges(f).length, 0);
    // The other way round, too.
    const g = fakeGitHub({ checkRuns: [...green, older], checkRunsAll: [...green, older, newer] });
    const rg = await run(g, { dryRun });
    assert.equal(rg.code, 1);
    assert.equal(merges(g).length, 0);
    // The same run reported differently by the two reads must succeed in both.
    const h = fakeGitHub({ checkRuns: [...green, { ...older, conclusion: "cancelled" }], checkRunsAll: [...green, older] });
    const rh = await run(h, { dryRun });
    assert.equal(rh.code, 1);
    assert.equal(merges(h).length, 0);
  }
  // Codex PR417-r2: a malformed or short pinned listing is never judged as complete, so an older green ci-gate in the
  // general listing cannot stand in for it: cannot run (exit 2), no merge.
  for (const bad of [{ total_count: 1 }, { check_runs: [] }, { total_count: 3, check_runs: [] }, { total_count: "1", check_runs: [older] }]) {
    const f = fakeGitHub({ checkRuns: [...green, older], checkRunsAllReply: bad });
    const out = [];
    assert.equal(await main(["7"], { env: { GH_TOKEN: TOKEN }, fetchImpl: f.fetchImpl, log: (l) => out.push(l), sleep: async () => {} }), 2, JSON.stringify(bad));
    assert.ok(out.some((l) => l.startsWith("CANNOT RUN: check runs for")), out.join("\n"));
    assert.equal(merges(f).length, 0);
  }
  // Codex PR419-r2: a malformed row inside a well-formed listing is never dropped by the app and name filter: cannot run.
  for (const row of [{}, null, { name: "ci-gate" }, { status: "completed", conclusion: "success" }]) {
    const f = fakeGitHub({ checkRuns: [...green, older], checkRunsAllReply: { total_count: 1, check_runs: [row] } });
    const out = [];
    assert.equal(await main(["7", "--dry-run"], { env: { GH_TOKEN: TOKEN }, fetchImpl: f.fetchImpl, log: (l) => out.push(l), sleep: async () => {} }), 2, JSON.stringify(row));
    assert.ok(out.some((l) => l.startsWith("CANNOT RUN: check runs for")), out.join("\n"));
    assert.equal(merges(f).length, 0);
  }
  for (const row of [{}, { id: 1, status: "completed" }, { workflow_id: 1, status: "completed" }, { id: 10, workflow_id: 1, status: "completed", conclusion: "success" }, { id: 10, workflow_id: 1, run_number: 6, run_attempt: "2", status: "completed", conclusion: "success" }]) {
    const f = fakeGitHub({ workflowRunsReply: { total_count: 1, workflow_runs: [row] } });
    const out = [];
    assert.equal(await main(["7", "--dry-run"], { env: { GH_TOKEN: TOKEN }, fetchImpl: f.fetchImpl, log: (l) => out.push(l), sleep: async () => {} }), 2, JSON.stringify(row));
    assert.ok(out.some((l) => l.startsWith("CANNOT RUN: workflow runs for")), out.join("\n"));
  }
  // A newer ci-gate run with no app, or a string app id, in either listing refuses: it is never dropped by the app filter.
  for (const app of [undefined, { id: "15368" }, {}]) {
    const bad = { id: 950, name: "ci-gate", app, check_suite: { id: 505 }, status: "completed", conclusion: "failure" };
    for (const over of [{ checkRuns: [...green, older], checkRunsAll: [...green, older, bad] }, { checkRuns: [...green, older, bad], checkRunsAll: [...green, older] }]) {
      const f = fakeGitHub(over);
      const r = await run(f, { dryRun: true });
      assert.equal(r.code, 1, JSON.stringify(app));
      assert.ok(r.reasons.includes('required check "ci-gate" has a run with no app id; refusing to judge it'), r.reasons.join("; "));
    }
  }
  // Pre-review of PR417-r3: a malformed or short workflow-run listing is never judged as every workflow: cannot run, no merge.
  for (const bad of [{}, { total_count: 5, workflow_runs: [] }, { workflow_runs: [] }, { total_count: 0 }]) {
    const f = fakeGitHub({ workflowRunsReply: bad });
    const out = [];
    assert.equal(await main(["7", "--dry-run"], { env: { GH_TOKEN: TOKEN }, fetchImpl: f.fetchImpl, log: (l) => out.push(l), sleep: async () => {} }), 2, JSON.stringify(bad));
    assert.ok(out.some((l) => l.startsWith("CANNOT RUN: workflow runs for")), out.join("\n"));
    assert.equal(merges(f).length, 0);
  }
  // Both reads agreeing on a green newest run still merges.
  const ok = fakeGitHub({ checkRuns: [...green, older], checkRunsAll: [...green, older] });
  assert.equal((await run(ok)).code, 0);
});

test("AT8/AT11 one listing reader, one green predicate: a shifting or over-long listing cannot run; an unfinished pinned run is never green (Codex PR417-r3)", async () => {
  const green = [{ id: 801, name: "build", status: "completed", conclusion: "success" }, { id: 802, name: "floor-guard", status: "completed", conclusion: "success" }];
  const pinned = { id: 901, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" };
  const filler = Array.from({ length: 98 }, (_, i) => ({ id: 1000 + i, name: `job${i}`, status: "completed", conclusion: "success" }));
  const page1 = [...green, ...filler]; // 100 rows
  const cannot = async (f, prefix, label) => {
    const out = [];
    assert.equal(await main(["7", "--dry-run"], { env: { GH_TOKEN: TOKEN }, fetchImpl: f.fetchImpl, log: (l) => out.push(l), sleep: async () => {} }), 2, label);
    assert.ok(out.some((l) => l.startsWith(`CANNOT RUN: ${prefix}`)), `${label}: ${out.join("\n")}`);
    assert.equal(merges(f).length, 0);
  };
  // A total that shrinks between pages: page 1 claims 101 and returns 100; an empty page 2 claims 100.
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllPages: [{ total_count: 101, check_runs: page1 }, { total_count: 100, check_runs: [] }] }), "check runs for", "check runs: shrinking total");
  // A total that grows between pages, and more rows than the total claims.
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllPages: [{ total_count: 101, check_runs: page1 }, { total_count: 102, check_runs: [pinned] }] }), "check runs for", "check runs: growing total");
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllPages: [{ total_count: 1, check_runs: [pinned, { ...pinned, id: 902, conclusion: "failure" }] }] }), "check runs for", "check runs: over-long");
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllPages: [{ total_count: -1, check_runs: [] }] }), "check runs for", "check runs: negative total");
  // The workflow-run listing is read by the same reader.
  const wf = Array.from({ length: 100 }, (_, i) => ({ id: 2000 + i, workflow_id: 100 + i, name: `w${i}`, run_number: 1, status: "completed", conclusion: "success" }));
  await cannot(fakeGitHub({ workflowRunsPages: [{ total_count: 101, workflow_runs: wf }, { total_count: 100, workflow_runs: [] }] }), "workflow runs for", "workflow runs: shrinking total");
  await cannot(fakeGitHub({ workflowRunsPages: [{ total_count: 1, workflow_runs: wf.slice(0, 2) }] }), "workflow runs for", "workflow runs: over-long");
  // A paged listing is read twice and must not shift (pre-review): a row repeated across pages, a paged row without an
  // id, or a second read with other ids (a re-run replaced a row and it sorted later, so another row was never seen).
  const shifted = page1.slice();
  const moved = shifted.splice(50, 1)[0];
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllPages: [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [page1[99]] }] }), "check runs for", "check runs: repeated row");
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllPages: [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [{ ...pinned, id: undefined }] }] }), "check runs for", "check runs: paged row without id");
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllReads: [
    [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [{ ...moved, id: 5000, status: "in_progress", conclusion: null }] }],
    [{ total_count: 101, check_runs: [...shifted, pinned] }, { total_count: 101, check_runs: [{ ...moved, id: 5000, status: "in_progress", conclusion: null }] }],
  ] }), "check runs for", "check runs: changed between reads");
  // Codex PR419-r1: a re-run keeps the workflow run's id; only its attempt and status change. Two reads with the same ids
  // in the same order but another row content cannot run, whichever read saw the queued attempt; the same for a check run.
  const rerun = { ...wf[99], run_attempt: 2, status: "queued", conclusion: null };
  const wfRead1 = [{ total_count: 101, workflow_runs: wf }, { total_count: 101, workflow_runs: [{ id: 3000, workflow_id: 999, name: "x", run_number: 1, status: "completed", conclusion: "success" }] }];
  const wfRead2 = [{ total_count: 101, workflow_runs: [...wf.slice(0, 99), rerun] }, wfRead1[1]];
  await cannot(fakeGitHub({ workflowRunsReads: [wfRead1, wfRead2] }), "workflow runs for", "workflow runs: re-run attempt between reads");
  await cannot(fakeGitHub({ workflowRunsReads: [wfRead2, wfRead1] }), "workflow runs for", "workflow runs: re-run attempt seen first");
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllReads: [
    [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [pinned] }],
    [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [{ ...pinned, status: "in_progress", conclusion: null }] }],
  ] }), "check runs for", "check runs: same ids, other content");
  // Every field counts, not only the status: rows that differ only in conclusion, or only in run_attempt, cannot run.
  await cannot(fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllReads: [
    [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [pinned] }],
    [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [{ ...pinned, conclusion: "failure" }] }],
  ] }), "check runs for", "check runs: conclusion only");
  await cannot(fakeGitHub({ workflowRunsReads: [wfRead1, [{ total_count: 101, workflow_runs: [...wf.slice(0, 99), { ...wf[99], run_attempt: 2 }] }, wfRead1[1]]] }), "workflow runs for", "workflow runs: run_attempt only");
  // The same rows with their fields in another order agree (Codex PR419-r2 low).
  const reordered = page1.map((r) => Object.fromEntries(Object.entries(r).reverse()));
  const keyOrder = fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllReads: [[{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [pinned] }], [{ total_count: 101, check_runs: reordered }, { total_count: 101, check_runs: [pinned] }]] });
  assert.equal((await run(keyOrder, { dryRun: true })).code, 0);
  const wfTwice = fakeGitHub({ workflowRunsReads: [wfRead1] });
  assert.equal((await run(wfTwice, { dryRun: true })).code, 0);
  assert.equal(wfTwice.state.wfReadN, 1, "a paged workflow listing is read exactly twice");
  const twice = fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllReads: [[{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [pinned] }]] });
  assert.equal((await run(twice, { dryRun: true })).code, 0);
  assert.equal(twice.state.allReadN, 1, "a paged listing is read exactly twice");
  // A listing whose total holds steady across two pages is still read whole and judged.
  const steady = fakeGitHub({ checkRuns: [...green, pinned], checkRunsAllPages: [{ total_count: 101, check_runs: page1 }, { total_count: 101, check_runs: [pinned] }] });
  assert.equal((await run(steady, { dryRun: true })).code, 0);
  const steadyWf = fakeGitHub({ workflowRunsPages: [{ total_count: 101, workflow_runs: wf }, { total_count: 101, workflow_runs: [{ id: 3000, workflow_id: 999, name: "late", run_number: 1, status: "queued", conclusion: null }] }] });
  const rw = await run(steadyWf, { dryRun: true });
  assert.equal(rw.code, 1);
  assert.ok(rw.reasons.includes('workflow "late" (run 3000) is queued'), rw.reasons.join("; "));
  // The newest pinned run in_progress with conclusion success is not green, whichever listing shows it.
  const running = { ...pinned, id: 902, check_suite: { id: 504 }, status: "in_progress", conclusion: "success" };
  for (const [label, over] of [["general", { checkRuns: [...green, running], checkRunsAll: [...green, pinned] }], ["filter=all", { checkRuns: [...green, pinned], checkRunsAll: [...green, pinned, running] }]]) {
    for (const dryRun of [true, false]) {
      const f = fakeGitHub(over);
      const r = await run(f, { dryRun });
      assert.equal(r.code, 1, `${label} dryRun=${dryRun}`);
      assert.ok(r.reasons.includes('required check "ci-gate" is in_progress, not success'), r.reasons.join("; "));
      assert.equal(merges(f).length, 0);
    }
  }
  // A non-pinned run still in_progress with conclusion success is red, and cannot be the run that "succeeded".
  const lone = fakeGitHub({ checkRuns: [{ name: "build", status: "in_progress", conclusion: "success" }, { name: "floor-guard", status: "completed", conclusion: "skipped" }] });
  const rl = await run(lone, { dryRun: true });
  assert.equal(rl.code, 1);
  assert.ok(rl.reasons.includes('check "build" is in_progress'), rl.reasons.join("; "));
  assert.ok(rl.reasons.includes("no CI check run succeeded"), rl.reasons.join("; "));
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
  // A paged listing needs a distinct id on every row (GitHub always sends one), as the reader requires.
  const many = Array.from({ length: 150 }, (_, i) => ({ id: 7000 + i, name: `job${i}`, status: "completed", conclusion: "success" }));
  many[0] = { id: 7000, name: "floor-guard", status: "completed", conclusion: "success" };
  many[1] = { id: 7001, name: "ci-gate", app: { id: 15368 }, check_suite: { id: 503 }, status: "completed", conclusion: "success" };
  const ok = fakeGitHub({ checkRuns: many.slice() });
  assert.equal((await run(ok, { dryRun: true })).code, 0, "150 green runs over two pages pass");
  many[140] = { id: 7140, name: "job140", status: "completed", conclusion: "failure" };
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
  const g = fakeGitHub({ pr: { number: 7, state: "open", draft: false, merged: false, mergeable_state: "clean", changed_files: 1, base: { ref: "main" }, body: "Fixes DEVOS-7", head: { sha: HEAD, ref: "kishore/devos-7-x", repo: { full_name: REPO } } } });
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
