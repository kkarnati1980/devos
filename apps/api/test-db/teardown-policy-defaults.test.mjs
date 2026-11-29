// DEVOS-112 (M2.5, docs/modules/M2.5.md "DEVOS-112: the teardown policy defaults"): the migration
// `20261129000200_teardown_policy_defaults` seeds the two require_approval rules ADR-0006 implies, so on a fresh
// database (the state the server had: observe mode, no rules of its own) the probe's cycle-start check
// (`policyUsesProbeGrant`, decision 18) is gated and the sweep's purge can use KK's grant. KK's own Archive and
// Restore are not touched by them (the `teardown-kk-rules` server check keeps the same answer).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createDb } from "@devos/db";
import { PolicyEngine, PrismaPolicyStore, evaluateRules } from "@devos/policy";
import { policyUsesProbeGrant } from "../dist/provision-probe-purge.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required for test:db");
const db = createDb(url);
after(() => db.$disconnect());

const NAMES = ["teardown-purge-needs-approval", "teardown-provisioner-archive-needs-approval"];
const PROVISIONER = { id: "system:provisioner", type: "system" };

test("DEVOS-112 defaults: the migration seeds both rules, enabled, for the provisioner on project resources only", async () => {
  const rows = await db.policyRule.findMany({ where: { name: { in: NAMES } }, orderBy: { name: "asc" } });
  assert.deepEqual(rows.map((r) => [r.name, r.version, r.effect, r.enabled, r.actions, r.resources, r.principals, r.roles, r.environments, r.constraints]), [
    ["teardown-provisioner-archive-needs-approval", 1, "require_approval", true, ["teardown.archive"], ["project:*"], ["system:provisioner"], [], [], {}],
    ["teardown-purge-needs-approval", 1, "require_approval", true, ["teardown.purge"], ["project:*"], ["system:provisioner"], [], [], {}],
  ]);
});

test("DEVOS-112 defaults: the probe's cycle-start check is gated on the policy in force (was probe-purge-policy-ungated)", async () => {
  const store = new PrismaPolicyStore(db);
  const projectId = randomUUID();
  assert.equal(await policyUsesProbeGrant(() => store.loadPolicy(), evaluateRules, projectId, new Date()), true);
  // Both modes: the grant is used whether or not KK has switched to enforce.
  const { rules } = await store.loadPolicy();
  for (const mode of ["observe", "enforce"]) {
    assert.equal(await policyUsesProbeGrant(async () => ({ mode, rules }), evaluateRules, projectId, new Date()), true, mode);
  }
});

test("DEVOS-112 defaults: a provisioner purge needs approval; KK's Archive and Restore match neither rule", async () => {
  const { mode, rules } = await new PrismaPolicyStore(db).loadPolicy();
  const ids = new Set(rules.filter((r) => NAMES.includes(r.name)).map((r) => r.id));
  assert.equal(ids.size, 2);
  const resource = `project:${randomUUID()}`;
  const purge = evaluateRules({ identity: PROVISIONER, action: { type: "teardown.purge", resource } }, rules, mode, Date.now());
  assert.equal(purge.outcome, "require_approval");
  assert.ok(purge.matchedRuleIds.some((id) => ids.has(id)));
  const kk = { id: `kk:${randomUUID()}`, type: "kk" };
  for (const type of ["teardown.archive", "teardown.restore", "teardown.purge"]) {
    const ev = evaluateRules({ identity: kk, action: { type, resource } }, rules, mode, Date.now());
    assert.ok(!ev.matchedRuleIds.some((id) => ids.has(id)), `${type} for KK must not match the defaults`);
  }
  // Another system identity is not covered either (no wider default than the two callers that present a grant).
  const other = evaluateRules({ identity: { id: "system:other", type: "system" }, action: { type: "teardown.purge", resource } }, rules, mode, Date.now());
  assert.ok(!other.matchedRuleIds.some((id) => ids.has(id)));
});

test("DEVOS-112 defaults (pre-review low 2): the real engine on Postgres lets a provisioner purge only by using KK's grant", async () => {
  // The condition purgeCardAuthorizer and grantAuthorizer rely on: enforcedOutcome allow AND approvalGrantId = the grant.
  const slug = `m25pd-${randomBytes(6).toString("hex")}`;
  const project = await db.project.create({ data: { slug, name: slug } });
  const resource = `project:${project.id}`;
  const grant = await db.approvalGrant.create({ data: { scopeAction: "teardown.purge", scopeResource: resource, projectId: project.id, issuedBy: "kk:kk@kiot.io", expiresAt: new Date(Date.now() + 86_400_000), maxUses: 1 } });
  const engine = new PolicyEngine({ store: new PrismaPolicyStore(db), hmacKey: randomBytes(32), verifyKkSession: () => false });
  const chain = `m25pd-${randomUUID()}`;
  const ask = (approvalGrantId) => engine.decide({ chain, identity: PROVISIONER, action: { type: "teardown.purge", resource, projectId: project.id }, approvalGrantId });
  const used = await ask(grant.id);
  assert.equal(used.enforcedOutcome, "allow");
  assert.equal(used.approvalGrantId, grant.id);
  assert.equal((await db.approvalGrant.findUnique({ where: { id: grant.id } })).uses, 1);
  // Without a grant the purge is never "allowed by using a grant", in either mode.
  const bare = await ask(undefined);
  assert.notEqual(bare.approvalGrantId, grant.id);
  assert.ok(!bare.approvalGrantId);
  assert.equal(bare.outcome, "require_approval");
});
