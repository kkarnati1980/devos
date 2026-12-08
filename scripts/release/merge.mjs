#!/usr/bin/env node
// Release merge path v1.3.0 (DEVOS-143, gate integrity Part 3; contract docs/modules/GI-3.md).
// v1.3.0 (DEVOS-145, GI-3b): the main ruleset's required checks are mirrored in rulesetRequiredChecks; a pinned check
// counts only from its app, a ruleset-required aggregator is never set aside, and a red check is set aside only through the
// check suite of the latest indexed run of its own workflow file. Release judges what GitHub lists for the head; it never
// reconstructs which workflow run produced a check (design note after Codex PR412-r3, GI-3.md; residual in ADR-0015).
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

// GI-3b design note "One listing reader, one green predicate" (Codex PR417-r3): the single reader for every paged
// GitHub listing that carries a `total_count`. Page 1's integer total is fixed for the whole listing; every later page
// must report the same total; the listing ends only when exactly that many rows were read. A reply without a list in
// `field`, a non-integer total, a changed total, an empty page before the total was reached, or more rows than the total
// is "cannot run" (exit 2): a partial or shifting listing is never judged as the whole list.
// A row is judged only when it has the shape its listing promises (Codex PR419-r2): a malformed row is never dropped by
// a later filter, so it cannot leave an older green row from another listing to stand in for it.
const ROW_SHAPES = {
  check_runs: (r) => r !== null && typeof r === "object" && typeof r.name === "string" && typeof r.status === "string",
  workflow_runs: (r) => r !== null && typeof r === "object" && Number.isInteger(r.id) && Number.isInteger(r.workflow_id) && typeof r.status === "string" && Number.isInteger(r.run_number) && (r.run_attempt === undefined || Number.isInteger(r.run_attempt)),
};

// Field order in a JSON reply carries no meaning (Codex PR419-r2 low): the two reads are compared on sorted keys.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}

export async function readListing(gh, path, field, label) {
  const first = await readPages(gh, path, field, label);
  if (first.pages === 1) return first.rows; // one reply is one snapshot
  // A listing read over several pages is not a snapshot: a re-run replaces a row under `filter=latest` without changing
  // the total, so a row can move onto a page already read and another is never seen (pre-review of the replacement for
  // PR417). Every row must carry a distinct integer id, and a second whole read must return exactly the same rows, every
  // field included (Codex PR419-r1: a re-run attempt keeps the workflow run's id and only its status and attempt
  // change); otherwise the listing changed while it was read and is "cannot run". The rows judged are the agreed ones.
  const ids = (rows) => rows.map((r) => r?.id);
  const firstIds = ids(first.rows);
  if (!firstIds.every(Number.isInteger) || new Set(firstIds).size !== firstIds.length) throw new CannotRun(`${label}: rows without a distinct id in a paged listing; refusing to judge a shifting list`);
  const second = await readPages(gh, path, field, label);
  if (JSON.stringify(canonical(second.rows)) !== JSON.stringify(canonical(first.rows))) throw new CannotRun(`${label}: the listing changed while it was read; refusing to judge a shifting list`);
  return second.rows;
}

async function readPages(gh, path, field, label) {
  const rows = [];
  let total;
  for (let page = 1; page <= 20; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const j = await gh.get(`${path}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(j?.[field]) || !Number.isInteger(j?.total_count) || j.total_count < 0) throw new CannotRun(`${label}: unexpected reply`);
    if (total === undefined) total = j.total_count;
    else if (j.total_count !== total) throw new CannotRun(`${label}: total changed from ${total} to ${j.total_count} while paging; refusing to judge a shifting list`);
    const shapeOk = ROW_SHAPES[field] ?? (() => true);
    if (!j[field].every(shapeOk)) throw new CannotRun(`${label}: a row without the expected fields; refusing to judge a malformed list`);
    rows.push(...j[field]);
    if (rows.length > total) throw new CannotRun(`${label}: ${rows.length} rows read but the listing claims ${total}; refusing to judge an inconsistent list`);
    if (rows.length === total) return { rows, pages: page };
    if (j[field].length === 0) throw new CannotRun(`${label}: listing ended at ${rows.length} of ${total}; refusing to judge a partial list`);
  }
  throw new CannotRun(`${label}: more than 2,000 rows; refusing to judge a partial list`);
}

// The one green predicate (same design note): a run counts as passed only when it has finished and its conclusion is
// allowed. `exact` (required and pinned checks) allows only `success`. No caller reads `conclusion` alone.
export function isGreen(run, exact = false) {
  if (run?.status !== "completed") return false;
  return exact ? run.conclusion === "success" : OK_CONCLUSIONS.has(run.conclusion);
}

function allCheckRuns(gh, repo, sha, query = "filter=latest") {
  return readListing(gh, `/repos/${repo}/commits/${sha}/check-runs?${query}`, "check_runs", `check runs for ${sha} (${query})`);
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

// The latest GitHub Actions run of every workflow on the head SHA (as the review watcher judges CI). Jobs not created
// yet (needs:) are invisible as check runs, but their workflow run is still queued or in progress. Older runs of the
// same workflow (e.g. cancelled by concurrency after a reopen) are superseded and ignored.
async function latestWorkflowRuns(gh, repo, sha) {
  // A queued workflow is the only sign of jobs not created yet, so this listing is held to the same reader (AT8).
  const all = await readListing(gh, `/repos/${repo}/actions/runs?head_sha=${sha}`, "workflow_runs", `workflow runs for ${sha}`);
  const latest = new Map();
  for (const r of all) {
    const prev = latest.get(r.workflow_id);
    const newer = !prev || r.run_number > prev.run_number || (r.run_number === prev.run_number && (r.run_attempt ?? 1) > (prev.run_attempt ?? 1));
    if (newer) latest.set(r.workflow_id, r);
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

// Step 0, a pure function of the one PR read (GI-3b design note "Step 0 is decided from the first read alone", after the
// review-round limit on PR416): nothing else is read before it, by evaluate() or by the CLI (Linear included), so an
// already determined refusal can never wait on, or be lost to, another read. Returns { sha, reasons[], final }.
export function prStepZero(p, { repo, pr, config = DEFAULT_CONFIG }) {
  const reasons = [];
  const sha = p?.head?.sha;
  if (!sha) throw new CannotRun(`PR #${pr}: no head SHA in the response`);
  if (p.state !== "open") reasons.push(`PR is ${p.merged ? "already merged" : p.state}, not open`);
  if (p.draft) reasons.push("PR is a draft");
  if (p.base?.ref !== config.baseBranch) reasons.push(`base is ${p.base?.ref}, not ${config.baseBranch}`);
  if (p.head?.repo?.full_name !== repo) reasons.push(`head is in ${p.head?.repo?.full_name ?? "a deleted repo"}, not ${repo}`);
  // 0. GitHub's own verdict under the `main` ruleset (GI-3b design note "GitHub decides eligibility", after the review-round
  //    limit on PR414). Which check runs the ruleset counts (event, superseded suites, the app) is GitHub's rule, never
  //    rebuilt here: Release refuses unless GitHub reports the PR mergeable now. Steps 1-3 stay as Release's own, stricter checks.
  // `unstable` means the ruleset's requirements are met but a non-required check or status is not passing (GitHub reports
  // `blocked`, `behind` or `dirty` ahead of it); a floor guard disposed of by Keeps (GI-1b) stays such a red check, and
  // step 1 still judges every non-required check and status itself.
  const MERGEABLE = new Set(["clean", "has_hooks", "unstable"]);
  if (!MERGEABLE.has(p.mergeable_state)) {
    reasons.push(p.mergeable_state === "unknown" || p.mergeable_state == null
      ? "GitHub has not computed whether the PR is mergeable yet (mergeable_state unknown); run again shortly"
      : `GitHub reports the PR as "${p.mergeable_state}" under the main ruleset (mergeable_state), not mergeable`);
  }
  // Every step-0 reason is definitive, so any of them ends the evaluation here (Codex PR417-r1): a closed, draft,
  // wrong-base or fork-headed PR that GitHub reports "clean" is refused before any further read too.
  return { sha, reasons, final: reasons.length > 0 };
}

// Reads every stored result for the PR's current head and returns { ok, sha, reasons[] }. Never merges.
export async function evaluate(gh, { repo, pr, config = DEFAULT_CONFIG, guardReport = localGuardReport, kkAnswers = [] }) {
  const reasons = [];
  // Always a live read, never a caller's snapshot (Codex PR417-r2): step 0 is judged on a PR read taken here, after the
  // CLI's Linear lookup, immediately before the CI reads.
  const p = await gh.get(`/repos/${repo}/pulls/${pr}`);
  const step0 = prStepZero(p, { repo, pr, config });
  const { sha } = step0;
  reasons.push(...step0.reasons);
  // GitHub's refusal is definitive: return it now, before any further read can fail and turn it into "cannot run"
  // (Codex PR416-r1).
  if (step0.final) return { ok: false, sha, mainSha: undefined, reasons, disposed: false };

  // 1. Green CI on this SHA: at least one check run, all completed, none failed, every required one present.
  //    Red results are collected with the check or workflow they belong to, so a floor guard disposed of by
  //    Codex Keeps (step 2b) can set aside exactly its own failure, and the aggregator's only while the main ruleset
  //    does not require it (GI-1b, amended by GI-3b).
  const red = [];
  const runs = await allCheckRuns(gh, repo, sha);
  if (runs.length === 0) reasons.push("no CI check runs on the head SHA");
  // GI-3b (Codex PR409-r1): a check the `main` ruleset pins to an app counts only when that app posted it, as GitHub
  // judges it; a same-named run from any other app is ignored here.
  const pins = rulesetPins(config);
  for (const r of runs) {
    // A run of a pinned check from its pinned app is judged only by the pinned block below (newest run decides): GitHub's
    // `filter=latest` orders by completed_at, so a superseded run that finished cancelling after its replacement can be
    // the one listed here (Codex PR416-r1). A same-named run from another app is still judged here.
    if (pins.has(r.name) && r.app?.id === pins.get(r.name) && config.requiredCheckRuns.includes(r.name)) continue;
    if (r.status !== "completed") red.push({ check: r.name, msg: `check "${r.name}" is ${r.status}` });
    else if (!isGreen(r)) red.push({ check: r.name, suite: r.check_suite?.id, completedAt: r.completed_at, failed: r.conclusion === "failure", msg: `check "${r.name}" concluded ${r.conclusion}` });
  }
  const workflows = await latestWorkflowRuns(gh, repo, sha);
  for (const w of workflows) {
    if (w.status !== "completed") red.push({ workflow: w.name, path: w.path, msg: `workflow "${w.name}" (run ${w.id}) is ${w.status}` });
    else if (!isGreen(w)) red.push({ workflow: w.name, path: w.path, failed: w.conclusion === "failure", msg: `workflow "${w.name}" (run ${w.id}) concluded ${w.conclusion}` });
  }
  const pinnedOk = [];
  // A pinned check is judged as the ruleset judges it (Codex PR414-r2): the newest run (highest id) from the pinned app
  // must be a success. A superseded run in an older suite (a cancelled job of a re-opened PR's earlier run) no longer
  // counts, and only the newest run is needed, so GitHub's 1,000-suite window on the listing cannot hide what decides.
  // It is read on its own with `filter=all` (Codex PR414-r1), so `filter=latest` cannot choose for us. Runs whose ids
  // tie for newest, and every run that carries no id, must all succeed (fail closed).
  for (const name of config.requiredCheckRuns) {
    const pin = pins.get(name);
    let found = runs.filter((x) => x.name === name);
    if (pin !== undefined) {
      // Both listings are judged together (Codex PR417-r1): the pinned app's runs from the general listing and from the
      // `filter=all` listing, both kept. A newer failed run seen in either read is never hidden by the other, and a run
      // the two reads report differently must succeed in both (fail closed).
      const both = [...(await allCheckRuns(gh, repo, sha, `check_name=${encodeURIComponent(name)}&filter=all`)), ...runs].filter((x) => x.name === name);
      // A run of the pinned check whose app id is missing or not an integer is never dropped by the app filter (pre-review
      // of the PR419-r3 head): it refuses, so an older green run cannot decide in its place.
      if (both.some((x) => !Number.isInteger(x.app?.id))) reasons.push(`required check "${name}" has a run with no app id; refusing to judge it`);
      const own = both.filter((x) => x.app?.id === pin);
      const idOf = (x) => (Number.isInteger(x.id) ? x.id : -1);
      const top = Math.max(-1, ...own.map(idOf));
      found = own.filter((x) => idOf(x) === top || !Number.isInteger(x.id));
    }
    if (found.length === 0) reasons.push(pin === undefined ? `required check "${name}" has not reported on the head SHA` : `required check "${name}" has not reported on the head SHA from app ${pin}, as the main ruleset requires`);
    if (pin !== undefined && found.length > 0) pinnedOk.push(found.every((r) => isGreen(r, true)));
    const said = new Set(); // a run both listings return is reported once
    for (const r of found) {
      if (isGreen(r, true)) continue;
      // An unfinished run is reported by its status, whatever conclusion it carries (Codex PR417-r3).
      const state = r.status === "completed" ? r.conclusion : r.status;
      const key = `${r.id}:${state}`;
      if (said.has(key)) continue;
      said.add(key);
      red.push({ check: name, suite: r.check_suite?.id, completedAt: r.completed_at, required: true, failed: r.status === "completed" && r.conclusion === "failure", msg: `required check "${name}" is ${state}, not success` });
    }
  }

  // Judged after the pinned block (Codex PR416-r2): a pinned run that block accepts counts as a success even when the
  // general `filter=latest` listing shows a superseded run in its place.
  if (runs.length > 0 && !runs.some((r) => isGreen(r, true)) && !pinnedOk.some(Boolean)) reasons.push("no CI check run succeeded");

  // 2. Codex PASS on this SHA (the review watcher's `codex-review` status, for this PR), and no other red status.
  const statuses = await allStatuses(gh, repo, sha);
  const { passLabel, reasons: codexReasons } = codexPass(statuses, pr, config);
  reasons.push(...codexReasons);

  // 2b. Floor guard (GI-1b): guard-path changes must be named by the PASS; a failing floor guard is set aside
  //     only when every hit it finds on this SHA has a valid Codex Keep (spec §4.4, GI-1 Dispositions).
  const fg = config.floorGuard;
  const fgFailed = fg ? red.filter((x) => x.check === fg.check && x.failed) : [];
  // A run's `path` may carry an `@refs/...` suffix (CI-T-b); only that suffix is dropped, so "floor-guard.yml@x.yml" is
  // another file. The same comparison is used here and in the set-aside below, so an unfinished guard run is never missed.
  const filePath = (p) => (typeof p === "string" ? p.replace(/@refs\/.*$/, "") : p);
  const otherFgRed = fg ? red.filter((x) => (x.check === fg.check || filePath(x.path) === fg.workflowPath) && !x.failed) : [];
  const judged = await judgeFloorGuard(gh, { repo, pr, sha, passLabel, changedFiles: p.changed_files, floorGuardFailed: fgFailed.length > 0, otherFloorGuardRed: otherFgRed.length > 0, mainSha: () => mainHead(gh, repo, config), guardReport, config, kkAnswers });
  reasons.push(...judged.reasons);
  const disposed = judged.disposed;
  let mainSha = judged.mainSha; // read once: the guard re-run and the compare in step 3 judge the same main
  // Workflow runs are matched by their file, not their name, so a PR-added workflow named "floor-guard" is never
  // set aside (pre-review finding 4).
  const isWf = (x, file) => x.workflow !== undefined && filePath(x.path) === file;
  // GI-3b (Codex PR409-r1): once the `main` ruleset requires the aggregator, GitHub refuses a red aggregator whatever
  // the Keeps say, so its failure is no longer set aside: the aggregator must be re-run green after the Keeps.
  const aggregatorBound = rulesetNames(config).includes(fg?.aggregatorCheck);
  // A red check run is set aside only when its check suite is the suite of the latest indexed run of the guard's (or,
  // while unbound, the aggregator's) own workflow file. A same-named check from another workflow, or one whose run the
  // index does not list yet, is never set aside (fail closed: an index lag refuses until it catches up).
  // A re-run attempt reuses its suite (Codex PR414-r2), so the indexed run must also be completed and the check must have
  // finished no later than that run was last updated: a check finished by a newer attempt than the index row shows refuses.
  const ownRun = (file) => workflows.find((w) => filePath(w.path) === file);
  const ownCheck = (x, name, file) => {
    const w = ownRun(file);
    if (x.check !== name || w === undefined || w.status !== "completed") return false; // the run, not only its check, has finished
    if (!Number.isInteger(x.suite) || !Number.isInteger(w.check_suite_id) || x.suite !== w.check_suite_id) return false;
    const done = typeof x.completedAt === "string" ? Date.parse(x.completedAt) : NaN;
    const updated = typeof w.updated_at === "string" ? Date.parse(w.updated_at) : NaN;
    return Number.isFinite(done) && Number.isFinite(updated) && done <= updated;
  };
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
    // Step 0 is decided from this read alone, before Linear or any other read (Codex PR416-r3).
    const step0 = prStepZero(p, { repo: args.repo, pr: args.pr });
    if (step0.final) {
      log(`REFUSED PR #${args.pr} at ${step0.sha.slice(0, 7)}:`);
      for (const r of step0.reasons) log(`  - ${r}`);
      return 1;
    }
    const kk = await kkAnswersForPr({ branch: p?.head?.ref, body: p?.body, key: env[KK_KEY_ENV], fetchImpl, sleep });
    log(`KK answers: ${kk.records.length} from ${kk.issues.join(", ") || "no issue"}${kk.error ? ` (none read: ${kk.error})` : ""}`);
    // release() reads the PR again after the Linear lookup and judges step 0 on that fresh read, so a PR retargeted or
    // changed during the lookup is judged as it is now (Codex PR417-r1). Only a read whose step 0 already passed precedes it,
    // so no determined refusal can be lost to that second read.
    return (await release(gh, { ...args, log, kkAnswers: kk.records })).code;
  } catch (err) {
    log(`CANNOT RUN: ${err instanceof CannotRun ? err.message : `unexpected error: ${String(err?.message ?? err).slice(0, 200)}`}`);
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
