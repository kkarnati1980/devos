# 0039 — G2: KK's answers on isolation and the Linear test

- **Status:** Accepted (runner A, 1 Dec 2026, 15:49 IST). Records KK's two non-technical answers and the technical steps that follow from them (ADR-0013).
- **Linear:** DEVOS-46 (G2) · DEVOS-258 (G2-run), DEVOS-269 (part 3) · DEVOS-7 (M3.5) · DEVOS-65 (S4)
- **Contracts:** `docs/modules/G2-run.md`, `docs/modules/server-agent.md` (v1.9.0), `docs/modules/M2.6.md` (M2.6-c).

## KK's answers (DEVOS-46, 1 Dec 2026, 15:27 IST, given in chat and posted on his instruction)
1. **`G2 isolation: carry`.** The live `project-isolation` test (S4 AT10/AT12, decision 0032) moves to the first step of phase 3 (M3.5, DEVOS-7). No real app stack goes on the server until it passes.
2. **`G2 Linear test: yes`.** The Linear mirror may be switched on for one G2 run with one small test project, adding fewer than 10 Linear issues, all archived when the test ends. Only the test project is mirrored.

## Decision
1. **Condition 2 of the interim gate rule** (every server check passes, 0 skipped). Delegated approval of G2 follows the runner prompt's interim gate rule (KK's decision, 12 Nov 2026), which the runners apply until Claude updates that prompt to the final form, and which takes precedence over the older rules.md text that names `evaluate-gate.mjs` (the prompt's own precedence clause). Under it: `project-isolation` = `skipped` counts as carried under KK's answer 1, not as a failure. Every other server check must pass on the deployed main SHA when G2 is approved, `g2-run` included. The `project-isolation` result stays in the stored evidence, linked as `skipped (carried, decision 0039)`; it is never dropped from it. No check, test or threshold changes.
   - **If the runner prompt has moved to the final form when G2 is evaluated:** `scripts/gates/evaluate-gate.mjs` condition 2 fails any server check that is not `success`, so it cannot exit 0 on this carry. Then G2 is not approved under delegation: the runner sends KK the evidence and asks for his own approval of G2, because the carry is his decision (this is a request for his approval, not a technical pause card). Any change to the evaluator would be a separate reviewed PR, never a way to hide the check.
2. **The mirror is switched on by the server agent** (v1.9.0): `DEVOS_LINEAR_SYNC=on` and `DEVOS_LINEAR_SYNC_PROJECTS=devos-g2-run`, fixed in the reviewed script. After it deploys, runner A checks in Linear that no project other than the G2 run's appears; if one does, the next version switches the mirror off first (server-agent v1.9.0, "Second guard"). The G2 run's capacity is 1 project, 1 milestone and 3 issues (G2-run decision 2), under the 10 KK allowed.
3. **After the run** (the `g2-run` check `done`): a later agent version sets the sync off, and the run's Linear issues are archived (KK allowed this in answer 2; archiving keeps them readable). Both are checklist lines on DEVOS-258.
4. **KK's three dashboard clicks** (approve one test card, reject the other, approve the purge card) are asked for with step-by-step instructions once the `g2-run` check reports `waiting-cards` on the deployed SHA.
