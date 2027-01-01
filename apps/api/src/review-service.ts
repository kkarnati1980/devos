// M3.4-c2-b-2b-3b (docs/modules/M3.4.md, "Decisions made while building c2-b-2b-3b"): the queue wiring of M3.4's review
// jobs. It binds the step driver, the job handler, the Builder's answers and the card sweep to one queue and one log, and
// owns four things none of them can: one PR's work runs one at a time, every port has a deadline, a started run always
// has a job, and a message the scheduled tick would repeat is said once. It decides nothing itself.
import { parseReviewRequest } from "@devos/review";
import { PR_NOT_OPEN, type DriverDeps, type PrRef, type ReviewRunRequest } from "./review-driver.js";
import { recordBuilderResponses, syncReviewCards, type BuilderResponse, type SyncResult } from "./review-feedback.js";
import type { LogEntry, RunState } from "./review-log.js";
import type { OpenRun, RunLimits } from "./review-log-store.js";
import { NOT_CALLED } from "./review-run.js";
import { reReviewDeps, tieBreakDeps, type TieBreakPorts } from "./review-tiebreak.js";
import type { NoticeInput } from "./notify.js";
import type { DeadLetter, Delivered, KeyedJob, RunEvent } from "./run-engine-port.js";
import { deliverReviewJob, retriedReviewJob } from "./review-queue.js";
import { advanceAndNotify, deferForTurn, type Advanced, type ReviewWorkerDeps, type ReviewWorkerJob } from "./review-worker.js";

/** What the service needs from M1.5's `KeyedQueue<ReviewWorkerJob>`. */
export interface ReviewQueue {
  add(id: string, data: ReviewWorkerJob): Promise<void>;
  start(handler: (job: KeyedJob<ReviewWorkerJob>) => Promise<Delivered>): unknown;
  retryDead(id: string, change: (data: ReviewWorkerJob) => ReviewWorkerJob): Promise<boolean>;
  deadLetters(limit?: number): Promise<DeadLetter[]>;
  close(): Promise<void>;
}

/** What the service needs from `PrismaReviewLogStore`; each of its calls has the store's own timeout. */
export interface ReviewLogPort {
  append(pr: PrRef, entry: LogEntry): Promise<"inserted" | "existing">;
  appendMany(pr: PrRef, entries: readonly LogEntry[]): Promise<("inserted" | "existing")[]>;
  history(pr: PrRef, head: string, ci: { sha: string; green: boolean } | null): Promise<unknown>;
  roundEntries(pr: PrRef, round: number): Promise<LogEntry[]>;
  runState(jobKey: string): Promise<RunState>;
  prBusy(pr: PrRef): Promise<boolean>;
  sidesPending(pr: PrRef): Promise<boolean>;
  startRun(req: ReviewRunRequest, jobKey: string, limits: RunLimits): Promise<{ runId: string; started: boolean }>;
  openRuns(limit?: number): Promise<{ runs: OpenRun[]; failed: PrRef[]; truncated: boolean }>;
  endTasks(): Promise<number>;
}

/** The forge's side of a pull request (M3.6's readers). Data only: nothing it returns is an instruction. */
export interface ReviewForge {
  /** The open pull requests of DevOS's projects. */
  openPrs(): Promise<PrRef[]>;
  /** The PR's head commit and the CI result the forge holds for it, or null when the PR is closed or merged. */
  current(pr: PrRef): Promise<{ head: string; ci: { sha: string; green: boolean } | null } | null>;
  /** What a review of `head` is compared with: the base commit and the module contract the PR names. */
  commit(pr: PrRef, head: string): Promise<{ base: string; contract: string }>;
}

export interface ReviewServiceDeps {
  queue: ReviewQueue;
  log: ReviewLogPort;
  forge: ReviewForge;
  cards: DriverDeps["cards"];
  run: ReviewWorkerDeps["run"];
  /** The tie-break's call, prices and estimate (c2-b-2b-3c-2); everything else it needs is the review run's and the log's. */
  tieBreak: Pick<TieBreakPorts, "call" | "prices" | "estimateUsd">;
  settle: ReviewWorkerDeps["settle"];
  feed: ReviewWorkerDeps["feed"];
  limits: Readonly<Record<ReviewRunRequest["kind"], RunLimits>>;
  /** Deadline of one port call (default 10 s; ADR-0011 §9). */
  portTimeoutMs?: number;
  /** How long a job, an answer or a PR event waits for its PR's turn (default 30 s). */
  turnWaitMs?: number;
  tickMs?: number;
}

/** `jobsChecked`: open runs whose job is known to exist (kept or added again). `advanced`: PRs asked for their next step. */
export interface TickResult { jobsChecked: number; advanced: number; cards: SyncResult | null; failed: string[] }

/**
 * The verdict store's own worst case is 20 s (a 10 s transaction after a 10 s pool wait). Its deadline is longer, so
 * `record` is never read back while its write may still commit, and shorter than c2-a's `STORE_BOUND_MS` (30 s).
 */
export const RECORD_TIMEOUT_MS = 25_000;
/** A job whose PR is busy comes back after this long; coming back is free. */
export const TURN_DEFER_MS = 30_000;
export const TICK_MS = 5 * 60_000;

class ReviewServiceError extends Error {
  constructor(readonly code: string) { super(code); this.name = "ReviewServiceError"; }
}

/** One port call with a deadline. The late result of a call that timed out is dropped; every port is safe to ask again. */
function bound<T>(ms: number, name: string, call: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new ReviewServiceError(`review-${name}_timeout`)), ms);
    Promise.resolve().then(call).then(resolve, reject).finally(() => clearTimeout(t));
  });
}

/** One turn per key, first come first served. A waiter that gives up leaves the line. */
class Turns {
  private readonly lines = new Map<string, (() => void)[]>();

  take(key: string, waitMs: number): Promise<boolean> {
    const line = this.lines.get(key);
    if (!line) { this.lines.set(key, []); return Promise.resolve(true); }
    if (waitMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const mine = (): void => { clearTimeout(t); resolve(true); };
      const t = setTimeout(() => { line.splice(line.indexOf(mine), 1); resolve(false); }, waitMs);
      line.push(mine);
    });
  }

  give(key: string): void {
    const next = this.lines.get(key)?.shift();
    if (next) next(); else this.lines.delete(key);
  }
}

const prKey = (pr: PrRef): string => `${pr.projectId}#${pr.prNumber}`;
const codeOf = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" && /^[a-z0-9_-]{1,64}$/.test(c) ? c : "failed";
};

/** Whether c1 would send this request (null: a tie-break's port reads its round itself). */
const usable = (request: Record<string, unknown> | null): boolean => {
  if (request === null) return true;
  try { parseReviewRequest({ projectSlug: "any", ...request }); return true; } catch { return false; }
};
/** Whether a run whose newest event is `ev` still has its one call (c2-a's `repeat` reads the same two cases). */
const unsent = (ev: RunEvent | null): boolean => {
  const p = ev?.type === "status" ? (ev.payload as { status?: unknown; paused?: unknown } | null) : null;
  return ev === null || (p?.status === NOT_CALLED && p?.paused === true);
};
const textOf = (n: NoticeInput): string => JSON.stringify([n.projectId, n.title, n.body]);

export class ReviewService {
  private readonly turns = new Turns();
  /** Per PR (and one line for the service): what the feed was last told, so the tick never says it again. */
  private readonly said = new Map<string, Set<string>>();
  private readonly ms: number;
  private readonly waitMs: number;
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<TickResult> | null = null;
  private readonly driver: DriverDeps;
  private readonly run: ReviewWorkerDeps["run"];

  constructor(private readonly deps: ReviewServiceDeps) {
    this.ms = deps.portTimeoutMs ?? 10_000;
    this.waitMs = deps.turnWaitMs ?? 30_000;
    const { log, forge, cards, run } = deps;
    this.driver = {
      history: async (pr) => {
        const now = await this.forge("forge", () => forge.current(pr));
        // A card decided, or a run ended, after the PR was closed must buy nothing for it.
        if (now === null) throw new ReviewServiceError(PR_NOT_OPEN);
        return log.history(pr, now.head, now.ci);
      },
      runState: (k) => log.runState(k),
      prBusy: (pr) => log.prBusy(pr),
      sidesPending: (pr) => log.sidesPending(pr),
      enqueue: (req, jobKey) => this.enqueue(req, jobKey),
      recordKkDecision: (pr, d) => log.append(pr, { kind: "kk_decision", ...d }),
      cards: {
        list: (f) => bound(this.ms, "cards", () => cards.list(f)),
        raiseCard: (c) => bound(this.ms, "cards", () => cards.raiseCard(c)),
      },
    };
    this.run = {
      ...run,
      slugOf: (id) => bound(this.ms, "project", () => run.slugOf(id)),
      record: (row) => bound(RECORD_TIMEOUT_MS, "record", () => run.record(row)),
      verdictAt: (p, h, r) => bound(this.ms, "verdict", () => run.verdictAt(p, h, r)),
    };
  }

  /** Starts taking jobs and ticking. The first tick runs at once: it finds what a stopped worker left behind. */
  start(): void {
    if (this.timer) return;
    this.deps.queue.start((job) => this.deliver(job));
    this.timer = setInterval(() => void this.tick(), this.deps.tickMs ?? TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.ticking;
    await this.deps.queue.close();
  }

  /** A PR was opened, pushed to, or its CI ended. `busy`: its job or another call has the turn, and the tick comes back to it. */
  async prChanged(pr: PrRef): Promise<Advanced | { busy: true }> {
    return (await this.inTurn(prKey(pr), this.waitMs, () => this.advance(pr))) ?? { busy: true };
  }

  /** The Builder's answers to one round, all in one call (c2-b-2b-2). `review-service-busy` writes nothing: send them again. */
  async answers(pr: PrRef, inputs: readonly BuilderResponse[]): ReturnType<typeof recordBuilderResponses> {
    const out = await this.inTurn(prKey(pr), this.waitMs, () => recordBuilderResponses(this.feedback(async (p) => {
      const { next } = await this.advance(p);
      if ("error" in next) throw new ReviewServiceError(next.error); // reported to the Builder as `advanceFailed`
    }), pr, inputs));
    return out ?? { refused: "review-service-busy" };
  }

  /** The failed review jobs, for KK's dead-letter view. */
  deadLetters(limit = 100): Promise<DeadLetter[]> { return this.deps.queue.deadLetters(limit); }

  /**
   * KK's retry of one failed job. The run is not reviewed again: only a paid verdict that the store had refused is stored
   * (`storeRetry`, c2-a). The notices and counts of the earlier deliveries start again, and so does the delivery number
   * (`retriedReviewJob`, `KeyedQueue.retryDead`). False when no such failed job exists.
   */
  retry(jobKey: string): Promise<boolean> {
    return this.deps.queue.retryDead(jobKey, retriedReviewJob);
  }

  /**
   * The scheduled check, one at a time; it never throws. In order: every open run has its job, KK's decided cards are
   * written, every open PR is asked for its next step once, and the tasks of ended runs are ended. A PR whose turn is
   * taken is skipped: the work that has the turn advances it, and the next tick asks again.
   */
  tick(): Promise<TickResult> {
    this.ticking ??= this.runTick().finally(() => { this.ticking = null; });
    return this.ticking;
  }

  private async runTick(): Promise<TickResult> {
    const out: TickResult = { jobsChecked: 0, advanced: 0, cards: null, failed: [] };
    const notices: NoticeInput[] = [];
    const done = new Set<string>();
    const step = async (name: string, fn: () => Promise<void>): Promise<void> => {
      try { await fn(); } catch (e) {
        out.failed.push(`${name}:${codeOf(e)}`);
        notices.push(this.notice(null, "Scheduled review check incomplete", `The step "${name}" of the scheduled review check failed (${codeOf(e)}). The next check tries again.`));
      }
    };
    const advanceOnce = async (pr: PrRef): Promise<void> => {
      const key = prKey(pr);
      if (done.has(key)) return;
      done.add(key);
      const a = await this.inTurn(key, 0, () => this.advance(pr));
      if (a === null) return;
      if ("error" in a.next) out.failed.push(`pr ${key}:${a.next.error}`); else out.advanced++;
    };
    await step("open runs", async () => {
      const open = await this.deps.log.openRuns();
      for (const r of open.runs) {
        // One run whose commit the forge cannot name never keeps another's job from being added.
        try {
          // A run that may have called answers from its log, whatever the forge names now, and also when the forge fails: the
          // commit may be gone for good, and the paid answer must still be stored. One that still has its call (no event, or a
          // pause refused its send) would be ended by a bad request with nothing reviewed, so its job waits until the forge
          // names a commit that can be reviewed.
          // The log is read after the forge has answered, so what it says is as fresh as it can be when the job is added.
          // The log is read and the job added in the PR's turn (Codex PR553-r1): a delivery that has the turn may still turn
          // the run's event into a refused send. Whoever has the turn (that delivery, an event or answers), the run is checked
          // again by the next tick.
          const asked = await this.requestOf(r.req).then((request) => ({ request }), (error: unknown) => ({ error }));
          const checked = await this.inTurn(prKey(r.req), 0, async () => {
            const waits = unsent(await this.run.store.lastEvent(r.runId));
            if ("error" in asked && waits) throw asked.error;
            const request = "error" in asked ? { base: "", head: r.req.head, contract: "", kind: "review" as const } : asked.request;
            if (waits && !usable(request)) throw new ReviewServiceError("review-forge_bad_commit");
            await this.addJob(r.req, r.jobKey, r.runId, request);
            return true;
          });
          if (checked) out.jobsChecked++;
        } catch (e) {
          out.failed.push(`job ${r.runId}:${codeOf(e)}`);
          notices.push(this.notice(r.req, `Review job not checked for pull request ${r.req.prNumber}`, `The scheduled check could not make sure that run ${r.runId} still has its job (${codeOf(e)}). The next check tries again.`));
        }
      }
      for (const pr of open.failed) {
        out.failed.push(`log ${prKey(pr)}`);
        notices.push(this.notice(pr, `Review record unreadable for pull request ${pr.prNumber}`, `An open review run of pull request ${pr.prNumber} could not be read back from its record, so its job cannot be added again if it was lost.`));
      }
      if (open.truncated) notices.push(this.notice(null, "More open review runs than one check reads", `The scheduled check read the oldest ${open.runs.length + open.failed.length} open review runs; the rest wait for a later check.`));
    });
    await step("cards", async () => {
      const cards = await syncReviewCards(this.feedback(advanceOnce));
      out.cards = cards;
      // What the sweep could not handle is caught inside it, so it is named here (3b decision 3, Codex PR553-r1).
      for (const f of cards.failed) out.failed.push(`cards ${f.id}:${f.code}`);
      if (cards.failed.length > 0) {
        const list = cards.failed.map((f) => `${f.id} (${f.code})`).join(", ");
        notices.push(this.notice(null, "Review cards not all handled", `The scheduled check could not handle these review cards or pull requests: ${list}. The next check tries again.`));
      }
      if (cards.truncated) notices.push(this.notice(null, "More decided review cards than one check reads", "The scheduled check stopped at its limit of decided review cards; the rest wait for a later check."));
    });
    await step("pull requests", async () => {
      for (const pr of await this.forge("forge", () => this.deps.forge.openPrs())) await advanceOnce(pr);
    });
    await step("tasks", async () => { await this.deps.log.endTasks(); });
    await this.sayNew("tick", notices);
    return out;
  }

  /** One delivery, in its PR's turn. The turn is held through the call, so a result is stored and acted on as one step. */
  private async deliver(job: KeyedJob<ReviewWorkerJob>): Promise<Delivered> {
    const req = (job.data as Partial<ReviewWorkerJob> | null)?.req;
    const key = req ? prKey(req) : `job ${job.id}`;
    const out = await this.inTurn(key, this.waitMs, async (): Promise<Delivered> => {
      let deferred = false;
      try {
        const r = await deliverReviewJob({ run: this.run, driver: this.driver, tieBreak: (r) => tieBreakDeps({ ...this.deps.tieBreak, run: this.run, log: this.deps.log }, r), reReview: (r) => reReviewDeps({ run: this.run, log: this.deps.log }, r), settle: this.deps.settle, feed: async (n) => { await this.say(n); this.remember(key, n); } }, job, this.ms);
        deferred = "deferMs" in r;
        return r;
      } finally {
        // The run has ended, so its task ends now; a failure here is the tick's to repair, never the job's result.
        if (!deferred) await this.deps.log.endTasks().catch(() => 0);
      }
    });
    if (out !== null) return out;
    // Not the handler's deferral, but a deferral all the same: counted as `waited`, so the handler's thresholds stay the
    // delivery number less what was not its own to count (pre-review low). A save that fails only brings them forward.
    // The delay notice is due by the same bound as the handler's own deferrals (Codex PR553-r1).
    await deferForTurn({ save: (f) => job.save(f), feed: (n) => this.say(n) }, job.data, job.delivery).catch(() => 0);
    return { deferMs: TURN_DEFER_MS };
  }

  /** Asks the driver for the PR's next step; the caller has the PR's turn. Notices already said for this PR are not repeated. */
  private async advance(pr: PrRef): Promise<Advanced> {
    const notices: NoticeInput[] = [];
    const ask = (): Promise<Advanced> => { notices.length = 0; return advanceAndNotify({ driver: this.driver, feed: async (n) => { notices.push(n); } }, pr); };
    let a = await ask();
    // The history moved between the driver's read and the start of its run, so nothing was started: it is asked once more.
    if ("error" in a.next && a.next.error === "review-log-conflict") a = await ask();
    return { next: a.next, feedErrors: await this.sayNew(prKey(pr), notices) };
  }

  private feedback(advance: (pr: PrRef) => Promise<unknown>): Parameters<typeof syncReviewCards>[0] {
    return { cards: this.driver.cards, log: this.deps.log, advance };
  }

  /** c2-b-1's `enqueue`: what to review is read first, then the run is started, then its job is added. */
  private async enqueue(req: ReviewRunRequest, jobKey: string): Promise<void> {
    const request = await this.requestOf(req);
    // A run ended by a bad request would use up this head's one review, so c1's rules are asked before it starts.
    if (!usable(request)) throw new ReviewServiceError("review-forge_bad_commit");
    const { runId } = await this.deps.log.startRun(req, jobKey, this.deps.limits[req.kind]);
    // From here on the run is open and in the log: if the job cannot be added now, the tick adds it.
    await this.addJob(req, jobKey, runId, request);
  }

  private async requestOf(req: ReviewRunRequest): Promise<{ base: string; head: string; contract: string; kind: "review" }> {
    const { base, contract } = await this.forge("forge", () => this.deps.forge.commit({ projectId: req.projectId, prNumber: req.prNumber }, req.head));
    return { base, head: req.head, contract, kind: "review" };
  }

  private async addJob(req: ReviewRunRequest, jobKey: string, runId: string, request: unknown): Promise<void> {
    try { await this.deps.queue.add(jobKey, { runId, jobKey, req, request }); } catch { throw new ReviewServiceError("review-queue_failed"); }
  }

  /** A forge call with its deadline; its own error text never travels further. */
  private async forge<T>(name: string, call: () => Promise<T>): Promise<T> {
    try { return await bound(this.ms, name, call); } catch (e) {
      throw e instanceof ReviewServiceError ? e : new ReviewServiceError(`review-${name}_failed`);
    }
  }

  /** Runs `fn` in the key's turn, or returns null when the turn did not come in time. */
  private async inTurn<T>(key: string, waitMs: number, fn: () => Promise<T>): Promise<T | null> {
    if (!(await this.turns.take(key, waitMs))) return null;
    try { return await fn(); } finally { this.turns.give(key); }
  }

  private notice(pr: PrRef | null, title: string, body: string): NoticeInput {
    return { kind: "info", title, body, reasons: [], projectId: pr?.projectId ?? null, approvalId: null };
  }

  private say(n: NoticeInput): Promise<void> { return bound(this.ms, "feed", () => this.deps.feed(n)); }

  private remember(key: string, n: NoticeInput): void {
    const texts = this.said.get(key) ?? new Set<string>();
    this.said.set(key, texts.add(textOf(n)));
  }

  /** Writes the notices that the last round under `key` did not hold; what is no longer true is forgotten, so it is said when it returns. */
  private async sayNew(key: string, notices: readonly NoticeInput[]): Promise<number> {
    const before = this.said.get(key) ?? new Set<string>();
    const now = new Set<string>();
    let errors = 0;
    for (const n of notices) {
      const text = textOf(n);
      if (!before.has(text) && !now.has(text)) { try { await this.say(n); } catch { errors++; continue; } }
      now.add(text);
    }
    if (now.size > 0) this.said.set(key, now); else this.said.delete(key);
    return errors;
  }
}
