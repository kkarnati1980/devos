#!/usr/bin/env node
// Release merge path v1.3.0 (DEVOS-143, gate integrity Part 3; contract docs/modules/GI-3.md).
// v1.3.0 (DEVOS-145, GI-3b): the main ruleset's required checks are mirrored in rulesetRequiredChecks; a pinned check
// counts only from its app, the aggregator is proven by a successful check run inside its own workflow run's check suite,
// a ruleset-required aggregator is never set aside, and a check run is set aside only through its own workflow run.
// A check run's workflow run is the index entry for its suite, else GitHub's own record of that run (runOfSuite); an
// unresolved pinned aggregator suite refuses, and the latest aggregator run decides (Codex PR412-r2).
// v1.1.0 (DEVOS-149, GI-1b; contract docs/modules/GI-1b.md): floor guard required; a failing floor guard is
// accepted only with valid Codex Keeps for that SHA; a PR touching a guard path needs a PASS naming the change.
// v1.2.0 (DEVOS-239, GI-1e): a KK-only hit is accepted with exactly one KK "keep" record for that occurrence and SHA.
// The ONE way a runner merges a PR into main. It merges only when every stored result is green for the
// PR's CURRENT head SHA, and pins the merge to that SHA, so any commit after the review voids the PASS (GC5).
//
//   node scripts/release/merge.mjs <pr> [--repo owner/name] [--dry-run]
//
// Exit codes: 0 merged (or, with --dry-run, would merge) · 1 refused (a gate condition failed) ·
// 2 could not run (bad arguments, no token, GitHub unreadable). Exit 2 is never a merge.
// The token comes from GH_TOKEN or GITHUB_TOKEN, else `gh auth token`; it is never printed or logged.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GUARD_PATHS } from "../floor-guard/floor-guard.mjs";
import { kkAnswersForPr, KEY_ENV as KK_KEY_ENV } from "./kk-source.mjs";
import { KK_ONLY } from "../gates/kk-only.mjs";
import { answersFor, kkKeepProblem } from "./kk-answers.mjs";

export const DEFAULT_CONFIG = JSON.parse(readFileSync(new URL("./required-checks.json", import.meta.url), "utf8"));
const OK_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const API = "https://api.github.com";

export class CannotRun extends Error {}

// DEVOS-148 (ADR-0011 §9): bounded exponential backoff with equal jitter between GET attempts. Attempt i (from 1)
// waits a random time in [delay/2, delay], delay = min(BACKOFF_BASE_MS * 2^(i-1), BACKOFF_CAP_MS).
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 4_000;
export function backoffMs(attempt, random = Math.random) {
  const delay = Math.min(BACKOFF_BASE_MS * 2 ** (attempt - 1), BACKOFF_CAP_MS);
  const r = Math.min(Math.max(Number(random()) || 0, 0), 1);
  return Math.round(delay / 2 + r * (delay / 2));
}
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// GitHub client with a timeout on every call (ADR-0011). GETs are retried (safe) after a backoff; the merge PUT
// never is.
export function githubClient({ token, fetchImpl = fetch, timeoutMs = 30_000, retries = 2, sleep = realSleep, random = Math.random } = {}) {
  if (!token) throw new CannotRun("no GitHub token (set GH_TOKEN, or log in with gh)");
  async function call(method, path, body) {
    const attempts = method === "GET" ? retries + 1 : 1;
    let last;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(backoffMs(i, random));
      try {
        const res = await fetchImpl(`${API}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        if (method === "GET" && res.status >= 500) { last = new CannotRun(`GET ${path}: HTTP ${res.status}`); continue; }
        return { status: res.status, json };
      } catch (err) {
        last = new CannotRun(`${method} ${path}: ${err?.name === "TimeoutError" ? "timed out" : "request failed"}`);
        if (method !== "GET") throw last;
      }
    }
    throw last;
  }
  async function get(path) {
    const r = await call("GET", path);
    if (r.status !== 200) throw new CannotRun(`GET ${path}: HTTP ${r.status}`);
    return r.json;
  }
  return { call, get };
}

async function allCheckRuns(gh, repo, sha, query = "filter=latest") {
  const runs = [];
  for (let page = 1; page <= 20; page++) {
    const j = await gh.get(`/repos/${repo}/commits/${sha}/check-runs?${query}&per_page=100&page=${page}`);
    runs.push(...(j.check_runs ?? []));
    if (runs.length >= (j.total_count ?? 0) || (j.check_runs ?? []).length === 0) return runs;
  }
  throw new CannotRun("more than 2,000 check runs; refusing to judge a partial list");
}

// DEVOS-212: the list endpoint (/statuses), not the combined status (/status): only the list carries `creator`, which
// codexPass needs to tell the review watcher's PASS from anyone else's. It returns every status, newest first,
// superseded ones included; codexPass keeps the latest per context.
export async function allStatuses(gh, repo, sha) {
  const statuses = [];
  // Page 21 is read only to see that it is empty, so exactly 2,000 statuses are still judged.
  for (let page = 1; page <= 21; page++) {
    const j = await gh.get(`/repos/${repo}/commits/${sha}/statuses?per_page=100&page=${page}`);
    if (!Array.isArray(j)) throw new CannotRun(`statuses for ${sha}: unexpected reply (not a list)`);
    statuses.push(...j);
    if (statuses.length > 2000) break;
    if (j.length < 100) return statuses;
  }
  throw new CannotRun("more than 2,000 statuses; refusing to judge a partial list");
}

// Every GitHub Actions run listed for the head SHA (the `head_sha` run index). It can lag for many minutes (CI-T-b,
// DEVOS-197), so it is never taken as proof that a run is absent (GI-3b design note, Codex PR412-r2).
async function workflowRunIndex(gh, repo, sha) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const j = await gh.get(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100&page=${page}`);
    all.push(...(j.workflow_runs ?? []));
    if (all.length >= (j.total_count ?? 0) || (j.workflow_runs ?? []).length === 0) return all;
  }
  throw new CannotRun("more than 2,000 workflow runs; refusing to judge a partial list");
}

// True when run a is newer than run b (a higher run number, or a later attempt of the same run).
const newerRun = (a, b) => a.run_number > b.run_number || (a.run_number === b.run_number && (a.run_attempt ?? 1) > (b.run_attempt ?? 1));

// The latest run of every workflow in the index (as the review watcher judges CI). Jobs not created yet (needs:) are
// invisible as check runs, but their workflow run is still queued or in progress. Older runs of the same workflow
// (e.g. cancelled by concurrency after a reopen) are superseded and ignored.
function latestPerWorkflow(all) {
  const latest = new Map();
  for (const r of all) {
    const prev = latest.get(r.workflow_id);
    if (!prev || newerRun(r, prev)) latest.set(r.workflow_id, r);
  }
  return [...latest.values()];
}

async function mainHead(gh, repo, config) {
  const ref = await gh.get(`/repos/${repo}/git/ref/heads/${config.baseBranch}`);
  const mainSha = ref?.object?.sha;
  if (!mainSha) throw new CannotRun(`cannot read the ${config.baseBranch} SHA`);
  return mainSha;
}

/** GI-1b: the PR's changed files (old and new names) that are floor-guard paths, and whether a decision note changed. */
export async function guardPathsTouched(gh, repo, pr, changedFiles) {
  if (!Number.isInteger(changedFiles)) throw new CannotRun(`PR #${pr}: no changed_files count in the response`);
  if (changedFiles > 3000) throw new CannotRun(`PR #${pr} changes ${changedFiles} files; GitHub lists at most 3,000, refusing to judge a partial list`);
  const files = [];
  for (let page = 1; page <= 30 && files.length < changedFiles; page++) {
    const j = await gh.get(`/repos/${repo}/pulls/${pr}/files?per_page=100&page=${page}`);
    if (!Array.isArray(j) || j.length === 0) break;
    files.push(...j);
  }
  if (files.length < changedFiles) throw new CannotRun(`PR #${pr}: listed ${files.length} of ${changedFiles} changed files; refusing to judge a partial list`);
  const paths = new Set();
  for (const f of files) for (const n of [f.filename, f.previous_filename]) if (n && GUARD_PATHS.some((re) => re.test(n))) paths.add(n);
  const decisionNote = files.some((f) => /^docs\/decisions\/[^/]+\.md$/.test(f.filename ?? "") && f.status !== "removed");
  return { paths: [...paths].sort(), decisionNote };
}

/**
 * GI-1b: the text of the review watcher's PASS comment for this exact SHA and label (first line
 * "### Codex review <label> — **PASS**", a "**Commit:** `<sha>`" line, posted by the watcher's account). The
 * watcher prints the verdict summary as Codex wrote it (one or several lines, DEVOS-223); each "FLOOR-GUARD KEEP|CHANGE" marker is moved onto its own
 * line before it is matched. Returns null when no such comment exists.
 */
export async function passVerdictText(gh, repo, pr, sha, label, creator) {
  const comments = [];
  for (let page = 1; page <= 20; page++) {
    const j = await gh.get(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(j) || j.length === 0) break;
    comments.push(...j);
    if (page === 20 && j.length === 100) throw new CannotRun(`PR #${pr} has more than 2,000 comments; refusing to judge a partial list`);
  }
  const head = `### Codex review ${label} — **PASS**`;
  // The earliest matching comment that was never edited (pre-review finding 3): a later or edited comment from the
  // shared account cannot replace the watcher's.
  const match = comments.find((c) => c?.user?.login === creator && (!c.updated_at || c.updated_at === c.created_at) && String(c.body ?? "").split("\n")[0].trim() === head && String(c.body).includes(`**Commit:** \`${sha}\``));
  if (!match) return null;
  // Markers count only in the Summary, never in the findings table, whose cells quote PR text (finding 1). The
  // watcher prints Codex's summary as it is, so it can run over several lines (one marker per line, DEVOS-223): the
  // Summary is its "- **Summary:** " line plus the lines after it, up to the first blank line, which the watcher
  // always writes before the table.
  const lines = String(match.body).split("\n");
  const at = lines.findIndex((l) => l.startsWith("- **Summary:** "));
  if (at < 0) return null;
  const block = [lines[at].slice("- **Summary:** ".length)];
  for (let i = at + 1; i < lines.length && lines[i].trim() !== ""; i++) block.push(lines[i]);
  return block.join("\n").replace(/[ \t]*(FLOOR-GUARD (?:KEEP|CHANGE) )/g, "\n$1");
}

// Hits a Codex Keep never clears (spec §4.4: security scanning, policy and money go to KK; §4.5: a guard change must
// stand alone). The one shared classifier (DEVOS-181), also used by the gate evaluator.
export const notKeepable = KK_ONLY;

/**
 * True when the verdict text has a line "FLOOR-GUARD CHANGE <path>" naming exactly this path: the whole rest of
 * the line (trailing whitespace aside) must equal the path, so one marker never covers a shorter path that is its
 * prefix (Codex PR96-r1). Anything written after the path on the same line fails closed (no match).
 */
export function namesChange(text, path) {
  for (const m of String(text).matchAll(/^[ \t]*FLOOR-GUARD CHANGE (.+)$/gm)) {
    if (m[1].replace(/[ \t]+$/, "") === path) return true;
  }
  return false;
}

/**
 * GI-1b: re-run the floor guard on <main>...<sha> with main's copy of the guard (as CI runs the base copy), in
 * the current repository after fetching both SHAs. Any failure to fetch, load or run is "could not run".
 */
export async function localGuardReport({ mainSha, sha, cwd = process.cwd(), fetch = true }) {
  for (const x of [mainSha, sha]) if (!/^[0-9a-f]{40}$/.test(String(x))) throw new CannotRun("floor guard: bad SHA");
  // GI-1d: ci-gate fetches base and head itself (fetchHistory, token through git's environment), so it skips this fetch.
  if (fetch) {
    const fetched = spawnSync("git", ["fetch", "--quiet", "--no-tags", "origin", mainSha, sha], { cwd, encoding: "utf8", timeout: 60_000 });
    if (fetched.status !== 0) throw new CannotRun("floor guard: cannot fetch the main and head SHAs");
  }
  const src = spawnSync("git", ["show", `${mainSha}:scripts/floor-guard/floor-guard.mjs`], { cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024 });
  if (src.status !== 0) throw new CannotRun("floor guard: main has no scripts/floor-guard/floor-guard.mjs");
  const dir = mkdtempSync(join(tmpdir(), "devos-fg-"));
  try {
    const file = join(dir, "floor-guard.mjs");
    writeFileSync(file, src.stdout);
    const mod = await import(pathToFileURL(file).href);
    return { report: mod.run({ cwd, base: mainSha, head: sha }), applyDispositions: mod.applyDispositions };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * GI-1d: the head's `codex-review` PASS label (`PR<n>-r<k>`) for this PR, or null with the reasons it is missing;
 * also a reason for every other non-success status. Shared by the Release path and ci-gate.
 */
export function codexPass(statuses, pr, config = DEFAULT_CONFIG) {
  const reasons = [];
  const latest = new Map();
  for (const s of statuses) {
    const prev = latest.get(s.context);
    if (!prev || String(s.updated_at ?? s.created_at) > String(prev.updated_at ?? prev.created_at)) latest.set(s.context, s);
  }
  const codex = latest.get(config.codexContext);
  const desc = String(codex?.description ?? "");
  let passLabel = null;
  if (!codex) reasons.push(`no ${config.codexContext} status on the head SHA (not reviewed yet)`);
  else if (codex.creator?.login !== config.codexCreator) reasons.push(`${config.codexContext} was posted by ${codex.creator?.login ?? "an unknown account"}, not the review watcher (${config.codexCreator})`);
  else if (codex.state !== "success" || !desc.startsWith("Codex PASS")) reasons.push(`${config.codexContext} is ${codex.state} ("${desc.slice(0, 80)}"), not a PASS`);
  else {
    const label = desc.match(/\bPR(\d+)-r\d+\b/);
    if (!label || Number(label[1]) !== Number(pr)) reasons.push(`the PASS on this SHA is labelled for ${label ? `PR #${label[1]}` : "no PR"}, not PR #${pr}`);
    else passLabel = label[0];
  }
  for (const s of latest.values()) {
    if (s.context === config.codexContext) continue;
    if (s.state !== "success") reasons.push(`status "${s.context}" is ${s.state}`);
  }
  return { passLabel, reasons };
}

/**
 * GI-1b step 2b, shared with ci-gate (GI-1d): guard-path changes must be named by the PASS, and a failed floor
 * guard is disposed of only when every hit of the re-run on this SHA has a valid Codex Keep, or, for a KK-only hit,
 * exactly one KK "keep" record for that occurrence and SHA (`kkAnswers`, DEVOS-239; shape in ./kk-answers.mjs).
 * `mainSha` is the base to re-run against, or a function that reads it (called at most once).
 * @returns {Promise<{ reasons: string[], disposed: boolean, mainSha: string | null }>}
 */
export async function judgeFloorGuard(gh, { repo, pr, sha, passLabel, changedFiles, floorGuardFailed, otherFloorGuardRed, mainSha: base, guardReport = localGuardReport, config = DEFAULT_CONFIG, kkAnswers = [] }) {
  const reasons = [];
  let mainSha = typeof base === "string" ? base : null;
  const readMain = async () => (mainSha ??= await base());
  const guardFiles = await guardPathsTouched(gh, repo, pr, changedFiles);
  let disposed = false;
  if (guardFiles.paths.length > 0 || (floorGuardFailed && !otherFloorGuardRed)) {
    const verdictText = passLabel ? await passVerdictText(gh, repo, pr, sha, passLabel, config.codexCreator) : null;
    if (guardFiles.paths.length > 0) {
      if (!verdictText) reasons.push(`the PR changes guard path(s) ${guardFiles.paths.join(", ")}, and there is no Codex PASS comment for ${sha.slice(0, 7)} to name the change`);
      else {
        for (const path of guardFiles.paths) if (!namesChange(verdictText, path)) reasons.push(`guard path ${path} changed, but the PASS for ${sha.slice(0, 7)} has no "FLOOR-GUARD CHANGE ${path}" line`);
        if (!guardFiles.decisionNote) reasons.push("guard paths changed without a docs/decisions/ note in the same PR (spec §4.5)");
      }
    }
    if (floorGuardFailed && !otherFloorGuardRed) {
      if (!verdictText) reasons.push(`floor guard failed on ${sha.slice(0, 7)} and there is no Codex PASS comment for this SHA to hold Keeps`);
      else {
        const { report, applyDispositions } = await guardReport({ mainSha: await readMain(), sha });
        if (report.sha !== sha) reasons.push(`floor-guard report is for ${String(report.sha).slice(0, 7)}, not the head ${sha.slice(0, 7)}`);
        else if (report.exit === 2) reasons.push(`floor guard could not run on ${sha.slice(0, 7)} (exit 2 is never clean): ${report.error ?? "unknown error"}`);
        else if (report.hits.length === 0) reasons.push(`floor guard failed in CI on ${sha.slice(0, 7)} but finds no hit on a re-run; re-run the check, a red check is never set aside without a hit`);
        else {
          const d = applyDispositions(report, { sha, source: "codex", text: verdictText });
          const before = reasons.length;
          if (d.exit !== 0 && d.exit !== 1) reasons.push(`floor-guard dispositions could not be applied on ${sha.slice(0, 7)}`);
          // Open hits are matched by occurrence, never by object identity, so a copy that returns cloned hits still refuses.
          const isOpen = (h) => !Array.isArray(d.open) || d.open.some((o) => o?.id === h.id && o?.file === h.file && o?.line === h.line);
          for (const h of report.hits) {
            const where = `floor-guard hit ${h.id} ${h.rule} ${h.file}:${h.line}`;
            if (notKeepable(h)) {
              // DEVOS-239: only KK's one recorded "keep" for this occurrence and SHA clears a KK-only hit.
              const why = kkKeepProblem(kkAnswers, h, sha);
              if (why) reasons.push(`${where} cannot be kept by Codex and ${why}: restore it or escalate to KK (spec §4.4/§4.5)`);
            } else if (answersFor(kkAnswers, h, sha).length && kkKeepProblem(kkAnswers, h, sha)) {
              // As in the gate evaluator: any KK record other than one keep (restore, conflicting) overrides a Codex Keep.
              reasons.push(`${where}: ${kkKeepProblem(kkAnswers, h, sha)}; KK's answer overrides a Codex Keep`);
            } else if (isOpen(h)) {
              reasons.push(`${where} has no "FLOOR-GUARD KEEP ${h.id} ${h.file}:${h.line} <reason>" in the PASS for ${sha.slice(0, 7)}`);
            }
          }
          if (reasons.length === before) disposed = true;
        }
      }
    }
  }
  return { reasons, disposed, mainSha };
}

// GI-3b: `rulesetRequiredChecks` mirrors the `main` ruleset's required checks as { context, integrationId }
// (integrationId null = any source). These read it.
export function rulesetNames(config) {
  return (config.rulesetRequiredChecks ?? []).map((c) => c.context);
}
export function rulesetPins(config) {
  return new Map((config.rulesetRequiredChecks ?? []).filter((c) => Number.isInteger(c.integrationId)).map((c) => [c.context, c.integrationId]));
}

// GI-3b design note "A check run belongs to a workflow only through its check suite" (Codex PR409-r3): a check run's
// name and app say nothing about which workflow produced it (every Actions workflow is app 15368). Its
// `check_suite.id` does: it equals the `check_suite_id` of the workflow run that created it. Both must be integers;
// a missing id on either side never matches.
// A workflow run's `path` may carry an `@ref` suffix; it is compared without it (as CI-T-b).
// Only an `@refs/...` suffix is dropped, so a file named "ci-gate.yml@x.yml" is never ci-gate.yml (pre-review, PR412 r3).
const filePath = (p) => (typeof p === "string" ? p.replace(/@refs\/.*$/, "") : p);
export function belongsTo(checkSuiteId, run) {
  return run != null && Number.isInteger(checkSuiteId) && Number.isInteger(run.check_suite_id) && checkSuiteId === run.check_suite_id;
}

const newestFirst = (a, b) => (Number.isInteger(b.id) ? b.id : -1) - (Number.isInteger(a.id) ? a.id : -1);

// GI-3b design note "A check run's workflow run is read from GitHub's record of that run, never inferred from the
// index" (Codex PR412-r2). The run a check run belongs to is the index entry whose `check_suite_id` is the check's
// suite; when the index has none (it lags), it is GitHub's own record of the run, read once per suite from the id in
// the check's `details_url` (this repo only, at most MAX_DIRECT_READS reads per evaluation). The record counts only when
// its `check_suite_id` is that suite, its `head_sha` is this SHA and it names a workflow file. Anything else (no integer
// suite id, no usable link, a 404, a record for another suite or SHA, the read limit reached) leaves the suite
// UNRESOLVED: null, which callers refuse on and never set aside. Any other failed read cannot run (exit 2).
export const MAX_DIRECT_READS = 5;
export function suiteResolver(gh, repo, sha, index) {
  const prefix = `https://github.com/${repo}/actions/runs/`;
  const read = new Map(); // suite id -> record or null, once a direct read was made for it
  return async function runOfSuite(check) {
    const suite = check?.check_suite?.id;
    if (!Number.isInteger(suite)) return null;
    const indexed = index.find((w) => belongsTo(suite, w));
    if (indexed) return indexed;
    if (read.has(suite)) return read.get(suite);
    const m = typeof check.details_url === "string" && check.details_url.startsWith(prefix) ? /^(\d+)(?:\/|$)/.exec(check.details_url.slice(prefix.length)) : null;
    if (!m || read.size >= MAX_DIRECT_READS) return null;
    let w;
    try {
      w = await gh.get(`/repos/${repo}/actions/runs/${m[1]}`);
    } catch (e) {
      if (e instanceof CannotRun && / HTTP 404$/.test(e.message)) { read.set(suite, null); return null; }
      throw e;
    }
    const ok = w && typeof w === "object" && typeof w.path === "string" && w.head_sha === sha && belongsTo(suite, w);
    read.set(suite, ok ? w : null);
    return ok ? w : null;
  };
}

// GI-3b: the aggregator is the LATEST run of its workflow file on this SHA plus the newest pinned check run of its name
// inside that run's check suite. Candidates are every indexed run of the file and every run a pinned check of its name
// resolves to (its check runs read with `filter=all`, Codex PR412-r1). A pinned check whose suite is unresolved may
// belong to a newer run, so it is reported in `unresolved` and the caller refuses: an older green run never stands in
// for a newer one (Codex PR412-r2).
// `appChecks` are step 1's check runs (`filter=latest`): every suite holding one from the pinned app is traced too, so a
// newer ci-gate.yml run whose `ci-gate` job has not posted yet is still seen through its earlier jobs (its checks are
// the newest of their names, so `filter=latest` lists them). A run with no check run at all yet stays invisible: the
// residual recorded in GI-3.
export async function aggregatorOf(gh, repo, sha, index, runOfSuite, agg, pin, appChecks = []) {
  const checks = (await allCheckRuns(gh, repo, sha, `check_name=${encodeURIComponent(agg.aggregatorCheck)}&filter=all`))
    .filter((r) => r.name === agg.aggregatorCheck && (pin === undefined || r.app?.id === pin))
    .sort(newestFirst);
  const isAgg = (w) => filePath(w.path) === agg.aggregatorWorkflowPath;
  const candidates = new Map();
  const add = (w) => { const prev = candidates.get(w.id); if (!prev || newerRun(w, prev)) candidates.set(w.id, w); };
  for (const w of index) if (isAgg(w)) add(w);
  const unresolved = new Set();
  const traced = pin === undefined ? checks : [...checks, ...appChecks.filter((r) => r.name !== agg.aggregatorCheck && r.app?.id === pin)];
  for (const c of traced) {
    const w = await runOfSuite(c);
    if (!w) unresolved.add(Number.isInteger(c.check_suite?.id) ? String(c.check_suite.id) : `(no suite id, "${c.name}")`);
    else if (isAgg(w)) add(w);
  }
  let run;
  for (const w of candidates.values()) if (!run || newerRun(w, run)) run = w;
  return { run, check: run ? checks.find((r) => belongsTo(r.check_suite?.id, run)) : undefined, unresolved: [...unresolved] };
}

// Reads every stored result for the PR's current head and returns { ok, sha, reasons[] }. Never merges.
export async function evaluate(gh, { repo, pr, config = DEFAULT_CONFIG, guardReport = localGuardReport, kkAnswers = [] }) {
  const reasons = [];
  const p = await gh.get(`/repos/${repo}/pulls/${pr}`);
  const sha = p?.head?.sha;
  if (!sha) throw new CannotRun(`PR #${pr}: no head SHA in the response`);
  if (p.state !== "open") reasons.push(`PR is ${p.merged ? "already merged" : p.state}, not open`);
  if (p.draft) reasons.push("PR is a draft");
  if (p.base?.ref !== config.baseBranch) reasons.push(`base is ${p.base?.ref}, not ${config.baseBranch}`);
  if (p.head?.repo?.full_name !== repo) reasons.push(`head is in ${p.head?.repo?.full_name ?? "a deleted repo"}, not ${repo}`);

  // 1. Green CI on this SHA: at least one check run, all completed, none failed, every required one present.
  //    Red results are collected with the check or workflow they belong to, so a floor guard disposed of by
  //    Codex Keeps (step 2b) can set aside exactly its own failure, and the aggregator's only while the main ruleset
  //    does not require it (GI-1b, amended by GI-3b). A red check run carries its check suite id, so it is set aside
  //    only through its own workflow run.
  const red = [];
  const runs = await allCheckRuns(gh, repo, sha);
  if (runs.length === 0) reasons.push("no CI check runs on the head SHA");
  for (const r of runs) {
    if (r.status !== "completed") red.push({ check: r.name, msg: `check "${r.name}" is ${r.status}` });
    else if (!OK_CONCLUSIONS.has(r.conclusion)) red.push({ check: r.name, suite: r.check_suite?.id, details: r.details_url, failed: r.conclusion === "failure", msg: `check "${r.name}" concluded ${r.conclusion}` });
  }
  if (runs.length > 0 && !runs.some((r) => r.conclusion === "success")) reasons.push("no CI check run succeeded");
  const index = await workflowRunIndex(gh, repo, sha);
  const workflows = latestPerWorkflow(index);
  const runOfSuite = suiteResolver(gh, repo, sha, index);
  for (const w of workflows) {
    if (w.status !== "completed") red.push({ workflow: w.name, path: w.path, msg: `workflow "${w.name}" (run ${w.id}) is ${w.status}` });
    else if (!OK_CONCLUSIONS.has(w.conclusion)) red.push({ workflow: w.name, path: w.path, failed: w.conclusion === "failure", msg: `workflow "${w.name}" (run ${w.id}) concluded ${w.conclusion}` });
  }
  // GI-3b (Codex PR409-r1): a check the `main` ruleset pins to an app counts only when that app posted it, as GitHub
  // judges it; a same-named run from any other app is ignored here.
  // GI-3b (Codex PR412-r1): while the ruleset requires the aggregator, its required check is the one inside its own
  // workflow run's check suite (aggregatorOf), never the first same-named run in the list.
  const pins = rulesetPins(config);
  const agg = config.floorGuard;
  const aggBound = !!agg && rulesetNames(config).includes(agg.aggregatorCheck);
  const aggregator = aggBound ? await aggregatorOf(gh, repo, sha, index, runOfSuite, agg, pins.get(agg.aggregatorCheck), runs) : undefined;
  for (const name of config.requiredCheckRuns) {
    const pin = pins.get(name);
    const own = aggBound && name === agg.aggregatorCheck;
    const r = own ? aggregator.check : runs.find((x) => x.name === name && (pin === undefined || x.app?.id === pin));
    if (!r) reasons.push(pin === undefined ? `required check "${name}" has not reported on the head SHA` : `required check "${name}" has not reported on the head SHA from app ${pin}, as the main ruleset requires${own ? `, in the check suite of ${agg.aggregatorWorkflowPath}` : ""}`);
    else if (r.conclusion !== "success") red.push({ check: name, suite: r.check_suite?.id, details: r.details_url, required: true, failed: r.conclusion === "failure", msg: `required check "${name}" is ${r.conclusion ?? r.status}, not success` });
  }

  // GI-3b (Codex PR409-r2, r3): app 15368 is shared by every Actions workflow, so a pinned `ci-gate` check run alone does
  // not prove the aggregator ran. While the ruleset requires it, the aggregator is identified by its workflow run, never
  // by name: the latest run of the aggregator's own workflow file must have succeeded, and a successful `ci-gate` check
  // run (from the pinned app) must belong to that run's check suite. No other `ci-gate` check run counts towards this.
  // These are refusal reasons, never set aside by Keeps.
  if (aggBound) {
    const { run: aggRun, check: aggCheck, unresolved } = aggregator;
    if (unresolved.length > 0) {
      reasons.push(`check run(s) from the pinned app in check suite(s) ${unresolved.join(", ")} cannot be traced to their workflow run, which may be a newer run of ${agg.aggregatorWorkflowPath}; refused until GitHub lists it (main ruleset)`);
    }
    if (!aggRun || aggRun.status !== "completed" || aggRun.conclusion !== "success") {
      reasons.push(`the aggregator workflow ${agg.aggregatorWorkflowPath} has no successful latest run on the head SHA, so "${agg.aggregatorCheck}" is not proven (main ruleset)`);
    } else if (!aggCheck || aggCheck.status !== "completed" || aggCheck.conclusion !== "success") {
      reasons.push(`no successful "${agg.aggregatorCheck}" check run belongs to ${agg.aggregatorWorkflowPath} run ${aggRun.id} (its check suite), so the aggregator is not proven (main ruleset)`);
    }
  }

  // 2. Codex PASS on this SHA (the review watcher's `codex-review` status, for this PR), and no other red status.
  const statuses = await allStatuses(gh, repo, sha);
  const { passLabel, reasons: codexReasons } = codexPass(statuses, pr, config);
  reasons.push(...codexReasons);

  // 2b. Floor guard (GI-1b): guard-path changes must be named by the PASS; a failing floor guard is set aside
  //     only when every hit it finds on this SHA has a valid Codex Keep (spec §4.4, GI-1 Dispositions).
  const fg = config.floorGuard;
  const fgFailed = fg ? red.filter((x) => x.check === fg.check && x.failed) : [];
  const otherFgRed = fg ? red.filter((x) => (x.check === fg.check || x.path === fg.workflowPath) && !x.failed) : [];
  const judged = await judgeFloorGuard(gh, { repo, pr, sha, passLabel, changedFiles: p.changed_files, floorGuardFailed: fgFailed.length > 0, otherFloorGuardRed: otherFgRed.length > 0, mainSha: () => mainHead(gh, repo, config), guardReport, config, kkAnswers });
  reasons.push(...judged.reasons);
  const disposed = judged.disposed;
  let mainSha = judged.mainSha; // read once: the guard re-run and the compare in step 3 judge the same main
  // Workflow runs are matched by their file, not their name, so a PR-added workflow named "floor-guard" is never
  // set aside (pre-review finding 4).
  const isWf = (x, file) => x.workflow !== undefined && x.path === file;
  // GI-3b (Codex PR409-r1): once the `main` ruleset requires the aggregator, GitHub refuses a red aggregator whatever
  // the Keeps say, so its failure is no longer set aside: the aggregator must be re-run green after the Keeps.
  const aggregatorBound = rulesetNames(config).includes(fg?.aggregatorCheck);
  // GI-3b (Codex PR409-r3, PR412-r2): a red check run is set aside only when runOfSuite resolves its check suite to a run
  // of the guard's (or, while unbound, the aggregator's) own workflow file for this SHA; a same-named check from another
  // workflow, or one whose suite is unresolved, never is. An index lag does not block valid Keeps.
  if (disposed) for (const x of red) if (x.check === fg.check || (!aggregatorBound && x.check === fg.aggregatorCheck)) x.run = await runOfSuite({ check_suite: { id: x.suite }, details_url: x.details });
  const ownCheck = (x, name, file) => x.check === name && !!x.run && filePath(x.run.path) === file;
  const setAside = (x) => disposed && (ownCheck(x, fg.check, fg.workflowPath) || isWf(x, fg.workflowPath) || (!aggregatorBound && x.failed && (ownCheck(x, fg.aggregatorCheck, fg.aggregatorWorkflowPath) || isWf(x, fg.aggregatorWorkflowPath))));
  for (const x of red) if (!setAside(x)) reasons.push(x.msg);

  // 3. origin/main is already in the head (ADR-0013).
  mainSha ??= await mainHead(gh, repo, config);
  const cmp = await gh.get(`/repos/${repo}/compare/${mainSha}...${sha}`);
  if (cmp.status !== "ahead" && cmp.status !== "identical") {
    reasons.push(`${config.baseBranch} ${mainSha.slice(0, 7)} is not in the head (compare: ${cmp.status}); merge ${config.baseBranch} in first`);
  }

  return { ok: reasons.length === 0, sha, mainSha, reasons, disposed };
}

// The Release path: evaluate, then merge pinned to the evaluated SHA. GitHub refuses (409) if the head moved.
export async function release(gh, { repo, pr, dryRun = false, config = DEFAULT_CONFIG, log = () => {}, guardReport, kkAnswers = [] }) {
  const v = await evaluate(gh, { repo, pr, config, kkAnswers, ...(guardReport ? { guardReport } : {}) });
  if (!v.ok) {
    log(`REFUSED PR #${pr} at ${v.sha.slice(0, 7)}:`);
    for (const r of v.reasons) log(`  - ${r}`);
    return { code: 1, ...v };
  }
  if (dryRun) { log(`OK PR #${pr} at ${v.sha.slice(0, 7)}: would merge (dry run)`); return { code: 0, ...v }; }
  // An ambiguous outcome (network error or timeout, a 5xx from a gateway, or a 2xx without a readable "merged")
  // may hide a merge GitHub already accepted: read the PR back, never re-send the PUT (Codex PR67-r1).
  async function readBack(cause) {
    const after = await gh.get(`/repos/${repo}/pulls/${pr}`).catch(() => null);
    if (after?.merged && after.head?.sha === v.sha) {
      log(`MERGED PR #${pr}: head ${v.sha} -> merge ${after.merge_commit_sha} (confirmed after: ${cause})`);
      return { code: 0, mergeSha: after.merge_commit_sha, ...v };
    }
    if (after && !after.merged) throw new CannotRun(`${cause}; PR #${pr} is not merged yet; read the PR again before retrying`);
    throw new CannotRun(`${cause}; MERGE OUTCOME UNKNOWN for PR #${pr}, read the PR before retrying`);
  }
  let r;
  try {
    r = await gh.call("PUT", `/repos/${repo}/pulls/${pr}/merge`, { sha: v.sha, merge_method: "merge" });
  } catch (err) {
    return readBack(err.message);
  }
  if (r.status === 200 && r.json?.merged === true) {
    log(`MERGED PR #${pr}: head ${v.sha} -> merge ${r.json.sha}`);
    return { code: 0, mergeSha: r.json.sha, ...v };
  }
  if (r.status >= 500 || (r.status >= 200 && r.status < 300)) return readBack(`merge PUT answered HTTP ${r.status} without a confirmed merge`);
  const why = r.status === 409 ? "the head moved after the check (a new commit voids the PASS)" : `HTTP ${r.status}: ${String(r.json?.message ?? "").slice(0, 120)}`;
  log(`REFUSED PR #${pr}: GitHub did not merge: ${why}`);
  return { code: 1, ...v, reasons: [why] };
}

function tokenFromEnv(env = process.env) {
  if (env.GH_TOKEN) return env.GH_TOKEN;
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  const r = spawnSync("gh", ["auth", "token"], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : "";
}

export function parseArgs(argv) {
  const out = { repo: "kkarnati1980/devos", dryRun: false, pr: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--repo") out.repo = argv[++i];
    else if (/^\d+$/.test(a) && out.pr === null) out.pr = Number(a);
    else throw new CannotRun(`unknown argument: ${a}`);
  }
  if (!out.pr) throw new CannotRun("usage: merge.mjs <pr> [--repo owner/name] [--dry-run]");
  if (!/^[\w.-]+\/[\w.-]+$/.test(out.repo ?? "") || out.repo.split("/").some((seg) => /^\.+$/.test(seg))) throw new CannotRun("--repo must be owner/name");
  return out;
}

export async function main(argv, { env = process.env, fetchImpl = fetch, log = console.log, sleep = realSleep } = {}) {
  try {
    const args = parseArgs(argv);
    const gh = githubClient({ token: tokenFromEnv(env), fetchImpl, sleep });
    // DEVOS-239 part b: KK's answers from his Linear comment on the PR's issue; none (no key, Linear down) keeps
    // every KK-only hit refused.
    const p = await gh.get(`/repos/${args.repo}/pulls/${args.pr}`);
    const kk = await kkAnswersForPr({ branch: p?.head?.ref, body: p?.body, key: env[KK_KEY_ENV], fetchImpl, sleep });
    log(`KK answers: ${kk.records.length} from ${kk.issues.join(", ") || "no issue"}${kk.error ? ` (none read: ${kk.error})` : ""}`);
    return (await release(gh, { ...args, log, kkAnswers: kk.records })).code;
  } catch (err) {
    log(`CANNOT RUN: ${err instanceof CannotRun ? err.message : `unexpected error: ${String(err?.message ?? err).slice(0, 200)}`}`);
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
