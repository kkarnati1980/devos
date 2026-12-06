// M3.1-c1 (docs/modules/M3.1.md, decisions 1, 4, 8 and 9; section "Part c split"): the launcher core. It serves the
// four requests on a unix socket and runs each start's `sandboxPlan` through an injected Docker driver. The request
// and the catalogue are checked by the part-a functions, unchanged; the launcher adds only lifecycle.
import net from "node:net";
import { spawn } from "node:child_process";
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
  requestIdleMs?: number;
  clock?: LauncherClock;
}
/** `cleanup-failed`: a removal was not confirmed, so the run keeps its slot (design note "An end is confirmed, not assumed"). */
export type RunState = "preflight" | "steps" | "running" | "cleaning" | "cleanup-failed" | "ended";
type Answer = Record<string, unknown> & { ok: boolean };

const CALL_MS = 30_000;
const RM_MS = 60_000;
const REQUEST_IDLE_MS = 5_000;
const MAX_REQUEST = 4096;
const MAX_OUTPUT = 64 * 1024;
/** Ended runs kept for `status` and `list`. */
const MAX_ENDED = 256;

/**
 * The default driver: the `docker` binary with an argv array (no shell), a per-call timeout and capped output.
 * Design note "A timeout ends the call" (pre-review c1): the child runs in its own process group, and at the timeout the
 * whole group is killed and the call settles at once. Waiting for `close` instead would wait for any grandchild that still
 * holds the output pipe, so a timed-out call could outlive its limit.
 */
export function dockerCli(bin = "docker"): DockerRun {
  return (argv, timeoutMs) => new Promise((resolve) => {
    let settled = false;
    const settle = (r: DockerResult): void => { if (!settled) { settled = true; clearTimeout(t); resolve(r); } };
    const child = spawn(bin, argv, { stdio: ["ignore", "pipe", "ignore"], detached: true, env: { PATH: "/usr/local/bin:/usr/bin:/bin" } });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d: string) => { if (out.length < MAX_OUTPUT) out += d.slice(0, MAX_OUTPUT - out.length); });
    child.stdout.on("error", () => undefined);
    const t = setTimeout(() => {
      try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      child.stdout.destroy();
      settle({ code: null, stdout: out, timeout: true });
    }, timeoutMs);
    child.on("error", () => settle({ code: null, stdout: "", timeout: false }));
    child.on("close", (code) => settle({ code, stdout: out, timeout: false }));
  });
}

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
    try { await this.#run(this.l.keys.put(this.runId)); } catch { return this.end("key-failed"); }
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
    this.l.log({ runId: this.runId, event: "started" });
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
        const ok = await Promise.resolve().then(() => this.l.keys.remove(this.runId)).then(() => true, () => false);
        if (!ok) confirmed = false;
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
  readonly #idleMs: number;
  readonly #cat: Catalogue;
  #held = 0;
  readonly #ended: string[] = [];
  constructor(o: LauncherOptions) {
    this.#cat = readCatalogue(o.catalogue);
    this.docker = o.docker;
    this.keys = o.keys;
    this.log = o.log;
    this.#callMs = o.callTimeoutMs ?? CALL_MS;
    this.rmMs = o.rmTimeoutMs ?? RM_MS;
    this.#idleMs = o.requestIdleMs ?? REQUEST_IDLE_MS;
    this.clock = o.clock ?? realClock;
  }
  call(argv: string[], timeoutMs = this.#callMs): Promise<DockerResult> {
    return this.docker(argv, timeoutMs).catch(() => ({ code: null, stdout: "", timeout: false }));
  }
  /**
   * Frees the run's slot. The ended run stays visible to `status` and `list`; only the newest `MAX_ENDED` ended runs are
   * kept, so the map is bounded (an id seen before and pruned would be accepted again; run ids are fresh uuids).
   */
  release(r: Run): void {
    this.#held -= 1;
    this.#ended.push(r.runId);
    while (this.#ended.length > MAX_ENDED) this.runs.delete(this.#ended.shift() as string);
  }
  get held(): number { return this.#held; }

  async handle(raw: unknown): Promise<Answer> {
    let req;
    try { req = parseRequest(raw); } catch { return { ok: false, error: "bad_request" }; }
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

  /** One JSON request per connection, newline-terminated, at most 4 KiB, idle-timed; one answer, then close. */
  server(): net.Server {
    // Codex PR376-r1: half-open allowed, so a client that sends its request and then ends its side still gets the answer.
    return net.createServer({ allowHalfOpen: true }, (sock) => {
      let buf = Buffer.alloc(0);
      let done = false;
      sock.setTimeout(this.#idleMs, () => sock.destroy());
      const reply = (a: Answer): void => {
        if (sock.destroyed) return;
        sock.end(`${JSON.stringify(a)}\n`);
      };
      sock.on("error", () => sock.destroy());
      // A client that ends its side before a whole request is refused (with half-open allowed, Node no longer ends ours).
      sock.on("end", () => { if (!done) { done = true; reply({ ok: false, error: "bad_request" }); } });
      // The 4 KiB cap counts bytes (pre-review c1), not UTF-16 units.
      sock.on("data", (d: Buffer) => {
        if (done) return;
        buf = Buffer.concat([buf, d]);
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          if (buf.length > MAX_REQUEST) { done = true; reply({ ok: false, error: "bad_request" }); }
          return;
        }
        done = true;
        if (nl > MAX_REQUEST) return reply({ ok: false, error: "bad_request" });
        let v: unknown;
        try { v = JSON.parse(buf.subarray(0, nl).toString("utf8")); } catch { return reply({ ok: false, error: "bad_request" }); }
        buf = Buffer.alloc(0);
        // The answer may wait for a whole start; the connection is not idle-timed while the launcher works on it.
        sock.setTimeout(0);
        void this.handle(v).then(reply, () => reply({ ok: false, error: "internal" }));
      });
    });
  }
}

/**
 * Decision 5: the per-run key copy at `<root>/<runId>/model-key`, owned 1000:1000 (the proxy's user) with mode 0400, in a
 * root-owned directory of mode 0711 (Codex PR376-r1): uid 1000 can reach the file but not list or change the directory.
 * The file is created exclusively, written and chowned through its own file descriptor, never by path, so nothing can
 * swap the entry in between. The run id is a checked uuid, so the path never leaves the root. The key is never logged.
 */
export function fileKeys(source: string, root: string, owner: { uid: number; gid: number } = { uid: 1000, gid: 1000 }): RunKeys {
  const dir = (runId: string): string => `${root}/${runId}`;
  return {
    async put(runId) {
      const { readFile, mkdir, chmod, open, rm } = await import("node:fs/promises");
      let key: Buffer | null = null;
      try {
        key = await readFile(source);
        await mkdir(dir(runId), { mode: 0o711 });
        await chmod(dir(runId), 0o711); // the mode is exact whatever the umask
        const fh = await open(`${dir(runId)}/model-key`, "wx", 0o400);
        try {
          await fh.writeFile(key);
          await fh.chown(owner.uid, owner.gid);
        } finally {
          await fh.close();
        }
      } catch (e) {
        // A copy that fails half-way removes what it wrote (pre-review c1); the launcher's cleanup removes it again.
        await rm(dir(runId), { recursive: true, force: true }).catch(() => undefined);
        throw e;
      } finally {
        key?.fill(0);
      }
    },
    async remove(runId) {
      const { rm } = await import("node:fs/promises");
      await rm(dir(runId), { recursive: true, force: true });
    },
  };
}
