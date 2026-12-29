# 0043 — Codex review is signed in with ChatGPT, not an API key (amends 0002)

- **Status:** Accepted (KK, 29 Dec 2026, recorded on DEVOS-297 at 12:15 IST). Written by runner A with the next code PR (no doc-only PR).
- **Amends:** `0002-server-and-review.md`, point 2 (authentication only).

## Context
Reviews ran on the OpenAI API key capped at $15 (decision 0002). The credit ran out on 26 Dec 2026 and no PR could be reviewed or merged for about three days. Reviews on PR537 and PR538 also failed with "could not run" because the server lacked `bubblewrap`, the sandbox Codex uses.

## Decision
1. On the server, Codex is authenticated by ChatGPT sign-in on KK's ChatGPT Pro plan (`codex login status`: "Logged in using ChatGPT"). `OPENAI_API_KEY` is no longer used for reviews; KK keeps it only as a fallback.
2. `bubblewrap` is installed on the server (KK, 29 Dec 2026, 12:14 IST), so `codex exec --sandbox read-only` runs.
3. Unchanged: D1 (green CI plus a Codex PASS on the same SHA), the read-only sandbox, the output schema, the per-SHA verdict files, the floor-guard markers and the severity calibration (0041).
4. Reviews have no per-review cost, but the plan has 5-hour and weekly usage limits shared with KK's own Codex use. A review that fails on a usage limit is not re-pushed or retried: the PR waits for the reset (runner handoff `codex-limit=reached`). The daily pool of new PR heads across both runners stays in force.

## Consequence
No more review stops for empty credit. A usage limit can still pause reviews for hours; the runners keep building contracts and local branches meanwhile. Never ask KK for a key or use another account.
