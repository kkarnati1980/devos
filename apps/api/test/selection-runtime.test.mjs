// S5-c2-c3-c (docs/modules/S5.md, rule 25): the job as the API wires it, with the real loop, run engine, provisioning package
// and host-service client. Fakes: both models, GitHub, and the rows (their Postgres half is test-db/selection-rows.test.mjs).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryPolicyStore, PolicyEngine } from "@devos/policy";
import * as provision from "@devos/provision";
import { createReviewServer } from "@devos/review";
import * as runEngineModule from "@devos/run-engine";
import * as selector from "@devos/selector";
import { analyzeSpec, renderRequirementsMd } from "@devos/analyst";
import { parseSpec } from "../../../packages/intake/dist/index.js";
import { fakeProviders } from "../../../packages/provision/test/fakes.mjs";
import { apply } from "../../../scripts/template/apply.mjs";
import { ANALYST_MODEL } from "../dist/analyst-runner.js";
import { parseNotice } from "../dist/notify.js";
import { buildRuntime } from "../dist/runtime.js";
import { CHALLENGE_ESTIMATE_USD, CODEX_MODEL, CODEX_PRICES, OVERSIZED, SELECTION_STEP, WITHHELD_FILE, WITHHELD_REASON, WITHHELD_SIGNAL, buildSelectionJob, requirementIds, selectionDigest, selectionFiles, trustedPrevious } from "../dist/selection-runtime.js";
import { readStandardFiles } from "../dist/standard-files.js";

const ROOT = new URL("../../../", import.meta.url);
const P = { id: "11111111-2222-4333-8444-555555555555", slug: "acme", name: "Acme" };
const REPO = "kkarnati1980/devos-acme";
const FILE = "docs/standards/selection.md";
const HEAD = "a".repeat(40);
const REQUIREMENTS = "# Requirements — Acme\n\n## Requirements\n\n### FR-1 — A shop owner pastes a link and sees its title\n\n### FR-2 — The owner keeps a list\n\n## Milestones\n\n_None stated._\n";
const evaluation = { rows: selector.SELECTABLE.map((module) => (module === "SM-15" ? { module, level: "lite", requirements: ["FR-1"], reason: "The app opens a pasted link." } : { module, level: null, requirements: [], reason: `${module} is not needed.` })) };
const CODEX = { model: CODEX_MODEL, inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 };

const top = mkdtempSync(join(tmpdir(), "sr-"));
const servers = [];
after(() => { for (const s of servers) s.close(); rmSync(top, { recursive: true, force: true }); });
const core = provision.coreTemplateFiles(apply, { devosSha: "0".repeat(40) });
let n = 0;

const commitFile = async (s, text) => {
  const gh = new s.w.mod.GitHubClient({ token: async () => s.keys.github_token });
  await provision.commitProjectFiles(new provision.CoreRepo(gh.http, "kkarnati1980", "devos-acme"), { [FILE]: text }, "a change", async () => {});
};
async function setup(over = {}) {
  const s = { asked: [], notices: [], logs: [], archived: false, live: true, spentMicro: 0, decided: [], outcome: "allow", journal: new provision.MemoryStore(), fake: fakeProviders(), runs: new runEngineModule.MemoryRunStore() };
  const socket = join(top, `${n++}.sock`);
  const never = async () => { throw new Error("not asked"); };
  const server = createReviewServer({ runners: { review: never, tieBreak: never, challenge: async (req) => { s.asked.push("codex"); await s.onCodexAsync?.(); s.head = req.head; s.onCodex?.(); return { usage: CODEX, text: JSON.stringify({ sha: req.head, items: [] }) }; } } });
  servers.push(server);
  if (!over.down) await new Promise((r) => server.listen(socket, r));
  s.git = () => s.fake.gitOf(REPO);
  s.text = (path) => { const g = s.git(); const e = g.trees.get(g.commits.get(g.main).tree).find((x) => x.path === path); return e && g.blobs.get(e.sha).toString(); };
  const mod = {
    ...provision,
    GitHubClient: class extends provision.GitHubClient { constructor(o) { super({ ...o, fetchImpl: (u, i) => { s.onFetch?.(String(u), i); return s.fake.fetchImpl(u, i); }, sleep: async () => {} }); } },
    PrismaStore: class { constructor() { return s.journal; } },
  };
  // The project's repo, as provisioning leaves it.
  const gh = new mod.GitHubClient({ token: async () => "ghp_TESTONLY_not_a_real_token_0123456789" });
  await provision.runProvision(P.id, [provision.githubRepoStep(gh, P, "kkarnati1980"), provision.githubCoreStep(gh, P, "kkarnati1980", core, "v1", async () => {})], { store: s.journal, authorize: provision.allowAll });
  let runs = 0;
  const policy = new PolicyEngine({ store: new MemoryPolicyStore({ mode: "observe" }), hmacKey: randomBytes(32) });
  const decide = policy.decide.bind(policy);
  policy.decide = async (r) => { if (!r.action.type.startsWith("provision.")) return decide(r); s.decided.push([r.action.type, r.action.resource]); return { enforcedOutcome: s.outcome }; };
  s.keys = { github_token: "ghp_TESTONLY_not_a_real_token_0123456789", anthropic_api_key: "test-only-not-a-real-key" };
  s.w = {
    mod, selector, runEngine: { ...runEngineModule, PrismaRunStore: function () { return s.runs; } }, db: {}, databaseUrl: "postgresql://x@localhost/devos", timeoutMs: 2_000,
    vault: { reveal: async (k) => s.keys[k] ?? null }, policy, standards: readStandardFiles(ROOT),
    notify: async (x) => { const v = parseNotice(x); assert.equal(typeof v, "object", String(v)); s.notices.push(v); }, told: async () => false, log: (e) => s.logs.push(e.msg),
    env: { DEVOS_REVIEW_SOCKET: socket, DEVOS_GITHUB_OWNER: "kkarnati1980" },
    rows: {
      due: async () => { const r = await s.journal.getStep(P.id, SELECTION_STEP.key); return r && r.status !== "pending" ? [] : [{ ...P, again: Boolean(r?.externalId) }]; },
      source: async () => (s.live ? { requirements: s.requirements ?? REQUIREMENTS, head: HEAD, spentMicro: s.spentMicro, last: (await s.journal.getStep(P.id, SELECTION_STEP.key))?.externalId ?? null, kk: s.kk ?? [], capMicro: s.capMicro ?? null, request: s.request ?? null } : null),
      isArchived: async () => s.archived,
      runCancelled: async (id) => s.runs.runs.get(id)?.status === "cancelled",
      newestRequest: async () => s.request ?? null,
    },
    runRows: {
      async createRun(i) {
        const id = `run-${++runs}`;
        s.runs.envelopes.set(id, i.envelope);
        s.runs.runs.set(id, { id, taskId: `t-${runs}`, projectId: i.projectId, role: "analyst", model: i.model, attempt: 1, status: "queued", maxTurns: i.maxTurns, maxSeconds: i.maxSeconds, maxCostUsd: i.maxCostUsd, turns: 0 });
        return id;
      },
      async textEvents(id) { return s.runs.events.filter((e) => e.runId === id && e.type === "text").map((e) => e.payload.text); },
      async finishTask() {},
    },
    claude: { fetch: async (_u, init) => { s.asked.push("claude"); s.prompts = [...(s.prompts ?? []), String(init?.body ?? "")]; s.onClaude?.(); return new Response(JSON.stringify({ id: "m", model: ANALYST_MODEL, stop_reason: "end_turn", usage: { input_tokens: 2_000, output_tokens: 1_000 }, content: [{ type: "text", text: JSON.stringify(s.evaluation ?? evaluation) }] }), { status: 200 }); } },
    ...over.w,
  };
  s.job = buildSelectionJob(s.w);
  s.step = () => s.journal.getStep(P.id, SELECTION_STEP.key);
  return s;
}

test("AT-c20: a due project gets its selection: both models, one commit with the standard's files, the journal, KK's notice", async () => {
  const s = await setup();
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.deepEqual([s.asked, s.head], [["claude", "codex"], HEAD]);
  const file = selector.parseSelection(s.text(FILE));
  assert.deepEqual(file.selected.map((r) => [r.module, r.requirements]), [["SM-15", ["FR-1"]]]);
  for (const path of ["docs/standards/index.md", "docs/standards/modules/SM-15.md"]) assert.equal(s.text(path), readFileSync(new URL(path, ROOT), "utf8"), path);
  assert.ok(s.text(".devos/template.json"), "the app's own files stay");
  const row = await s.step();
  assert.deepEqual([row.status, row.externalId], ["done", s.git().main]);
  assert.deepEqual(s.decided, [["provision.github.project_files", `project:${P.id}`]]);
  assert.deepEqual([s.notices.length, s.notices[0].kind, s.notices[0].approvalId], [1, "standard_selection", null]);
  assert.deepEqual(s.runs.costs.map((c) => Math.round(c.usd * 1e6)), [14_000, 30_000], "both are priced, not estimated");
  assert.equal(await s.job.tick(), 0);
  assert.equal(s.asked.length, 2);
});

test("AT-c20: nothing is paid while the host service is down, a key is missing or the cap is spent; the last one ends it", async () => {
  const down = await setup({ down: true });
  const key = await setup();
  key.keys.anthropic_api_key = null;
  for (const s of [down, key]) {
    assert.equal(await s.job.tick(), 0);
    assert.deepEqual([s.asked, s.logs, await s.step(), s.notices], [[], ["selection-failed"], null, []]);
  }
  const spent = await setup();
  spent.spentMicro = selector.DEFAULT_CAP;
  assert.equal(await spent.job.tick(), 1);
  assert.deepEqual([spent.asked, (await spent.step()).status, (await spent.step()).lastError, spent.notices.length], [[], "failed", "selection_budget", 1]);
  // What is left is what counts: the first call's worst case no longer fits.
  const little = await setup();
  little.spentMicro = selector.DEFAULT_CAP - 50_000;
  await little.job.tick();
  assert.deepEqual([little.asked, (await little.step()).lastError], [[], "selection_budget"]);
});

test("AT-c20: a project archived or paused between two calls pays for no more; one archived before the commit gets none", async () => {
  const s = await setup();
  s.onClaude = () => { s.live = false; };
  await s.job.tick();
  assert.deepEqual([s.asked, s.logs, await s.step()], [["claude"], ["selection-skipped"], null]);
  const t = await setup();
  const before = t.git().main;
  t.archived = true;
  await t.job.tick();
  assert.deepEqual([t.asked.length, t.logs, await t.step(), t.git().main, t.notices], [2, ["selection-skipped"], null, before, []]);
});

test("AT-c20: a project paused during the last call gets no commit; once resumed it gets it without a new call", async () => {
  const s = await setup();
  const before = s.git().main;
  s.onCodex = () => { s.live = false; };
  await s.job.tick();
  assert.deepEqual([s.asked.length, s.logs, await s.step(), s.git().main, s.notices], [2, ["selection-failed"], null, before, []]);
  s.live = true;
  const now = Date.now;
  const at = now() + 6 * 60_000;
  Date.now = () => at;
  try { assert.equal(await s.job.tick(), 1, s.logs.join()); } finally { Date.now = now; }
  assert.deepEqual([s.asked.length, (await s.step()).status, s.notices.length], [2, "done", 1]);
});

test("AT-c20: a project paused or archived while its files upload gets no commit: the ref stays; paused, it gets it once resumed without a new call (Codex PR572-r3)", async () => {
  for (const how of ["paused", "archived"]) {
    const s = await setup();
    const before = s.git().main;
    // The first blob of the commit: after the gate before the upload, before `main` moves.
    s.onFetch = (u, i) => { if (/\/git\/blobs$/.test(u) && i?.method === "POST") { s.onFetch = null; if (how === "paused") s.live = false; else s.archived = true; } };
    await s.job.tick();
    assert.deepEqual([s.asked.length, await s.step(), s.git().main, s.notices], [2, null, before, []], how);
    if (how === "archived") continue;
    s.live = true;
    const now = Date.now;
    const at = now() + 6 * 60_000;
    Date.now = () => at;
    try { assert.equal(await s.job.tick(), 1, s.logs.join()); } finally { Date.now = now; }
    assert.deepEqual([s.asked.length, (await s.step()).status, s.notices.length], [2, "done", 1]);
    assert.notEqual(s.git().main, before);
  }
});

test("AT-c20: a project paused or archived after its ref moved gets no row and no notice; paused, the row follows on resume without a new call or commit (Codex PR573-r1)", async () => {
  for (const how of ["paused", "archived"]) {
    const s = await setup();
    s.onFetch = (u, i) => { if (/\/git\/refs\/heads\/main$/.test(u) && i?.method === "PATCH") { s.onFetch = null; if (how === "paused") s.live = false; else s.archived = true; } };
    await s.job.tick();
    const landed = s.git().main;
    assert.deepEqual([s.asked.length, await s.step(), s.notices], [2, null, []], how);
    if (how === "archived") continue;
    s.live = true;
    const now = Date.now;
    const at = now() + 6 * 60_000;
    Date.now = () => at;
    try { assert.equal(await s.job.tick(), 1, s.logs.join()); } finally { Date.now = now; }
    assert.deepEqual([s.asked.length, (await s.step()).status, (await s.step()).externalId, s.git().main, s.notices.length], [2, "done", landed, landed, 1]);
  }
});

test("AT-c20: a lock lost after the ref moved, or before a failed row, writes no row and no notice; the row follows once the lock is held again (Codex PR573-r2)", async () => {
  const s = await setup();
  let lost = false;
  s.journal.assertLockHeld = async () => { if (lost) throw new Error("provision-lock-lost"); };
  s.onFetch = (u, i) => { if (/\/git\/refs\/heads\/main$/.test(u) && i?.method === "PATCH") { s.onFetch = null; lost = true; } };
  await s.job.tick();
  const landed = s.git().main;
  assert.deepEqual([s.asked.length, await s.step(), s.notices], [2, null, []]);
  lost = false;
  const now = Date.now;
  const at = now() + 6 * 60_000;
  Date.now = () => at;
  try { assert.equal(await s.job.tick(), 1, s.logs.join()); } finally { Date.now = now; }
  assert.deepEqual([s.asked.length, (await s.step()).status, (await s.step()).externalId, s.git().main, s.notices.length], [2, "done", landed, landed, 1]);
  const t = await setup();
  t.spentMicro = selector.DEFAULT_CAP;
  t.journal.assertLockHeld = async () => { throw new Error("provision-lock-lost"); };
  assert.equal(await t.job.tick(), 0);
  assert.deepEqual([await t.step(), t.notices], [null, []]);
});

test("AT-c20: a refused commit leaves no journal row and is made later without a new call; a lost reply to the journal is not a failure", async () => {
  let at = Date.now();
  const now = Date.now;
  const s = await setup();
  const before = s.git().main;
  s.outcome = "deny";
  await s.job.tick();
  assert.deepEqual([s.logs, await s.step(), s.git().main], [["selection-failed"], null, before]);
  s.outcome = "allow";
  const markDone = s.journal.markDone.bind(s.journal);
  s.journal.markDone = async (...a) => { await markDone(...a); throw new Error("provision_db_timeout"); };
  at += 6 * 60_000;
  Date.now = () => at;
  try { assert.equal(await s.job.tick(), 1, s.logs.join()); } finally { Date.now = now; }
  assert.deepEqual([s.asked.length, (await s.step()).status, s.notices.length], [2, "done", 1]);
});

/** What the route does to the journal. */
const ask = async (s, kk, capMicro) => { Object.assign(await raw(s), { status: "pending", lastError: null }); s.kk = kk; s.capMicro = capMicro; };
const raw = async (s) => s.journal.steps.get(`${P.id}/${SELECTION_STEP.key}`) ?? assert.fail("no journal row");
const DROP = { module: "SM-15", do: "drop", reason: "KK: we only show the link." };
const ADD = { module: "SM-10", do: "add", level: "full", reason: "KK wants flags." };

test("AT-c23 (AT6): KK's add and drop run the selection again from the file on main, and both stand in the committed file", async () => {
  const s = await setup();
  await s.job.tick();
  const first = s.git().main;
  // A build's pull request added a module meanwhile.
  const { selection } = selector.autoAdd(selector.parseSelection(s.text(FILE)), [{ module: "SM-17", signal: "upload", file: "app/upload.ts", sha: "b".repeat(40), dropped: false }]);
  await commitFile(s, selector.renderSelection(selection));
  await ask(s, [DROP, ADD], null);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  const file = selector.parseSelection(s.text(FILE));
  assert.deepEqual(file.selected.map((r) => [r.module, r.by]).sort(), [["SM-10", "kk"], ["SM-17", "auto"]]);
  assert.equal(file.unselected.find((r) => r.module === "SM-15").by, "kk");
  const row = await s.step();
  assert.deepEqual([row.status, row.externalId], ["done", s.git().main]);
  assert.notEqual(row.externalId, first);
  assert.match(s.notices[1].reasons.join(), /your choice/);
});

test("AT-c23: a file that nobody can read any more is replaced from the last one DevOS made; one that changed during the run is read again", async () => {
  const s = await setup();
  await s.job.tick();
  await commitFile(s, "broken\n");
  await ask(s, [ADD], null);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.deepEqual(selector.parseSelection(s.text(FILE)).selected.map((r) => r.module).sort(), ["SM-10", "SM-15"]);
  const t = await setup();
  await t.job.tick();
  await ask(t, [ADD], null);
  const { selection } = selector.autoAdd(selector.parseSelection(t.text(FILE)), [{ module: "SM-17", signal: "upload", file: "app/upload.ts", sha: "b".repeat(40), dropped: false }]);
  let once = true;
  t.onCodexAsync = async () => { if (once) { once = false; await commitFile(t, selector.renderSelection(selection)); } };
  assert.equal(await t.job.tick(), 0);
  assert.equal((await t.step()).status, "pending");
  assert.equal(await t.job.tick(), 1, t.logs.join());
  assert.deepEqual(selector.parseSelection(t.text(FILE)).selected.map((r) => r.module).sort(), ["SM-10", "SM-15", "SM-17"]);
});

test("AT-c23: a commit that landed before the journal failed is found again: no model is asked and it is no change by another", async () => {
  const s = await setup();
  await s.job.tick();
  await ask(s, [ADD], null);
  const markDone = s.journal.markDone.bind(s.journal);
  s.journal.markDone = async () => { s.journal.markDone = markDone; throw new Error("provision_db_timeout"); };
  assert.equal(await s.job.tick(), 0);
  const [asked, main] = [s.asked.length, s.git().main];
  const now = Date.now;
  const at = now() + 6 * 60_000;
  Date.now = () => at;
  try { assert.equal(await s.job.tick(), 1, s.logs.join()); } finally { Date.now = now; }
  const row = await s.step();
  assert.deepEqual([s.asked.length, s.git().main, row.status, row.externalId], [asked, main, "done", main]);
});

test("AT-c23: a module added while the commit is being written is not lost", async () => {
  const s = await setup();
  await s.job.tick();
  await ask(s, [ADD], null);
  const { selection } = selector.autoAdd(selector.parseSelection(s.text(FILE)), [{ module: "SM-17", signal: "upload", file: "app/upload.ts", sha: "b".repeat(40), dropped: false }]);
  const held = s.journal.assertLockHeld.bind(s.journal);
  // The last question before `main` moves: the other change lands right after it.
  s.journal.assertLockHeld = async (id) => { await held(id); s.journal.assertLockHeld = held; await commitFile(s, selector.renderSelection(selection)); };
  await s.job.tick();
  assert.equal((await s.step()).status, "pending");
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.deepEqual(selector.parseSelection(s.text(FILE)).selected.map((r) => r.module).sort(), ["SM-10", "SM-15", "SM-17"]);
});

test("AT-c23: the cap holds for the new run too; a higher one that KK set makes it possible; the earlier choice stays until then", async () => {
  const s = await setup();
  await s.job.tick();
  const before = s.text(FILE);
  s.spentMicro = selector.DEFAULT_CAP;
  await ask(s, [ADD], null);
  assert.equal(await s.job.tick(), 1);
  const row = await s.step();
  assert.deepEqual([row.status, row.lastError, s.text(FILE) === before, s.asked.length], ["failed", "selection_budget", true, 2]);
  assert.match(s.notices[1].body, /earlier choice for Acme stays in force/);
  await ask(s, [ADD], 1_000_000);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.equal((await s.step()).status, "done");
});

test("AT-c21: the ids are those of the approved text, also as M2.2 writes it", () => {
  assert.deepEqual(requirementIds(REQUIREMENTS), ["FR-1", "FR-2"]);
  const spec = "# Shop\n\nFR-1: Paste a link\n- shows the title\n\nNFR-2.1: ### FR-9 — not a heading\n- loads fast\n";
  const md = renderRequirementsMd(analyzeSpec(parseSpec(Buffer.from(spec), "s.md").blocks), { projectName: "S", specVersion: 1, specSha256: "a".repeat(64), date: "2026-12-16" });
  assert.deepEqual(requirementIds(md), ["FR-1", "NFR-2.1"]);
});

test("AT-c21: the job is off, with a code, without its settings; the model is the one the host service is installed with", async () => {
  const s = await setup();
  const off = (w) => buildSelectionJob({ ...s.w, ...w }).off;
  assert.equal(off({ env: { ...s.w.env, DEVOS_REVIEW_SOCKET: "run/x.sock" } }), "selection-socket-invalid");
  assert.equal(off({ env: { DEVOS_REVIEW_SOCKET: "/run/x.sock" } }), "selection-github-owner-not-set");
  assert.equal(off({ vault: null }), "selection-vault-not-configured");
  assert.equal(off({ standards: {} }), "selection-index-unreadable");
  assert.equal(JSON.parse(readFileSync(new URL("scripts/server/reviewd/settings.json", ROOT), "utf8")).codex.model, CODEX_MODEL);
  const p = CODEX_PRICES[CODEX_MODEL];
  assert.ok((35_000 * p.input + 8_000 * p.output) / 1e6 <= CHALLENGE_ESTIMATE_USD);
});

test("AT-c21: the API loads the loop only when the socket is set, and says why it is off", async () => {
  const logs = [];
  const write = process.stdout.write;
  let loads = 0;
  const start = async (env) => {
    process.stdout.write = (x) => { logs.push(String(x)); return true; };
    try {
      return await buildRuntime({ DATABASE_URL: "postgresql://x@localhost/devos", DEVOS_POLICY_HMAC_KEY: "k".repeat(32), ...env }, {
        outboundTimeoutMs: 1000, kkSessions: { verify: () => null }, loadDb: async () => ({}), loadSelection: async () => { loads++; throw new Error("x"); },
      });
    } finally { process.stdout.write = write; }
  };
  assert.equal((await start({})).selection, null);
  assert.equal(loads, 0);
  assert.equal((await start({ DEVOS_REVIEW_SOCKET: "/run/x.sock" })).selection, null);
  assert.equal(loads, 1);
  assert.deepEqual(logs.map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((l) => l.msg === "selection-off").map((l) => l.code), ["selection-socket-not-set", "selection-load-failed"]);
});

// Rule 26, design note "What leaves the job passes the commit's gate" (Codex PR571-r1).
// Joined at run time, so no scanner takes the test fixture for a key.
const SECRET = ["sk", "live", "TESTONLY4f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c"].join("_");

test("AT-c22: the models and the hash see the redacted text the repo holds, never the stored original", async () => {
  const s = await setup();
  s.requirements = REQUIREMENTS.replace("_None stated._", `Stripe key: ${SECRET}`);
  const repoText = provision.redactRequirements(s.requirements).text;
  assert.notEqual(repoText, s.requirements);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.ok(s.prompts.length > 0 && s.prompts.every((b) => !b.includes(SECRET)), "no prompt holds the value");
  const file = s.text(FILE);
  assert.ok(!file.includes(SECRET));
  assert.equal(selector.parseSelection(file).requirements, createHash("sha256").update(repoText, "utf8").digest("hex"));
});

test("AT-c21: an id whose heading the redaction takes is still an id the models may cite", async () => {
  const s = await setup();
  s.requirements = REQUIREMENTS.replace("### FR-1 — A shop owner pastes a link and sees its title", "### FR-1 — Store the API key (`token`) safely");
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.deepEqual(selector.parseSelection(s.text(FILE)).selected.map((r) => [r.module, r.requirements]), [["SM-15", ["FR-1"]]]);
});

test("AT-c22: a reason a model wrote with a secret-like value is withheld whole, in the file and in KK's notice", async () => {
  const s = await setup();
  s.evaluation = { rows: evaluation.rows.map((r) => (r.module === "SM-15" ? { ...r, reason: `It calls the shop with ${SECRET}.` } : r.module === "SM-01" ? { ...r, reason: `Not needed, token ${SECRET}.` } : r)) };
  assert.equal(await s.job.tick(), 1, s.logs.join());
  const file = s.text(FILE);
  assert.ok(!file.includes(SECRET));
  const parsed = selector.parseSelection(file);
  assert.deepEqual([parsed.selected.find((r) => r.module === "SM-15").reason, parsed.unselected.find((r) => r.module === "SM-01").reason], [WITHHELD_REASON, WITHHELD_REASON]);
  assert.ok(parsed.unselected.some((r) => r.reason === "SM-02 is not needed."), "the other reasons are kept");
  assert.ok(!JSON.stringify(s.notices).includes(SECRET));
});

test("AT-c19: a project archived before its no-selection row is written gets none, and no notice; paused, it waits", async () => {
  const s = await setup();
  s.spentMicro = selector.DEFAULT_CAP;
  s.archived = true;
  assert.equal(await s.job.tick(), 0);
  assert.deepEqual([await s.step(), s.logs, s.notices], [null, ["selection-skipped"], []]);
  const t = await setup();
  t.spentMicro = selector.DEFAULT_CAP;
  // Paused between the answer and the row: the lock-held check sees it, writes nothing, and retries later.
  const source = t.w.rows.source;
  let calls = 0;
  t.w.rows.source = async (...a) => (++calls === 2 ? null : source(...a));
  assert.equal(await t.job.tick(), 0);
  assert.deepEqual([await t.step(), t.logs, t.notices], [null, ["selection-failed"], []]);
});

test("AT-c18: a project name the redaction changes is left out of KK's notice (Codex PR571-r2)", async () => {
  const s = await setup();
  s.w.rows.due = async () => ((await s.journal.getStep(P.id, SELECTION_STEP.key)) ? [] : [{ ...P, name: `Shop ${SECRET}` }]);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.ok(!JSON.stringify(s.notices).includes(SECRET));
  assert.match(s.notices[0].title, /your project/);
});

test("AT-c19: an archive that cancels the project's run mid-call is a skip: no failure, no backoff, no notice; a restore selects it (Codex PR573-r3)", async () => {
  const s = await setup();
  s.onClaude = () => { s.archived = true; throw new Error("run cancelled"); };
  assert.equal(await s.job.tick(), 0);
  assert.deepEqual([s.asked, s.logs, await s.step(), s.notices], [["claude"], ["selection-skipped"], null, []]);
  s.archived = false;
  s.onClaude = null;
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.deepEqual([(await s.step()).status, s.notices.length], ["done", 1]);
});

test("AT-c19: a call already running when Archive cancels its row fails as the adapter's own error: the row decides, a skip (Codex PR574-r2)", async () => {
  const s = await setup();
  // Archive's cancelProjectRuns lands while the model call is in flight; the stage is not written yet, and the call then fails.
  s.onClaude = () => { s.runs.runs.get("run-1").status = "cancelled"; throw new Error("socket hang up"); };
  assert.equal(await s.job.tick(), 0);
  assert.deepEqual([s.asked, s.logs, await s.step(), s.notices], [["claude"], ["selection-skipped"], null, []]);
  // Restored (or never archived): due at once, with no backoff, and selected.
  s.onClaude = null;
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.deepEqual([(await s.step()).status, s.notices.length], ["done", 1]);
});

test("AT-c19, AT-c20: a call that succeeds after Archive cancelled its row is a skip, and no further call is paid (Codex PR574-r3)", async () => {
  const s = await setup();
  // Archive cancels the run while Claude answers; the answer still comes back, and the stage is not written yet.
  s.onClaude = () => { s.runs.runs.get("run-1").status = "cancelled"; };
  assert.equal(await s.job.tick(), 0);
  assert.deepEqual([s.asked, s.logs, await s.step(), s.notices], [["claude"], ["selection-skipped"], null, []], "no Codex challenge is paid");
  s.onClaude = null;
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.deepEqual([(await s.step()).status, s.notices.length], ["done", 1]);
});

test("AT-c20: a run row that cannot be read after a call that succeeded fails closed: nothing more is paid", async () => {
  const s = await setup();
  s.w.rows.runCancelled = async () => { throw new Error("db down"); };
  s.job = buildSelectionJob(s.w);
  assert.equal(await s.job.tick(), 0);
  assert.deepEqual([s.asked, await s.step(), s.logs.includes("selection-skipped")], [["claude"], null, false], s.logs.join());
});

test("AT-c19: a failed call whose row is not cancelled stays a failure, and an unreadable row keeps the call's own error", async () => {
  const s = await setup();
  s.onClaude = () => { throw new Error("socket hang up"); };
  assert.equal(await s.job.tick(), 0);
  assert.ok(!s.logs.includes("selection-skipped"), s.logs.join());
  const t = await setup();
  t.w.rows.runCancelled = async () => { throw new Error("db down"); };
  t.job = buildSelectionJob(t.w);
  t.onClaude = () => { throw new Error("socket hang up"); };
  assert.equal(await t.job.tick(), 0);
  assert.ok(!t.logs.includes("selection-skipped"), t.logs.join());
});

test("AT-c19: a run that Archive cancels before the stage is written is a skip, not a failure (Codex PR574-r1)", async () => {
  const s = await setup();
  const stopped = s.runs.isRunStopped.bind(s.runs);
  s.runs.isRunStopped = async (id) => id === "run-1" || stopped(id);
  assert.equal(await s.job.tick(), 0);
  assert.deepEqual([s.logs, await s.step(), s.notices], [["selection-skipped"], null, []]);
  // Not archived after all (or restored): due at once, with no wait.
  assert.equal(await s.job.tick(), 1, s.logs.join());
  assert.equal((await s.step()).status, "done");
});

// KK's request as the route makes it: his words, a new audit row, and the journal row back to `pending`.
const kkAsks = (s, kk) => { Object.assign(s.journal.steps.get(`${P.id}/${SELECTION_STEP.key}`), { status: "pending", lastError: null }); s.kk = kk; s.request = `audit-${randomBytes(4).toString("hex")}`; };

test("AT-c23: an override run that keeps failing tells KK of the delay once, and says the earlier choice stays (rule 27)", async () => {
  const s = await setup();
  assert.equal(await s.job.tick(), 1);
  kkAsks(s, [ADD]);
  s.keys.anthropic_api_key = null;
  const now = Date.now; let at = now();
  try {
    for (let i = 0; i < 6; i++) { Date.now = () => at; await s.job.tick(); at += 2 * 60 * 60_000; }
  } finally { Date.now = now; }
  const delayed = s.notices.filter((n) => /delayed/.test(n.title));
  assert.equal(delayed.length, 1, JSON.stringify(s.notices.map((n) => n.title)));
  assert.match(delayed[0].body, /earlier choice stays in force/);
  assert.equal((await s.step()).status, "pending");
});

test("AT-c23: a kept answer made before KK's request is not committed for it; his request runs anew and his add stands (rule 27)", async () => {
  const s = await setup();
  const markDone = s.journal.markDone.bind(s.journal);
  const getStep = s.journal.getStep.bind(s.journal);
  // The done row lands, its reply and the read-back are both lost: the answer is kept.
  s.journal.markDone = async (...a) => { s.journal.markDone = markDone; await markDone(...a); s.journal.getStep = async () => { s.journal.getStep = getStep; throw new Error("db"); }; throw new Error("provision_db_timeout"); };
  assert.equal(await s.job.tick(), 0);
  const asked = s.asked.length;
  kkAsks(s, [ADD]);
  const now = Date.now; let at = now() + 6 * 60_000;
  try {
    for (let i = 0; i < 3 && (await s.step()).status !== "done"; i++) { Date.now = () => at; await s.job.tick(); at += 60 * 60_000; }
  } finally { Date.now = now; }
  assert.ok(s.asked.length > asked, "the models are asked again");
  const file = selector.parseSelection(s.text(FILE));
  assert.ok(file.selected.some((r) => r.module === "SM-10" && r.by === "kk"), JSON.stringify(file.selected.map((r) => r.module)));
  assert.equal((await s.step()).status, "done");
  // Codex PR576-r3: the earlier run's outcome landed with its reply lost, so KK is still told of it, before his request's.
  assert.ok(s.logs.includes("selection-superseded"), s.logs.join());
  assert.equal(s.notices.filter((n) => /^Build rules chosen/.test(n.title)).length, 2, JSON.stringify(s.notices.map((n) => n.title)));
});

// Design note "The selection in force is untrusted input" (Codex PR577-r1).
const LEAK = "password=hunter2-TESTONLY-value";
const selectionOf = (s) => selector.parseSelection(s.text(FILE));

test("AT-c23: a KK row forged on main is not KK's, and one removed on main still stands: KK's rows come from DevOS's commit (rule 16)", async () => {
  const s = await setup();
  assert.equal(await s.job.tick(), 1);
  kkAsks(s, [ADD]);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  const ours = selectionOf(s);
  assert.ok(ours.selected.some((r) => r.module === "SM-10" && r.by === "kk"));
  // A repo edit: KK's add is made a spec row, and a drop of SM-03 is written in his name.
  const edited = structuredClone(ours);
  edited.selected = edited.selected.map((r) => (r.module === "SM-10" ? { ...r, by: "spec", requirements: ["FR-1"], reason: "Not KK's." } : r));
  edited.unselected = edited.unselected.map((r) => (r.module === "SM-03" ? { ...r, by: "kk", reason: "Forged in KK's name." } : r));
  await commitFile(s, selector.renderSelection(edited));
  kkAsks(s, [DROP]);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  const file = selectionOf(s);
  const row = (m) => [...file.selected, ...file.unselected].find((r) => r.module === m);
  assert.deepEqual([row("SM-10").by, row("SM-10").reason], ["kk", ADD.reason], "his add stands");
  assert.notEqual(row("SM-03").by, "kk", "the forged drop is not his");
  assert.deepEqual([row("SM-15").by, file.unselected.some((r) => r.module === "SM-15")], ["kk", true]);
  assert.ok(!(s.prompts ?? []).join("").includes("Forged in KK"), "the forged reason is not a KK instruction in any prompt");
});

test("AT-c23: an inherited reason, auto-added signal or file holding a secret-like value reaches no model and no commit (F1, rule 26)", async () => {
  const s = await setup();
  assert.equal(await s.job.tick(), 1);
  const edited = structuredClone(selectionOf(s));
  edited.selected = edited.selected.map((r) => (r.module === "SM-15" ? { ...r, reason: `Kept for ${SECRET}` } : r));
  edited.unselected = edited.unselected.filter((r) => r.module !== "SM-07");
  edited.selected.push({ module: "SM-07", level: "lite", by: "auto", requirements: [], reason: "Auto-added by the detector." });
  edited.autoAdded.push({ module: "SM-07", signal: `A signal with ${SECRET}`, file: `src/${SECRET}.ts`, sha: "b".repeat(40) });
  await commitFile(s, selector.renderSelection(edited));
  kkAsks(s, [ADD]);
  assert.equal(await s.job.tick(), 1, s.logs.join());
  const sent = (s.prompts ?? []).join("");
  assert.ok(!sent.includes(SECRET), "no model sees it");
  const text = s.text(FILE);
  assert.ok(!text.includes(SECRET), "no commit holds it");
  const auto = selector.parseSelection(text).autoAdded.find((r) => r.module === "SM-07");
  assert.deepEqual([auto?.signal, auto?.file], [WITHHELD_SIGNAL, WITHHELD_FILE], "kept, withheld (rule 17)");
});

test("AT-c23: trustedPrevious takes every module either file marks kk from the journalled file, and the rest from main", () => {
  const redact = provision.redactRequirements;
  const base = { catalogue: "1.0.0", requirements: "0".repeat(64), autoAdded: [] };
  const journalled = { ...base, selected: [{ module: "SM-10", level: "full", by: "kk", requirements: [], reason: "KK wants flags." }], unselected: [{ module: "SM-03", by: "spec", reason: "Not needed." }, { module: "SM-15", by: "spec", reason: "Not needed." }] };
  const onMain = { ...base, selected: [{ module: "SM-15", level: "lite", by: "spec", requirements: ["FR-1"], reason: "A build needs it." }], unselected: [{ module: "SM-10", by: "spec", reason: "Gone." }, { module: "SM-03", by: "kk", reason: `Forged ${LEAK}` }] };
  const out = trustedPrevious(onMain, journalled, redact);
  const by = (m) => [...out.selected, ...out.unselected].find((r) => r.module === m);
  assert.deepEqual([by("SM-10").by, by("SM-03").by, by("SM-03").reason, by("SM-15").by], ["kk", "spec", "Not needed.", "spec"]);
  assert.ok(out.selected.some((r) => r.module === "SM-15"), "main's own added module stays");
  assert.equal(out.selected.length + out.unselected.length, 3);
  const leaked = trustedPrevious(null, { ...journalled, unselected: [{ module: "SM-03", by: "spec", reason: `Held ${LEAK}` }, journalled.unselected[1]] }, redact);
  assert.equal(leaked.unselected.find((r) => r.module === "SM-03").reason, WITHHELD_REASON);
});

test("AT-c23: a kept answer whose row landed, overtaken by KK's newer request, is still told when the project is archived (Codex PR577-r1)", async () => {
  const s = await setup();
  assert.equal(await s.job.tick(), 1);
  kkAsks(s, [ADD]);
  const markDone = s.journal.markDone.bind(s.journal);
  const getStep = s.journal.getStep.bind(s.journal);
  // The done row lands, its reply and the read-back are both lost: the answer is kept.
  s.journal.markDone = async (...a) => { s.journal.markDone = markDone; await markDone(...a); s.journal.getStep = async () => { s.journal.getStep = getStep; throw new Error("db"); }; throw new Error("provision_db_timeout"); };
  assert.equal(await s.job.tick(), 0);
  assert.equal((await s.step()).status, "done");
  const told = s.notices.length;
  // KK asks again, and the project is archived before the next tick.
  kkAsks(s, [DROP]);
  s.archived = true;
  s.live = false;
  s.w.rows.due = async () => [];
  await s.job.tick();
  assert.equal(s.notices.length, told + 1, JSON.stringify(s.notices.map((n) => n.title)));
  assert.match(s.notices.at(-1).title, /^Build rules chosen/);
  await s.job.tick();
  assert.equal(s.notices.length, told + 1, "told once");
});

test("AT-c23: a kept answer overtaken by KK's newer request and skipped as archived in the same tick is still told (pre-review)", async () => {
  const s = await setup();
  assert.equal(await s.job.tick(), 1);
  kkAsks(s, [ADD]);
  const markDone = s.journal.markDone.bind(s.journal);
  const getStep = s.journal.getStep.bind(s.journal);
  s.journal.markDone = async (...a) => { s.journal.markDone = markDone; await markDone(...a); s.journal.getStep = async () => { s.journal.getStep = getStep; throw new Error("db"); }; throw new Error("provision_db_timeout"); };
  assert.equal(await s.job.tick(), 0);
  const told = s.notices.length;
  // KK asks again, so the project is due; Archive lands before the commit's gate.
  kkAsks(s, [DROP]);
  s.archived = true;
  const now = Date.now;
  try { Date.now = () => now() + 2 * 60 * 60_000; await s.job.tick(); } finally { Date.now = now; }
  assert.ok(s.logs.includes("selection-skipped"), s.logs.join());
  assert.equal(s.notices.length, told + 1, JSON.stringify(s.notices.map((n) => n.title)));
  assert.match(s.notices.at(-1).title, /^Build rules chosen/);
});

test("AT-c23: trustedPrevious keeps every auto row the journalled file holds, while main may add one (rule 17, pre-review)", () => {
  const redact = provision.redactRequirements;
  const base = { catalogue: "1.0.0", requirements: "0".repeat(64) };
  const rec = (module) => ({ module, signal: "It sends mail.", file: "src/mail.ts", sha: "b".repeat(40) });
  const auto = (module) => ({ module, level: "lite", by: "auto", requirements: [], reason: "Auto-added." });
  const journalled = { ...base, selected: [auto("SM-07")], unselected: [{ module: "SM-03", by: "spec", reason: "Not needed." }], autoAdded: [rec("SM-07")] };
  const onMain = { ...base, selected: [auto("SM-03")], unselected: [{ module: "SM-07", by: "spec", reason: "Removed by a PR." }], autoAdded: [rec("SM-03")] };
  const out = trustedPrevious(onMain, journalled, redact);
  assert.deepEqual(out.autoAdded.map((r) => r.module).sort(), ["SM-03", "SM-07"]);
  assert.deepEqual(out.selected.map((r) => [r.module, r.by]).sort(), [["SM-03", "auto"], ["SM-07", "auto"]]);
  assert.equal(out.unselected.length, 0);
});

test("AT-c23: that skip with the row unreadable holds the answer apart, and the next tick tells it (Codex PR577-r2)", async () => {
  const s = await setup();
  assert.equal(await s.job.tick(), 1);
  kkAsks(s, [ADD]);
  const markDone = s.journal.markDone.bind(s.journal);
  const getStep = s.journal.getStep.bind(s.journal);
  s.journal.markDone = async (...a) => { s.journal.markDone = markDone; await markDone(...a); s.journal.getStep = async () => { s.journal.getStep = getStep; throw new Error("db"); }; throw new Error("provision_db_timeout"); };
  assert.equal(await s.job.tick(), 0);
  const told = s.notices.length;
  kkAsks(s, [DROP]);
  s.archived = true;
  // The skip's read of the row fails once.
  s.w.rows.isArchived = async () => { s.w.rows.isArchived = async () => s.archived; s.journal.getStep = async () => { s.journal.getStep = getStep; throw new Error("db"); }; return true; };
  const now = Date.now;
  try { Date.now = () => now() + 2 * 60 * 60_000; await s.job.tick(); assert.equal(s.notices.length, told, "not told yet"); await s.job.tick(); } finally { Date.now = now; }
  assert.equal(s.notices.length, told + 1, JSON.stringify(s.notices.map((n) => n.title)));
  assert.match(s.notices.at(-1).title, /^Build rules chosen/);
});

test("AT-c23: the selection in force is known by its git id; a blob too large to be a selection is never read, and DevOS's last one stands (Codex PR577-r3, PR578-r1)", async () => {
  const s = await setup();
  await s.job.tick();
  const journalled = s.text(FILE);
  const id = selectionDigest(journalled);
  class CoreRepo {
    async mainHead() { return "m"; }
    async treeOf(c) { return new Map([[FILE, c === "m" ? { sha: "f".repeat(40), size: 50_000_000 } : { sha: id, size: Buffer.byteLength(journalled) }]]); }
    async blobContent(sha) { if (sha !== id) throw new Error("an oversized blob was read"); return Buffer.from(journalled, "utf8"); }
  }
  const out = await selectionFiles({ CoreRepo }, selector, {}, "kkarnati1980", provision.redactRequirements).previous("acme", "j");
  assert.deepEqual(Object.keys(out).sort(), ["digest", "selection"]);
  assert.equal(out.digest, "f".repeat(40));
  assert.deepEqual(out.selection.selected.map((r) => r.module).sort(), selector.parseSelection(journalled).selected.map((r) => r.module).sort());
  // The id DevOS computes for its own file is git's blob id, as the tree gives it.
  assert.ok(s.git().blobs.has(id), "selectionDigest is git's blob id of the committed file");
  assert.equal(selectionDigest(null), null);
  // A blob with no size is not read either.
  class NoSize extends CoreRepo { async treeOf(c) { return new Map([[FILE, c === "m" ? { sha: "e".repeat(40) } : { sha: id, size: 1 }]]); } }
  assert.equal((await selectionFiles({ CoreRepo: NoSize }, selector, {}, "kkarnati1980", provision.redactRequirements).previous("acme", "j")).digest, "e".repeat(40));
});

test("AT-c23: an override whose commit moved main before the project was archived is journalled: a restore does not run from the earlier commit (Codex PR578-r1)", async () => {
  const s = await setup();
  await s.job.tick();
  const first = (await s.step()).externalId;
  await ask(s, [ADD], null);
  s.onFetch = (u, i) => { if (/\/git\/refs\/heads\/main$/.test(u) && i?.method === "PATCH") { s.onFetch = null; s.archived = true; } };
  await s.job.tick();
  const landed = s.git().main;
  assert.notEqual(landed, first);
  assert.deepEqual([(await s.step()).status, (await s.step()).externalId], ["done", landed], s.logs.join());
  assert.ok(selector.parseSelection(s.text(FILE)).selected.some((r) => r.module === "SM-10"));
});

test("AT-c23: an override whose ref moved is journalled when the project was paused after the ref moved (so a later archive finds its row), or when the ref's reply and read-back were lost (pre-review of PR578-r2)", async () => {
  // Paused after the ref moved: the row is written at once, so an archive after it has a row to read.
  const s = await setup();
  await s.job.tick();
  await ask(s, [ADD], null);
  s.onFetch = (u, i) => { if (/\/git\/refs\/heads\/main$/.test(u) && i?.method === "PATCH") { s.onFetch = null; s.live = false; } };
  await s.job.tick();
  const landed = s.git().main;
  assert.deepEqual([(await s.step()).status, (await s.step()).externalId], ["done", landed], s.logs.join());
  // The ref's reply is lost and the read-back after it fails: the commit is found on main by DevOS's bytes and journalled.
  const t = await setup();
  await t.job.tick();
  await ask(t, [ADD], null);
  const real = t.fake.fetchImpl;
  let state = 0;
  t.fake.fetchImpl = async (u, i) => {
    const isRef = /\/git\/(refs\/heads\/main|ref\/heads\/main)$/.test(String(u));
    if (isRef && i?.method === "PATCH" && state === 0) { await real(u, i); state = 1; throw new Error("socket hang up"); }
    if (isRef && (i?.method ?? "GET") === "GET" && state === 1) { state = 2; throw new Error("socket hang up"); }
    return real(u, i);
  };
  t.archived = false;
  await t.job.tick();
  const moved = t.git().main;
  assert.equal(state, 2, "the reply and the read-back were both lost");
  assert.deepEqual([(await t.step()).status, (await t.step()).externalId], ["done", moved], t.logs.join());
  assert.ok(selector.parseSelection(t.text(FILE)).selected.some((r) => r.module === "SM-10"));
});

test("AT-c23: a lost reply is recovered only when main holds EVERY file of the commit set; a cap-only rerun whose standard file failed to upload is not journalled as done (Codex PR578-r2)", async () => {
  const s = await setup();
  await s.job.tick();
  const MODULE = "docs/standards/modules/SM-15.md";
  const gh = new s.w.mod.GitHubClient({ token: async () => s.keys.github_token });
  // Someone changed a standard file on main: the selection there is still DevOS's own.
  await provision.commitProjectFiles(new provision.CoreRepo(gh.http, "kkarnati1980", "devos-acme"), { [MODULE]: "# changed\n" }, "a change", async () => {});
  const selection = s.text(FILE);
  const changed = s.git().main;
  // KK changes only the cap: the same selection is made, so only the standard's files differ from main.
  await ask(s, [], 5_000_000);
  const real = s.fake.fetchImpl;
  let failed = 0;
  s.fake.fetchImpl = async (u, i) => {
    if (/\/git\/blobs$/.test(String(u)) && i?.method === "POST" && failed === 0) { failed = 1; throw new Error("socket hang up"); }
    return real(u, i);
  };
  await s.job.tick();
  assert.equal(failed, 1, "the blob upload failed");
  assert.equal(s.text(FILE), selection, "the rerun made the same selection, so it alone matches main");
  assert.equal(s.git().main, changed, "nothing was written");
  assert.notEqual((await s.step()).status, "done", s.logs.join());
  assert.equal(s.text(MODULE), "# changed\n");
  // The next run (after the retry wait) commits the standard's files, and only then is the row done.
  s.fake.fetchImpl = real;
  const now = Date.now;
  const at = now() + 6 * 60_000;
  Date.now = () => at;
  try { assert.equal(await s.job.tick(), 1, s.logs.join()); } finally { Date.now = now; }
  assert.equal(s.text(MODULE), readFileSync(new URL(MODULE, ROOT), "utf8"));
  assert.deepEqual([(await s.step()).status, (await s.step()).externalId], ["done", s.git().main], s.logs.join());
});

test("AT-c23: a selection on main that is not valid UTF-8 is not read as one; DevOS's last one stands (Codex PR579-r1)", async () => {
  const s = await setup();
  await s.job.tick();
  const journalled = s.text(FILE);
  const id = selectionDigest(journalled);
  // A file on main that adds SM-17, with one byte that is not UTF-8: a lenient decode turns it into U+FFFD and parses it.
  const { selection } = selector.autoAdd(selector.parseSelection(journalled), [{ module: "SM-17", signal: "upload", file: "app/upload.ts", sha: "b".repeat(40), dropped: false }]);
  const text = selector.renderSelection(selection);
  assert.ok(text.includes("a pasted link"));
  assert.ok(selector.parseSelection(text.replace("a pasted link", "a p\uFFFDsted link")).selected.some((r) => r.module === "SM-17"), "the lenient decode would parse");
  const bad = Buffer.from(text.replace("a pasted link", "a pXsted link"), "utf8");
  bad[bad.indexOf("pXsted") + 1] = 0xff;
  const BAD = "d".repeat(40);
  class CoreRepo {
    async mainHead() { return "m"; }
    async treeOf(c) { return new Map([[FILE, c === "m" ? { mode: "100644", sha: BAD, size: bad.length } : { mode: "100644", sha: id, size: Buffer.byteLength(journalled) }]]); }
    async blobContent(sha) { return sha === BAD ? bad : Buffer.from(journalled, "utf8"); }
  }
  const files = selectionFiles({ CoreRepo }, selector, {}, "kkarnati1980", provision.redactRequirements);
  assert.equal(await files.fileAt(new CoreRepo(), "m"), OVERSIZED);
  const out = await files.previous("acme", "j");
  assert.equal(out.digest, BAD);
  assert.deepEqual(out.selection.selected.map((r) => r.module).sort(), selector.parseSelection(journalled).selected.map((r) => r.module).sort());
  assert.ok(!out.selection.selected.some((r) => r.module === "SM-17"));
});

test("AT-c23: a lost reply is recovered only from regular files: a symlink or executable entry with DevOS's blob id is not (Codex PR579-r1)", async () => {
  const text = "# a file\n";
  const other = "# another\n";
  const treeWith = (mode) => new Map([[FILE, { mode, sha: selectionDigest(text) }], ["docs/standards/index.md", { mode: "100644", sha: selectionDigest(other) }]]);
  let tree = treeWith("100644");
  class CoreRepo { async mainHead() { return "m"; } async treeOf() { return tree; } async blobContent() { throw new Error("no blob is read"); } }
  const { holdsAll } = selectionFiles({ CoreRepo }, selector, {}, "kkarnati1980", provision.redactRequirements);
  const r = new CoreRepo();
  const set = { [FILE]: text, "docs/standards/index.md": other };
  assert.equal(await holdsAll(r, "m", set), true);
  for (const mode of ["120000", "100755", undefined]) {
    tree = treeWith(mode);
    assert.equal(await holdsAll(r, "m", set), false, String(mode));
  }
});
