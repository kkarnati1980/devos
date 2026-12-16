// M3.3-c2-b-2c (docs/modules/M3.3.md, decision 19; AT9e): the Tester's jobs in one process. A job runs a stored plan on one
// commit to its end: one at a time, never twice for the same commit, and asked again after a wait when it gave no result.
// What a test did is `runPlan`'s and the sandbox port's; nothing here judges a result.
import { testsOn, runPlan, type TestSandbox } from "./run-plan.js";
import type { EvidenceStore } from "./store.js";

export interface TestJob { projectId: string; projectSlug: string; sha: string; /** The stored plan's JSON text. */ plan: string }

export interface TesterJobsDeps {
  store: EvidenceStore;
  /** A new sandbox for one job (`installedSandbox`). */
  sandboxFor(job: Readonly<TestJob>): { sandbox: TestSandbox; close(): Promise<void> };
  /** Whether the project may still run code: false when it is paused, archived or purged. Read before every test. */
  mayRun(projectId: string): Promise<boolean>;
  /** Removes what earlier jobs left (`FolderRoot.sweep`); resolves the names that are still there. */
  sweep(): Promise<readonly string[]>;
  /** Fixed codes only. */
  log(e: { level: "info" | "warn"; msg: string; projectId?: string; reason?: string }): void;
  now?: () => number;
  /** How long a busy launcher is asked again within one job, and the wait between two questions (ms). */
  busyMs?: number;
  busyPollMs?: number;
}

/** `waiting`: the last job gave no result, and the next may start at `until`. `failures` counts them in a row. */
export type JobState = { state: "running" } | { state: "waiting"; until: number; failures: number; reason: string } | { state: "idle" };

export const FIRST_WAIT_MS = 60_000;
export const MAX_WAIT_MS = 60 * 60_000;
export const SWEEP_EVERY_MS = 60 * 60_000;
/** The most commits whose wait is remembered. */
const MAX_WAITS = 1_000;
/** A reason is a code of the port or the launcher; anything else is not repeated. */
const CODE_RE = /^[a-z0-9_-]{1,40}$/;

interface Wait { until: number; failures: number; reason: string }

export class TesterJobs {
  readonly #d: TesterJobsDeps;
  /** Queued and running jobs, by project and commit. */
  readonly #open = new Map<string, Promise<void>>();
  readonly #waits = new Map<string, Wait>();
  readonly #stop = new AbortController();
  #last: Promise<void> = Promise.resolve();
  #sweptAt = -Infinity;

  constructor(d: TesterJobsDeps) { this.#d = d; }

  /** Queues the job unless one for this commit is under way or its wait is not over; the answer is the state after that. */
  start(job: TestJob): JobState {
    const now = this.state(job.projectId, job.sha);
    if (this.#stop.signal.aborted || now.state === "running" || (now.state === "waiting" && now.until > this.#now())) return now;
    const key = keyOf(job.projectId, job.sha);
    const own = Object.freeze({ ...job });
    const done = this.#last.then(() => this.#one(key, own)).finally(() => { this.#open.delete(key); });
    this.#open.set(key, done);
    this.#last = done;
    return { state: "running" };
  }

  state(projectId: string, sha: string): JobState {
    const key = keyOf(projectId, sha);
    if (this.#open.has(key)) return { state: "running" };
    const w = this.#waits.get(key);
    return w === undefined ? { state: "idle" } : { state: "waiting", ...w };
  }

  /** Ends the running test without a result, starts nothing more, and resolves when every job has ended. */
  async stop(): Promise<void> {
    this.#stop.abort();
    await this.#last;
  }

  #now(): number { return (this.#d.now ?? Date.now)(); }

  /** Never rejects: the next job waits for it. */
  async #one(key: string, job: Readonly<TestJob>): Promise<void> {
    const signal = this.#stop.signal;
    if (signal.aborted) return;
    let reason: string;
    try {
      await this.#sweep();
      const box = this.#d.sandboxFor(job);
      try {
        const r = await runPlan(job, { store: this.#d.store, sandbox: this.#guarded(job, box.sandbox), signal });
        if (r.status === "done") {
          this.#waits.delete(key);
          this.#d.log({ level: "info", msg: "tester-done", projectId: job.projectId });
          return;
        }
        reason = CODE_RE.test(r.reason) ? r.reason : "unknown";
      } finally { await box.close().catch(() => undefined); }
    } catch { reason = "job-failed"; } // a store that is down, or a job that is not one: the error's text may quote either
    if (signal.aborted) return;
    const failures = (this.#waits.get(key)?.failures ?? 0) + 1;
    this.#waits.delete(key); // so the order of the map is the order of the last failures
    this.#waits.set(key, { failures, reason, until: this.#now() + Math.min(FIRST_WAIT_MS * 2 ** (failures - 1), MAX_WAIT_MS) });
    if (this.#waits.size > MAX_WAITS) this.#waits.delete(this.#waits.keys().next().value as string);
    this.#d.log({ level: "warn", msg: "tester-no-result", projectId: job.projectId, reason });
  }

  /** The job's sandbox, for a project that may still run code, and patient while the Builder's runs hold every place. */
  #guarded(job: Readonly<TestJob>, sandbox: TestSandbox): TestSandbox {
    return async (sha, entry, signal) => {
      const until = performance.now() + (this.#d.busyMs ?? 30 * 60_000);
      for (;;) {
        if (!(await this.#d.mayRun(job.projectId))) return { kind: "no_result", reason: "project-stopped" };
        const end = await sandbox(sha, entry, signal);
        if (end.kind === "ended" || end.reason !== "busy" || performance.now() >= until) return end;
        await pause(this.#d.busyPollMs ?? 15_000, signal);
        if (signal?.aborted) return { kind: "no_result", reason: "cancelled" };
      }
    };
  }

  async #sweep(): Promise<void> {
    if (this.#now() - this.#sweptAt < SWEEP_EVERY_MS) return;
    this.#sweptAt = this.#now();
    const left = await this.#d.sweep().catch(() => null);
    if (left === null || left.length > 0) this.#d.log({ level: "warn", msg: "tester-sweep-incomplete" });
  }
}

/** What M3.5's `evidence(sha).tests` asks (its state `running` included). One failed test is `red`, also while others run. */
export async function testsState(jobs: TesterJobs, store: EvidenceStore, projectId: string, sha: string, plan: string): Promise<"none" | "running" | "red" | "green"> {
  // Read first: a job that ends between the two questions has stored its last row, so `none` is never said of a finished one.
  const running = jobs.state(projectId, sha).state === "running";
  const stored = testsOn(sha, plan, await store.evidenceOn(projectId, sha));
  return stored === "none" && running ? "running" : stored;
}

const keyOf = (projectId: string, sha: string): string => `${projectId}:${sha}`;

/** Resolves after `ms`, or at once when the job is stopped. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
