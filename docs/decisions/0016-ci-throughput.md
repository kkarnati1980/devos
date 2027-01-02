# 0016 — CI throughput (DEVOS-139): decision log

- **Status:** in progress (runner B, 12 Nov 2026), under ADR-0013 §6 and D10. Spec: KK, `claude/devos-ci-minutes-reduction-spec-v1.0.1.md`.
- **Rule for every change here (G5):** no test, assertion, scan or threshold is removed or relaxed. Every check moved to a new trigger is listed in the table below with its old and new trigger.

## Step 1 — job timeouts (G3) · DEVOS-139, first PR
- Every job now declares `timeout-minutes`. The 8 jobs that had none got one:

  | Workflow | Job | p95 of successful runs (12 Nov sample) | timeout-minutes |
  |---|---|---|---|
  | ci.yml | build | 2.1 min | 15 |
  | api-db.yml | api-db | 0.8 min | 10 |
  | db.yml | db | 0.9 min | 10 |
  | linear-sync-db.yml | linear-sync-db | 0.9 min | 10 |
  | policy-db.yml | policy-db | 0.8 min | 10 |
  | provision-db.yml | provision-db | 0.8 min | 10 |
  | run-engine-db.yml | run-engine-db | 0.9 min | 10 |
  | teardown-db.yml | teardown-db | 0.8 min | 10 |

  The sample is the latest 100 completed workflow runs on 12 Nov (run start to completion, successes only). Values are at least 4× p95 with a 10-minute floor, so only a hung job is stopped; existing timeouts are unchanged.
- **Ceiling:** 30 minutes per job (the existing maximum, `dashboard-e2e` and `compose-smoke`). A step may not outlast its job.
- **Check:** `scripts/test/ci-timeouts.test.mjs` runs in CI (in a `script-tests-*` shard since DEVOS-325) and fails when any job lacks a numeric timeout, exceeds the ceiling, or has a step longer than the job. Adding a timeout only stops a stuck job earlier; it weakens nothing.

## Step 2 — root script tests in shards · DEVOS-325 (runner A, 1 Jan 2027)
- **Why:** on 1 Jan 2027 the `build` job ran 11:47–14:57 against its 15-minute ceiling and was cancelled inside `Test` with no failing test (DEVOS-325). Of the Test step's 12:13, `node --test "scripts/test/*.test.mjs"` took 8:55 (1,164 tests); the package tests 3:18 (DEVOS-325 AT1 comment, CI run 53107656935).
- **Change:** `build` keeps its name, its other steps and its ceiling; its `Test` step runs the package tests only (`pnpm -r --if-present test`). The root script tests run in three named jobs, `script-tests-1..3` (no matrix, because ci-gate fails closed on matrices), each `node scripts/ci/test-shard.mjs --shard k --of 3` after an install and a build of the packages (the dashboard excluded: no script test reads it). The shards are a longest-first greedy split of the sorted file list over the measured weights; a file without a weight counts as light, so a new file is always placed.
- **Nothing is dropped:** `scripts/test/test-shard.test.mjs` proves the shards cover every `scripts/test/*.test.mjs` exactly once for every count 1..8, that ci.yml runs shards 1..n of n with one job each and its own timeout, and that `build` no longer runs `scripts/test` (so no file runs twice). The root `pnpm test` is unchanged, so a local run still runs everything. ci-gate expects the three new names automatically (the union of the base's and the head's jobs), and its own exact-list test names them. The `main` ruleset and `scripts/release/required-checks.json` are not changed here: `ci-gate` is required and waits for every job.
- **Floor guard:** the `Test` step's body changes, which is a `ci-step-changed` hit by design (`fg-360baeeeae`). A body that runs a `test` script is KK-only (`scripts/gates/kk-only.mjs`, `PM_SCRIPTS` leaves `test` out), so a Codex KEEP cannot clear it: KK's recorded answer on DEVOS-325 (note 0028, `FLOOR-GUARD KK KEEP <id> <file>:<line> <head sha>`) is needed for the final head. The case for keeping it: the removed half (`scripts/test`) runs in the shard jobs, proved by the test above, and nothing else in the step changes.
- **Cost:** the repository is public, so Actions minutes are free; three more jobs cost about 1–2 minutes of install and build each.

  | Workflow | Job | timeout-minutes |
  |---|---|---|
  | ci.yml | build (packages only) | 15 |
  | ci.yml | script-tests-1, -2, -3 | 15 each |

## Moved checks
| Check | Old place | New place |
|---|---|---|
| `scripts/test/*.test.mjs` | ci.yml `build`, step `Test` (`pnpm test`) | ci.yml `script-tests-1..3` (DEVOS-325) |

## Next steps (Architect's plan, each its own PR)
1. CI aggregator (C2): one always-running job that reports a single required status after every other check on the SHA has finished, so path filters can never silently skip a required check. It becomes a required check in the `main` ruleset (DEVOS-143 / DEVOS-145) and in `scripts/release/required-checks.json`.
2. One database job with one Postgres instance, keeping a separate result per suite.
3. Path filters behind the aggregator; buildx cache for compose-smoke.
4. Before/after minutes per merged PR (G1) and the failing-test proof, stored on DEVOS-139.
