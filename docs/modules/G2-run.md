# G2-run — the G2 throwaway-project run (contract)

- **Linear:** DEVOS-258 · P2 · unlaned (gate work, runner A) · blocks G2 (DEVOS-46)
- **Depends on:** M2.3 approvals (DEVOS-12), M2.5 teardown and its dashboard panel (DEVOS-16, DEVOS-246), M2.6 Linear sync with the M2.6-c allow-list (DEVOS-22, DEVOS-257), the server agent's checks (DEVOS-90).
- **Applies:** ADR-0011 (timeouts on every database call, escaped output, no secret in any output), ADR-0013 (technical decisions recorded here), rules.md "Never touch production data" (the run creates and removes only its own throwaway project).
- **KK's answers it needs (DEVOS-46 card, 30 Nov 2026):** `G2 Linear test: yes` before the mirror is switched on for this run. KK's three dashboard clicks are asked for separately, step by step, once this is deployed.

## Owned files
- `apps/api/src/g2-run.ts`, `apps/api/src/g2-run-cli.ts` (new)
- `apps/api/test/g2-run.test.mjs`, `apps/api/test-db/g2-run.test.mjs` (new)
- `scripts/server/checks/g2-run.sh`, `scripts/test/g2-run-check.test.mjs` (new)
- this contract

## Goal
Collect G2's three live items, which no existing probe produces, as stored results:
1. M2.3 live "done when": a test card raised against a throwaway task is approved by KK in the dashboard and the task becomes `ready`; a second card is rejected and its task stays `blocked`.
2. M2.6 AT7 live / G2 criterion: the throwaway project appears in Linear and closes on purge.
3. The same project goes archive → purge through the product path (dashboard "Remove project"), and the leftover scan finds 0.

## Design decisions (runner A, 30 Nov 2026, ADR-0013)
1. **Product path, not a second probe.** Only the seed and the report are new code. Everything after it is the code KK uses for a real app: M2.3's routes, the M2.6 scheduled sync, M2.5-b's archive, "Purge now" and the purge job. This is the evidence G2 asks for. The provisioning half (GitHub and Coolify create → purge → zero resources) is already proven by `provision-probe` (M2.4 AT13), so the run provisions no stack.
2. **One fixed slug, `devos-g2-run`.** The project is a database project with 1 milestone ("G2 run", gate G2), 1 module (`G2R.1`, lane 1) and 2 tasks: "G2 run: approve me" and "G2 run: reject me". Linear capacity is 1 project, 1 milestone and 3 issues (1 module issue and 2 sub-issues), under the "fewer than 10" promised to KK. The mirror covers only this project: the server sets `DEVOS_LINEAR_SYNC=on` and `DEVOS_LINEAR_SYNC_PROJECTS=devos-g2-run` (M2.6-c).
3. **Two `decision` cards, raised through M2.3's `Approvals.raiseCard`** (validated and audited; the task is set `blocked`). Each blocks one task, with actions `g2-run.approve-me` and `g2-run.reject-me`. Their text tells KK which button to press. The seed is idempotent: it is keyed on the slug, so a second `step` returns the existing project and cards and creates nothing. The cards are raised only right after the step's own seed created the project, never later (Codex PR278-r1): no read-then-raise race can re-block a task KK just answered or add a card to an archived project. A crash between the seed and the raises leaves a card missing, which is reported as `fail-cards-missing`. **One lock for the whole run (Codex PR278-r3).** `step` and `report` run while holding a Postgres transaction-level advisory lock on the slug (`pg_advisory_xact_lock(hashtext('devos-g2-run'))`), held in its own transaction. The lock wait is cut at one per-call timeout (8 s in the CLI) and the transaction lives 12× the per-call timeout. A step seeds only when the seed, both raises and the final read all still fit (`room(4)`); otherwise it writes nothing and reports `not-seeded` / `g2-run-busy`, and a later step seeds (pre-review on part 1). Every store call is bounded by two per-call timeouts (connection wait plus its own transaction), and starts only while at least that much of the lock transaction is left; otherwise the step fails with `g2-run-error`. So no call of a step can still be running when its lock is released, however long the lock wait was (Codex PR278-r4). Overlapping steps are therefore serialised: a second step waits until the first has seeded and raised both cards, so it never races the unique slug insert and never reads the project before its cards exist. The lock transaction holds no row locks, so it blocks nothing but another holder of the same lock. The seed writes a `g2-run.seeded` audit marker in its own transaction. A project that has the slug but not the marker is never touched and is reported as `fail-slug-taken`.
4. **Read-only `report`.** `g2-run-cli.js report` prints one JSON line with fixed codes only, built from stored rows:
   - each card's status (`cards`) and the stored status of the task it blocks (`tasks`), read in one repeatable-read snapshot so a card and its task are never read on either side of KK's answer (Codex PR278-r2). The approved task must be exactly `ready`, because the project is paused (decision 9).
   - the project's Linear `resource` rows: whether they were created and whether they are now deleted;
   - the last `teardown.scan` report's hit and scanner-error counts.

   `phase` is one of `not-seeded`, `waiting-cards`, `waiting-linear`, `waiting-purge`, `done`, or a `fail-<code>` when a result contradicts the expectation. Examples: the rejected card's task became `ready`, or a stored scan has hits or scanner errors. A scan failure counts at any stage, because a failed purge leaves the project archived. A wrong answer cannot be undone, so it is reported as `fail-wrong-answer`. No reset command is built; if that happens, a new run is a follow-up task.
5. **Server check `g2-run.sh`.**
   - It runs `g2-run-cli.js step` in the API container, with the same exec and timeout pattern as `provision-probe.sh` (`docker exec` timeout 115 s: above the CLI's own bound of 104 s, an 8 s connection wait plus a 96 s lock transaction; `docker ps` gets 5 s, so the check stays under the server agent's 120 s per check).
   - Exit codes: `0` when `phase` is `done`, `1` on `fail-*`, `3` (skipped) otherwise. The check stays `skipped` until the run is done, which is honest: G2 stays paused on it until then.
   - **Design note (Codex PR278-r3, after three rounds of key-by-key gaps):** the card answers and task states are never checked key by key. The check compares the whole `{cards, tasks}` pair against a fixed table: `done`, `waiting-linear` and `waiting-purge` must equal exactly approved/ready + rejected/blocked; `waiting-cards` must equal one of the three undecided pairs (pending/blocked + pending/blocked, approved/ready + pending/blocked, pending/blocked + rejected/blocked). Any other pair, a missing key or an empty object fails. This removes the whole class of "partly checked" evidence instead of patching one more predicate.
   - *Replaced for part 2 by the split section below (evidence in, phase out); the bullets that follow record what r2–r5 asked for, and part 2's equality check covers all of them.*
   - **Exact key sets (Codex PR278-r4).** Each phase has one key set, as `g2Report` emits it. A `not-seeded` line (codes `not-seeded`, `g2-run-off`, `g2-run-busy`, `database-not-configured`) carries exactly `command`, `phase`, `code` and `exit`; every line about a seeded project, `fail-slug-taken` included, carries the full evidence. Every other line carries all of `projectId`, `cards`, `tasks`, `linearProjectRows` and `linearActive`, and either both scan counts or neither. Active Linear rows with no Linear project row are a contradiction, because the mirror creates the project first: the report says `fail-linear-orphan-rows`. Only number forms that `JSON.stringify` emits are accepted (no `-0`, no `1.0`). Optional evidence is gone, so a missing count cannot pass as a wait.
   - Every phase and code comes from a fixed list, and a waiting phase must fit its evidence: `waiting-cards` with a card still undecided, `waiting-linear` and `waiting-purge` with both answers given, no Linear row or at least one respectively, and never a scan with hits. An error line is accepted only as `{command, error}` with exit 1 and one of the CLI's fixed codes (`g2-run-seed-failed`, `g2-run-not-wired`, `g2-run-error`). Anything else fails (Codex PR278-r2).
   - Its output is exactly the report line, printed only after every key and value in it has been re-checked. A `done` line must also carry both card answers, both task states and the project id. Every re-check comment on #211 therefore stores the record with a link.
   - Purge sets the stage to `purged` and keeps the project, card, task and `resource` rows (soft), so after the purge the check stays `done`.
6. **Seeding is gated on KK's answer through configuration.** `step` seeds only when both `DEVOS_LINEAR_SYNC=on` and `DEVOS_LINEAR_SYNC_PROJECTS` list `devos-g2-run`. Those settings are set only after KK answers `G2 Linear test: yes`. Otherwise `step` only reports, as `not-seeded` with the code `g2-run-off`. A project with the slug that exists in any stage is never seeded again and gets no new card. No server-agent change is needed: the agent installs every `scripts/server/checks/*.sh`.
7. **No production data.** The CLI touches only rows of the project whose slug is `devos-g2-run`. Every query filters on that project id.
8. **No email notice for the two test cards.** The CLI wires M2.3 with `notifier: null`. KK gets step-by-step instructions for this run instead, and the cards show in the dashboard inbox and bell as usual.
9. **Paused from the start.** The project is created with `paused_at` set. When KK approves the approve-me card, its task becomes `ready`, and a paused project keeps any builder from picking it up. The mirror, archive and purge do not depend on the pause. No builder exists yet in P2 (M3.2 is P3), and KK archives the project right after the test, so the pause is enough. Human tasks were considered and not used: they are assigned to KK in Linear, and completing one there would change the run (M2.6 AT6).

## Split after the review-round limit (runner A, 30 Nov 2026)
PR #278 reached 5 Codex rounds without a PASS. Each round found one more case where the server check accepted a report line whose evidence did not fit its phase (r2–r5), plus a race in concurrent steps (r3–r4, fixed by the run lock). Adding one more predicate per round does not end that, so the design changes:
- **Evidence in, phase out (removes the bug class).** The report line carries the whole raw evidence: `stage`, `owned`, `cards`, `tasks`, both Linear counts and the scan counts when a scan is stored. The phase and code are a pure, total function of that evidence alone, `g2Phase(evidence)`. `g2Report` is just `{...g2Phase(e), projectId, ...e}`.
- **The check recomputes, it does not re-judge.** Part 2's check validates the line's exact shape and value types, recomputes phase and code with a jq port of `g2Phase`, and accepts the line only when the two are equal. A cross-check test runs the built `g2Phase` and the jq port over a generated table of evidence and requires identical results for every row. A contradiction is then impossible by construction: the only accepted lines are the ones `g2Phase` maps to their own phase.
- **Parts (one PR each, about 800 lines or less):**
  - **Part 1, DEVOS-260:** `g2-run.ts`, `g2-run-cli.ts` and their unit and db tests (AT1–AT5), and this contract. It replaces the API half of #278 and keeps every accepted finding from r1–r5.
  - **Part 2, DEVOS-261:** `scripts/server/checks/g2-run.sh` and `scripts/test/g2-run-check.test.mjs` (AT6 and the cross-check), after part 1 merges.

## Acceptance tests
| ID | Kind | Test |
|---|---|---|
| AT1 | unit | `step` with the mirror on and `devos-g2-run` allow-listed, on a store with no project creates exactly 1 project, 1 milestone, 1 module, 2 tasks and 2 pending `decision` cards, each blocking its task; a second `step` creates nothing; a crash between the seed and the raises is `fail-cards-missing` and no card is raised later; a project with the slug but without the run's marker is never touched; with the mirror off or the slug not listed, `step` creates nothing and reports `g2-run-off`; after a purge it never seeds again |
| AT2 | unit | `report` phase follows the stored rows, and for every case it equals `g2Phase` of the line's own evidence: not-seeded → waiting-cards → waiting-linear (approve-me card approved and its task `ready`, reject-me card rejected and its task `blocked`) → waiting-purge (Linear project row created) → done (Linear rows deleted, stage `purged`, last scan 0 leftovers) |
| AT3 | unit | Contradictions are `fail-*`, never `done`: the reject-me task `ready`, the approve-me task not exactly `ready`, a wrong answer, an expired or missing card, a project without the run's marker, a stored scan with leftovers (also while archived), Linear rows still active after the purge, or active Linear rows without the project row |
| AT4 | unit | The report line holds fixed codes, ids and counts only: no card text, no error text, no secret (seeded fake key grep) |
| AT5 | db | On Postgres, `step` and `report` touch only rows of `devos-g2-run`: another project's rows are unchanged (row-set difference) |
| AT6 | check | `g2-run.sh` against a fake `docker`: exit 0 on `done`, 1 on `fail-*`, 3 on waiting phases and when no API container runs. The output is exactly the report line, and a line that disagrees with its exit, its counts, the cards or the tasks, or carries an unknown key or value, fails |

## Pass rule
- `pnpm --filter @devos/api test` exits 0 on the merged SHA and runs `test/g2-run.test.mjs` (AT1–AT4).
- CI job `api-db` exits 0 on the merged SHA and runs `test-db/g2-run.test.mjs` (AT5).
- `node --test scripts/test/g2-run-check.test.mjs` exits 0 in CI `build` on the merged SHA (AT6).

## Live "done when" (G2 evidence)
The server check `g2-run` passes on the deployed main SHA after KK's three clicks (approve one test card, reject the other, approve the purge card), with the Linear mirror on for `devos-g2-run` only.

## Not in scope
Turning the mirror on (a server setting, after KK's answer). Changes to M2.3, M2.5 or M2.6 code.
