# 0040 — Codex review at a set reasoning effort, with the cost of each review logged

- **Status:** Accepted (runner B, 5 Dec 2026, 21:40 IST). A technical decision under ADR-0013, following KK's budget decision.
- **Linear:** DEVOS-288 · **Contract:** `docs/modules/M0.3.md`, "Review cost settings" (v1.0.6)

## Context
KK set a limit of $5–10 per week of OpenAI credit for Codex review (5 Dec 2026). The week of 1–5 Dec cost about $27.7 for 225 reviews, about $0.12 each. `review-commit.sh` called `codex exec` with no model or reasoning settings, so it ran at the server's Codex defaults, and the cost of each review was not recorded.

## Decision
1. `codex exec` runs at the reasoning effort set in `/root/.devos/review.conf` (`CODEX_REASONING_EFFORT=low|medium|high`), default **medium**. Any other value fails closed to medium with a warning. The file is parsed, never sourced.
2. An optional `CODEX_MODEL` override can be set in the same file; it is unset, and the model is not changed by this decision.
3. Every Codex run, including failed and rejected ones, appends one line with the tokens Codex reported to `/root/.devos/review-cost.log`, so the weekly check measures the real cost per review.
4. D1 is unchanged: the same SHA, diff, schema, prompt, rules and floor-guard markers.

## Why medium, not low
The reviewer exists to catch real defects before merge (D1). Medium keeps most of that while spending fewer reasoning tokens than the higher defaults. Low stays one line in `review.conf` away, with no PR, if the measured cost is still over budget.

## Expected saving (estimate)
The repo does not show the server's Codex reasoning setting: no `config.toml` is checked in, and the old call passed none. So the saving from this change alone depends on that setting. If the server's `~/.codex/config.toml` raised the effort above medium, moving to medium is expected to cut the cost per review by roughly a third to a half, from about $0.12 to about $0.06–0.08, because reasoning tokens are most of a review's output. If it already ran at medium, this change saves nothing by itself; it makes the setting explicit and measurable, and `low` is then the next step. Either way, most of the weekly saving comes from the other cost rules, which cut the number of reviews: pre-review before every push, 3 Codex rounds at most, no doc-only PRs, and GI-3c paused (it took 114 of last week's 225 reviews). This is an estimate. The measured figure, from `review-cost.log` (which also records the effort of each run), is added here at the 12 Dec weekly check.

## Rejected
- **Hard-coding the effort in the script:** each change would need a PR and a paid review.
- **`codex exec --json` for exact usage:** it changes stdout and the failure tail the runner shows; the CLI's own `tokens used` report in the log is enough for a weekly figure.
- **Changing the model now:** a model change alters review quality in ways not yet measured; it waits for the weekly figure.
