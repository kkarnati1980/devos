// M3.4-c2-b-2b-3c-2 (docs/modules/M3.4.md, "The tie-break runs on the review's own ledger"): one Opus tie-break through
// the real service, handler, run and log. Both sides are sent, at most one call is paid for, and the ruling is one log entry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_TIMEOUT_MS, parseReviewRequest, parseVerdict } from "@devos/review";
import { DISPUTE_CARD_ACTION, TIEBREAK_FAILED_ACTION } from "../dist/review-driver.js";
import { MARKER_LEASE_MS, RESUME_LEASE_MS } from "../dist/review-run.js";
import { KK_DISMISSED, NO_REASON, NO_RULING_REASON, reReviewDeps, rulingsAsVerdict, tieBreakCall, tieBreakDeps, verdictAsRulings } from "../dist/review-tiebreak.js";
import { PR, changes, finding, harness, keyOf, pass, sha } from "./review-service-harness.mjs";

/** Two disputed rounds, so the PR's next job is the tie-break on round 1 (head b). */
async function atTieBreak({ findings = 3, ...over } = {}) {
  const h = harness(over);
  h.clock = 0;
  h.deps.run.now = h.service.run.now = () => Date.now() + h.clock;
  h.service.start();
  await h.service.tick();
  h.answer = (r) => changes(r.head, findings);
  for (const [round, c] of [[0, "a"], [1, "b"]]) {
    h.forge.head = sha(c);
    await h.service.prChanged(PR);
    await h.queue.deliver(h.keys().at(-1));
    const answers = [{ kind: "response", round, finding: "F1", response: "disputed", reason: `${c}: the contract allows it` }, ...(findings === 3 ? [{ kind: "response", round, finding: "F3", response: "disputed" }] : [])];
    assert.deepEqual(await h.service.answers(PR, answers), { recorded: answers.map(() => "inserted") });
  }
  h.key = h.keys().at(-1);
  assert.equal(h.queue.jobs.get(h.key).data.req.kind, "tie-break");
  h.entry = () => h.entries.get(keyOf(PR)).find((e) => e.kind === "ruling");
  h.run = () => h.runs.runs.get(h.queue.jobs.get(h.key).data.runId);
  h.costs = () => h.runs.costs.filter((c) => c.runId === h.run().id);
  return h;
}

test("Opus gets both sides of exactly the disputed findings; its ruling is one log entry with its reasons, never a verdict", async () => {
  const h = await atTieBreak();
  h.rule = () => ({ status: "rulings", usage: { model: "claude-opus", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 40 }, rulings: [{ finding: "F1", outcome: "dismissed", reason: "the contract allows it" }, { finding: "F3", outcome: "upheld", reason: "a real bug" }] });
  h.service.deps.tieBreak.prices = { "claude-opus": { input: 10, cachedInput: 1, output: 50, cacheWrite: 20 } };
  assert.equal((await h.queue.deliver(h.key)).state, "done");
  assert.deepEqual(h.ruled, [{
    projectSlug: "acme", base: sha("0"), head: sha("b"), contract: "docs/modules/M1.md", kind: "tie-break", round: 1,
    disputes: [{ finding: "F1", ...finding, reason: "b: the contract allows it" }, { finding: "F3", ...finding, reason: NO_REASON }],
  }]);
  assert.deepEqual(h.entry(), { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "dismissed", reason: "the contract allows it" }, { finding: "F3", outcome: "upheld", reason: "a real bug" }] });
  assert.equal(h.verdicts.size, 2, "only the two reviews are verdicts");
  assert.equal(h.run().status, "succeeded");
  const [cost] = h.costs();
  assert.deepEqual([h.costs().length, cost.provider, cost.usd], [1, "anthropic", (100 * 10 + 40 * 20 + 10 * 50) / 1e6]);
  // The Builder still disputes the upheld finding: KK gets the card.
  await h.service.answers(PR, [{ kind: "ruling_response", round: 1, finding: "F3", builder: "disputing" }]);
  assert.equal((await h.cardStore.list({ action: DISPUTE_CARD_ACTION })).length, 1);
  assert.equal(h.ruled.length, 1);
});

test("an answer that does not settle the disputes is paid for once, ends the run and stores no ruling", async () => {
  for (const [rule, usd] of [
    [{ status: "error", reason: "bad_rulings", usage: { model: "claude-opus", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 40 } }, (100 * 10 + 40 * 10 + 10 * 50) / 1e6],
    [{ status: "error", reason: "timeout" }, 0.5],
    [{ status: "error", reason: "service_error" }, 0.5],
    [{ status: "error", reason: "refused" }, undefined],
  ]) {
    const h = await atTieBreak();
    h.service.deps.tieBreak.prices = { "claude-opus": { input: 10, cachedInput: 1, output: 50 } }; // no `cacheWrite`: the input price
    h.rule = () => rule;
    assert.equal((await h.queue.deliver(h.key)).state, "failed", rule.reason);
    assert.equal(h.entry(), undefined);
    assert.equal(h.costs()[0]?.usd, usd, rule.reason);
    if (rule.usage) assert.deepEqual(h.runs.telemetry.filter((t) => t.runId === h.run().id).map((t) => [t.contextTokens, t.cacheWriteTokens]), [[140, 40]]);
    await h.service.tick();
    assert.equal(h.ruled.length, 1);
  }
});

test("the send deadline and the send claim reach the service through the real client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tb-"));
  const path = join(dir, "s.sock");
  const seen = [];
  const server = createServer((sock) => {
    let buf = "";
    sock.on("error", () => {});
    sock.on("data", (c) => {
      buf += c;
      if (!buf.includes("\n")) return;
      seen.push(JSON.parse(buf));
      sock.end(`${JSON.stringify({ ok: false, error: "refused" })}\n`);
    });
  });
  await new Promise((r) => server.listen(path, r));
  try {
    for (const claim of [true, false]) {
      const h = await atTieBreak();
      h.service.deps.tieBreak.call = tieBreakCall(path);
      if (!claim) h.runs.claimSend = async () => "stopped";
      const from = Date.now();
      await h.queue.deliver(h.key);
      assert.equal(seen.length, 1, "a refused claim sends nothing");
      if (claim) assert.ok(seen[0].deadlineAt >= from + REVIEW_TIMEOUT_MS && seen[0].deadlineAt <= Date.now() + REVIEW_TIMEOUT_MS);
    }
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a side that cannot be read defers the tie-break before anything is sent or billed", async () => {
  const h = await atTieBreak();
  const { roundEntries } = h.log;
  h.log.roundEntries = async () => { throw new Error("down"); };
  assert.equal((await h.queue.deliver(h.key)).state, "delayed");
  assert.deepEqual([h.ruled.length, h.run().status, h.costs().length], [0, "queued", 0]);
  h.log.roundEntries = roundEntries;
  assert.equal((await h.queue.deliver(h.key)).state, "done");
  assert.equal(h.ruled.length, 1);
});

test("an outage of the log and of the run's own record after the paid call: the ruling is kept in the job and stored later", async () => {
  const h = await atTieBreak();
  let down = false;
  const { append, roundEntries } = h.log;
  const event = h.runs.appendEvent.bind(h.runs);
  const guard = (f) => async (...a) => { if (down) throw new Error("down"); return f(...a); };
  Object.assign(h.log, { append: guard(append), roundEntries: guard(roundEntries) });
  h.runs.appendEvent = guard(event);
  const { rule } = h;
  h.rule = (r) => { down = true; return rule(r); };
  assert.equal((await h.queue.deliver(h.key)).state, "delayed");
  assert.equal(h.queue.jobs.get(h.key).data.saved.unstored.verdict.findings.length, 2);
  down = false;
  h.clock = MARKER_LEASE_MS + 1;
  assert.equal((await h.queue.deliver(h.key)).state, "done");
  assert.deepEqual(h.entry().rulings.map((r) => [r.finding, r.outcome]), [["F1", "upheld"], ["F3", "upheld"]]);
  assert.equal(h.ruled.length, 1);
});

test("a lost reply of the log's write is recognised as stored; a different ruling already there is not", async () => {
  const h = await atTieBreak();
  const { append } = h.log;
  h.log.append = async (...a) => { await append(...a); throw new Error("reply lost"); };
  assert.equal((await h.queue.deliver(h.key)).state, "done");
  assert.equal(h.run().status, "succeeded");
  const other = await atTieBreak();
  const { rule } = other;
  other.rule = async (r) => { await other.log.append(PR, { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "dismissed" }, { finding: "F3", outcome: "dismissed" }] }); return rule(r); };
  assert.equal((await other.queue.deliver(other.key)).state, "failed");
  assert.equal(other.entry().rulings[0].outcome, "dismissed");
});

test("KK's retry stores a paid ruling that the log had refused, with no second call; a later attempt that still waits is then not paid for", async () => {
  const h = await atTieBreak();
  const { append } = h.log;
  let refuse = true;
  h.log.append = async (pr, e) => { if (refuse && e.kind === "ruling") throw Object.assign(new Error("x"), { code: "review-log-conflict" }); return append(pr, e); };
  assert.equal((await h.queue.deliver(h.key)).state, "failed");
  assert.deepEqual([h.entry(), h.ruled.length], [undefined, 1]);
  // KK approves one more attempt; before it runs, his retry of the first one stores its ruling.
  const [card] = await h.cardStore.list({ action: TIEBREAK_FAILED_ACTION });
  await h.cardStore.decide(card.id, { status: "approved", by: "kk:test", at: new Date() }, { action: "approval.decided", summary: "t", details: {} });
  await h.service.tick();
  const second = h.keys().at(-1);
  assert.equal(h.queue.jobs.get(second).data.req.tieBreak.attempt, 2);
  refuse = false;
  assert.equal(await h.service.retry(h.key), true);
  h.clock = RESUME_LEASE_MS + 1; // the first delivery's hold on the run has passed
  await h.queue.deliver(h.key);
  assert.equal(h.entry().rulings.length, 2);
  assert.equal((await h.queue.deliver(second)).state, "failed");
  assert.equal(h.ruled.length, 1, "one paid call in all");
  assert.equal(h.runs.costs.filter((c) => c.provider === "anthropic").length, 1);
  assert.equal(await h.log.prBusy(PR), false);
});

test("rulings survive the trip through a verdict value, which obeys parseVerdict; anything else is refused", () => {
  const all = Array.from({ length: 100 }, (_, i) => ({ finding: `F${i + 1}`, outcome: i % 2 ? "upheld" : "dismissed", reason: "r".repeat(2000) }));
  for (const rulings of [all, all.filter((r) => r.outcome === "dismissed"), all.slice(1, 2)]) {
    const v = parseVerdict(rulingsAsVerdict(sha("b"), 199, rulings), sha("b"));
    assert.equal(v.verdict, rulings.some((r) => r.outcome === "upheld") ? "CHANGES_REQUESTED" : "PASS");
    assert.deepEqual(verdictAsRulings(v), rulings);
  }
  for (const f of [{ consequence: "maybe" }, { severity: "low" }, { file: "a.ts" }]) {
    const v = rulingsAsVerdict(sha("b"), 1, [{ finding: "F1", outcome: "upheld", reason: "x" }]);
    Object.assign(v.findings[0], f);
    assert.throws(() => verdictAsRulings(v), { code: "bad_verdict" });
  }
  assert.throws(() => tieBreakDeps({}, { ...PR, kind: "review", head: sha("a"), round: 0 }), { code: "bad_input" });
});

test("Codex PR556-r1: a ruling stored after the head moved waits for the Builder's side before the new head is reviewed", async () => {
  for (const side of ["disputing", "fixing"]) {
    const h = await atTieBreak();
    h.rule = () => ({ status: "rulings", usage: { model: "claude-opus", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, rulings: [{ finding: "F1", outcome: "dismissed", reason: "allowed" }, { finding: "F3", outcome: "upheld", reason: "a real bug" }] });
    // The Builder pushed c while Opus was still ruling on b.
    h.forge.head = sha("c");
    const jobs = h.keys().length;
    assert.equal((await h.queue.deliver(h.key)).state, "done");
    assert.equal(h.keys().length, jobs, "no review of c is enqueued before the Builder has had its turn");
    assert.equal(h.calls.length, 2);
    assert.ok(h.feed.some((n) => /has not yet said whether it fixes or disputes/.test(n.body)));
    const waiting = await h.service.prChanged(PR);
    assert.deepEqual([waiting.next.step, waiting.next.enqueued, waiting.next.blocked], ["review", false, "sides_pending"]);
    await h.service.answers(PR, [{ kind: "ruling_response", round: 1, finding: "F3", builder: side }]);
    if (side === "disputing") {
      // D1/AT10: the dispute reaches KK, and nothing more is reviewed.
      assert.equal((await h.cardStore.list({ action: DISPUTE_CARD_ACTION })).length, 1);
      assert.equal(h.keys().length, jobs);
    } else {
      assert.equal(h.keys().length, jobs + 1);
      const review = h.queue.jobs.get(h.keys().at(-1)).data;
      assert.deepEqual([review.req.kind, review.req.head], ["review", sha("c")]);
    }
  }
});

test("c3-b-3a: the re-review after a tie-break that dismissed everything is told each settled finding and why", async () => {
  // Opus dismisses F1 and upholds F3; the Builder disputes again and KK dismisses F3 on its card.
  const h = await atTieBreak();
  h.rule = () => ({ status: "rulings", usage: { model: "claude-opus", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, rulings: [{ finding: "F1", outcome: "dismissed", reason: "the contract allows it" }, { finding: "F3", outcome: "upheld", reason: "a real bug" }] });
  await h.queue.deliver(h.key);
  assert.equal(h.calls.length, 2);
  const { verdictAt } = h.deps.run;
  const entries = [h.entry(), { kind: "kk_decision", round: 1, finding: "F3", decision: "dismiss" }];
  const run = { ...h.deps.run, verdictAt, call: async (r) => r };
  const log = { roundEntries: async () => entries };
  const req = { ...PR, kind: "review", head: sha("b"), round: 2, settled: ["F1", "F3"], reReviewOf: 1 };
  const wire = { projectSlug: "acme", base: sha("0"), head: sha("b"), contract: "docs/modules/M1.md", kind: "review" };
  const deps = reReviewDeps({ run, log }, req);
  assert.equal(await deps.slugOf(PR.projectId), "acme");
  const sent = await deps.call(wire, {});
  assert.deepEqual(sent, { ...wire, settled: [{ finding: "F1", ...finding, reason: "the contract allows it" }, { finding: "F3", ...finding, reason: KK_DISMISSED }] });
  assert.deepEqual(parseReviewRequest(sent), sent, "c1 sends it as it is");
  // A ruling with no reason still says who dismissed it.
  entries[0] = { kind: "ruling", round: 1, rulings: [{ finding: "F1", outcome: "dismissed" }, { finding: "F3", outcome: "upheld" }] };
  await deps.slugOf(PR.projectId);
  assert.equal((await deps.call(wire, {})).settled[0].reason, NO_RULING_REASON);
  // Nothing is called settled that the log does not show as dismissed, and no finding is made up.
  entries.pop();
  await assert.rejects(deps.slugOf(PR.projectId), /not_settled/);
  await assert.rejects(reReviewDeps({ run: { ...run, verdictAt: async () => null }, log: { roundEntries: async () => [h.entry()] } }, { ...req, settled: ["F1"] }).slugOf(PR.projectId), /no_finding/);
  for (const bad of [{ reReviewOf: undefined }, { settled: [] }, { settled: undefined }, { kind: "tie-break" }]) assert.throws(() => reReviewDeps({ run, log }, { ...req, ...bad }), { code: "bad_input" });
});

test("c3-b-3a: through the whole service, one re-review of the same head carries the settled findings; a log that cannot be read costs nothing", async () => {
  const h = await atTieBreak({ findings: 1 });
  h.rule = (r) => ({ status: "rulings", usage: { model: "claude-opus", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, rulings: r.disputes.map((d) => ({ finding: d.finding, outcome: "dismissed", reason: `no: ${d.finding}` })) });
  assert.equal((await h.queue.deliver(h.key)).state, "done");
  const key = h.keys().at(-1);
  assert.deepEqual(h.queue.jobs.get(key).data.req, { ...PR, head: sha("b"), kind: "review", round: 2, settled: ["F1"], reReviewOf: 1 });
  const { roundEntries } = h.log;
  h.log.roundEntries = async () => { throw new Error("down"); };
  assert.equal((await h.queue.deliver(key)).state, "delayed");
  assert.equal(h.calls.length, 2);
  h.log.roundEntries = roundEntries;
  h.answer = (r) => pass(r.head);
  assert.equal((await h.queue.deliver(key)).state, "done");
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.calls[2].settled, [{ finding: "F1", ...finding, reason: "no: F1" }]);
  assert.ok(h.calls.slice(0, 2).every((c) => !("settled" in c)), "a first review has none");
});
