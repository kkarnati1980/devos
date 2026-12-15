-- M3.3-c1 (docs/modules/M3.3.md, decisions 9 and 10; AT8): the Tester's rows on M1.1's test_evidence. Additive: both new
-- columns are nullable, and exit_code only gets wider, so code that writes the old columns keeps working (ADR-0011).
ALTER TABLE "test_evidence" ADD COLUMN "test_id" TEXT,
ADD COLUMN "evidence_row" TEXT,
ALTER COLUMN "exit_code" DROP NOT NULL;

-- One row per (commit, test). Rows that name no test (NULL) are not limited by it.
CREATE UNIQUE INDEX "test_evidence_commit_id_test_id_key" ON "test_evidence"("commit_id", "test_id");

-- Only a Tester row may have no exit code (a timeout, a signal, a sandbox error); every other row needs one, as before.
ALTER TABLE "test_evidence" ADD CONSTRAINT "test_evidence_exit_code_known"
  CHECK ("exit_code" IS NOT NULL OR "test_id" IS NOT NULL);

-- A Tester row: its test in lower case (test ids are unique ignoring case), the whole evidence text, and a pass only on
-- exit code 0. IS NOT DISTINCT FROM: with "=", a pass with no exit code would make the check NULL, which Postgres accepts.
ALTER TABLE "test_evidence" ADD CONSTRAINT "test_evidence_tester_row" CHECK (
  ("test_id" IS NULL AND "evidence_row" IS NULL)
  OR ("test_id" IS NOT NULL AND "evidence_row" IS NOT NULL AND "test_id" = lower("test_id")
      AND "check" = 'acceptance' AND "provenance" = 'tool_result'
      AND (NOT "passed" OR "exit_code" IS NOT DISTINCT FROM 0))
);

-- A test's result on one SHA is never edited or removed (decision 6: a re-run never clears a failure), as for a verdict.
-- Other rows keep M1.1's rules. No row can become a Tester row later either.
CREATE TRIGGER test_evidence_tester_immutable BEFORE UPDATE ON "test_evidence"
  FOR EACH ROW WHEN (OLD."test_id" IS NOT NULL OR NEW."test_id" IS NOT NULL) EXECUTE FUNCTION devos_reject_update();
CREATE TRIGGER test_evidence_tester_no_delete BEFORE DELETE ON "test_evidence"
  FOR EACH ROW WHEN (OLD."test_id" IS NOT NULL) EXECUTE FUNCTION devos_reject_update();
CREATE TRIGGER test_evidence_no_truncate BEFORE TRUNCATE ON "test_evidence"
  FOR EACH STATEMENT EXECUTE FUNCTION devos_reject_update();
