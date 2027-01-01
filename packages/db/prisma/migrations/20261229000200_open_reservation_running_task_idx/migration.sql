-- DEVOS-302 (docs/modules/M3.1.md, c3-a-1; Codex PR547-r1): two partial indexes for the analyst stale-run sweep's second
-- listing (a cancelled run that still holds an open reservation or whose task still runs), so that listing starts from the
-- open reservations and running tasks and reaches `run` by primary key and `run_task_id_idx`, not by scanning the run history. The first listing keeps using `run_open_analyst_started_idx`.
-- Additive only (ADR-0011 §10): new indexes, no column or data change; the previous release keeps working.
-- Prisma's schema cannot express a partial index, so they live here only (as `run_open_analyst_started_idx`).
CREATE INDEX "budget_reservation_open_run_idx" ON "budget_reservation" ("run_id") WHERE "status" = 'reserved'::"budget_status";
CREATE INDEX "task_running_idx" ON "task" ("id") WHERE "status" = 'running'::"task_status";
