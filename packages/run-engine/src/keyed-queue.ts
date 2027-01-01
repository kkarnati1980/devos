// M1.5 AT17 (docs/modules/M1.5.md; used by M3.4's review jobs): a queue whose jobs can come back later. The handler says
// per delivery whether the job is done, must be delivered again after a delay, or failed for good. Neither
// coming back, an unexpected error nor a crash of the worker fails a job, so it only leaves the queue by its handler's word.
import { DelayedError, Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import { backoffDelay, deadline, type DeadLetter } from "./queue.js";

export interface KeyedJob<T> {
  id: string;
  /** The job's data as it is now: what `save` wrote in this or an earlier delivery included. */
  readonly data: Readonly<T>;
  /** 1 for the first delivery; every start counts, also one after a crash. */
  delivery: number;
  /**
   * Merges these fields into the job's current data, durably: the next delivery carries them. Rejects, writing nothing,
   * once this delivery has lost the job to another worker. Fields whose save failed are
   * written again by the next save, and once more before a deferral.
   */
  save(fields: Partial<T>): Promise<void>;
}

/** What one delivery decided. A failure for good is thrown as BullMQ's `UnrecoverableError` (M1.5's `settleOutcome`). */
export type Delivered = { done: true } | { deferMs: number };

export interface KeyedQueueOptions {
  redisUrl: string;
  name: string;
  concurrency?: number;
  /** Deadline for each Redis operation (ms, default 10 s; ADR-0011). */
  opTimeoutMs?: number;
  lockDurationMs?: number;
  stalledIntervalMs?: number;
  /**
   * The base of the delay after a handler threw anything but `UnrecoverableError` (default 2 minutes): exponential per
   * error, with full jitter, capped at ERROR_DEFER_MAX_MS (ADR-0011 §9, Codex PR552-r1).
   */
  errorDeferMs?: number;
}

/**
 * BullMQ fails a job after this many worker crashes, counted over the job's whole life (its default is 1). A crash says
 * nothing about the job.
 */
const MAX_STALLED = Number.MAX_SAFE_INTEGER;
/**
 * An unexpected error says nothing about the job either: only `UnrecoverableError` ends it. BullMQ needs a finite number,
 * so this is the largest it can count to; at one try a second it is never reached (Codex PR552-r1).
 */
const MAX_TRIES = Number.MAX_SAFE_INTEGER;
/** The longest delay after an unexpected error. */
export const ERROR_DEFER_MAX_MS = 30 * 60_000;
const MAX_DEFER_MS = 24 * 3600_000;
const JOB = "job";
/** Writes the job's data only while this delivery still holds the job's lock (BullMQ's own `updateData` does not ask). */
const SAVE = 'if redis.call("GET", KEYS[2]) ~= ARGV[1] then return 0 end redis.call("HSET", KEYS[1], "data", ARGV[2]) return 1';

export class KeyedQueue<T extends object> {
  readonly queue: Queue;
  private worker: Worker | null = null;
  private readonly clients: Redis[] = [];
  private readonly ms: number;
  private readonly redis: Redis;

  constructor(private readonly opts: KeyedQueueOptions) {
    this.ms = opts.opTimeoutMs ?? 10_000;
    this.redis = this.client();
    this.redis.on("error", () => {}); // each call has its own deadline and rejects by itself
    this.queue = new Queue(opts.name, { connection: this.client() });
  }

  private client(): Redis {
    const c = new Redis(this.opts.redisUrl, { maxRetriesPerRequest: null, connectTimeout: 10_000 });
    this.clients.push(c);
    return c;
  }

  /** Adds the job. While the queue knows a job with this id, in any state, nothing changes: one id is one job. */
  async add(id: string, data: T): Promise<void> {
    await deadline(this.queue.add(JOB, data, {
      jobId: id, attempts: MAX_TRIES, backoff: { type: "custom" }, removeOnComplete: 1000, removeOnFail: false,
      stackTraceLimit: 5, // with this many tries, one stack per throw would grow the job without end
    }), this.ms, "enqueue");
  }

  start(handler: (job: KeyedJob<T>) => Promise<Delivered>): Worker {
    if (this.worker) return this.worker;
    this.worker = new Worker(
      this.queue.name,
      async (job: Job, token?: string) => {
        let data = { ...(job.data as T) };
        // Everything saved in this delivery, failed saves included: a save that timed out may still land, so the next one
        // must carry its fields. Saves are written one after another, each with the whole value.
        let wanted = data;
        let last: Promise<unknown> = Promise.resolve();
        const keyed: KeyedJob<T> = {
          id: String(job.id),
          get data() { return data; },
          delivery: job.attemptsStarted,
          // Not async: the promise returned is the one caught below, so a save nobody awaited never ends the process.
          save: (fields) => {
            const next = { ...wanted, ...fields };
            let json: string;
            // A value JSON refuses is refused here and spoils no later save.
            try { json = JSON.stringify(next); } catch (e) {
              const refused = Promise.reject(e);
              refused.catch(() => {});
              return refused;
            }
            wanted = next;
            const mine = last.then(async () => {
              const key = this.queue.toKey(String(job.id));
              const held = await deadline(this.redis.eval(SAVE, 2, key, `${key}:lock`, token ?? "", json), this.ms, "save");
              if (held !== 1) throw new Error("queue-save-lock-lost");
              data = next;
            });
            last = mine.catch(() => {});
            return mine;
          },
        };
        // Any throw but `UnrecoverableError`, one from Redis itself included, is BullMQ's ordinary retry after the jittered backoff.
        const out = await handler(keyed);
        if ("done" in out) return null;
        // Saves the handler did not await are finished, and one that failed is tried once more, while the lock is held.
        await last;
        if (data !== wanted) await keyed.save({}).catch(() => {});
        const wait = Number.isFinite(out.deferMs) ? Math.min(Math.max(Math.floor(out.deferMs), 0), MAX_DEFER_MS) : MAX_DEFER_MS;
        await deadline(job.moveToDelayed(Date.now() + wait, token), this.ms, "defer");
        throw new DelayedError();
      },
      {
        connection: this.client(),
        concurrency: this.opts.concurrency ?? 1,
        maxStalledCount: MAX_STALLED,
        // Exponential with full jitter, so jobs that met the same outage do not come back together (ADR-0011 §9).
        settings: { backoffStrategy: (attemptsMade: number) => Math.max(1, backoffDelay(attemptsMade, { baseMs: this.opts.errorDeferMs ?? 120_000, maxMs: ERROR_DEFER_MAX_MS })) },
        ...(this.opts.lockDurationMs ? { lockDuration: this.opts.lockDurationMs } : {}),
        ...(this.opts.stalledIntervalMs ? { stalledInterval: this.opts.stalledIntervalMs } : {}),
      },
    );
    return this.worker;
  }

  /** The jobs that failed for good. `runId` is the data's, when it has one. */
  async deadLetters(limit = 100): Promise<DeadLetter[]> {
    const jobs = await deadline(this.queue.getFailed(0, Math.max(0, limit - 1)), this.ms, "dead-letters");
    return jobs.map((j) => ({
      jobId: String(j.id),
      runId: String((j.data as { runId?: unknown } | null)?.runId ?? ""),
      reason: String(j.failedReason ?? "").slice(0, 200),
      attemptsMade: j.attemptsMade,
      failedAt: j.finishedOn ?? null,
    }));
  }

  /**
   * KK's retry of one failed job: `change` gives the data it runs with, and its next delivery is delivery 1 again. False
   * when there is no such failed job.
   */
  async retryDead(id: string, change: (data: T) => T): Promise<boolean> {
    return deadline((async () => {
      const job = await this.queue.getJob(id);
      if (!job || !(await job.isFailed())) return false;
      await job.updateData(change({ ...(job.data as T) }));
      // Both counters restart: the handler counts deliveries from this retry (M3.4 c2-b-2b-3b-i).
      await job.retry("failed", { resetAttemptsMade: true, resetAttemptsStarted: true });
      return true;
    })(), this.ms, "retry");
  }

  async close(): Promise<void> {
    try {
      await deadline((async () => { await this.worker?.close(); await this.queue.close(); })(), this.ms, "close");
    } finally {
      for (const c of this.clients) c.disconnect();
    }
  }
}
