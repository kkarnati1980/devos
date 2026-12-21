-- DEVOS-66 S5-c2-c2 (docs/modules/S5.md, rule 23): the exact text of a requirements version, which is what KK approves and
-- what is then committed to the project's repo. Additive and nullable (ADR-0011: backward-compatible migrations): a version
-- drafted before this, or by an older build, has none.
ALTER TABLE "requirements_doc" ADD COLUMN "content" TEXT;

-- Once written, a version's text stays as it is, so what is committed is what was approved. A new text is a new version.
CREATE FUNCTION requirements_doc_content_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'requirements_doc % is %, and its text is fixed', OLD.id, OLD."status" USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER requirements_doc_content_fixed BEFORE UPDATE ON "requirements_doc"
    FOR EACH ROW WHEN (OLD."content" IS DISTINCT FROM NEW."content" AND (OLD."content" IS NOT NULL OR OLD."status" <> 'draft'))
    EXECUTE FUNCTION requirements_doc_content_fixed();
