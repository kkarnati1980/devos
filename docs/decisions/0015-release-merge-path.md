# 0015 — One Release merge path; the `main` ruleset as backstop

- **Status:** accepted (runner B, 12 Nov 2026, 20:40 IST), under ADR-0013 §6 (technical decision by the runner).
- **Issue:** DEVOS-143 (gate integrity Part 3). Spec: `claude/devos-gate-integrity-spec-v1.0.0.md` §6.

## Context
Until now, D1 ("green CI and a Codex PASS on the same SHA") was applied by instruction: runners called the merge API with `sha=` by hand. No code refused a merge. The spec asked for one merge function plus a GitHub-side backstop.

## Decision
1. **`scripts/release/merge.mjs` is the only merge path** for runners. It reads the stored results for the PR's current head SHA (check runs, the `codex-review` status that the review watcher already posts, `main` in the head) and merges pinned to that SHA. No second Codex status context is added. Contract: `docs/modules/GI-3.md`.
2. **Node, not shell:** the repo's script tests already run under `node --test`, and a fake `fetch` makes every refusal path testable without GitHub.
3. **"Green CI" means:** at least one check run, all completed, none failed, at least one succeeded, and every check in `required-checks.json` present and `success`. The list grows with the ruleset (below), so the script and the ruleset never disagree; the ruleset's own list is mirrored in `rulesetRequiredChecks` (see the GI-3b update at the end).
4. **Enforcement for the cloud runners (correction to the spec, verified 12 Nov):** the cloud build runners have **no** PreToolUse hook; the D7 hook belongs to DevOS's own agent runtime (M0.5/M1.5) and stays the control for DevOS Builder agents from P3. For the runners, enforcement is (a) the `main` ruleset, which is binding, and (b) the runner instructions, which will name this script as the only merge path once it merges (the coordinator updates both runner prompts).
5. **Ruleset on `main` (GI-3b, follow-up):** block direct pushes and force pushes; required status checks added one at a time, each only after it reports on every PR — `codex-review`, then the DEVOS-139 CI aggregator, then the DEVOS-141 floor guard. Bypass list: none for runners. The repo owner (KK) keeps GitHub's default admin bypass unless he decides otherwise (as applied, the ruleset has no bypass actors at all: see the GI-3b update at the end). Applying it needs Administration: write, which only the server's H3 token holds; the application, with the `gh api repos/kkarnati1980/devos/rulesets` output, will be appended here.
6. **Only the watcher's PASS counts:** the `codex-review` status must have been posted by `codexCreator` (`kkarnati1980`, the account behind the watcher's token). A workflow cannot forge it with `GITHUB_TOKEN` (it posts as `github-actions[bot]`). Residual: anything holding a token of that same account could post it; moving the watcher to a dedicated GitHub App identity closes that and is a follow-up.
7. **Main moving after the check:** `sha=` pins only the head; if `main` moves between the compare and the merge, GitHub still merges. GI-3b's ruleset turns on "require branches to be up to date" (strict) so GitHub refuses that case.

## Consequences
- A commit after a PASS voids it: statuses are read per head SHA, and GitHub's 409 on a moved head is reported, never retried.
- Until GI-3b is applied, a runner that ignores its instructions could still merge directly; the ruleset closes that.
- The cloud runner sessions authenticate to GitHub through the MCP connector, not a local token. Until they hold a token the script can use, they run the same checks by hand in the script's order and merge pinned to the SHA; the coordinator's prompt update sets which.

## Update — GI-3b applied (DEVOS-145, runner-b, 2 Dec 2026, 18:19 IST)
KK created the ruleset in the GitHub UI on 30 Nov 2026 at 18:09 IST. He holds admin, so the H3 token in item 5 was not needed. The repo owner has no bypass on this ruleset (`bypass_actors` is empty).

`gh api repos/kkarnati1980/devos/rulesets/28391256` → exit 0 (read 2026-12-02T12:49Z, 18:19 IST, 2 Dec 2026):
```json
{"id":28391256,"name":"main-protect","target":"branch","source_type":"Repository","source":"kkarnati1980/devos","enforcement":"active",
 "conditions":{"ref_name":{"exclude":[],"include":["~DEFAULT_BRANCH"]}},
 "rules":[{"type":"deletion"},{"type":"non_fast_forward"},
  {"type":"pull_request","parameters":{"required_approving_review_count":0,"dismiss_stale_reviews_on_push":false,"required_reviewers":[],"require_code_owner_review":false,"require_last_push_approval":false,"required_review_thread_resolution":false,"require_extra_approval_for_unattributed_changes":false,"allowed_merge_methods":["merge","squash","rebase"]}},
  {"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":true,"do_not_enforce_on_create":false,"required_status_checks":[{"context":"codex-review","integration_id":null}]}}],
 "created_at":"2026-11-30T12:39:24.300Z","updated_at":"2026-11-30T12:39:24.365Z","bypass_actors":[],"current_user_can_bypass":"never"}
```

**GC4 probe** (coordinator, 30 Nov 2026, 18:11 IST): an empty commit on origin/main pushed with `git push origin HEAD:refs/heads/main` → exit 1:
```
remote: error: GH013: Repository rule violations found for refs/heads/main.
- Changes must be made through a pull request.
- Required status check "codex-review" is expected.
 ! [remote rejected] HEAD -> main (push declined due to repository rule violations)
```
origin/main stayed at `bae4fe35`.

- Items 5 and 7 are now in force: direct and force pushes, deletion, and merging a head that does not contain `main` (strict) are refused by GitHub.
- **Residual (pre-review, 2 Dec):** the ruleset requires a `codex-review` status by name only (`integration_id: null`), so GitHub accepts it from any account with `statuses: write`, including a workflow's `GITHUB_TOKEN` as `github-actions[bot]`. Item 6's "only the watcher's PASS counts" is enforced by `merge.mjs` (AT2), not by the ruleset. A merge that bypasses the script could therefore pass the backstop with a forged status. Closing it needs the watcher to post through a dedicated GitHub App, whose `integration_id` the ruleset can then pin. That is the same follow-up item 6 already names, tracked as a checklist line on DEVOS-143.
- `scripts/release/required-checks.json` records the ruleset's required checks in `rulesetRequiredChecks` (then only `codex-review`; entries are `{ context, integrationId }` objects since Codex PR409-r1); AT10 in `merge-gate.test.mjs` fails if the ruleset list names a check the script does not enforce. Why a separate field: GI-3 contract, "GI-3b" section.
- **Still to add, one at a time, each only after it reports on every PR:** the `ci-gate` aggregator (DEVOS-139), then `floor-guard` (DEVOS-141). KK adds each in the GitHub UI (Settings → Rules → main-protect); the PR that records it updates `rulesetRequiredChecks`.

### `ci-gate` added (DEVOS-145, runner-b, 2 Dec 2026, 19:16 IST)
Before adding it, `ci-gate` reported `success` on the head of every open PR (#276, #282, #288, #289, #292, #298 and #299). KK added it in the GitHub UI on 2 Dec 2026 at 19:15 IST, pinned to **GitHub Actions**, so a status or check named `ci-gate` from any other source does not satisfy it. (Residual: any GitHub Actions job named `ci-gate`, including one in a workflow a PR adds, also posts as app 15368; GitHub does not tell them apart. `merge.mjs` does not tell them apart either: it requires the newest `ci-gate` check run from app 15368 to be a success, as the ruleset does (Codex PR414-r2), and judges every other check run and the latest indexed run of every workflow itself, but it never reconstructs which workflow run produced a check, because GitHub's listings lag, hide entries and reuse a check suite across re-run attempts (Codex PR409-r2 to PR412-r3; GI-3 design note "Release judges what GitHub lists for the head; it never reconstructs which workflow run produced a check"). An older skipped or neutral `ci-gate` superseded by a newer green one is accepted by the ruleset and by `merge.mjs` alike; an older *failed* one from another workflow still refuses through that workflow's latest indexed run. Which runs the ruleset counts is never rebuilt by `merge.mjs`: since the PR414 review-round limit it refuses unless GitHub reports the PR's `mergeable_state` as `clean`, `has_hooks` or `unstable` (GI-3 AT12); that value is computed asynchronously and can change before the merge PUT, which GitHub then refuses (405) and Release reports as a refusal. That verdict is the same for every caller only while `main-protect` has no bypass actors; adding one (for example the admin role) reopens AT12 and needs a new design. Closing this gap needs a change where the result is produced, such as a required-workflow rule or an aggregator result only `ci-gate.yml` can produce; it is a follow-up line on DEVOS-145.) That answers Codex PR299-r1's "no green CI on a direct merge": `ci-gate` is the aggregator, and it fails unless every other check on the SHA, floor-guard included, has passed or been disposed of. **Residual (Codex PR412-r1), stale green:** `ci-gate` judges the other checks once, when it runs. A later failed re-run of a watched job leaves the earlier `ci-gate` success in place (CI-T-b, "Stale green"), so a direct merge through GitHub, which requires only `ci-gate` among CI checks, can pass on stale green CI. `merge.mjs` is not affected: step 1 judges every check run on the SHA when it is run. Closing it on the GitHub side needs the watched jobs as required checks of their own, or a re-trigger of `ci-gate` after any re-run; that is a ruleset change for KK, tracked as a checklist line on DEVOS-145.

`gh api repos/kkarnati1980/devos/rulesets/28391256` → exit 0 (read 2026-12-02T13:46Z, 19:16 IST):
```json
"updated_at":"2026-12-02T13:45:45.721Z",
{"type":"required_status_checks","parameters":{"do_not_enforce_on_create":false,"required_status_checks":[{"context":"codex-review","integration_id":null},{"context":"ci-gate","integration_id":15368}],"strict_required_status_checks_policy":true}}
```
(`15368` is GitHub Actions' app id. The other rules are unchanged from the 30 Nov record above.)

- `required-checks.json`: `rulesetRequiredChecks` = `[{"context":"codex-review","integrationId":null},{"context":"ci-gate","integrationId":15368}]` (each entry as the ruleset stores it; Codex PR409-r1 changed the shape from plain names), and `ci-gate` is added to `requiredCheckRuns`, so the Release script refuses a head without a successful `ci-gate` check run (AT6) and AT10 holds.
- **Still open, as GI-3c (DEVOS-276):** GitHub does not yet refuse a direct merge whose `codex-review` success came from an account other than the watcher, or that names another PR (the residual above; Codex PR299-r1 to r3). Its acceptance test GC4b, the chosen design (a GitHub App identity for the watcher) and the cutover steps are in DEVOS-276. `floor-guard` as a ruleset check of its own goes there too. **GC4 is therefore not complete:** this record and the mirror below do not claim it (GI-3 contract, design note "GI-3b records; it does not complete GC4").

### Re-read before the replacement PR (DEVOS-145, runner-b, 2026-12-07T23:54Z, 05:24 IST, 8 Dec 2026)
`gh api repos/kkarnati1980/devos/rulesets/28391256` → exit 0: `enforcement` `active`, `updated_at` still `2026-12-02T13:45:45.721Z`, and the same rules as the 2 Dec record above (deletion, non_fast_forward, pull_request, required_status_checks `codex-review` with `integration_id` null and `ci-gate` with `integration_id` 15368, strict). `ci-gate` reports on every PR head as a GitHub Actions check run (app id 15368), e.g. 18/18 green check runs on #407's head `d46b1ca3`.
