// M3.1-c1-a-i (docs/modules/M3.1.md, decisions 1, 4, 8 and 9; section "Part c split"): the run lifecycle. It answers
// the four requests (`handle`) and runs each start's `sandboxPlan` through an injected Docker driver; the unix socket
// that carries the requests is c1-a-iii. The request and the catalogue are checked by the part-a functions, unchanged; the launcher adds only lifecycle.
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseRequest, readCatalogue, type Catalogue, type StartRequest } from "./schema.js";
import { checkImageConfig, sandboxPlan, type SandboxPlan } from "./plan.js";

/** One Docker call's outcome. `timeout` means the child was killed at its limit; nothing is retried. */
export interface DockerResult { code: number | null; stdout: string; timeout: boolean }
export type DockerRun = (argv: string[], timeoutMs: number) => Promise<DockerResult>;
/** The per-run key copy (decision 5): written before the proxy is created, removed after cleanup. */
export interface RunKeys { put(runId: string): Promise<void>; remove(runId: string): Promise<void> }
export interface LauncherLog { runId: string; event: string; reason?: string }
/** The run's clock: a monotonic `now` and the wall timer. Injectable so the deadline and the timer are tested directly. */
export interface LauncherClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}
const realClock: LauncherClock = {
  now: () => performance.now(),
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimer: (h) => { clearTimeout(h as NodeJS.Timeout); },
};
export interface LauncherOptions {
  catalogue: unknown;
  docker: DockerRun;
  keys: RunKeys;
  log: (e: LauncherLog) => void;
  /** Overrides for tests; the defaults are the contract's. */
  callTimeoutMs?: number;
  rmTimeoutMs?: number;
  clock?: LauncherClock;
  /** Ended runs kept for `status` and `list` (tests lower it). */
  maxEnded?: number;
}
/** `cleanup-failed`: a removal was not confirmed, so the run keeps its slot (design note "An end is confirmed, not assumed"). */
export type RunState = "preflight" | "steps" | "running" | "cleaning" | "cleanup-failed" | "ended";
export type Answer = Record<string, unknown> & { ok: boolean };

const CALL_MS = 30_000;
const RM_MS = 60_000;
/** Ended runs kept for `status` and `list`. */
const MAX_ENDED = 256;

/**
 * Design note "One owner per run": a run owns its state, and every way it ends (the sandbox exits, a step fails or
 * times out, the wall-clock limit, cancel) goes through one idempotent `end(reason)`. Cleanup runs exactly once, every
 * step in order, each one's result checked (an unconfirmed removal keeps the slot, `cleanup-failed`). The slot is freed
 * only after a confirmed cleanup, so a cleaning run still counts.
 *
 * Design note "Cleanup follows the step in flight" (pre-review c1): `end()` may come while a step is still running (a
 * `create`, the key copy). Cleanup first waits for that step to return (each is bounded by its call timeout), so it
 * never removes an object before the daemon has made it, and the key copy is removed whenever it was started.
 */
class Run {
  state: RunState = "preflight";
  reason: string | null = null;
  names: SandboxPlan["names"] | null = null;
  #cleanupArgv: string[][] = [];
  #ending: Promise<void> | null = null;
  #deadline = 0;
  #wallTimer: unknown = null;
  #onStarted: ((a: Answer) => void) | null = null;
  #keyStarted = false;
  /** The step in flight (a preflight or step call, or the key copy), never the sandbox's `docker wait`. */
  #step: Promise<unknown> | null = null;
  /**
   * Design note "A run's id is held until its key work settles" (Codex PR381-r1): every key copy and key removal of the
   * run, as started (not as bounded), until it settles. The run is retired (made prunable, so its id could be accepted
   * again) only once this set is empty, so a late copy or removal can never touch the key of a later run with the same id.
   */
  readonly #keyOps = new Set<Promise<unknown>>();
  #track<T>(p: Promise<T>): Promise<T> {
    this.#keyOps.add(p);
    const done = (): void => { this.#keyOps.delete(p); };
    p.then(done, done);
    return p;
  }
  /** True while any key copy or removal of the run is in flight. */
  get keyBusy(): boolean { return this.#keyOps.size > 0; }
  /** Resolves once no key work of the run is in flight, including a late removal started when a late copy settles. */
  async keyIdle(): Promise<void> {
    while (this.#keyOps.size > 0) await Promise.allSettled([...this.#keyOps]);
  }
  /** The key copy itself, which may outlive its timeout; cleanup removes the copy again once it settles. */
  #keyPut: Promise<unknown> | null = null;
  #keySettled = false;
  constructor(readonly runId: string, private readonly l: Launcher) {}

  /** Resolves with the start answer: once the sandbox has started, or when the run ends before that. */
  start(req: StartRequest, cat: Catalogue): Promise<Answer> {
    return new Promise((resolve) => {
      this.#onStarted = resolve;
      void this.#go(req, cat).catch(() => this.end("internal"));
    });
  }

  #answer(a: Answer): void {
    const f = this.#onStarted;
    this.#onStarted = null;
    if (f) f(a);
  }

  #overdue(): boolean { return this.l.clock.now() >= this.#deadline; }

  /** Runs one step as the run's step in flight, so cleanup can wait for it. */
  async #run<T>(p: Promise<T>): Promise<T> {
    this.#step = p;
    try { return await p; } finally { this.#step = null; }
  }

  async #go(req: StartRequest, cat: Catalogue): Promise<void> {
    let plan: SandboxPlan;
    let wallMinutes: number;
    try {
      plan = sandboxPlan(req, cat, randomBytes(32).toString("base64url"));
      wallMinutes = req.limits?.wallMinutes ?? cat.caps.wallMinutes;
    } catch {
      return this.end("bad_request");
    }
    this.names = plan.names;
    this.#cleanupArgv = plan.cleanup;
    // Decision 4: the wall clock covers the whole run. A monotonic deadline, checked before every step as well as timed
    // (design note "A deadline is checked, not only timed").
    this.#deadline = this.l.clock.now() + wallMinutes * 60_000;
    this.#wallTimer = this.l.clock.setTimer(() => void this.end("wall-clock"), wallMinutes * 60_000);
    // Preflight: every image passes before anything is created, so a refusal needs no cleanup.
    for (const p of plan.preflight) {
      if (this.#ending) return;
      if (this.#overdue()) return this.end("wall-clock");
      const r = await this.#run(this.l.call(p.argv));
      if (this.#ending) return;
      if (r.timeout) return this.end("timeout");
      if (r.code !== 0) return this.end("step-failed");
      try { checkImageConfig(r.stdout, p.container); } catch { return this.end("bad_image"); }
    }
    if (this.#ending) return;
    // Codex PR376-r1: the deadline is checked after the last preflight step too, so a late inspection copies no key.
    if (this.#overdue()) return this.end("wall-clock");
    this.state = "steps";
    this.#keyStarted = true;
    // Codex PR376-r2: the key copy is a step like any other, bounded by the call limit, so a source that never answers
    // cannot hold the run (and its cleanup, which waits for the step in flight) past it.
    const put = this.#track(Promise.resolve().then(() => this.l.keys.put(this.runId)));
    this.#keyPut = put;
    put.then(() => { this.#keySettled = true; }, () => { this.#keySettled = true; });
    let keyed: "ok" | "timeout";
    try { keyed = await this.#run(this.l.bounded(put.then(() => "ok" as const))); } catch { return this.end("key-failed"); }
    if (keyed === "timeout") return this.end("timeout");
    for (const argv of [...plan.steps, ["start", plan.names.sandbox]]) {
      if (this.#ending) return;
      if (this.#overdue()) return this.end("wall-clock");
      const r = await this.#run(this.l.call(argv));
      if (this.#ending) return;
      if (r.timeout) return this.end("timeout");
      if (r.code !== 0) return this.end("step-failed");
    }
    if (this.#ending) return;
    // Codex PR376-r1: and after the last step, so a `docker start` that returns after the deadline is not acknowledged.
    if (this.#overdue()) return this.end("wall-clock");
    this.state = "running";
    // A throwing log never ends a run that started (pre-review c1-a-i, low).
    try { this.l.log({ runId: this.runId, event: "started" }); } catch { /* best effort */ }
    this.#answer({ ok: true, runId: this.runId, names: { ...plan.names } });
    // The sandbox runs until it exits; `docker wait` is timed to the rest of the wall clock plus 1 s, so the wall timer
    // (which ends the run as `wall-clock`) normally fires first and the wait's own timeout is only a backstop.
    const left = Math.max(0, this.#deadline - this.l.clock.now());
    const w = await this.l.call(["wait", plan.names.sandbox], left + 1_000);
    if (this.#ending) return;
    if (w.timeout || this.#overdue()) return this.end("wall-clock");
    return this.end(w.code === 0 ? "exited" : "wait-failed");
  }

  end(reason: string): Promise<void> {
    if (this.#ending) return this.#ending;
    this.reason = reason;
    this.#ending = this.#cleanup();
    return this.#ending;
  }

  async #cleanup(): Promise<void> {
    // Design note "An end is confirmed, not assumed" (Codex PR376-r1): every removal must be confirmed (the docker call
    // exits 0; `rm -f` and `network rm -f` exit 0 for a missing object, and the key removal resolves). An unconfirmed one
    // (a non-zero exit, a timeout, a throw) leaves the run in `cleanup-failed` holding its slot, with one log line, so the
    // launcher never admits a run over the cap while a sandbox may still be running. Otherwise the slot is freed in
    // `finally` (pre-review c1 low), so a throwing log never holds it.
    let confirmed = true;
    try {
      if (this.#wallTimer !== null) this.l.clock.clearTimer(this.#wallTimer);
      const started = this.state !== "preflight";
      this.state = "cleaning";
      this.#answer({ ok: false, error: this.reason === "bad_request" ? "bad_request" : "start-failed", reason: this.reason });
      // "Cleanup follows the step in flight": wait for it to return before removing anything.
      if (this.#step) await this.#step.catch(() => undefined);
      if (started) {
        for (const argv of this.#cleanupArgv) {
          // Every step is still tried, in order, after a failed one.
          const r = await Promise.resolve().then(() => this.l.docker(argv, this.l.rmMs)).catch(() => null);
          if (r === null || r.timeout || r.code !== 0) confirmed = false;
        }
      }
      if (this.#keyStarted) {
        // The removal is bounded like the copy (pre-review r3, low), so a hung filesystem cannot hold cleanup or a cancel.
        const remove = (): Promise<boolean> =>
          this.l.bounded(this.#track(Promise.resolve().then(() => this.l.keys.remove(this.runId)))).then((v) => v !== "timeout", () => false);
        // Design note "A late copy's removal is decided before the first removal" (Codex PR376-r3): whether the copy is
        // still running is read before the first removal, since the copy can write and settle while that removal runs.
        const lateCopy = this.#keyPut !== null && !this.#keySettled;
        if (!(await remove())) confirmed = false;
        // A copy that outlived its timeout is removed again when it settles, so a late write never stays behind; a failed
        // late removal is logged (`key-remove-failed`) for the c2 sweep, since the run's end was already confirmed.
        if (lateCopy && this.#keyPut !== null) {
          const late = (): Promise<void> =>
            remove().then((ok) => {
              if (!ok) try { this.l.log({ runId: this.runId, event: "key-remove-failed", reason: this.reason ?? "unknown" }); } catch { /* best effort */ }
            });
          // The late removal is tracked from the moment it is scheduled (pre-review r2, medium), so a copy that settled
          // during the first removal still holds the id until its late removal has run.
          void this.#track(this.#keyPut.then(late, late));
        }
      }
    } catch {
      confirmed = false;
    } finally {
      if (confirmed) {
        this.state = "ended";
        try { this.l.log({ runId: this.runId, event: "ended", reason: this.reason ?? "unknown" }); } catch { /* a log failure never holds the slot */ }
        this.l.release(this);
      } else {
        this.state = "cleanup-failed";
        try { this.l.log({ runId: this.runId, event: "cleanup-failed", reason: this.reason ?? "unknown" }); } catch { /* the slot stays held either way */ }
      }
    }
  }
}

export class Launcher {
  readonly runs = new Map<string, Run>();
  readonly docker: DockerRun;
  readonly keys: RunKeys;
  readonly log: (e: LauncherLog) => void;
  readonly rmMs: number;
  readonly clock: LauncherClock;
  readonly #callMs: number;
  readonly #cat: Catalogue;
  #held = 0;
  readonly #ended: string[] = [];
  readonly #maxEnded: number;
  constructor(o: LauncherOptions) {
    this.#cat = readCatalogue(o.catalogue);
    this.docker = o.docker;
    this.keys = o.keys;
    this.log = o.log;
    this.#callMs = o.callTimeoutMs ?? CALL_MS;
    this.rmMs = o.rmTimeoutMs ?? RM_MS;
    this.clock = o.clock ?? realClock;
    this.#maxEnded = o.maxEnded ?? MAX_ENDED;
  }
  /** `p`, or "timeout" once the call limit passes (`p` itself is not stopped; a call's limit is real time, not the run's clock). */
  bounded<T>(p: Promise<T>, ms = this.#callMs): Promise<T | "timeout"> {
    return new Promise((resolve, reject) => {
      const h = setTimeout(() => resolve("timeout"), ms);
      p.then((v) => { clearTimeout(h); resolve(v); }, (e: unknown) => { clearTimeout(h); reject(e); });
    });
  }
  call(argv: string[], timeoutMs = this.#callMs): Promise<DockerResult> {
    // Design note "A driver is reached only through a promise" (Codex PR380-r2): the driver is invoked inside `then`, so
    // a driver that throws synchronously gives the same `{code: null}` as one that rejects.
    return Promise.resolve()
      .then(() => this.docker(argv, timeoutMs))
      .catch(() => ({ code: null, stdout: "", timeout: false }));
  }
  /**
   * Frees the run's slot. The ended run stays visible to `status` and `list`; only the newest `maxEnded` ended runs are
   * kept, so the map is bounded (an id seen before and pruned would be accepted again; run ids are fresh uuids). A run
   * joins that list only once its key work has settled (design note "A run's id is held until its key work settles"),
   * so a run whose late key work never settles is never pruned and its id is never reused.
   *
   * Design note "Key work holds the slot" (Codex PR381-r2): the slot is freed at the same moment, never before. A run
   * whose key work is still in flight is `ended` (its Docker objects are confirmed gone, so cancel succeeds) but keeps
   * counting against `caps.concurrent`. A sustained key stall is then bounded by the cap: later starts answer `busy`
   * instead of piling up retained runs and pending operations outside both the cap and `maxEnded`.
   */
  release(r: Run): void {
    const free = (): void => {
      this.#held -= 1;
      this.#ended.push(r.runId);
      while (this.#ended.length > this.#maxEnded) this.runs.delete(this.#ended.shift() as string);
    };
    // Synchronous when no key work is in flight, so a confirmed end with nothing pending frees its slot at once.
    if (r.keyBusy) void r.keyIdle().then(free);
    else free();
  }
  get held(): number { return this.#held; }

  async handle(raw: unknown): Promise<Answer> {
    let req;
    // Codex PR381-r1 (low): the request is copied to plain data first, so an accessor read twice cannot change a value
    // between its check and its use (a socket request is already plain JSON).
    try { req = parseRequest(JSON.parse(JSON.stringify(raw ?? null)) as unknown); } catch { return { ok: false, error: "bad_request" }; }
    if (req.op === "list") {
      return { ok: true, runs: [...this.runs.values()].map((r) => ({ runId: r.runId, state: r.state })) };
    }
    if (req.op === "status") {
      const r = this.runs.get(req.runId);
      return r ? { ok: true, runId: r.runId, state: r.state, reason: r.reason } : { ok: false, error: "unknown_run" };
    }
    if (req.op === "cancel") {
      const r = this.runs.get(req.runId);
      if (r && r.state !== "ended") await r.end("cancel");
      // Codex PR376-r1: success only once the run's end is confirmed.
      if (r && r.state === "cleanup-failed") return { ok: false, error: "cleanup-failed", runId: req.runId };
      return { ok: true, runId: req.runId };
    }
    if (this.runs.has(req.runId)) return { ok: false, error: "bad_request" };
    if (this.#held >= this.#cat.caps.concurrent) return { ok: false, error: "busy" };
    const run = new Run(req.runId, this);
    this.runs.set(req.runId, run);
    this.#held += 1;
    return run.start(req as StartRequest, this.#cat);
  }
}
