-- DEVOS-112 (M2.5, "DEVOS-112: the teardown policy defaults", runner B, 30 Nov 2026): ADR-0006 makes a purge a
-- require_approval action by default, but no rule ever said so. With no rule, M1.7's default deny meant neither the
-- sweep's purge (purgeCardAuthorizer) nor the probe (grantAuthorizer) could ever be allowed by using KK's grant, so the
-- AT13/AT10 probe has stayed `skipped: probe-purge-policy-ungated` since decision 18 deployed.
-- Data only, additive (ADR-0011): two require_approval rules for the provisioner identity on project resources.
-- They only add approvals: for any other identity (KK's own Archive and Restore included) nothing changes, and for the
-- provisioner a require_approval is stricter than nothing only in that a KK grant can now lift it (default deny could
-- not). Not gate rules, so in observe mode the enforced outcome without a grant stays allow, as before.
-- ON CONFLICT keeps a rule KK (or anyone) already wrote under the same name and version, with its own effect and
-- scope; the server checks, not this migration, confirm what is in force.
INSERT INTO "policy_rule" ("name", "version", "priority", "actions", "resources", "principals", "roles", "environments", "effect", "constraints", "enabled", "created_by")
VALUES
  ('teardown-purge-needs-approval', 1, 100, ARRAY['teardown.purge'], ARRAY['project:*'], ARRAY['system:provisioner'], ARRAY[]::"role"[], ARRAY[]::TEXT[], 'require_approval', '{}'::jsonb, true, 'system:migration'),
  ('teardown-provisioner-archive-needs-approval', 1, 100, ARRAY['teardown.archive'], ARRAY['project:*'], ARRAY['system:provisioner'], ARRAY[]::"role"[], ARRAY[]::TEXT[], 'require_approval', '{}'::jsonb, true, 'system:migration')
ON CONFLICT ("name", "version") DO NOTHING;
