# 0043 — CI `build` job ceiling raised from 15 to 25 minutes

Date: 2 Jan 2027. Decided by runner B (technical decision; DEVOS-139 G3 unchanged).

## Context
The `build` job's Test step runs `node --test scripts/test/*.test.mjs` after the package tests. Through December the whole job grew from about 4 minutes to 12.7-15 minutes (successful runs on 1-2 Jan took up to 15.0 minutes). On 2 Jan 2027 the job hit the 15-minute ceiling twice on PR #601 (attempts 1 and 2, cancelled in the Test step while the suite was still running (output stopped while waiting on the install tests, whose parts are the longest waits in the step)) and once on main (run 53299634938). `ci-gate` then failed, so no Codex review was requested. `scripts/test/tester-sandbox.test.mjs` (only on PR #601, so not the cause of the main cancellation) passes alone in about 80 s on a 2-core box, and about 95 s under CPU load; it adds to the total but nothing hangs. The suite is simply at the ceiling.

## Decision
Raise `timeout-minutes` on `build` from 15 to 25 (supersedes the `ci.yml | build` row of decision 0016; 25 is the most the 30-minute floor-guard ceiling and the ci-gate wait of 27 minutes leave, not 0016's 4x p95 basis). The G3 rule (every job declares `timeout-minutes`) and the floor-guard ceiling (30) are unchanged. No check, test, assertion or threshold is removed, skipped or relaxed, and no check is moved to another trigger.

## Follow-up
The real fix is shorter wall-clock time (more concurrency for `node --test`, or splitting the script tests across two jobs). That changes what runs where, so it is a separate task with its own decision note; it is a checklist line on DEVOS-335.
