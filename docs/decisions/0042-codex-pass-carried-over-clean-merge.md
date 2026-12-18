# 0042 — A Codex PASS is carried over a clean merge of main (DEVOS-296)

Status: accepted by KK, 18 Dec 2026, 13:34 IST (amends D1). Design recorded by runner B, 19 Dec 2026.

## Rule
A new PR head H2 keeps the stored Codex PASS of an earlier head H1 without a paid review only when git proves all five
conditions of DEVOS-296:
1. H2 is a merge commit with exactly two parents, H1 and M.
2. H1 has a PASS stored by the watcher itself (`verdicts/<H1>.json` with verdict PASS and a `watch/<H1>.published` marker), never a status read back from GitHub.
3. M is an ancestor of, or equal to, origin/main.
4. `git merge-tree --write-tree H1 M` exits 0 and prints a tree equal to H2's tree.
5. The PR base is main, and no file in `diff(merge-base(H2, main), H2)` is outside `diff(merge-base(H1, main), H1)`.
Anything else is reviewed normally. One carry per chain: H1 must itself be a reviewed head (its record has no `carriedFrom`), so a carry is never carried again.

## Design (decisions, with reasons)
- **Where git runs.** A bare mirror `$DIR/mirror.git`, fetched with the same read-only deploy key the runner already uses (`review-commit.sh`), only for the heads being checked (`git fetch origin <H2> <H1> main`). The watcher never checks out or runs PR code. Reason: `merge-tree` and `merge-base` need objects; GitHub's REST API cannot prove the tree equality.
- **Record.** `verdicts/<H2>.json` is written by the watcher with the fields every reader already checks (verdict PASS, summary) plus `carriedFrom: "<H1>"`, `carriedAt`, `mergeParent: "<M>"`. Readers (merge gate, pass-rule reader, `evaluate-gate.mjs`) accept a verdict whose `carriedFrom` is present only if it re-checks conditions 1 and 3 and that `verdicts/<carriedFrom>.json` is a PASS without `carriedFrom` itself. Reason: the PASS must stay checkable by an independent reader, not only by the watcher.
- **Status.** `codex-review` = success, description `PASS carried from <H1 short> (clean merge of main)`. A PR comment `### Codex review PR<n>-carry` states H1, M and the two tree ids.
- **Order in the tick.** The carry check runs after the CI-green check and before the candidate is queued, so a carried head never occupies the one-review-per-tick slot. A failed carry check of any kind (git error, fetch failure) means a normal review, never a carry (fail closed).
- **Tests.** One per condition, each asserting the head gets a normal review: conflict-resolved merge, merge with an extra edit, M not on main, H1 without a stored PASS, rebase instead of merge, H1 itself carried. Plus the carry case and the three readers.
