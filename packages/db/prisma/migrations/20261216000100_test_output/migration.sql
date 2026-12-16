-- M3.3-c2-b-2b (docs/modules/M3.3.md, decision 18; AT9d): what a test printed, redacted and capped by the Tester before it
-- is stored. Additive only (ADR-0011 §10): a new table that older code never reads.

-- CreateTable
CREATE TABLE "test_output" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "test_output_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "test_output_project_id_created_at_idx" ON "test_output"("project_id", "created_at");

-- AddForeignKey
ALTER TABLE "test_output" ADD CONSTRAINT "test_output_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Decision 8's cap, 1 MiB.
ALTER TABLE "test_output" ADD CONSTRAINT "test_output_body_bounded" CHECK (octet_length("body") <= 1048576);

-- Evidence refers to it, so it never changes. DELETE is left to a retention job, as for audit_event: the output only helps
-- a reader, and no gate reads it.
CREATE TRIGGER test_output_immutable BEFORE UPDATE ON "test_output"
  FOR EACH ROW EXECUTE FUNCTION devos_reject_update();
