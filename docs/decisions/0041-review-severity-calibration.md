# 0041 — Review severity calibration: only five kinds of finding block a PASS

- **Status:** Accepted (KK, 9 Dec 2026, "yes 1"). Built by runner B under ADR-0013.
- **Linear:** DEVOS-294 · **Contract:** `docs/modules/M0.3.md`, "Severity calibration" (v1.0.7)

## Context
Codex and the pre-review kept raising medium findings on edge cases that do not matter for DevOS's real use (unusual Unicode in error text, Windows device names, 501-character commands, IEEE number ranges). On 8–9 Dec, M3.2 took 7 PRs for 3 merged parts and M3.1 was split more than 10 times. Each extra review costs OpenAI credit and hours.

## Decision
1. `rules.md` "Review guidelines" (and the generated `CLAUDE.md` and `AGENTS.md`) and the `codex exec` prompt in `review-commit.sh` carry one text: a finding is high or medium only if it is (1) a contract or acceptance-test failure, (2) a floor (F1–F3) or ADR-0011 issue, (3) a real security hole where untrusted input crosses a boundary, (4) data loss or an irreversible action without approval, or (5) a regression. Everything else is low: reported, never blocking, tracked as a checklist follow-up.
2. Not changed: D1 (a Codex PASS on the same SHA plus green CI), the floor guard and its markers, the output schema, every acceptance test, and the rule that CHANGES_REQUESTED needs at least one high or medium finding.
3. The prompt text lives in one shell function, `severity_calibration`, and AT17 asserts it and the rules.md copy.

## Consequence
Fewer review rounds per PR. A real defect in the five kinds still blocks. The pre-review subagent gets the same text.
