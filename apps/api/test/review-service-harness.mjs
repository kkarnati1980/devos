// M3.4-c2-b-2b-3b: the review service over an in-memory log that keeps the store's own rules (`accepts`,
// `historyFromLog`, `requestFromLog`), M1.5's memory run store and the real driver, handler, answers and sweep. Used by
// the unit tests (a fake queue) and by the Redis wiring test (a real one).
import { randomUUID } from "node:crypto";
import { MemoryRunStore, settleOutcome } from "@devos/run-engine";
import { Approvals, MemoryApprovalStore } from "../dist/approvals.js";
import { jobKeyOf } from "../dist/review-driver.js";
import { accepts, historyFromLog, isOpen, runStateOf, sidesPending, verdictKey } from "../dist/review-log.js";
import { checkEntry, requestFromLog } from "../dist/review-log-store.js";
import { ReviewService } from "../dist/review-service.js";

export const P = "11111111-1111-4111-8111-111111111111";
export const PR = { projectId: P, prNumber: 7 };
export const sha = (c) => c.repeat(40);
export const U = { model: "gpt-5-codex", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
export const finding = { severity: "high", file: "a.ts", line: 1, evidence: "e", consequence: "c" };
export const pass = (head) => ({ status: "verdict", usage: U, verdict: { verdict: "PASS", sha: head, summary: "ok", findings: [] } });
export const changes = (head, n = 1) => ({ status: "verdict", usage: U, verdict: { verdict: "CHANGES_REQUESTED", sha: head, summary: "s", findings: Array.from({ length: n }, () => finding) } });
const LIMITS = { model: "gpt-5-codex", maxTurns: 1, maxSeconds: 900, maxCostUsd: 5 };
export const keyOf = (pr) => `${pr.projectId}#${pr.prNumber}`;
export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return; await tick(10); }
  throw new Error("timed out");
}

/** `KeyedQueue`'s rules without Redis: one id is one job, a save merges, only the handler ends a job. Tests deliver by hand. */
export class FakeQueue {
  jobs = new Map();
  handler = null;
  addError = null;
  async add(id, data) {
    if (this.addError) throw this.addError;
    if (!this.jobs.has(id)) this.jobs.set(id, { data: structuredClone(data), state: "waiting", delivery: 0, deferMs: null });
  }
  start(handler) { this.handler = handler; }
  async deliver(id) {
    const j = this.jobs.get(id);
    if (j.state === "done" || j.state === "failed") return j;
    j.delivery++;
    j.state = "active";
    try {
      const r = await this.handler({ id, get data() { return j.data; }, delivery: j.delivery, save: async (f) => { j.data = { ...j.data, ...structuredClone(f) }; } });
      if ("done" in r) j.state = "done"; else { j.state = "delayed"; j.deferMs = r.deferMs; }
    } catch (e) {
      if (e?.name === "UnrecoverableError") j.state = "failed"; else { j.state = "delayed"; j.error = e; }
    }
    return j;
  }
  async retryDead(id, change) {
    const j = this.jobs.get(id);
    if (j?.state !== "failed") return false;
    // Like KeyedQueue.retryDead (`resetAttemptsStarted`): the delivery number starts again (Codex PR553-r1 low).
    Object.assign(j, { data: change({ ...j.data }), state: "waiting", delivery: 0 });
    return true;
  }
  async deadLetters() { return [...this.jobs].filter(([, j]) => j.state === "failed").map(([jobId, j]) => ({ jobId, runId: j.data.runId })); }
  async close() { this.closed = true; }
}

export function harness(over = {}) {
  const runs = new MemoryRunStore();
  const cardStore = new MemoryApprovalStore();
  const approvals = new Approvals({ store: cardStore, grants: { issueGrant: async () => "g", revokeGrant: async () => {} }, notifier: null, verifyKkSession: () => true });
  const h = {
    runs, cardStore, queue: over.queue ?? new FakeQueue(), entries: new Map(), verdicts: new Map(), calls: [], feed: [], tasks: new Map(),
    open: [PR], forge: { head: sha("a"), ci: null }, answer: (r) => pass(r.head), ended: 0, order: [], ruled: [],
    rule: (r) => ({ status: "rulings", usage: { ...U, model: "claude-opus" }, rulings: r.disputes.map((d) => ({ finding: d.finding, outcome: "upheld", reason: `because ${d.finding}` })) }),
  };
  const entries = (pr) => h.entries.get(keyOf(pr)) ?? [];
  const statuses = () => new Map([...runs.runs].map(([id, r]) => [id, r.status]));
  const stored = () => new Map([...h.verdicts].map(([k, v]) => [k, { verdict: v.verdict, findings: v.findings.length }]));
  const add = (pr, e) => {
    const list = entries(pr);
    const entry = checkEntry(e);
    if (list.some((x) => JSON.stringify(x) === JSON.stringify(entry))) return "existing";
    if (!accepts(entry, list, stored(), statuses())) throw Object.assign(new Error("x"), { code: "review-log-conflict" });
    h.entries.set(keyOf(pr), [...list, entry]);
    return "inserted";
  };
  const allRuns = () => [...h.entries].flatMap(([k, list]) => list.filter((e) => e.runId).map((e) => ({ pr: { projectId: k.split("#")[0], prNumber: Number(k.split("#")[1]) }, e })));
  h.log = {
    append: async (pr, e) => add(pr, e),
    appendMany: async (pr, list) => {
      const before = h.entries.get(keyOf(pr));
      try { return list.map((e) => add(pr, e)); } catch (e) { if (before) h.entries.set(keyOf(pr), before); else h.entries.delete(keyOf(pr)); throw e; }
    },
    history: async (pr, head, ci) => { h.order.push(`history ${pr.prNumber}`); return historyFromLog({ head, ci, entries: entries(pr), verdicts: stored(), runs: statuses() }); },
    roundEntries: async (pr, round) => entries(pr).filter((e) => e.round === round),
    runState: async (k) => {
      const hit = allRuns().find((x) => x.e.jobKey === k);
      if (!hit) return null;
      const has = hit.e.kind === "round" ? h.verdicts.has(verdictKey(hit.e.head, hit.e.round)) : entries(hit.pr).some((x) => x.kind === "ruling" && x.round === hit.e.round);
      return runStateOf(hit.e, has, statuses().get(hit.e.runId));
    },
    prBusy: async (pr) => entries(pr).some((e) => e.runId && isOpen(statuses().get(e.runId))),
    sidesPending: async (pr) => sidesPending(entries(pr)),
    startRun: async (req, k, l) => {
      const pr = { projectId: req.projectId, prNumber: req.prNumber };
      const twin = entries(pr).find((e) => e.jobKey === k);
      if (twin) return { runId: twin.runId, started: false };
      const runId = randomUUID();
      runs.runs.set(runId, { id: runId, taskId: `t-${runId}`, projectId: req.projectId, role: "reviewer", attempt: 1, status: "queued", turns: 0, ...l });
      try {
        add(pr, req.kind === "review" ? { kind: "round", round: req.round, head: req.head, runId, jobKey: k } : { kind: "tiebreak", round: req.tieBreak.round, attempt: req.tieBreak.attempt ?? 1, findings: req.tieBreak.findings, runId, jobKey: k });
      } catch (e) { runs.runs.delete(runId); throw e; }
      h.tasks.set(runId, "running");
      return { runId, started: true };
    },
    openRuns: async () => ({ runs: allRuns().filter((x) => isOpen(statuses().get(x.e.runId))).map((x) => requestFromLog(x.pr, entries(x.pr), x.e.jobKey)), failed: [], truncated: false }),
    endTasks: async () => {
      let n = 0;
      for (const [id, s] of h.tasks) if (s === "running" && !isOpen(runs.runs.get(id).status)) { h.tasks.set(id, runs.runs.get(id).status === "succeeded" ? "done" : "failed"); n++; }
      h.ended += n;
      return n;
    },
    ...(over.log ?? {}),
  };
  h.deps = {
    queue: h.queue,
    log: h.log,
    forge: {
      openPrs: async () => h.open,
      current: async () => structuredClone(h.forge),
      commit: async () => ({ base: sha("0"), contract: "docs/modules/M1.md" }),
      ...(over.forge ?? {}),
    },
    settle: settleOutcome,
    cards: { list: (f) => cardStore.list(f), raiseCard: (c) => approvals.raiseCard(c) },
    run: {
      store: runs, prices: {}, estimateUsd: 0.12, slugOf: async () => "acme",
      call: async (r, o) => {
        if (!(await o.beforeSend())) return { status: "error", reason: "not_sent" };
        h.calls.push(r);
        return h.answer(r);
      },
      record: async (r) => {
        const k = verdictKey(r.headSha, r.round);
        if (h.verdicts.has(k)) throw Object.assign(new Error("x"), { code: "review-verdict-exists" });
        h.verdicts.set(k, r.verdict);
      },
      verdictAt: async (_p, head, round) => h.verdicts.get(verdictKey(head, round)) ?? null,
      ...(over.run ?? {}),
    },
    tieBreak: {
      prices: {}, estimateUsd: 0.5,
      call: async (r, o) => {
        if (!(await o.beforeSend())) return { status: "error", reason: "not_sent" };
        h.ruled.push(r);
        return h.rule(r);
      },
      ...(over.tieBreak ?? {}),
    },
    feed: async (n) => { h.feed.push(n); },
    limits: { review: LIMITS, "tie-break": LIMITS },
    tickMs: 3_600_000, turnWaitMs: 200, portTimeoutMs: 300,
    ...(over.service ?? {}),
  };
  h.service = new ReviewService(h.deps);
  h.keys = () => allRuns().map((x) => x.e.jobKey);
  h.reviewKey = (head = h.forge.head) => jobKeyOf({ ...PR, head, kind: "review", round: 0 });
  return h;
}
