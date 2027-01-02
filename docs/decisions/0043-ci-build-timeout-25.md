# 0043 — CI `build` job ceiling raised from 15 to 25 minutes

Date: 2 Jan 2027. Decided by runner B (technical decision; DEVOS-139 G3 unchanged).

## Context
The `build` job's Test step runs `node --test scripts/test/*.test.mjs` after the package tests. On a 2-core runner node runs those files one at a time. Through December the whole job grew from about 4 minutes to 12.7-14 minutes. On 2 Jan 2027 the job hit the 15-minute ceiling twice on PR #601 (attempts 1 and 2, cancelled in the Test step while the last alphabetical files were still running) and once on main (run 53299634938). `ci-gate` then failed, so no Codex review was requested. The slowest new file, `scripts/test/tester-sandbox.test.mjs`, passes alone in about 80 s, and under CPU load in about 95 s. Nothing hangs; the suite is simply at the ceiling.

## Decision
Raise `timeout-minutes` on `build` from 15 to 25. The G3 rule (every job declares `timeout-minutes`) and the floor-guard ceiling (30) are unchanged. No check, test, assertion or threshold is removed, skipped or relaxed, and no check is moved to another trigger.

## Follow-up
The real fix is shorter wall-clock time (more concurrency for `node --test`, or splitting the script tests across two jobs). That changes what runs where, so it is a separate task with its own decision note; it is filed as a follow-up on DEVOS-139's successor work.
