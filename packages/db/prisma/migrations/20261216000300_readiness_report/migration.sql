-- S6-c2-a (DEVOS-67, docs/modules/S6.md, decision 16; AT17): the stored readiness report of a commit. Additive only
-- (ADR-0011 §10): a new table that older code never reads.

-- CreateTable
CREATE TABLE "readiness_report" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "commit_id" UUID NOT NULL,
    "result" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "readiness_report_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "readiness_report_commit_id_key" ON "readiness_report"("commit_id");

-- AddForeignKey
ALTER TABLE "readiness_report" ADD CONSTRAINT "readiness_report_commit_id_fkey" FOREIGN KEY ("commit_id") REFERENCES "commit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Checks (not part of the Prisma schema, so not seen by the drift check).
-- Decision 8: an incomplete report is not stored.
ALTER TABLE "readiness_report" ADD CONSTRAINT "readiness_report_result_valid" CHECK ("result" IN ('green', 'red'));
-- `reportText`'s limit.
ALTER TABLE "readiness_report" ADD CONSTRAINT "readiness_report_body_size" CHECK (char_length("body") BETWEEN 2 AND 200000);

-- Gates read it, so it never changes and never goes.
CREATE TRIGGER readiness_report_immutable BEFORE UPDATE OR DELETE ON "readiness_report"
  FOR EACH ROW EXECUTE FUNCTION devos_reject_update();
CREATE TRIGGER readiness_report_no_truncate BEFORE TRUNCATE ON "readiness_report"
  FOR EACH STATEMENT EXECUTE FUNCTION devos_reject_update();
