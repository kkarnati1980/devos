# GI-3 — Gate integrity Part 3: the Release merge path (contract)

- **Linear:** DEVOS-143 (High) · Lane C · parent DEVOS-140
- **Spec:** KK, `claude/devos-gate-integrity-spec-v1.0.0.md` §6 (claude.ai Project), with the 12 Nov correction in DEVOS-143 (the cloud runners have no PreToolUse hook).
- **Depends on:** the review watcher's `codex-review` commit status (docs/modules/review-watch.md, step 6). Coordinates with DEVOS-139 (CI aggregator) and DEVOS-141 (floor guard).
- **Owned files:** `scripts/release/merge.mjs`, `scripts/release/required-checks.json`, `scripts/test/merge-gate.test.mjs`, this contract, `docs/decisions/0015-release-merge-path.md`. GI-3b also touches `scripts/test/merge-gate-floor-guard.test.mjs` (GI-1b's tests of `merge.mjs`; B2b and the `UNBOUND` config) and adds a dated amendment note to `docs/modules/GI-1b.md` (see "Codex PR409-r1" below).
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
| AT10 | (GI-3b) `rulesetRequiredChecks` in `required-checks.json` is exactly the ruleset's list (`codex-review` from any source, `ci-gate` pinned to app 15368), has no duplicates, and every name in it is enforced by the script (it is `codexContext` or is in `requiredCheckRuns`) |
| AT11 | (GI-3b) a ruleset-pinned check counts only from its app: a `ci-gate` success from another app or with no app refuses; the GitHub Actions one passes only with a successful latest run of `ci-gate.yml` itself (a same-named job in another workflow refuses) |

## Pass rule
`node --test scripts/test/merge-gate.test.mjs` exits 0 with 12 tests passing, and the diff touches only the owned files above.

## Green (DEVOS-143)
- **GC5** is AT5 (script side).
- **GC4** (direct merge refused, direct push rejected) is completed by GI-3b's ruleset; evidence goes on DEVOS-140.
  - *7 Dec 2026 (runner-b):* not yet complete. GI-3b's ruleset rejects direct pushes, but GitHub still accepts a `codex-review` success from any source on a direct merge; see the design note "GI-3b records; it does not complete GC4" below. GC4 is not to be marked done until DEVOS-276 (GI-3c) has passed its GC4b probe.

## DEVOS-148: backoff between GET retries (runner-b, 13 Nov 2026, ADR-0013)
- Codex PR67-r2 (low): `githubClient` retried a failed GET at once, so a short GitHub blip used up every retry together. Now each retry waits `backoffMs(i)`: base 500 ms doubling per attempt, capped at 4 s, with "equal jitter" (a random point in the upper half), so retries from two runners do not line up and the wait is never near zero. A random source outside [0, 1] or NaN is clamped. **Runner decision:** equal rather than full jitter, because a full-jitter wait of ~0 ms is the immediate retry this issue removes.
- The sleep and the random source are injectable (`githubClient({ sleep, random })`, `main(argv, { sleep })`); tests never wait for real.
- **Tests** (`scripts/test/merge-gate.test.mjs`): two 502s then success → two waits, in [250, 500] and [500, 1000] ms; no failures → no wait; a GET network error → retried after one wait; the merge PUT failing in flight → no wait and no retry (read back); exact schedule at jitter 0 and 1, the cap, and clamping of bad random values. AT9 passes the fake sleep.

## GI-3b: the `main` ruleset recorded (DEVOS-145, runner-b, ADR-0013)
- **Applied by KK** in the GitHub UI on 30 Nov 2026, 18:09 IST: ruleset `main-protect` (id 28391256). He holds admin, so the H3 token was not needed. The GC4 push probe (a direct push to `main` is rejected, GH013) is recorded in ADR-0015. On 2 Dec, 19:15 IST, KK added `ci-gate`, pinned to GitHub Actions (app id 15368).
- **`rulesetRequiredChecks`** (new field in `required-checks.json`) mirrors the ruleset's `required_status_checks` list as `{ context, integrationId }` entries: `codex-review` (any source, `null`) and `ci-gate` (15368). **Runner decision:** a separate field rather than adding `codex-review` to `requiredCheckRuns`, because `codex-review` is a commit status, not a check run; listing it in `requiredCheckRuns` would make step 2 look for a check run that never exists and refuse every merge. The script already enforces it through `codexContext` (step 3). `ci-gate` is a check run, so it is also added to `requiredCheckRuns`: the Release script then refuses a head without a successful `ci-gate` (AT6).
- **AT10** keeps the two in step: a check the ruleset requires but the script does not enforce fails the test. When KK adds the next check (`floor-guard`), the PR that records it adds it to `rulesetRequiredChecks` and, if not already there, to `requiredCheckRuns`.
- **Design note — "GI-3b records; it does not complete GC4"** (7 Dec 2026, after the review-round limit on #299). #299 ran 3 Codex rounds, each with the same high finding: the ruleset accepts a `codex-review` success from any source, so a merge through GitHub rather than `merge.mjs` can use a forged or wrong-PR PASS. That gap is real and is not closed here. What kept the finding coming back was that #299 also edited the GC4 wording and moved GC4b, so each round judged it as the PR that completes GC4. This replacement removes that class: it makes no claim that GC4 is met, leaves the GC4 line's wording and every existing acceptance criterion unchanged, and only strengthens test bodies (AT6 refuses a head without `ci-gate`; AT8 adds a green `ci-gate` to its fixture) and adds AT10. Its whole deliverable is the mirror (the field, AT10, the `ci-gate` entry in `requiredCheckRuns`) and the recorded ruleset in ADR-0015. GC4 stays open under DEVOS-143. Its remaining half, acceptance test GC4b (a direct merge whose `codex-review` success was not posted by the watcher, or names another PR, is refused by GitHub), is owned by GI-3c (DEVOS-276), which is paused for budget (KK, 5 Dec 2026). Until it lands, the Release script (AT2) remains the only control on the watcher's identity, as ADR-0015 item 6 states.
- Pass rule for this section: `node --test scripts/test/merge-gate.test.mjs scripts/test/merge-gate-floor-guard.test.mjs` exits 0 with AT10, AT11 and B2b passing.
- **Codex PR409-r1 (2 mediums, 1 low, all accepted; runner decision, ADR-0013):**
  - *The ruleset is the authority on its own checks.* `rulesetRequiredChecks` entries are now `{ context, integrationId }`, exactly as the ruleset stores them. In step 2, a required check that the ruleset pins to an app counts only when that app posted it (`app.id`), so a `ci-gate` success from another app no longer passes the Release preflight while GitHub would refuse the merge (AT11).
  - *No set-aside of a ruleset-required aggregator.* GI-1b let valid Keeps set aside a failed `ci-gate` as well as the floor guard. GitHub now refuses a red `ci-gate` whatever the Keeps say, so `merge.mjs` sets aside the aggregator's failure only while the ruleset does not require it; under the default config a red `ci-gate` refuses, and the aggregator must be re-run green after the Keeps (it reads them since GI-1d). The floor guard's own failure is still set aside. Every GI-1b test except B2b keeps its exact assertions under an `UNBOUND` config (the ruleset without `ci-gate`), so a red `ci-gate` in a fixture cannot make a refusal test pass on its own; B2b covers the default config both ways.
  - AT10 now compares the whole list, so dropping `ci-gate` from it fails the test.
- **Codex PR409-r2 (2 mediums, 1 low, all accepted):** GitHub Actions' app id 15368 is shared by every workflow, so a pinned `ci-gate` check run does not prove the aggregator ran. While the ruleset requires the aggregator, `merge.mjs` also requires the latest run of `aggregatorWorkflowPath` (`ci-gate.yml`) to exist and have succeeded; that is a refusal reason Keeps never set aside (AT11). B2b now tests each half alone: a red check with a green workflow run, and a green check with a red run, both refuse with their own reason. ADR-0015 shows the object shape of `rulesetRequiredChecks`.
