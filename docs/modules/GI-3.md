# GI-3 — Gate integrity Part 3: the Release merge path (contract)

- **Linear:** DEVOS-143 (High) · Lane C · parent DEVOS-140
- **Spec:** KK, `claude/devos-gate-integrity-spec-v1.0.0.md` §6 (claude.ai Project), with the 12 Nov correction in DEVOS-143 (the cloud runners have no PreToolUse hook).
- **Depends on:** the review watcher's `codex-review` commit status (docs/modules/review-watch.md, step 6). Coordinates with DEVOS-139 (CI aggregator) and DEVOS-141 (floor guard).
- **Owned files:** `scripts/release/merge.mjs`, `scripts/release/required-checks.json`, `scripts/test/merge-gate.test.mjs`, `scripts/test/merge-gate-floor-guard.test.mjs` (shared with GI-1b; GI-3b adds B15 and pins its config), this contract, `docs/decisions/0015-release-merge-path.md`.
- **Decision record:** `docs/decisions/0015-release-merge-path.md`.

## Goal
Every merge into `main` goes through one function that refuses unless the stored results are green for the PR's **current head SHA**, and that merges pinned to that SHA. Any commit after the review voids the PASS. A GitHub ruleset on `main` is the backstop (task GI-3b, below).

## Split (size check)
- **GI-3a (this PR):** the Release script, its config and tests, and the decision note. About 400 lines, one concern.
- **GI-3b (follow-up):** apply the `main` ruleset (block direct and force pushes; required checks). Applying it needs a token with repository Administration: write (the H3 token on the server), which the cloud runners do not hold. Required checks are added one at a time, each only after it reports on every PR: `codex-review` first, then the DEVOS-139 aggregator, then the DEVOS-141 floor guard. Each addition also goes into `required-checks.json` so the script and the ruleset agree.

## Behaviour — `node scripts/release/merge.mjs <pr> [--repo owner/name] [--dry-run]`
1. Read the PR. Refuse if it is not open, is a draft, does not target `main`, or its head is not in this repository.
2. **Green CI on the head SHA:** read every check run (latest per name, all pages). Refuse if there are none, if any is not completed, if any concluded other than success/skipped/neutral, or if none succeeded. The latest GitHub Actions run of every workflow on the SHA (highest run number, then attempt) must be completed with success/skipped/neutral, as the review watcher judges CI: a workflow whose later jobs (`needs:`) do not exist yet still refuses, and an older run superseded by a newer one (e.g. cancelled by concurrency after a reopen) is ignored. Every name in `requiredCheckRuns` must be present and `success` (a skipped required check is refused).
3. **Codex PASS on the head SHA:** the latest `codex-review` status must be `success`, must have been posted by the review watcher's account (`codexCreator` in `required-checks.json`, so a workflow's `GITHUB_TOKEN` cannot forge it), its description must start `Codex PASS`, and its `PR<n>-r<k>` label must name this PR. Any other status context on the SHA that is not `success` refuses.
4. **Main in the head (ADR-0013):** read the current `main` SHA; `compare main...head` must be `ahead` or `identical`.
5. **Floor guard:** once DEVOS-141 lands, its check name is added to `requiredCheckRuns` (step 2). Dispositions (spec §4.4) are handled with Part 1.
6. Merge with `PUT …/pulls/<n>/merge`, `sha=<evaluated head>`, `merge_method=merge`. GitHub refuses with 409 if the head moved; the script reports the refusal and **never retries the merge**. If the PUT's outcome is ambiguous (timeout or network error, a 5xx, or a 2xx without a readable `merged: true`), the PR is read back and the PUT is never re-sent: merged on the same head → exit 0; not merged → exit 2; unreadable → exit 2 with "merge outcome unknown". Lists longer than 20 pages refuse to be judged (exit 2).
7. Exit codes: `0` merged (or would merge, `--dry-run`) · `1` refused · `2` could not run. Exit 2 never merges.
8. Token from `GH_TOKEN`, `GITHUB_TOKEN`, or `gh auth token`; never printed. Every call has a 30 s timeout (ADR-0011); GETs are retried twice on 5xx or network errors, the merge PUT never. Between GET attempts the script waits with bounded exponential backoff and jitter (DEVOS-148, ADR-0011 §9): before retry *i* a random wait in [d/2, d] with d = min(500 ms × 2^(i−1), 4 s), so the default two retries wait at most 1.5 s in all. The PUT never waits.

## Acceptance tests (`scripts/test/merge-gate.test.mjs`)
| # | Pass when |
|---|---|
| AT1 | All green: exactly one merge call, pinned to the evaluated head SHA, method `merge` |
| AT2 | A missing, failed, pending, non-PASS or other-PR `codex-review` status, or a PASS posted by any account other than `codexCreator` (e.g. `github-actions[bot]`) or with no creator, refuses, with no merge call |
| AT3 | Failed, cancelled, timed-out, in-progress, absent or all-skipped CI refuses, with no merge call |
| AT3b | A workflow whose latest run is queued, in progress, failed or cancelled refuses; an older cancelled run superseded by a successful one, or a failed attempt superseded by a successful re-run, does not block |
| AT4 | `main` behind or diverged from the head refuses, with no merge call |
| AT5 | GC5: a head that moved between check and merge (GitHub 409) is refused and the merge is not retried; statuses are read for the head SHA only |
| AT5b | A merge PUT that fails in flight is read back: merged → exit 0, not merged → exit 2; the PUT is sent once. A PASS on an older SHA is never read for the new head |
| AT5c | (Codex PR67-r1) A 502/504 or an unreadable 200 on the merge PUT is read back: merged → exit 0, not merged → exit 2; a 405 stays a refusal (exit 1) |
| AT6 | A check named in `requiredCheckRuns` that is missing or skipped refuses; present and `success` passes |
| AT7 | A closed, draft, wrong-base or fork-headed PR, or another status that is failure, error or pending, refuses |
| AT8 | `--dry-run` never merges; a failure among check runs on page 2 is seen |
| AT9 | Bad arguments (including a `--repo` segment of dots), a network failure or persistent 5xx exit 2 with no merge; two 5xx on GET are retried; every call carries a timeout; the token never appears in output |
| AT10 | (GI-3b, DEVOS-145) `required-checks.json` records the `main-protect` ruleset (id, strict, its required checks with their apps); every check the ruleset requires is `codexContext` or in `requiredCheckRuns`; with the shipped config a head where `ci-gate` is missing or skipped refuses, with no merge call |
| AT10b | (DEVOS-145, 19-check ruleset) `requiredCheckRuns` lists `floor-guard`, `ci-gate` and the 16 job checks KK added on 8 Dec 2026, and nothing the ruleset does not name; the default fakes report all of them green (AT10 case in `merge-gate.test.mjs`) |
| B16 | (DEVOS-145, `merge-gate-floor-guard.test.mjs`) with the shipped config, a failed `floor-guard` whose hits all have valid Keeps is still refused, with the reason "the main ruleset requires \"floor-guard\" by name, so Keeps cannot clear it", plus the failed check and workflow; no merge call. The same head with a green floor guard merges |

## Pass rule
`node --test scripts/test/merge-gate.test.mjs` exits 0 with 12 tests passing, and the diff touches only the owned files above.

## Green (DEVOS-143)
- **GC5** is AT5 (script side).
- **GC4** (direct merge refused, direct push rejected) is completed by GI-3b's ruleset; evidence goes on DEVOS-140.

## DEVOS-148: backoff between GET retries (runner-b, 13 Nov 2026, ADR-0013)
- Codex PR67-r2 (low): `githubClient` retried a failed GET at once, so a short GitHub blip used up every retry together. Now each retry waits `backoffMs(i)`: base 500 ms doubling per attempt, capped at 4 s, with "equal jitter" (a random point in the upper half), so retries from two runners do not line up and the wait is never near zero. A random source outside [0, 1] or NaN is clamped. **Runner decision:** equal rather than full jitter, because a full-jitter wait of ~0 ms is the immediate retry this issue removes.
- The sleep and the random source are injectable (`githubClient({ sleep, random })`, `main(argv, { sleep })`); tests never wait for real.
- **Tests** (`scripts/test/merge-gate.test.mjs`): two 502s then success → two waits, in [250, 500] and [500, 1000] ms; no failures → no wait; a GET network error → retried after one wait; the merge PUT failing in flight → no wait and no retry (read back); exact schedule at jitter 0 and 1, the cap, and clamping of bad random values. AT9 passes the fake sleep.

## GI-3b: the ruleset recorded (DEVOS-145, runner-b, 8 Dec 2026, ADR-0013)
- **What changes:** `required-checks.json` gains a `ruleset` record (the live `main-protect` ruleset, id 28391256: strict, required `codex-review` from any source and `ci-gate` from GitHub Actions, app 15368), and `ci-gate` joins `requiredCheckRuns`. AT10 pins both.
- **Design note, "GitHub enforces the ruleset at the merge; Release fails early by name" (replaces the PR #299 → #419 line of work).** Seven PRs (#299, #409, #412, #414, #416, #417, #419) each ended at the review-round limit because each tried to make Release *re-derive* what the ruleset decides: which app produced a check, which suite or run is newest, whether GitHub's listings are self-consistent. Every such rule invited a new edge case of GitHub's data. The ruleset is enforced by GitHub on the merge `PUT` itself, so a head the ruleset refuses is refused there (HTTP 405), and Release reports that as a refusal (AT5c: a 405 stays exit 1). Release's own checks stay what ADR-0015 item 3 says: every listed check run completed and green, every name in `requiredCheckRuns` present and `success`. It does **not** pin apps, rebuild GitHub's eligibility rules, or reconcile inconsistent listings. **Scope line:** a GitHub reply that is internally inconsistent is GitHub's to resolve at the `PUT`; it is not a Release defect.
- **Why this is safe:** the two ways Release could be weaker than the ruleset (an app other than 15368 posting `ci-gate`; a stale green after a re-run) both end at the `PUT`, where the ruleset refuses or accepts exactly as it would for a direct merge. Release can only be *stricter* than GitHub (it also demands every other check green and the floor guard), never looser.
- **Residuals, unchanged and tracked on DEVOS-145:** `codex-review` is accepted from any source by the ruleset (GI-3c, DEVOS-276); `ci-gate` provenance within app 15368 must be fixed where the result is produced; `floor-guard` is added to the ruleset later, by KK, the same way.
- **The earlier listing-hardening branches** (`kishore/devos-145-wip-r3` … `-r6`) are not merged. Their lows (status timestamps, PR file `filename`, `allStatuses` double read) stay on DEVOS-145 as optional hardening, not as GI-3b acceptance items.
- **Codex PR421-r1 (2 mediums, 1 low).**
  - *Fixed (medium):* with valid floor-guard Keeps, `merge.mjs` set aside a failed `ci-gate` even after it joined `requiredCheckRuns`, so Release would send a PUT that the ruleset refuses. Now a required check is never set aside unless it is the floor guard's own check (`setAside` in `merge.mjs`). `ci-gate.mjs` applies the same Keeps itself and turns green on a re-run, so a Keep-disposed PR still merges once `ci-gate` is green. Test B15 (`scripts/test/merge-gate-floor-guard.test.mjs`) covers both cases. That file's other tests now pin the config they were written for (`requiredCheckRuns: ["floor-guard"]`), so their GI-1b expectations are unchanged. The GI-1b test file is touched only for this reason.
  - *Recorded (medium), "stale green" at the ruleset:* CI-T-b asks DEVOS-145 to keep the watched jobs as required checks, or to add a re-trigger, before `ci-gate` is the only required CI check. KK made `ci-gate` the only required CI check on 2 Dec, so that condition is **not yet met**. A later failed re-run of a watched job leaves `ci-gate` green, and a direct GitHub merge would pass. This PR records the ruleset; it does not create the gap. Release itself is not affected, because it judges every check run on the head (ADR-0015 item 3). The ruleset fix is KK's to apply, since it is a ruleset change that needs Administration access: add the watched jobs that have no path filter as required checks, or add a `ci-gate` re-trigger. It is carded to KK together with `floor-guard`, and it stays an open line on DEVOS-145. DEVOS-145 is not closed until it is done.
  - *Low:* the "12 tests" Pass rule count stays as written; a reworded Pass rule line is a floor-guard `contract-weakened` hit. It remains on DEVOS-145.
- **Codex PR421-r2 (1 medium, fixed; 1 low, kept as above).** The r1 fix covered only the required *check* record, so a failed latest `ci-gate.yml` *workflow* run was still set aside next to a green `ci-gate` check. **Design rule, which removes the class:** once the aggregator is in `requiredCheckRuns`, no aggregator result (check or workflow) is ever set aside. Keeps set aside only the floor guard's own check and workflow (`aggregatorRequired` in `merge.mjs`). Before GI-3b (aggregator not required), the GI-1b set-aside is unchanged. B15 now also covers a green check with a failed workflow.

## DEVOS-145: the 19-check ruleset recorded (runner-b, 8 Dec 2026, ADR-0013)
- **What changed at GitHub:** on 8 Dec 2026 (18:29 IST) KK added `floor-guard` and the 16 job checks to `main-protect` (card on DEVOS-145, "ruleset: done" 18:30 IST). The read-back lists 19 required checks: `codex-review` (any source) and 18 check runs from GitHub Actions (app 15368).
- **What changes here:** `required-checks.json` records all 19 in `ruleset.requiredStatusChecks`, and `requiredCheckRuns` lists the 18 check runs, so Release and the ruleset name the same checks (ADR-0015 item 3). AT10 pins the list both ways.
- **Design rule, "a check the ruleset names is never set aside":** this already held for `ci-gate` (`aggregatorRequired`). It now holds for the floor guard (`guardRequired` in `merge.mjs`, read from the ruleset record). The floor guard's own check never turns green on Keeps, so GitHub refuses a merge while it is red; Release refuses first and names the cause. Consequence, recorded in ADR-0015: a Codex `FLOOR-GUARD KEEP` no longer lets a PR with a red floor guard merge; the hit has to be removed. The same applies to KK's keep answers on KK-only hits (GI-1e). `ci-gate` still applies Keeps (GI-1d) and turns green; that is harmless, since the ruleset also requires `floor-guard`.
- **Stale green closed:** every watched job is now a required check by name, which is CI-T-b's condition. Every job runs on every PR (no path filters, checked on `72cc8393`: all 18 check runs success), so no PR blocks on a check that never reports.
- **Tests:** the merge-gate fakes now report every required check green (`REQUIRED_RUNS`); the GI-1b tests keep the 2-check ruleset they were written for (`GI1B_RULESET`); B15's merge case runs with that 2-check config; B16 is new.

