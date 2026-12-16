-- DEVOS-20 M3.4-c2-b-2b-1 (docs/modules/M3.4.md, design note "The PR's review history is an append-only log"):
-- one PR's review history as an append-only log. Additive only (ADR-0011: backward-compatible migrations): a new
-- table, its indexes and its triggers; no existing table changes.
CREATE TABLE "review_log" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "pr_number" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "finding" TEXT NOT NULL DEFAULT '',
    "job_key" TEXT,
    "run_id" UUID,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_log_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "review_log_pr_number_check" CHECK ("pr_number" >= 1),
    CONSTRAINT "review_log_round_check" CHECK ("round" >= 0 AND "round" < 1000),
    CONSTRAINT "review_log_kind_check" CHECK ("kind" IN ('round', 'tiebreak', 'response', 'ruling', 'ruling_response', 'kk_decision')),
    -- A run entry (review round or tie-break) names its run and decision; no other entry does.
    CONSTRAINT "review_log_run_check" CHECK (("kind" IN ('round', 'tiebreak')) = ("job_key" IS NOT NULL AND "run_id" IS NOT NULL)),
    CONSTRAINT "review_log_run_null_check" CHECK ("kind" IN ('round', 'tiebreak') OR ("job_key" IS NULL AND "run_id" IS NULL)),
    CONSTRAINT "review_log_job_key_check" CHECK ("job_key" IS NULL OR "job_key" ~ '^[0-9a-f]{64}$'),
    -- Entries about one finding name it; round-level entries do not.
    CONSTRAINT "review_log_finding_check" CHECK (("kind" IN ('round', 'tiebreak', 'ruling')) = ("finding" = '')),
    CONSTRAINT "review_log_payload_check" CHECK (jsonb_typeof("payload") = 'object')
);

-- One entry per key: a repeated write is the same row, and an entry is never rewritten.
CREATE UNIQUE INDEX "review_log_entry_key" ON "review_log"("project_id", "pr_number", "kind", "round", "finding");
CREATE UNIQUE INDEX "review_log_job_key_key" ON "review_log"("job_key");
CREATE UNIQUE INDEX "review_log_run_id_key" ON "review_log"("run_id");

ALTER TABLE "review_log" ADD CONSTRAINT "review_log_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "review_log" ADD CONSTRAINT "review_log_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "run"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only, as review_verdict (M1.1 integrity migration's devos_reject_update): UPDATE, DELETE and TRUNCATE are
-- rejected. A deleted run entry would make its decision look never enqueued (a second paid call, decision 8).
CREATE TRIGGER review_log_no_update BEFORE UPDATE ON "review_log"
  FOR EACH ROW EXECUTE FUNCTION devos_reject_update();
CREATE TRIGGER review_log_no_delete BEFORE DELETE ON "review_log"
  FOR EACH ROW EXECUTE FUNCTION devos_reject_update();
CREATE TRIGGER review_log_no_truncate BEFORE TRUNCATE ON "review_log"
  FOR EACH STATEMENT EXECUTE FUNCTION devos_reject_update();
