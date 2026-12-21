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
import { CHALLENGE_ESTIMATE_USD, CODEX_MODEL, CODEX_PRICES, SELECTION_STEP, buildSelectionJob, requirementIds } from "../dist/selection-runtime.js";
import { parseOverride } from "../dist/selection-routes.js";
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
  const s = { asked: [], prompts: [], notices: [], logs: [], archived: false, live: true, spentMicro: 0, decided: [], outcome: "allow", journal: new provision.MemoryStore(), fake: fakeProviders(), runs: new runEngineModule.MemoryRunStore() };
  const socket = join(top, `${n++}.sock`);
  const never = async () => { throw new Error("not asked"); };
  const server = createReviewServer({ runners: { review: never, tieBreak: never, challenge: async (req) => { s.asked.push("codex"); s.prompts.push(req.prompt); await s.onCodexAsync?.(); s.head = req.head; s.onCodex?.(); return { usage: CODEX, text: JSON.stringify({ sha: req.head, items: [] }) }; } } });
  servers.push(server);
  if (!over.down) await new Promise((r) => server.listen(socket, r));
  s.git = () => s.fake.gitOf(REPO);
  s.text = (path) => { const g = s.git(); const e = g.trees.get(g.commits.get(g.main).tree).find((x) => x.path === path); return e && g.blobs.get(e.sha).toString(); };
  const mod = {
    ...provision,
    GitHubClient: class extends provision.GitHubClient { constructor(o) { super({ ...o, fetchImpl: s.fake.fetchImpl, sleep: async () => {} }); } },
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
    notify: async (x) => { const v = parseNotice(x); assert.equal(typeof v, "object", String(v)); s.notices.push(v); }, log: (e) => s.logs.push(e.msg),
    env: { DEVOS_REVIEW_SOCKET: socket, DEVOS_GITHUB_OWNER: "kkarnati1980" },
    rows: {
      due: async () => { const r = await s.journal.getStep(P.id, SELECTION_STEP.key); return r && r.status !== "pending" ? [] : [{ ...P, again: Boolean(r?.externalId) }]; },
      source: async () => (s.live ? { requirements: over.requirements ?? REQUIREMENTS, head: HEAD, spentMicro: s.spentMicro, last: (await s.journal.getStep(P.id, SELECTION_STEP.key))?.externalId ?? null, kk: s.kk ?? [], capMicro: s.capMicro ?? null } : null),
      isArchived: async () => s.archived,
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
    claude: { fetch: async (_url, init) => { s.asked.push("claude"); s.prompts.push(String(init?.body)); s.onClaude?.(); return new Response(JSON.stringify({ id: "m", model: ANALYST_MODEL, stop_reason: "end_turn", usage: { input_tokens: 2_000, output_tokens: 1_000 }, content: [{ type: "text", text: JSON.stringify(over.evaluation?.(s.prompts.at(-1)) ?? evaluation) }] }), { status: 200 }); } },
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

test("AT-c20: a secret in the stored text reaches no model and no file; the selection is made from the repo's copy, and KK is told the lines", async () => {
  // Built at run time: obviously fake values in the shapes the redaction knows.
  const token = "gh" + "p_" + "Ab1".repeat(12), pass = "hunter2" + "pass9";
  const requirements = REQUIREMENTS.replace("sees its title", `sees its title with ${token}`).replace("The owner keeps a list", `The owner keeps a list\n\nAdmin pass${"word"}: ${pass}`);
  // A model that repeats in its reason whatever it can see.
  const quoting = (prompt) => ({ rows: evaluation.rows.map((r) => (r.module === "SM-15" ? { ...r, reason: `Seen: ${[token, pass].filter((v) => prompt.includes(v)).join(" ") || "nothing secret"}.` } : r)) });
  const s = await setup({ requirements, evaluation: quoting });
  assert.equal(await s.job.tick(), 1, s.logs.join());
  const copy = provision.redactRequirements(requirements);
  assert.deepEqual(copy.lines.length, 2);
  const blobs = [...s.git().blobs.values()].map(String);
  for (const v of [token, pass]) for (const text of [...s.prompts, ...blobs, JSON.stringify(s.notices)]) assert.ok(!text.includes(v) && !text.replaceAll("\\", "").includes(v));
  assert.equal(s.prompts.length, 2);
  const file = selector.parseSelection(s.text(FILE));
  assert.equal(file.selected[0].reason, "Seen: nothing secret.");
  assert.equal(selector.needsReselection(file, createHash("sha256").update(copy.text).digest("hex")), false, "the file names the text that is in the repo");
  assert.ok(s.notices[0].body.includes(`(lines ${copy.lines.join(", ")})`), s.notices[0].body);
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

test("AT-c22 (AT6): KK's add and drop run the selection again from the file on main, and both stand in the committed file", async () => {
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

test("AT-c22: a secret in KK's own reason that the route's check does not know reaches no model and no file; so does one in the stored text at a new choice", async () => {
  const token = "gh" + "p_" + "Ab1".repeat(12), pass = "hunter2" + "pass9";
  const s = await setup({ requirements: REQUIREMENTS.replace("sees its title", `sees its title with ${token}`) });
  await s.job.tick();
  // On one line, and with the value on the next one, which the file joins to it.
  let asked = 2;
  for (const gap of [" ", "\n", "\u2028"]) {
    const reason = `The admin pass${"word"} is${gap}${pass}`;
    assert.equal(typeof parseOverride({ instructions: [{ ...ADD, reason }] }, new Set([ADD.module])), "object", "the route takes it");
    await ask(s, [{ ...ADD, reason }], null);
    assert.equal(await s.job.tick(), 1, s.logs.join());
    const blobs = [...s.git().blobs.values()].map(String);
    for (const v of [token, pass]) for (const text of [...s.prompts, ...blobs, JSON.stringify(s.notices)]) assert.ok(!text.includes(v) && !text.replaceAll("\\", "").includes(v));
    asked += 2;
    assert.equal(s.prompts.length, asked);
    const row = selector.parseSelection(s.text(FILE)).selected.find((r) => r.module === ADD.module);
    assert.deepEqual([row.by, row.reason], ["kk", `The admin pass${"word"} ${provision.REDACTED_MARK}`]);
  }
});

test("AT-c22: a file that nobody can read any more is replaced from the last one DevOS made; one that changed during the run is read again", async () => {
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

test("AT-c22: a commit that landed before the journal failed is found again: no model is asked and it is no change by another", async () => {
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

test("AT-c22: a module added while the commit is being written is not lost", async () => {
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

test("AT-c22: the cap holds for the new run too; a higher one that KK set makes it possible; the earlier choice stays until then", async () => {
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
  assert.equal((await start({ DEVOS_REVIEW_SOCKET: "off" })).selection, null);
  assert.equal(loads, 0);
  assert.equal((await start({ DEVOS_REVIEW_SOCKET: "/run/x.sock" })).selection, null);
  assert.equal(loads, 1);
  assert.deepEqual(logs.map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((l) => l.msg === "selection-off").map((l) => l.code), ["selection-socket-not-set", "selection-socket-not-set", "selection-load-failed"]);
});
