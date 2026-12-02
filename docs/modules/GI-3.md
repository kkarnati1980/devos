# GI-3 — Gate integrity Part 3: the Release merge path (contract)

- **Linear:** DEVOS-143 (High) · Lane C · parent DEVOS-140
- **Spec:** KK, `claude/devos-gate-integrity-spec-v1.0.0.md` §6 (claude.ai Project), with the 12 Nov correction in DEVOS-143 (the cloud runners have no PreToolUse hook).
- **Depends on:** the review watcher's `codex-review` commit status (docs/modules/review-watch.md, step 6). Coordinates with DEVOS-139 (CI aggregator) and DEVOS-141 (floor guard).
- **Owned files:** `scripts/release/merge.mjs`, `scripts/release/required-checks.json`, `scripts/test/merge-gate.test.mjs`, this contract, `docs/decisions/0015-release-merge-path.md`.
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
| AT10 | (GI-3b) `rulesetRequiredChecks` in `required-checks.json` lists `codex-review`, has no duplicates, and every name in it is enforced by the script (it is `codexContext` or is in `requiredCheckRuns`) |

## Pass rule
`node --test scripts/test/merge-gate.test.mjs` exits 0 with 12 tests passing, and the diff touches only the owned files above.

## Green (DEVOS-143)
- **GC5** is AT5 (script side).
- **GC4** (direct merge refused, direct push rejected) is completed by GI-3b's ruleset; evidence goes on DEVOS-140.
  - *Added 2 Dec 2026 (runner-b):* the ruleset delivers it in two tasks. **GI-3b** (DEVOS-145): direct and force pushes are rejected, and a direct merge without a `codex-review` success and a GitHub Actions `ci-gate` success is refused (ruleset 28391256). **GI-3c** (DEVOS-276): a direct merge whose `codex-review` success was not posted by the review watcher is refused (acceptance test GC4b). Evidence for both goes on DEVOS-140.

## DEVOS-148: backoff between GET retries (runner-b, 13 Nov 2026, ADR-0013)
- Codex PR67-r2 (low): `githubClient` retried a failed GET at once, so a short GitHub blip used up every retry together. Now each retry waits `backoffMs(i)`: base 500 ms doubling per attempt, capped at 4 s, with "equal jitter" (a random point in the upper half), so retries from two runners do not line up and the wait is never near zero. A random source outside [0, 1] or NaN is clamped. **Runner decision:** equal rather than full jitter, because a full-jitter wait of ~0 ms is the immediate retry this issue removes.
- The sleep and the random source are injectable (`githubClient({ sleep, random })`, `main(argv, { sleep })`); tests never wait for real.
- **Tests** (`scripts/test/merge-gate.test.mjs`): two 502s then success → two waits, in [250, 500] and [500, 1000] ms; no failures → no wait; a GET network error → retried after one wait; the merge PUT failing in flight → no wait and no retry (read back); exact schedule at jitter 0 and 1, the cap, and clamping of bad random values. AT9 passes the fake sleep.

## GI-3b: the `main` ruleset recorded (DEVOS-145, runner-b, 2 Dec 2026, ADR-0013)
- **Applied by KK** in the GitHub UI on 30 Nov 2026, 18:09 IST: ruleset `main-protect` (id 28391256). He holds admin, so the H3 token was not needed. GC4 verified the same day (evidence on DEVOS-140 and in ADR-0015).
- **`rulesetRequiredChecks`** (new field in `required-checks.json`) mirrors the ruleset's `required_status_checks` list. It starts as `["codex-review"]`. **Runner decision:** a separate field rather than adding `codex-review` to `requiredCheckRuns`, because `codex-review` is a commit status, not a check run; listing it in `requiredCheckRuns` would make step 2 look for a check run that never exists and refuse every merge. The script already enforces it through `codexContext` (step 3).
- **AT10** keeps the two in step: a check the ruleset requires but the script does not enforce fails the test. When KK adds the next check (the `ci-gate` aggregator, then `floor-guard`) to the ruleset, the same PR that records it here adds it to `rulesetRequiredChecks` and, if not already there, to `requiredCheckRuns`.
- **`ci-gate` added** (KK, 2 Dec 2026, 19:15 IST, pinned to GitHub Actions, id 15368): `rulesetRequiredChecks` = `["codex-review", "ci-gate"]`, and `requiredCheckRuns` = `["floor-guard", "ci-gate"]`. The test fixtures' default CI now includes a green `ci-gate`, and AT6 also checks that a head without one is refused under the default config.
- Pass rule for this section: `node --test scripts/test/merge-gate.test.mjs` exits 0 with AT10 passing.

## GI-3c: the watcher's identity enforced by GitHub (DEVOS-276, split by runner-b on 2 Dec 2026, ADR-0013)
- **Why it is split out:** Codex PR299-r1 and r2 (high) found that the ruleset accepts a `codex-review` success from any source. GitHub can pin a required status only to a GitHub App, and the watcher posts with a user token, so no ruleset edit and no file in this module can close it. The fix needs either a GitHub App identity for the watcher (KK creates the App, and the server changes) or a verifier whose required check a PR branch cannot forge. Both are a second concern with a design of their own, so they get their own task and PR (size rule: one concern per PR). **Runner decision**, recorded with this reason.
- **Acceptance test GC4b (kept, moved here, not weakened):** a PR whose head has green CI and a `codex-review` success posted by any account other than `codexCreator`, or with a PASS label naming another PR, cannot be merged through GitHub. Proof: a probe PR in the real repo, the refused merge recorded in ADR-0015, and evidence on DEVOS-140.
- Also in GI-3c: `floor-guard` as a ruleset check of its own. It is already enforced through `ci-gate` (the aggregator fails on an undisposed floor-guard failure).
- Until GI-3c lands, the Release script (AT2) remains the only control on the watcher's identity, as ADR-0015 item 6 already states.
