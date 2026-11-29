-- DEVOS-255 M2.5-b5c design note 7 (Codex PR263-r1): every card gets its insert order from a sequence, never a clock,
-- so two stop reports can be ordered by their source purge cards even if the database clock steps back.
-- Additive (ADR-0011: backward-compatible migrations); existing rows are numbered in no particular order.
ALTER TABLE "approval" ADD COLUMN "seq" BIGSERIAL NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "approval_seq_key" ON "approval"("seq");
