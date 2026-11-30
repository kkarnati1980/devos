# 0038 — P2 closure for M2.5 Teardown

- **Status:** Accepted (runner B, 30 Nov 2026, 16:30 IST). Technical decision under ADR-0013 and the IDLE PHASE REVIEW rule (21 Nov 2026). KK can reopen it.
- **Linear:** DEVOS-16 (M2.5) · DEVOS-69 (S8) · DEVOS-46 (G2)
- **Contract:** `docs/modules/M2.5.md`, section "P2 closure (decision 0038)". No acceptance test, pass rule or "done when" changes.

## Context
Every M2.5 part and follow-up is Done with merge evidence: DEVOS-111, DEVOS-117, DEVOS-118, DEVOS-133, DEVOS-131, DEVOS-235, DEVOS-236 and DEVOS-112 (M2.5-b, with b1–b5). AT10, the last open acceptance test, met its approved purge-card half in the server check on `c41ceb81` (30 Nov 2026, 15:53 IST): `provision-probe` cycle 23 ended `phase: done, code: pass-card`, after KK approved the probe's purge card at 15:33 IST; `teardown-orphan-volumes` passed (no leftover volume). `pass-card` is reached only after a real-provider scan with 0 hits (M2.5-b4 decision table), which is AT10's pass rule. The evidence is on DEVOS-112 and DEVOS-16.

One line was still open on DEVOS-16: M2.5-a3b decision 7 (from DEVOS-236), the orphan-volume check's 2000 deleted-row limit (`teardown-volumes-too-many-rows`).

## Decision
1. **The 2000-row line is carried over to S8 Operations resilience (DevOS), DEVOS-69 (P4, Lane C), and blocks it.** Class (b): it needs operational scale, not P2 code. The server has 14 purged applications today; only a long run of real projects (P4 launch and operations) gets near 2000. It is not an acceptance test, and it fails safe: past the limit the check goes red with a named code, it never passes silently. S8 owns DevOS's own operating limits, so it decides there between raising the limit and reading only recent deletions once older hits are cleared.
2. **M2.5 (DEVOS-16) closes for P2** only after this note merges **and** the carried line is open on DEVOS-69 as a blocker, with an evidence comment listing the carried line and where it went.
3. **Not affected:** the `project-isolation` check stays `skipped` (S4 AT10 carried to M3.5, decision 0032). That is S4's line and a G2 decision for KK, not M2.5's.
