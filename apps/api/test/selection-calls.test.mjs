// S5-c2-b (docs/modules/S5.md, rule 22): the selection loop over the real run engine, the real driver (@devos/selector) and
// the real host-service client and server. Only the two models are fakes: the Messages API reply and the Codex runner.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as runEngineModule from "@devos/run-engine";
import { MemoryPolicyStore, PolicyEngine } from "@devos/policy";
import { NotStarted, createReviewServer, requestChallenge } from "@devos/review";
import { DEFAULT_CAP, OPT_IN, SELECTABLE, parseSelection, respondPrompt, select } from "@devos/selector";
import { ANALYST_MODEL } from "../dist/analyst-runner.js";
import { HostChallengeAdapter, SELECTION_TAG, buildSelectionEngine, claudeWorstCase, reviewReader, selectionAsk, selectionCosts } from "../dist/selection-calls.js";

const { MemoryRunStore } = runEngineModule;
const P1 = "4b7d1c1e-2f6a-4a8e-9d55-0c1f2a3b4c5d";
const HEAD = "a".repeat(40);
const IDS = ["FR-1", "FR-2", "FR-3"];
const index = readFileSync(new URL("../../../docs/standards/index.md", import.meta.url), "utf8");
const catalogue = /^Catalogue v(\S+)/m.exec(index)[1];
// A made-up app, not the pilot. Nothing in it speaks of security.
const requirements = "# Requirements\n\nFR-1 A shop owner pastes a link to a product page, and the app shows its title and picture.\nFR-2 The owner keeps a list of saved products.\nFR-3 A customer opens the list on a phone.\n";
const USAGE = { model: "gpt-x", inputTokens: 5_000, outputTokens: 200, cacheReadTokens: 1_000, cacheWriteTokens: 0 };
const prices = { "gpt-x": { input: 1, cachedInput: 0.1, output: 8 } };
const evaluation = { rows: SELECTABLE.map((module) => (module === "SM-02" ? { module, level: "lite", requirements: ["FR-2"], reason: "Each owner sees only their own list." } : { module, level: null, requirements: [], reason: `${module} is not needed.` })) };
const add = { sha: HEAD, items: [{ module: "SM-15", verdict: "add", reason: "FR-1 opens a link that a user gives.", requirement_ids: ["FR-1"] }] };
const agree = { sha: HEAD, items: [] };
const accept = { answers: [{ module: "SM-15", accept: true, reason: "Yes, the app opens a pasted link." }] };

const top = mkdtempSync(join(tmpdir(), "sc-"));
const servers = [];
after(() => { for (const s of servers) s.close(); rmSync(top, { recursive: true, force: true }); });
let n = 0;

async function setup({ claude, codex, envelope, ...over }) {
  const s = { claude: [], codex: [], store: new MemoryRunStore() };
  const path = join(top, `${n++}.sock`);
  const never = async () => { throw new Error("not asked"); };
  const server = createReviewServer({ runners: { review: never, tieBreak: never, challenge: async (req) => { s.codex.push(req); const a = codex.shift(); if (a instanceof Error) throw a; return { usage: USAGE, text: typeof a === "string" ? a : JSON.stringify(a) }; } } });
  servers.push(server);
  await new Promise((r) => server.listen(path, r));
  const fetch = async (_url, init) => {
    s.claude.push(JSON.parse(init.body));
    const a = claude.shift();
    if (typeof a === "number") return new Response("", { status: a });
    if (a === "unreadable") return new Response("not json", { status: 200 });
    return new Response(JSON.stringify({ id: "m", model: ANALYST_MODEL, stop_reason: "end_turn", usage: { input_tokens: 2_000, output_tokens: 1_000 }, content: [{ type: "text", text: JSON.stringify(a) }] }), { status: 200 });
  };
  let runs = 0;
  s.tasks = [];
  const rows = {
    async createRun(i) {
      const id = `run-${++runs}`;
      s.tasks.push([i.title, i.model]);
      s.store.envelopes.set(id, envelope ? envelope(i.envelope) : i.envelope);
      s.store.runs.set(id, { id, taskId: `t-${runs}`, projectId: i.projectId, role: "analyst", model: i.model, attempt: 1, status: "queued", maxTurns: i.maxTurns, maxSeconds: i.maxSeconds, maxCostUsd: i.maxCostUsd, turns: 0 });
      return id;
    },
    async textEvents(id) { return s.store.events.filter((e) => e.runId === id && e.type === "text").map((e) => e.payload.text); },
    async finishTask() {},
  };
  const policy = new PolicyEngine({ store: new MemoryPolicyStore({ mode: "observe" }), hmacKey: randomBytes(32) });
  const m = { ...runEngineModule, PrismaRunStore: function () { return s.store; } };
  const estimateUsd = over.estimateUsd ?? 0.05;
  const real = buildSelectionEngine(m, {}, policy, { apiKey: async () => "test-only-not-a-real-key", timeoutMs: 5_000, fetch }, { call: (req, opts) => requestChallenge(path, req, opts), head: HEAD, prices, estimateUsd, ...over });
  s.reserved = [];
  const engine = { execute: (i) => { s.reserved.push(i.reserveUsd); return real.execute(i); } };
  const costs = s.costs = selectionCosts({ requirements, index, requirementIds: IDS }, estimateUsd);
  s.run = () => select({ requirements, index, catalogue, head: HEAD, requirementIds: IDS, previous: null, mode: "intake", kk: [], cap: DEFAULT_CAP, costs }, selectionAsk({ rows, engine, projectId: P1, codexModel: "gpt-x", costs }), reviewReader);
  return s;
}
const CLAUDE_USD = 2_000 * 2 + 1_000 * 10;
const CODEX_USD = 5_000 + 100 + 1_600;

test("AT1, AT2 (wiring half), AT8: a whole selection through both models; every turn is one tagged run, and the money adds up", async () => {
  const s = await setup({ claude: [evaluation, accept], codex: [add, agree] });
  const r = await s.run();
  assert.equal(r.status, "selected");
  assert.equal(r.ended, "agreed");
  const file = parseSelection(r.file);
  assert.deepEqual(file.selected.map((x) => x.module).sort(), ["SM-02", "SM-15"]);
  assert.deepEqual([...file.selected, ...file.unselected].map((x) => x.module).sort(), [...SELECTABLE, ...OPT_IN].sort());
  assert.ok([...file.selected, ...file.unselected].every((x) => x.reason.length > 0), "a reason for every module");
  assert.deepEqual(s.tasks, [["evaluate, round 0", ANALYST_MODEL], ["challenge, round 1", "gpt-x"], ["respond, round 1", ANALYST_MODEL], ["challenge, round 2", "gpt-x"]].map(([t, m]) => [`Standard selection: ${t}, attempt 1`, m]));
  assert.deepEqual(s.reserved, ["evaluate", "challenge", "respond", "challenge"].map((k) => s.costs[k] / 1e6), "each call reserves its own worst case");
  assert.equal(s.store.telemetry.length, 4);
  assert.deepEqual([...new Set(s.store.telemetry.map((t) => t.tag ?? t.usage?.tag))], [SELECTION_TAG]);
  assert.deepEqual([...s.store.runs.values()].map((x) => x.status), Array(4).fill("succeeded"));
  assert.deepEqual(s.store.costs.map((c) => [c.provider, Math.round(c.usd * 1e6)]), [["anthropic", CLAUDE_USD], ["openai", CODEX_USD], ["anthropic", CLAUDE_USD], ["openai", CODEX_USD]]);
  assert.equal(r.spent, 2 * CLAUDE_USD + 2 * CODEX_USD);
  // Both models saw the whole requirements file; the service was given the commit the challenge must name.
  for (const p of [s.claude[0].messages[0].content, s.codex[0].prompt]) assert.ok(p.includes(requirements) && p.includes("pastes a link the app then opens"));
  assert.ok(s.codex.every((c) => c.head === HEAD && c.deadlineAt > Date.now()));
});

test("AT-c9: a model without a price is charged the estimate; text that is no challenge is paid for and asked again", async () => {
  const s = await setup({ claude: [evaluation], codex: ["", agree], prices: {}, estimateUsd: 0.03 });
  const r = await s.run();
  assert.deepEqual([r.status, r.spent], ["selected", CLAUDE_USD + 60_000]);
  assert.deepEqual(s.tasks.slice(1).map(([t]) => t), [1, 2].map((i) => `Standard selection: challenge, round 1, attempt ${i}`));
  assert.match(s.codex[1].prompt, /Your last answer was refused/);
});

test("AT-c9: a call that fails ends the selection, is never repeated, and costs nothing only when nothing was started", async () => {
  for (const [codex, usd] of [[new NotStarted("no_key"), 0], [new Error("crashed"), 50_000]]) {
    const s = await setup({ claude: [evaluation], codex: [codex] });
    await assert.rejects(s.run(), /analyst-run-failed/);
    assert.equal(s.codex.length, 1);
    assert.equal(s.store.costs.filter((c) => c.provider === "openai").reduce((a, c) => a + Math.round(c.usd * 1e6), 0), usd);
    assert.equal([...s.store.runs.values()].at(-1).status, "failed");
  }
  // Without usage there are no tokens to tag: the cost is in the ledger, and there is no telemetry row.
  const lost = await setup({ claude: [evaluation], codex: [new Error("crashed")] });
  await assert.rejects(lost.run());
  assert.equal(lost.store.telemetry.length, 1);
  const s = await setup({ claude: [500], codex: [] });
  await assert.rejects(s.run(), /analyst-run-failed/);
  assert.deepEqual([s.claude.length, s.codex.length], [1, 0]);
});

test("Codex PR567-r1 (rule 22): a Claude call sent and never read is charged its worst case, with no telemetry row", async () => {
  const s = await setup({ claude: ["unreadable"], codex: [] });
  await assert.rejects(s.run(), /analyst-run-failed/);
  assert.deepEqual([s.claude.length, s.codex.length], [1, 0]);
  // No turn with made-up counts: there are no tokens to tag.
  assert.equal(s.store.telemetry.length, 0);
  assert.equal([...s.store.runs.values()].at(-1).status, "failed");
  // Rule 15's worst case of what was sent: a token for every 2 bytes (2 micro-dollars each) and the whole answer (10 each).
  // Counted on the prompt itself, as the reservation is, so escapes in the request body never push it past the cap.
  const sent = Buffer.byteLength(s.claude[0].messages[0].content, "utf8");
  assert.ok(sent + 8_000 * 10 <= s.reserved[0] * 1e6);
  assert.deepEqual(s.store.costs.map((c) => [c.provider, Math.round(c.usd * 1e6)]), [["anthropic", sent + 8_000 * 10]]);
});

const ENVELOPE = { tools: [], readPaths: [], writePaths: [], network: false };
const adapter = (call, over = {}) => new HostChallengeAdapter({ call, head: HEAD, prices, estimateUsd: 0.05, ...over });
const error = (reason, more = {}) => async () => ({ status: "error", reason, ...more });

test("AT-c9: how each ending of the call is charged", async () => {
  const price = CODEX_USD / 1e6;
  for (const [call, cost, estimated, type] of [
    [error("refused"), 0, false, "provider_error"], [error("not_sent"), 0, false, "provider_error"], [error("closed"), 0.05, true, "provider_error"], [error("service_error"), 0.05, true, "provider_error"],
    [error("timeout"), 0.05, true, "timeout"], [error("timeout", { usage: USAGE }), price, false, "timeout"], [async () => { throw new Error("x"); }, 0.05, true, "provider_error"],
    [(req, o) => requestChallenge("/nonexistent.sock", { ...req, head: "main" }, o), 0, false, "missing_input"],
  ]) {
    const a = adapter(call);
    await a.start({ prompt: "p" }, ENVELOPE);
    const events = [];
    for await (const e of a.events()) events.push(e.type);
    const r = await a.result();
    assert.deepEqual([r.status, r.costUsd, r.costEstimated, r.error.type, r.error.retryable], ["failed", cost, estimated, type, false]);
    assert.deepEqual(events, r.usage.inputTokens ? ["usage"] : []);
  }
});

test("AT-c10: a cancel ends the run at once, and stops a request that was not written yet", async () => {
  let opts;
  const a = adapter((_req, o) => { opts = o; return new Promise(() => {}); });
  await a.start({ prompt: "p" }, ENVELOPE);
  await a.cancel();
  assert.deepEqual([(await a.result()).status, (await a.result()).costUsd], ["cancelled", 0]);
  assert.equal(await opts.beforeSend(), false);
  const b = adapter((_req, o) => { opts = o; return new Promise(() => {}); });
  await b.start({ prompt: "p" }, ENVELOPE);
  assert.equal(await opts.beforeSend(), true);
  await b.cancel();
  assert.deepEqual([(await b.result()).costUsd, (await b.result()).costEstimated], [0.05, true]);
});

test("AT-c10: a run with tools, paths or network, or with no envelope, is refused before the call", async () => {
  for (const e of [null, { ...ENVELOPE, tools: ["x"] }, { ...ENVELOPE, readPaths: ["/"] }, { ...ENVELOPE, writePaths: ["/"] }, { ...ENVELOPE, network: true }]) {
    const a = adapter(async () => assert.fail("asked"));
    await a.start({ prompt: "p" }, e);
    const r = await a.result();
    // The run's result, so M1.5 settles it at no cost: nothing was sent (Codex PR567-r2).
    assert.deepEqual([r.status, r.costUsd, r.error.type, r.error.message], ["failed", 0, "policy_denied", "selection-envelope-refused"]);
  }
});

test("the worst case of a call grows with the files and holds a whole answer", () => {
  const data = { requirements: "r".repeat(19_990), index: "i".repeat(10), requirementIds: [] };
  const c = selectionCosts(data, 0.05);
  // 6,000 bytes of our instructions; a round adds the selection's and objections' bounds (Codex PR567-r2).
  assert.deepEqual(c, { evaluate: 26_000 + 80_000, challenge: 50_000, respond: 20_000 + 6_000 + 21 * 2_040 + 21 * 3_540 + 80_000 });
  assert.ok(selectionCosts({ ...data, index: "i".repeat(11) }, 0.05).evaluate > c.evaluate);
});

test("Codex PR567-r1: the requirement ids are counted as sent, so 1,000 ids raise every Claude call's worst case", () => {
  const data = { requirements: "r".repeat(20_000), index: "", requirementIds: [] };
  const ids = Array.from({ length: 1_000 }, (_, i) => `FR-${i + 1}`);
  const idBytes = Buffer.byteLength(ids.join(" "));
  const a = selectionCosts(data, 0.05), b = selectionCosts({ ...data, requirementIds: ids }, 0.05);
  // 2 micro-dollars per input token (ANTHROPIC_PRICES) and a token for every 2 bytes: each id byte costs 1.
  assert.equal(b.evaluate - a.evaluate, idBytes);
  assert.ok(b.respond > a.respond);
  assert.equal(b.challenge, a.challenge);
});

test("Codex PR567-r2 (AT-c10): a Claude run with network or paths is refused before anything is sent", async () => {
  // The run's own envelope, widened: everything else in it still passes the policy, so only the adapter can stop it.
  for (const more of [{ network: true, networkAllowList: "api.anthropic.com" }, { readPaths: ["/"] }, { writePaths: ["/"] }]) {
    const envelope = (e) => ({ ...e, ...more });
    const s = await setup({ claude: [evaluation], codex: [], envelope });
    await assert.rejects(s.run(), /analyst-run-failed/);
    const run = [...s.store.runs.values()].at(-1);
    assert.equal(run.status, "failed");
    assert.deepEqual([s.claude.length, s.codex.length], [0, 0]);
    assert.equal(s.store.costs.reduce((a, c) => a + c.usd, 0), 0);
  }
});

test("Codex PR567-r2 (rules 15, 22): the largest plain-text response fits its worst case; a larger one is refused before any run", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `R${String(i).padStart(63, "0")}`);
  const modules = [...SELECTABLE, ...OPT_IN];
  const prompt = (ch) => {
    const selection = { selected: modules.map((module) => ({ module, level: "full", by: "spec", requirements: ids, reason: ch.repeat(500) })), unselected: [] };
    const objections = modules.map((module) => ({ module, verdict: "add", reason: ch.repeat(2_000), requirement_ids: ids }));
    return respondPrompt({ requirements, index, requirementIds: ids, fixed: OPT_IN, refused: null }, selection, objections);
  };
  const costs = selectionCosts({ requirements, index, requirementIds: ids }, 0.05);
  const plain = prompt("a");
  assert.ok(Buffer.byteLength(plain) > 120_000, "the case is as large as the limits allow");
  assert.ok(claudeWorstCase(Buffer.byteLength(plain)) <= costs.respond);
  // A 3-byte character in UTF-8 outgrows it: the port refuses the call, so nothing is sent above the reservation.
  let runs = 0;
  const ask = selectionAsk({ rows: {}, engine: { execute: async () => { runs++; return { status: "succeeded" }; } }, projectId: P1, codexModel: "gpt-x", costs });
  await assert.rejects(ask({ kind: "respond", round: 1, attempt: 1, prompt: prompt("\u20ac") }), /selection-prompt-over-reservation/);
  assert.equal(runs, 0);
});

test("Codex PR567-r2 (design note \"The prompt sent is the prompt priced\"): a Claude prompt over its authorised cost is refused before any run", async () => {
  let runs = 0;
  const engine = { execute: async () => { runs++; return { status: "succeeded" }; } };
  const costs = { evaluate: claudeWorstCase(1_000), challenge: 50_000, respond: claudeWorstCase(1_000) };
  const ask = selectionAsk({ rows: {}, engine, projectId: P1, codexModel: "gpt-x", costs });
  for (const kind of ["evaluate", "respond"]) await assert.rejects(ask({ kind, round: 1, attempt: 1, prompt: "x".repeat(1_001) }), /selection-prompt-over-reservation/);
  assert.equal(runs, 0);
});
