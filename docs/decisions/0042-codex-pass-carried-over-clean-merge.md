# 0042 — A Codex PASS is carried over a clean merge of main (DEVOS-296)

Status: accepted by KK, 18 Dec 2026, 13:34 IST (amends D1). Design recorded by runner B, 19 Dec 2026.

## Rule
A new PR head H2 keeps the stored Codex PASS of an earlier head H1 without a paid review only when git proves all five
conditions of DEVOS-296:
1. H2 is a merge commit with exactly two parents, H1 and M.
2. H1 has a PASS stored by the watcher itself (`verdicts/<H1>.json` with verdict PASS and a `watch/<H1>.published` marker), never a status read back from GitHub. "Itself" is recorded: only the watcher's own review writes `watch/<H1>.reviewed` (the verdict file's SHA-256), so a manual run's verdict or a later rewrite is never carried. A PASS from before v1.8.0 has no record, so its head's next merge of main is reviewed once (Codex PR520-r1).
3. M is an ancestor of, or equal to, origin/main.
4. `git merge-tree --write-tree H1 M` exits 0 and prints a tree equal to H2's tree.
5. The PR base is main, and no file in `diff(merge-base(H2, main), H2)` is outside `diff(merge-base(H1, main), H1)`.
Anything else is reviewed normally. One carry per chain: H1 must itself be a reviewed head (its record has no `carriedFrom`), so a carry is never carried again.

## Design (decisions, with reasons)
- **Where git runs.** A bare mirror `$DIR/mirror.git`, fetched with the same read-only deploy key the runner already uses (`review-commit.sh`), only for the heads being checked (`git fetch origin main refs/pull/<n>/head`). The watcher never checks out or runs PR code. Reason: `merge-tree` and `merge-base` need objects; GitHub's REST API cannot prove the tree equality.
- **Record and readers (revised at build, 21 Dec 2026).** `verdicts/<H2>.json` is H1's verdict plus `carriedFrom`,
  `mergeParent` and `carriedAt`. The merge gate, ci-gate and the gate evaluator run off the server and read only the
  GitHub status and PR comment, never `verdicts/`. So the watcher publishes a carry in the same shape as a review:
  status `Codex PASS (PR<n>-r<k>) carried from <H1 short> (clean merge of main)` and a PASS comment for H2 with H1's
  Summary (which holds any FLOOR-GUARD lines) and findings. No reader changes, so no gate code is loosened.
- **Trust.** The proof is made only by the watcher, the one account whose `codex-review` status the gate already trusts
  (`codexCreator`). A reader that re-proved it would add nothing against a forged status.
- **Condition 5** is defensive: with conditions 3 and 4 it can fail only in unusual histories, such as a rename on main.
- **Not done in a `--dry-run`**, which writes no state: it reports the head as one it would review.
- **Contract line.** A PR body edited to name another contract after H1 still carries: the change reviewed is the same,
  and only trusted authors' PRs are reviewed.
- **Order in the tick.** The carry check runs after the CI-green check and before the candidate is queued, so a carried head never occupies the one-review-per-tick slot. A failed carry check of any kind (git error, fetch failure) means a normal review, never a carry (fail closed).
- **Tests.** One per condition, each asserting the head gets a normal review: conflict-resolved merge, merge with an extra edit, M not on main, H1 without a stored PASS, rebase instead of merge, H1 itself carried. Plus the carry case and the merge gate's readers.
- **Partial verdicts are a follow-up (29 Dec 2026).** Setting aside and reporting a partial verdict file is split out of
  DEVOS-296: the carry does not need it. A missing, empty or unparseable verdict is never carried; the watcher falls back
  to its behaviour from before the carry and leaves the file untouched. Rule and checklist: `docs/modules/review-watch.md`.
