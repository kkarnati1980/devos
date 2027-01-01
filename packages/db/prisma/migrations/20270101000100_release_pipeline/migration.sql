-- M3.5-c2 (DEVOS-7, docs/modules/M3.5.md decisions 5, 7, 12 and 14). Additive (ADR-0011): two new tables, one partial
-- unique index, two allow rules, and D1's deploy rule extended to preview. No preview deploy exists before this module.

-- CreateTable
CREATE TABLE "release_merge" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "module_id" UUID NOT NULL,
    "commit_id" UUID NOT NULL,
    "from_sha" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMPTZ(6),

    CONSTRAINT "release_merge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "release_plan" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "commit_id" UUID NOT NULL,
    "plan" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "release_plan_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "release_merge_project_id_created_at_idx" ON "release_merge"("project_id", "created_at");

-- CreateIndex
CREATE INDEX "release_merge_module_id_idx" ON "release_merge"("module_id");

-- CreateIndex
CREATE INDEX "release_merge_commit_id_idx" ON "release_merge"("commit_id");

-- CreateIndex
CREATE UNIQUE INDEX "release_plan_commit_id_key" ON "release_plan"("commit_id");

-- AddForeignKey
ALTER TABLE "release_merge" ADD CONSTRAINT "release_merge_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_merge" ADD CONSTRAINT "release_merge_module_id_fkey" FOREIGN KEY ("module_id") REFERENCES "module"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_merge" ADD CONSTRAINT "release_merge_commit_id_fkey" FOREIGN KEY ("commit_id") REFERENCES "commit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "release_plan" ADD CONSTRAINT "release_plan_commit_id_fkey" FOREIGN KEY ("commit_id") REFERENCES "commit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Checks and partial indexes (not part of the Prisma schema, so not seen by the drift check).
ALTER TABLE "release_merge" ADD CONSTRAINT "release_merge_status_valid" CHECK ("status" IN ('open', 'merged', 'dropped'));
ALTER TABLE "release_merge" ADD CONSTRAINT "release_merge_closed_with_status" CHECK (("status" = 'open') = ("closed_at" IS NULL));
ALTER TABLE "release_merge" ADD CONSTRAINT "release_merge_from_sha_valid" CHECK ("from_sha" ~ '^[0-9a-f]{40}$');
-- M3.3's `testPlan` reads at most 2 Mi characters.
ALTER TABLE "release_plan" ADD CONSTRAINT "release_plan_plan_size" CHECK (char_length("plan") BETWEEN 2 AND 2097152);
-- Decision 12: one open merge per project. Decision 7: one running deploy per project and environment.
CREATE UNIQUE INDEX "release_merge_one_open" ON "release_merge" ("project_id") WHERE "status" = 'open';
CREATE UNIQUE INDEX "deploy_one_running" ON "deploy" ("project_id", "environment") WHERE "status" IN ('pending', 'deploying');

-- A merge is about its project's own module and commit, and only its outcome is ever written, once.
CREATE FUNCTION devos_release_merge_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'open' OR (NEW.id, NEW.project_id, NEW.module_id, NEW.commit_id, NEW.from_sha, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.project_id, OLD.module_id, OLD.commit_id, OLD.from_sha, OLD.created_at) THEN
      RAISE EXCEPTION 'release_merge %: only an open merge can be closed', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> 'open' THEN
    RAISE EXCEPTION 'release_merge %: a merge starts open', NEW.id USING ERRCODE = 'check_violation';
  END IF;
  -- A commit that names a module names the one this merge is for: a failed preview is sent back to it (decision 11).
  IF NOT EXISTS (SELECT 1 FROM "commit" WHERE id = NEW.commit_id AND project_id = NEW.project_id AND (module_id IS NULL OR module_id = NEW.module_id))
     OR NOT EXISTS (SELECT 1 FROM "module" WHERE id = NEW.module_id AND project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'release_merge %: module or commit does not belong to project % or to each other', NEW.id, NEW.project_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER release_merge_guard BEFORE INSERT OR UPDATE ON "release_merge"
  FOR EACH ROW EXECUTE FUNCTION devos_release_merge_guard();

-- An open merge is closed, never removed, and neither table is emptied (as the other append-only tables): `main` may
-- already have moved for it (decision 12).
CREATE TRIGGER release_merge_no_delete BEFORE DELETE ON "release_merge"
  FOR EACH ROW EXECUTE FUNCTION devos_reject_update();
CREATE TRIGGER release_merge_no_truncate BEFORE TRUNCATE ON "release_merge"
  FOR EACH STATEMENT EXECUTE FUNCTION devos_reject_update();

-- Decision 5: the joined plan is a fixed fact of its commit.
CREATE TRIGGER release_plan_immutable BEFORE UPDATE ON "release_plan"
  FOR EACH ROW EXECUTE FUNCTION devos_reject_update();

CREATE TRIGGER release_plan_no_delete BEFORE DELETE ON "release_plan"
  FOR EACH ROW EXECUTE FUNCTION devos_reject_update();

CREATE TRIGGER release_plan_no_truncate BEFORE TRUNCATE ON "release_plan"
  FOR EACH STATEMENT EXECUTE FUNCTION devos_reject_update();

-- D1 for both environments: the same function as before without its `live` condition.
CREATE OR REPLACE FUNCTION devos_deploy_requires_pass() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_verdict verdict;
  v_commit uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "commit" WHERE id = NEW.commit_id AND project_id = NEW.project_id) THEN
    RAISE EXCEPTION 'deploy %: commit does not belong to project %', NEW.id, NEW.project_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.review_verdict_id IS NULL THEN
    RAISE EXCEPTION 'D1: % deploy % has no review verdict', NEW.environment, NEW.id USING ERRCODE = 'check_violation';
  END IF;
  SELECT verdict, commit_id INTO v_verdict, v_commit FROM review_verdict WHERE id = NEW.review_verdict_id;
  IF v_verdict IS DISTINCT FROM 'pass' THEN
    RAISE EXCEPTION 'D1: % deploy % references a verdict that is not PASS', NEW.environment, NEW.id USING ERRCODE = 'check_violation';
  END IF;
  IF v_commit IS DISTINCT FROM NEW.commit_id THEN
    RAISE EXCEPTION 'D1: % deploy % references a verdict for a different commit', NEW.environment, NEW.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Decision 14: without a rule, `enforce` denies by default. Only the release identity, and never live (S7, M4.2).
-- ON CONFLICT keeps a rule already written under the same name and version.
INSERT INTO "policy_rule" ("name", "version", "priority", "actions", "resources", "principals", "roles", "environments", "effect", "constraints", "enabled", "created_by")
VALUES
  ('release-main-allowed', 1, 100, ARRAY['release.update_branch', 'release.merge'], ARRAY['project:*'], ARRAY['system:release'], ARRAY[]::"role"[], ARRAY[]::TEXT[], 'allow', '{}'::jsonb, true, 'system:migration'),
  ('release-preview-allowed', 1, 100, ARRAY['deploy.preview'], ARRAY['project:*'], ARRAY['system:release'], ARRAY[]::"role"[], ARRAY[]::TEXT[], 'allow', '{}'::jsonb, true, 'system:migration')
ON CONFLICT ("name", "version") DO NOTHING;
