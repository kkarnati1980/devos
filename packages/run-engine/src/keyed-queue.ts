// M1.5 AT16 (docs/modules/M1.5.md; used by M3.4's review jobs): a queue whose jobs can come back later. The handler says
// per delivery whether the job is done, must be delivered again after a delay, or failed for good. Neither
// coming back, an unexpected error nor a crash of the worker fails a job, so it only leaves the queue by its handler's word.
import { DelayedError, Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import { deadline, type DeadLetter } from "./queue.js";

export interface KeyedJob<T> {
  id: string;
  /** The job's data as it is now: what `save` wrote in this or an earlier delivery included. */
  readonly data: Readonly<T>;
  /** 1 for the first delivery; every start counts, also one after a crash. */
  delivery: number;
  /** Merges these fields into the job's current data, durably: the next delivery carries them. */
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
  /** The delay after a handler threw anything but `UnrecoverableError` (default 2 minutes). */
  errorDeferMs?: number;
}

/** BullMQ fails a job after this many worker crashes (its default is 1). A crash says nothing about the job. */
const MAX_STALLED = 1_000;
/** An unexpected error says nothing about the job either: only `UnrecoverableError` ends it. */
const MAX_TRIES = 1_000_000;
const MAX_DEFER_MS = 24 * 3600_000;
const JOB = "job";

export class KeyedQueue<T extends object> {
  readonly queue: Queue;
  private worker: Worker | null = null;
  private readonly clients: Redis[] = [];
  private readonly ms: number;

  constructor(private readonly opts: KeyedQueueOptions) {
    this.ms = opts.opTimeoutMs ?? 10_000;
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
      jobId: id, attempts: MAX_TRIES, backoff: { type: "fixed", delay: this.opts.errorDeferMs ?? 120_000 }, removeOnComplete: 1000, removeOnFail: false,
    }), this.ms, "enqueue");
  }

  start(handler: (job: KeyedJob<T>) => Promise<Delivered>): Worker {
    if (this.worker) return this.worker;
    this.worker = new Worker(
      this.queue.name,
      async (job: Job, token?: string) => {
        let data = { ...(job.data as T) };
        const keyed: KeyedJob<T> = {
          id: String(job.id),
          get data() { return data; },
          delivery: job.attemptsStarted,
          save: async (fields) => {
            // `updateData` replaces the whole value, so it is given everything saved so far, not what the job started with.
            const next = { ...data, ...fields };
            await deadline(job.updateData(next), this.ms, "save");
            data = next;
          },
        };
        // Any throw but `UnrecoverableError`, one from Redis itself included, is BullMQ's ordinary retry after `errorDeferMs`.
        const out = await handler(keyed);
        if ("done" in out) return null;
        const wait = Number.isFinite(out.deferMs) ? Math.min(Math.max(Math.floor(out.deferMs), 0), MAX_DEFER_MS) : MAX_DEFER_MS;
        await deadline(job.moveToDelayed(Date.now() + wait, token), this.ms, "defer");
        throw new DelayedError();
      },
      {
        connection: this.client(),
        concurrency: this.opts.concurrency ?? 1,
        maxStalledCount: MAX_STALLED,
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

  /** KK's retry of one failed job: `change` gives the data it runs with. False when there is no such failed job. */
  async retryDead(id: string, change: (data: T) => T): Promise<boolean> {
    return deadline((async () => {
      const job = await this.queue.getJob(id);
      if (!job || !(await job.isFailed())) return false;
      await job.updateData(change({ ...(job.data as T) }));
      await job.retry("failed");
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
