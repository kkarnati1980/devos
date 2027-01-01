# Host recovery tests to rebuild in M3.2-c1-b

The DEADLOCKS decision of 30 Dec 2026 (`docs/modules/M3.2.md`) moved crash recovery out of c1-a. These tests existed on PR #538 (`9934da5c`, `test/host.test.mjs`) and come back, unweakened, with the code they exercise.

## Whole tests
- AT18: a checkout whose creation was cut short is made again, never taken over half-filled
- AT18 (Codex PR536-r2): a lock reading exactly `initializing` is a user's lock, not proof of a cut-short creation: its uncommitted work is kept
- AT18 (Codex PR536-r1): a user's lock reading `initializing dependencies` is not proof of a half-made checkout: its uncommitted work is kept
- AT18 (pre-review r5): a removal cut short is finished by the next open, never taken over half-empty and committed as deletions
- AT18 (pre-review r5): a clean cleanup leaves no removal mark behind
- AT18 (pre-review r5): a module whose id ends in `.removing` is not another module's removal mark
- AT18 (pre-review r6): a removal cut off by the time limit keeps its mark even when only an ignored file was deleted, and the next open makes the checkout again
- AT18 (pre-review PR536-r2b): a creation git itself refused leaves no mark, so a checkout made by hand later is kept
- AT18: a mark that cannot be written starts nothing, and the error names no host path
- AT15 (pre-review p1): a killed git leaves its locks behind, and the next commit still works; a lock of another process is waited out
- AT18 (pre-review p1): a removal stopped by the output limit was cut short, so its mark stays
- AT18 (pre-review p1): a confirmed removal leaves no mark of either kind, and a cleared checkout leaves no registry entry
- AT18 (Codex PR538-r2): a stale branch lock left by a killed creation is cleared, and a fresh one is refused as busy
- AT15 (Codex PR538-r3): a killed git command is never proof of whose a lock is: a fresh lock is kept whatever was killed before

## Recovery halves of tests whose other half stays in `host.test.mjs`
- AT18: a later process takes over only a recorded checkout, and settings and hooks of the host run nothing (c1-b: a process killed while it held a checkout leaves no claim, and the next one takes over its work and commits it; c1-a refuses that checkout with `exists`)
- AT17 (Codex PR536-r3): after a removal that deleted the .git file and failed, no git command runs in the checkout and the next open makes it again (c1-b: the mark stays, `addReader` is `busy`, the next open makes the checkout again and drops the mark)
- AT17: a checkout whose .git file changes after its status was read is verified again, so its removal never starts (c1-b: a step that may not start leaves no mark)
- AT18: a creation is complete only once the new checkout is verified; until then its mark stays and the next open makes it again (c1-b: the mark and the second making)
