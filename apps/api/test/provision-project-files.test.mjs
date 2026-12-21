// S5-c2-c2-b-2 (docs/modules/S5.md, rule 23; AT-c13, AT-c14): the project's files as the provisioner wires them, with the real
// @devos/provision step over the fake GitHub. The Postgres half is test-db/provision-project-files.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import * as real from "@devos/provision";
import { renderRequirementsMd } from "@devos/analyst";
import { apply } from "../../../scripts/template/apply.mjs";
import { fakeProviders } from "../../../packages/provision/test/fakes.mjs";
import { buildProvisioner, buildProvisionSweep } from "../dist/provision-runtime.js";
import { readStandardFiles } from "../dist/standard-files.js";
import { stepViews } from "../dist/provision-routes.js";

const ROOT = new URL("../../../", import.meta.url);
const P = { id: "11111111-2222-4333-8444-555555555555", slug: "acme", name: "Acme" };
const REQ = "docs/requirements.md";

/** The provisioner with real steps for the repo, its core and its files; the Coolify steps are left out. */
function wire({ approvedText, projectFiles } = {}) {
  const fake = fakeProviders();
  const store = new real.MemoryStore();
  const none = () => [];
  const noop = (key) => ({ key, provider: "coolify", kind: "project", name: key, action: "x", lookup: async () => ({ externalId: key, name: key, owned: true }), create: async () => assert.fail("not created") });
  const mod = {
    ...real,
    GitHubClient: class extends real.GitHubClient { constructor(o) { super({ ...o, fetchImpl: fake.fetchImpl, sleep: async () => {} }); } },
    PrismaStore: class { constructor() { return store; } },
    coolifyProjectStep: () => noop("coolify/project"), backupScheduleStep: () => noop("backup_schedule/nightly"),
    stackSteps: none, deployKeySteps: none, applicationSteps: none, appSecretSteps: none,
  };
  const built = [];
  const logs = [];
  const w = {
    mod, apply, afterStack: async () => ({ compose: {} }), db: {}, databaseUrl: "postgresql://x@localhost/devos",
    vault: { reveal: async () => "ghp_TESTONLY_not_a_real_token_0123456789", hasProject: async () => true, putProject: async () => {}, matchesProject: async () => true },
    policy: { decide: async () => ({ enforcedOutcome: "allow" }) },
    rows: { listProvisioning: async (ex) => (built.length || ex.includes(P.id) ? [] : [P]), markBuilding: async (id) => { built.push(id); } },
    projectFiles: projectFiles === undefined ? { approvedText, standards: readStandardFiles(ROOT) } : projectFiles,
    raiseCard: async () => {}, log: (e) => logs.push(e),
    env: { DEVOS_GITHUB_OWNER: "kkarnati1980", DEVOS_COOLIFY_URL: "http://c:8000", DEVOS_COOLIFY_SERVER_UUID: "srv-1", DEVOS_TAILNET_IP: "100.64.0.7", GIT_SHA: "0".repeat(40) },
  };
  const text = (path) => { const g = fake.gitOf("kkarnati1980/devos-acme"); const e = g.trees.get(g.commits.get(g.main).tree).find((x) => x.path === path); return e && g.blobs.get(e.sha).toString(); };
  return { fake, store, w, built, logs, text, sweep: buildProvisionSweep(w) };
}
test("AT-c13/AT-c14: the sweep commits the approved text and the whole standard as its last step, then the project is building", async () => {
  const asked = [];
  const s = wire({ approvedText: async (id) => { asked.push(id); return "# Approved — café\n"; } });
  assert.equal(await s.sweep.tick(), 1, JSON.stringify(s.logs));
  assert.deepEqual([asked, s.built], [[P.id], [P.id]]);
  assert.equal(s.text(REQ), "# Approved — café\n");
  for (const path of ["docs/standards/index.md", "docs/standards/modules/F1.md", "docs/standards/modules/SM-C3.md"]) assert.equal(s.text(path), readFileSync(new URL(path, ROOT), "utf8"), path);
  const row = await s.store.getStep(P.id, "github/project_files");
  assert.deepEqual([row.status, row.externalId], ["done", s.fake.gitOf("kkarnati1980/devos-acme").main]);
});

test("AT-c14: no stored text stops the project with its own code, before it is building; a failed read is tried again by the next tick", async () => {
  const none = wire({ approvedText: async () => null });
  assert.equal(await none.sweep.tick(), 0);
  assert.deepEqual([none.built, none.sweep.isParked(P.id), none.logs.at(-1).code, none.text(REQ)], [[], true, "no_stored_text", undefined]);
  let fail = true;
  const s = wire({ approvedText: async () => { if (fail) throw new Error("db down"); return "# Approved\n"; } });
  assert.equal(await s.sweep.tick(), 0);
  assert.equal(s.sweep.isParked(P.id), false);
  fail = false;
  assert.equal(await s.sweep.tick(), 1);
  assert.equal(s.text(REQ), "# Approved\n");
});

test("AT-c16 (F1, Codex PR514-r2, design note \"Redact, don't refuse\"): the analyst's rendered text with a token is committed with the token redacted", async () => {
  // The stored text is what the analyst renders: `ghp_` comes out as `ghp\_`, so the check must see through the escape.
  // Built at run time so the repo's own secret scan (S2) has no token-shaped literal to find.
  const TOKEN = ["ghp", "abcdefghijklmnopqrstuvwxyz0123"].join("_");
  const analysis = { requirements: [{ key: "FR-1", title: `Pay with key ${TOKEN}`, priority: "must", acceptance: ["done"] }], milestones: [], stack: [], openQuestions: [], outOfScope: [] };
  const text = renderRequirementsMd(analysis, { projectName: "Acme", specVersion: 1, specSha256: "a".repeat(64), date: "2026-12-20" });
  assert.ok(!text.includes(TOKEN) && text.includes("ghp\\_"), "the renderer escapes the token");
  const s = wire({ approvedText: async () => text });
  assert.equal(await s.sweep.tick(), 1);
  assert.deepEqual([s.built, s.sweep.isParked(P.id)], [[P.id], false]);
  assert.ok(s.text(REQ).includes("[redacted by DevOS]") && !s.text(REQ).includes("abcdefghijklmnopqrstuvwxyz0123"), "the repo copy has the token redacted");
  const blobs = [...s.fake.gitOf("kkarnati1980/devos-acme").blobs.values()].map((b) => b.toString());
  assert.ok(!blobs.some((b) => b.includes("abcdefghijklmnopqrstuvwxyz0123")), "no blob holds the token");
});

test("AT-c16: the analyst's rendered text with no secret is committed byte for byte, its spec's hash included; only that line's hash is spared", async () => {
  const analysis = { requirements: [{ key: "FR-1", title: "Show the session token's expiry", priority: "must", acceptance: ["The list shows 10 tasks", "Rotate keys every 90 days"] }], milestones: [{ ordinal: 1, name: "First" }], stack: [], openQuestions: [], outOfScope: [] };
  const hash = createHash("sha256").update("the spec").digest("hex");
  const text = renderRequirementsMd(analysis, { projectName: "Acme", specVersion: 12, specSha256: hash, date: "2026-12-21" });
  assert.ok(text.includes(hash) && /[0-9]/.test(hash) && /[a-f]/.test(hash));
  assert.deepEqual(real.redactRequirements(text), { text, lines: [] });
  const s = wire({ approvedText: async () => text });
  assert.equal(await s.sweep.tick(), 1);
  assert.equal(s.text(REQ), text);
  // The same hash anywhere else is a long random run like any other.
  const other = real.redactRequirements(`${text}- Use ${hash}\n`);
  assert.deepEqual(other, { text: `${text}- Use ${real.REDACTED_MARK}\n`, lines: [text.split("\n").length] });
});

test("rule 23: the AT13 probe's list is the sweep's without the project's files", () => {
  const keys = (w) => buildProvisioner(w).steps(P).map((x) => x.key);
  const sweep = keys(wire({ approvedText: async () => "x" }).w);
  assert.equal(sweep.at(-1), real.PROJECT_FILES_STEP);
  assert.deepEqual(keys(wire({ projectFiles: null }).w), sweep.slice(0, -1));
  assert.match(readFileSync(new URL("../src/provision-probe-wiring.ts", import.meta.url), "utf8"), /^ {4}projectFiles: null,$/m);
});

test("rule 23: the standard's files are the index and every module of the catalogue, each one the step may write; a broken set is refused", () => {
  const files = readStandardFiles(ROOT);
  const catalogue = parse(readFileSync(new URL("docs/standards/build-standard.yaml", ROOT), "utf8"));
  const modules = catalogue.modules.map((m) => `docs/standards/modules/${m.id}.md`);
  assert.deepEqual(Object.keys(files).sort(), ["docs/standards/index.md", ...modules].sort());
  for (const path of Object.keys(files)) assert.match(path, real.PROJECT_FILE);
  const dir = mkdtempSync(join(tmpdir(), "std-"));
  try {
    const root = pathToFileURL(`${dir}/`);
    assert.throws(() => readStandardFiles(root), "nothing there");
    mkdirSync(join(dir, "docs/standards/modules"), { recursive: true });
    const put = (f, t = "x\n") => writeFileSync(join(dir, "docs/standards", f), t);
    put("index.md");
    assert.throws(() => readStandardFiles(root), /standard-index-unreadable/);
    const all = catalogue.modules.map((m) => m.id);
    const row = (ids) => `| ID | Module |\n|---|---|\n${ids.map((id) => `| ${id} | x |\n`).join("")}`;
    // Codex PR514-r1 (AT-c17): the real catalogue, and an index that lists only part of it, is refused, floor or not.
    writeFileSync(join(dir, "docs/standards/build-standard.yaml"), readFileSync(new URL("docs/standards/build-standard.yaml", ROOT)));
    for (const id of all) put(`modules/${id}.md`);
    put("index.md", row(["F1", "SM-01"]));
    assert.throws(() => readStandardFiles(root), /standard-index-incomplete/, "a truncated index");
    put("index.md", row(all.filter((id) => id !== "F2")));
    assert.throws(() => readStandardFiles(root), /standard-index-incomplete/, "a floor module left out");
    put("index.md", row([...all, "SM-01"]));
    assert.throws(() => readStandardFiles(root), /standard-index-incomplete/, "a module listed twice");
    put("index.md", row(all));
    assert.deepEqual(Object.keys(readStandardFiles(root)).sort(), ["docs/standards/index.md", ...all.map((id) => `docs/standards/modules/${id}.md`)].sort());
    put("build-standard.yaml", "version: 1.0.0\nmodules:\n  - id: F1\n");
    assert.throws(() => readStandardFiles(root), /standard-index-incomplete/, "a catalogue without the floor");
    writeFileSync(join(dir, "docs/standards/build-standard.yaml"), readFileSync(new URL("docs/standards/build-standard.yaml", ROOT)));
    rmSync(join(dir, "docs/standards/modules/SM-01.md"));
    assert.throws(() => readStandardFiles(root), /ENOENT.*SM-01\.md/, "a module of the index is missing");
    put("modules/SM-01.md", "");
    assert.throws(() => readStandardFiles(root), /standard-file-empty/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("rule 23: the status lists the step last", () => {
  const row = (key) => ({ key, provider: "github", kind: "x", status: "done", attempts: 1, lastError: null, updatedAt: new Date(0) });
  assert.deepEqual(stepViews([row("github/project_files"), row("backup_schedule/nightly"), row("github/core")]).map((v) => v.key), ["github/core", "backup_schedule/nightly", "github/project_files"]);
});
