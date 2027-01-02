# 0043 — Lane B moves from runner A back to runner B

- **Status:** Accepted. KK's decision, 2 Jan 2027 ("move lane b", via Claude chat). Recorded here by runner A, as the runner prompt asks.
- **Linear:** DEVOS-297 (runner A log) · DEVOS-298 (runner B log; hand-over comment `[runner] LANE-B HANDOVER 2027-01-02T08:22:00Z`)
- **Amends:** decision 0033 and ADR-0013 §5 (two parallel runners), lane split only; an amendment line is added under §5 there. `rules.md` "Runners" line updated to match; `CLAUDE.md` and `AGENTS.md` regenerated with `pnpm gen:rules`.

## Decision
1. **Runner A** (at :18, lock DEVOS-297) takes Lane A, unlaned issues and the phase gates.
2. **Runner B** (at :48, lock DEVOS-298) takes Lanes B and C. Lane B is M3.3 Tester (DEVOS-9), M3.4 Codex reviewer (DEVOS-20), S5 Standard selector (DEVOS-66), and their sub-issues and follow-ups.
3. **Hand-over.** A Lane B PR runner A already had open stays runner A's until it is merged or closed, with at most the fixes its current review round needs; runner A opens no new Lane B PR and starts no new Lane B task. Runner A listed every Lane B `wip/` branch and unpushed part in one `LANE-B HANDOVER` comment on DEVOS-298; from that comment on those branches are runner B's. At the time of the hand-over no Lane B PR was open and no Lane B part was unpushed.
4. **Lock and log issues.** The lock and log issues named in ADR-0013 §5 and decision 0033 moved earlier, outside this decision: runner A's from DEVOS-75 to DEVOS-297 (19 Dec 2026) and runner B's from DEVOS-89 to DEVOS-298 (21 Dec 2026), because each old issue reached Linear's limit of 2000 comments. New comments go to the new issues; the old ones are not edited again. The runner watchdog (`docs/modules/runner-watchdog.md`) still names DEVOS-75 and DEVOS-89; updating it is a separate follow-up.
5. Everything else in ADR-0013 §5 is unchanged: neither runner touches the other's branches or PRs, and both share one weekly usage cap.

## Reason
KK's stated reason: runner B's Lane C ran out of work on 31 Dec 2026 and runner B sat idle, while runner A held all of Lanes A and B. Moving Lane B gives the idle runner ready work.
