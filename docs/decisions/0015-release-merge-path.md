# 0015 — One Release merge path; the `main` ruleset as backstop

- **Status:** accepted (runner B, 12 Nov 2026, 20:40 IST), under ADR-0013 §6 (technical decision by the runner).
- **Issue:** DEVOS-143 (gate integrity Part 3). Spec: `claude/devos-gate-integrity-spec-v1.0.0.md` §6.

## Context
Until now, D1 ("green CI and a Codex PASS on the same SHA") was applied by instruction: runners called the merge API with `sha=` by hand. No code refused a merge. The spec asked for one merge function plus a GitHub-side backstop.

## Decision
1. **`scripts/release/merge.mjs` is the only merge path** for runners. It reads the stored results for the PR's current head SHA (check runs, the `codex-review` status that the review watcher already posts, `main` in the head) and merges pinned to that SHA. No second Codex status context is added. Contract: `docs/modules/GI-3.md`.
2. **Node, not shell:** the repo's script tests already run under `node --test`, and a fake `fetch` makes every refusal path testable without GitHub.
3. **"Green CI" means:** at least one check run, all completed, none failed, at least one succeeded, and every check in `required-checks.json` present and `success`. The list starts empty and grows with the ruleset (below), so the script and the ruleset never disagree.
4. **Enforcement for the cloud runners (correction to the spec, verified 12 Nov):** the cloud build runners have **no** PreToolUse hook; the D7 hook belongs to DevOS's own agent runtime (M0.5/M1.5) and stays the control for DevOS Builder agents from P3. For the runners, enforcement is (a) the `main` ruleset, which is binding, and (b) the runner instructions, which will name this script as the only merge path once it merges (the coordinator updates both runner prompts).
5. **Ruleset on `main` (GI-3b, follow-up):** block direct pushes and force pushes; required status checks added one at a time, each only after it reports on every PR — `codex-review`, then the DEVOS-139 CI aggregator, then the DEVOS-141 floor guard. Bypass list: none for runners. The repo owner (KK) keeps GitHub's default admin bypass unless he decides otherwise. Applying it needs Administration: write, which only the server's H3 token holds; the application, with the `gh api repos/kkarnati1980/devos/rulesets` output, will be appended here.
6. **Only the watcher's PASS counts:** the `codex-review` status must have been posted by `codexCreator` (`kkarnati1980`, the account behind the watcher's token). A workflow cannot forge it with `GITHUB_TOKEN` (it posts as `github-actions[bot]`). Residual: anything holding a token of that same account could post it; moving the watcher to a dedicated GitHub App identity closes that and is a follow-up.
7. **Main moving after the check:** `sha=` pins only the head; if `main` moves between the compare and the merge, GitHub still merges. GI-3b's ruleset turns on "require branches to be up to date" (strict) so GitHub refuses that case.

## Consequences
- A commit after a PASS voids it: statuses are read per head SHA, and GitHub's 409 on a moved head is reported, never retried.
- Until GI-3b is applied, a runner that ignores its instructions could still merge directly; the ruleset closes that.
- The cloud runner sessions authenticate to GitHub through the MCP connector, not a local token. Until they hold a token the script can use, they run the same checks by hand in the script's order and merge pinned to the SHA; the coordinator's prompt update sets which.

## GI-3b applied (DEVOS-145)
KK applied the ruleset on 30 Nov 2026 and added `ci-gate` on 2 Dec 2026 (19:15 IST); GC4 (a direct push to `main` rejected) was verified on 30 Nov. Read back on 8 Dec 2026, 11:30 IST, with `gh api repos/kkarnati1980/devos/rulesets/28391256`:

```
{"id":28391256,"name":"main-protect","target":"branch","enforcement":"active","bypass_actors":[],
 "conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},
 "rules":[{"type":"deletion"},{"type":"non_fast_forward"},
  {"type":"pull_request","parameters":{"required_approving_review_count":0,"allowed_merge_methods":["merge","squash","rebase"],...}},
  {"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":true,"do_not_enforce_on_create":false,
   "required_status_checks":[{"context":"codex-review","integration_id":null},{"context":"ci-gate","integration_id":15368}]}}]}
```

- Item 5 is met for `codex-review` and the DEVOS-139 aggregator (`ci-gate`); the floor guard is still to come. The bypass list is empty.
- Item 7 is met: `strict_required_status_checks_policy` is true.
- `required-checks.json` records this ruleset and requires `ci-gate` by name (item 3). GitHub enforces the ruleset at the merge `PUT`; Release does not re-derive it (GI-3 design note "GitHub enforces the ruleset at the merge; Release fails early by name").
- **Open residual, "stale green" (CI-T-b, Codex PR421-r1):** `ci-gate` is the only required CI check, but it does not re-run when a watched job is re-run later. A direct GitHub merge could therefore pass on an old green `ci-gate`. CI-T-b's condition (keep the watched jobs without path filters as required checks, or add a re-trigger) is not met yet. Release is not affected, because it judges every check run. Closing the gap needs a ruleset change by KK. It is tracked on DEVOS-145 and carded with the `floor-guard` addition.

## The 19-check ruleset (DEVOS-145, 8 Dec 2026)
On 8 Dec 2026 (18:29 IST) KK added `floor-guard` and 16 job checks to `main-protect`. Read back at 19:18 IST with `gh api repos/kkarnati1980/devos/rulesets/28391256`: enforcement `active`, bypass list empty, strict `true`, rules `deletion`, `non_fast_forward`, `pull_request`, `required_status_checks`, which lists `codex-review` (integration `null`) and, from GitHub Actions (integration 15368): `ci-gate`, `floor-guard`, `build`, `db`, `api-db`, `policy-db`, `provision-db`, `run-engine-db`, `teardown-db`, `linear-sync-db`, `dashboard-e2e`, `compose-smoke`, `licence-check`, `vuln-scan`, `secret-scan`, `security-selftest`, `pass-rule`, `kk-answers`.

- **Item 5 is complete:** `codex-review`, the aggregator and the floor guard are all required.
- **The "stale green" residual above is closed:** every watched job is required by name, so a later failed re-run of any of them blocks a direct merge.
- `required-checks.json` records all 19 and requires the 18 check runs by name (item 3).
- **Consequence for floor-guard Keeps (runner decision):** the floor guard's own check stays red whatever Keeps the PASS carries, and GitHub now refuses the merge while it is red. A `FLOOR-GUARD KEEP` therefore no longer lets such a PR merge: the hit must be removed from the diff (or KK changes the ruleset). The same holds for KK's own keep answers on KK-only hits (GI-1e, `kk-answers`): an answer no longer unblocks a red floor guard. Tests B13–B14 keep the 2-check config they were written for, so they describe the rule before 8 Dec. Follow-up: the Review guidelines in `rules.md` still describe a Keep as clearing a hit; they need the same note (checklist line on DEVOS-145). Release refuses first and says so (GI-3, "a check the ruleset names is never set aside"). `CHANGE` markers are unaffected: a guard-path change with no content hit leaves the floor guard green.

