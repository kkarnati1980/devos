# 0037 — Teardown policy defaults are seeded by migration

- **Date:** 30 Nov 2026 (IST) · **By:** runner B (technical decision, ADR-0013) · **Issue:** DEVOS-112 (M2.5)
- **Context:** the server's M1.7 policy had no rules, so the default deny blocked every grant-based teardown: the AT13 probe stayed `skipped: probe-purge-policy-ungated` and AT10's purge-card cycle could not start. ADR-0006 already says a purge needs approval by default; nothing encoded it.
- **Decision:** a data-only migration seeds `require_approval` rules for `system:provisioner` on `teardown.purge` and `teardown.archive` (`project:*`). Details and safety argument: `docs/modules/M2.5.md`, "DEVOS-112: the teardown policy defaults".
- **Not decided here:** whether KK's own Archive and Restore get an allow rule before `enforce` (M2.5 decision 8), and the switch to `enforce` (KK, G3).
