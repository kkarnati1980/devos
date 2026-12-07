-- DEVOS-20 M3.4-c2-b-2b-2 (docs/modules/M3.4.md, "Decisions made while building c2-b-2b-2"): a later tie-break attempt
-- (allowed only after KK approves a `review.tiebreak-failed` card) gets its own entry key. The first attempt keeps
-- `finding` = ''; attempt n >= 2 writes 'attempt-n'. Additive only (ADR-0011): the check is widened, never narrowed, so
-- every row valid before stays valid.
ALTER TABLE "review_log" DROP CONSTRAINT "review_log_finding_check";
ALTER TABLE "review_log" ADD CONSTRAINT "review_log_finding_check" CHECK (
  ("kind" IN ('round', 'ruling') AND "finding" = '')
  OR ("kind" = 'tiebreak' AND "finding" IN ('', 'attempt-2', 'attempt-3'))
  OR ("kind" IN ('response', 'ruling_response', 'kk_decision') AND "finding" <> '')
);
