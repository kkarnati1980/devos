// M3.1-c1-a (docs/modules/M3.1.md, decisions 1, 4, 8 and 9; section "Part c split"): the run lifecycle. It answers
// the four requests (`handle`) and runs each start's `sandboxPlan` through an injected Docker driver; the unix socket
// that carries the requests is c1-a-iii. The request and the catalogue are checked by the part-a functions, unchanged; the launcher adds only lifecycle.
import net from "node:net";
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { parseRequest, readCatalogue, UUID as UUID_SHARED, type Catalogue, type StartRequest } from "./schema.js";
import { checkImageConfig, sandboxPlan, type SandboxPlan } from "./plan.js";

/** One Docker call's outcome. `timeout` means the child was killed at its limit; nothing is retried. */
export interface DockerResult { code: number | null; stdout: string; timeout: boolean }
/**
 * `env` (design note "Secrets reach Docker by name, never by value"): the values of the step's `-e NAME` arguments,
 * which the driver puts in the Docker CLI's environment, never in its argv. Absent for every call that names none.
 */
export type DockerRun = (argv: string[], timeoutMs: number, env?: Readonly<Record<string, string>>) => Promise<DockerResult>;
/** The per-run key copy (decision 5): written before the proxy is created, removed after cleanup. */
export interface RunKeys { put(runId: string): Promise<void>; remove(runId: string): Promise<void> }
export interface LauncherLog { runId: string; event: string; reason?: string; /** The restart sweep names the object that blocks a start. */ object?: string }
/** The run's clock: a monotonic `now` and the wall timer. Injectable so the deadline and the timer are tested directly. */
export interface LauncherClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}
// Codex PR386-r3 (low): malformed UTF-8 is refused; a leading BOM is kept (so refused by JSON.parse), as before.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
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
  /** A socket request must arrive whole within this many ms of the last byte (default 5 s). */
  requestIdleMs?: number;
  /** Design note "A step's end is the daemon's, not the CLI's": the label checks after a timed-out step. */
  settleChecks?: number;
  settleMs?: number;
  clock?: LauncherClock;
  /** Ended runs kept for `status` and `list` (tests lower it). */
  maxEnded?: number;
  /** How many cancelled ids that no run had are remembered (design note "A cancelled id never starts"). */
  maxCancelled?: number;
  /** The host's wall clock in ms since the epoch, compared with Docker's `Created` times by the sweep (AT9). */
  wallNow?: () => number;
  /** The sweep's listing driver: the host gives it a larger output cap (design note "A sweep is one bounded pass…"). */
  sweepDocker?: DockerRun;
  /** Each kind's share of a sweep on the launcher's clock (default 3 minutes, so a sweep ends inside the 10-minute interval). */
  sweepBudgetMs?: number;
  /** A socket request must arrive whole within this many ms of the connection (default 10 s; design note "A request has a whole-time limit"). */
  requestTotalMs?: number;
  /** Open socket connections at most (default 16); the server drops a connection beyond it at once. */
  maxConnections?: number;
}
/**
 * Design note "A result is proved, not presumed" (Codex PR383-r2): a cleanup call confirms anything only with a result of
 * exactly the driver's shape, `timeout === false`, `code === 0` and a string `stdout`. A missing or non-boolean `timeout`,
 * any other code or a non-string `stdout` is unconfirmed, never success by default.
 */
/**
 * One read of a driver result (Codex PR384-r2, low): its three fields are read once, together, and judged from that read
 * alone. `ok` is the proved shape above; otherwise `timeout` is whether that same read found `timeout === true`. No exit
 * code is kept (Codex PR385-r1): a result that is not proved is never a known end, whatever its code (design note "An
 * unknown end is held, not guessed").
 */
type Judged = { ok: true; stdout: string } | { ok: false; timeout: boolean };
function judge(r: unknown): Judged {
  try {
    if (typeof r !== "object" || r === null) return { ok: false, timeout: false };
    const { timeout, code, stdout } = r as { timeout?: unknown; code?: unknown; stdout?: unknown };
    if (timeout === false && code === 0 && typeof stdout === "string") return { ok: true, stdout };
    return { ok: false, timeout: timeout === true };
  } catch {
    return { ok: false, timeout: false };
  }
}
function proved(r: unknown): { stdout: string } | null {
  const j = judge(r);
  return j.ok ? { stdout: j.stdout } : null;
}

/** `cleanup-failed`: a removal was not confirmed, so the run keeps its slot (design note "An end is confirmed, not assumed"). */
export const LIVE_STATES = ["preflight", "steps", "running"] as const;
/** The other states follow a run's end, so a run in one of them has a reason, and a live one has none. */
export const RUN_STATES = [...LIVE_STATES, "cleaning", "cleanup-failed", "ended"] as const;
export type RunState = (typeof RUN_STATES)[number];
/** Every reason a run can end for: before its sandbox started (a `start` is then refused with it), and after. */
export const START_END_REASONS = ["bad_request", "bad_image", "cancel", "internal", "key-failed", "step-failed", "timeout", "wall-clock"] as const;
export const END_REASONS = [...START_END_REASONS, "exited", "wait-failed"] as const;
/**
 * Design note "A reason fixes the states it can have" (Codex PR525-r4): a run refused for one of these ends in preflight,
 * before any key or Docker object exists, so its cleanup has nothing to wait for or remove and its end is confirmed at
 * once. A run with one of these reasons is therefore only ever `ended`, never `cleaning` or `cleanup-failed`.
 */
export const PREFLIGHT_REASONS = ["bad_request", "bad_image"] as const satisfies readonly (typeof START_END_REASONS)[number][];
export type EndReason = (typeof END_REASONS)[number];
interface RefusalShape { readonly must?: readonly string[]; readonly may?: readonly string[]; readonly reasons?: readonly EndReason[] }
/** Every refusal of each question, with the fields it has besides `ok` and `error`. The client accepts these only. */
export const REFUSALS = {
  start: { cancelled: {}, bad_request: { may: ["reason"], reasons: ["bad_request"] }, busy: {}, "start-failed": { must: ["reason"], reasons: START_END_REASONS.filter((r) => r !== "bad_request") }, internal: {} },
  status: { unknown_run: {}, internal: {} },
  list: { internal: {} },
  cancel: { cancel_pending: { must: ["runId"] }, "cleanup-failed": { must: ["runId"] }, internal: {} },
} as const satisfies Record<string, Record<string, RefusalShape>>;
type RefusalOf<T> = { [K in keyof T]: keyof T[K] }[keyof T];
/** The compiler keeps every refusal to a code of these tables; which question it belongs to, and its fields, the client and its tests check. */
export type Answer = Record<string, unknown> & ({ ok: true } | { ok: false; error: RefusalOf<typeof REFUSALS> });
export type { RefusalShape };

const CALL_MS = 30_000;
const RM_MS = 60_000;
const REQUEST_IDLE_MS = 5_000;
const MAX_REQUEST = 4096;
// DEVOS-290 c2-b (c1 pre-review, low): a request must arrive whole within 10 s of the connection, however it is dripped,
// and at most 16 connections are open at once (2 starts and their cancels, plus status and list, fit well inside).
const REQUEST_TOTAL_MS = 10_000;
const MAX_CONNECTIONS = 16;
/** Node's largest timer delay; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;
/** The launcher's own backstop on a driver call runs this long past the limit it gives the driver. */
const CALL_MARGIN_MS = 1_000;
/** A limit override in whole ms: unset gives the default; anything but a number gives NaN, which the checks refuse. */
const wholeMs = (v: unknown, d: number): number => (v === undefined ? d : typeof v === "number" ? Math.floor(v) : Number.NaN);
/** Label checks after a timed-out step, and the wait between them (10 s in all, inside the 60 s rm limit). */
const SETTLE_CHECKS = 3;
const SETTLE_MS = 5_000;
/** Ended runs kept for `status` and `list`. */
const MAX_ENDED = 256;
/** Cancelled ids that no run had: about 0.5 MB when full. */
const MAX_CANCELLED = 4_096;
/** Decision 8: the sweep runs on start and every 10 minutes, and removes what is older than the cap plus 5 minutes. */
const SWEEP_EVERY_MS = 10 * 60_000;
const SWEEP_GRACE_MS = 5 * 60_000;
/**
 * Each kind's share of a sweep (Codex PR390-r1). No call is started that could not finish inside it, so the containers
 * and the networks take at most 3 minutes each; with the held runs' reclaim (at most `caps.concurrent` ≤ 2 runs of about
 * 91 s at the defaults), a sweep ends inside the 10-minute interval.
 */
const SWEEP_BUDGET_MS = 3 * 60_000;
/** A private copy (the PR342-r2 convention). */
const UUID = new RegExp(UUID_SHARED.source);
const LABEL = "io.devos.sandbox.run";
/**
 * The sweep's two kinds. `inspect` prints `<full id> <run label> <JSON created time>` for one object; `{{json .Created}}`
 * gives RFC 3339 for both kinds (a network's `Created` is a Go time, whose plain form is not RFC 3339).
 */
const SWEEP_KINDS = [
  { kind: "container", list: ["ps", "-a", "-q", "--no-trunc", "--filter", `label=${LABEL}`],
    inspect: ["inspect", "--type", "container", "--format", `{{.Id}} {{index .Config.Labels "${LABEL}"}} {{json .Created}}`], rm: ["rm", "-f"] },
  { kind: "network", list: ["network", "ls", "-q", "--no-trunc", "--filter", `label=${LABEL}`],
    inspect: ["network", "inspect", "--format", `{{.Id}} {{index .Labels "${LABEL}"}} {{json .Created}}`], rm: ["network", "rm", "-f"] },
] as const;
const HEX64 = /^[0-9a-f]{64}$/;
/**
 * Design note "A listing is read up to its last whole line" (Codex PR389-r2): a listing cut at the driver's output cap can
 * end in a cut id. Only newline-terminated lines are ids; an unterminated last line is dropped (`cut`), never read as an
 * id and never a reason to skip the whole listing. A whole line that is not a full id still fails the listing (`null`).
 */
function listingIds(out: string): { ids: string[]; cut: boolean } | null {
  if (out === "") return { ids: [], cut: false };
  const lines = out.split("\n");
  const cut = lines.pop() !== "";
  return lines.every((x) => HEX64.test(x)) ? { ids: lines, cut } : null;
}

/** One object's inspection, proved: its own full id, a uuid run label and a parseable creation time; else null. */
function inspected(line: string | null, id: string): { runId: string; created: number } | null {
  const m = line === null ? null : /^([0-9a-f]{64}) (\S+) "([^"]+)"$/.exec(line.trim());
  const created = m ? Date.parse(m[3] as string) : Number.NaN;
  if (!m || m[1] !== id || !UUID.test(m[2] as string) || !Number.isFinite(created)) return null;
  return { runId: m[2] as string, created };
}

/** What the restart sweep needs: the two Docker drivers and the log. Nothing from the catalogue (Codex PR391-r4). */
export interface RestartSweepDeps {
  docker: DockerRun;
  /** The listing driver (a larger output cap, `SWEEP_LISTING_OUTPUT`). */
  sweepDocker: DockerRun;
  log: (e: LauncherLog) => void;
  callMs?: number;
  rmMs?: number;
}

/**
 * Decision 8's "launcher restart" (design note "Restart cleanup needs nothing and reaches everything", Codex PR391-r4):
 * the sweep the entry point runs before anything else, before the catalogue is read. The new process holds no run and the
 * unit runs one instance, so every labelled container and network is an orphan of the previous process and is removed
 * whatever its age. It needs no catalogue (a missing or broken catalogue can never keep an orphan running) and it has no
 * time share: every listed object is inspected and removed, each call bounded by its own limit, so a failing object
 * never stops the ones after it, on this start or any later one. Every other rule of the sweep holds: listed by label
 * only, each object removed by its full id only after its own inspection proved it. Any failure is counted; the entry
 * point then does not serve.
 */
export async function restartSweep(deps: RestartSweepDeps): Promise<{ removed: string[]; failed: number }> {
  const limit = (v: unknown, d: number): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= MAX_TIMER_MS - CALL_MARGIN_MS ? v : d);
  const callMs = limit(deps.callMs, CALL_MS);
  const rmMs = limit(deps.rmMs, RM_MS);
  const out = { removed: [] as string[], failed: 0 };
  const fail = (reason: string, id = "-"): void => {
    out.failed += 1;
    try { deps.log({ runId: "-", event: "sweep-failed", reason, object: id }); } catch { /* best effort */ }
  };
  const ask = (argv: readonly string[], ms: number, driver: DockerRun): Promise<string | null> => new Promise((resolve) => {
    const h = setTimeout(() => resolve(null), ms + CALL_MARGIN_MS);
    Promise.resolve().then(() => driver([...argv], ms)).then((r) => { clearTimeout(h); resolve(proved(r)?.stdout ?? null); }, () => { clearTimeout(h); resolve(null); });
  });
  for (const k of SWEEP_KINDS) {
    const listed = await ask(k.list, callMs, deps.sweepDocker);
    const got = listed === null ? null : listingIds(listed);
    if (got === null) { fail(`${k.kind}-list`); continue; }
    if (got.cut) fail(`${k.kind}-list-cut`);
    for (const id of [...new Set(got.ids)].sort()) {
      const ok = inspected(await ask([...k.inspect, id], callMs, deps.docker), id);
      if (!ok) { fail(`${k.kind}-inspect`, id); continue; }
      if ((await ask([...k.rm, id], rmMs, deps.docker)) === null) { fail(`${k.kind}-rm`, id); continue; }
      out.removed.push(id);
      try { deps.log({ runId: ok.runId, event: "swept", reason: k.kind }); } catch { /* best effort */ }
    }
  }
  return out;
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
  reason: EndReason | null = null;
  /** The sandbox's own exit code as `docker wait` printed it, only for a run that ended as `exited` (AT15c). */
  exitCode: number | null = null;
  names: SandboxPlan["names"] | null = null;
  #cleanupArgv: string[][] = [];
  #ending: Promise<void> | null = null;
  #deadline = 0;
  #wallTimer: unknown = null;
  #onStarted: ((a: Answer) => void) | null = null;
  #keyStarted = false;
  /** The step in flight (a preflight or step call, or the key copy), never the sandbox's `docker wait`. */
  #step: Promise<unknown> | null = null;
  /** A Docker step's end is unknown (a timeout, no exit code, a non-zero exit or a throw): the daemon may still finish
   * what the CLI asked for, so cleanup re-checks by label. After the key copy starts, such a step is also indeterminate
   * and holds the run's slot (below). */
  #unsure = false;
  /**
   * Design note "An unknown end is held, not guessed" (Codex PR384-r3, PR385-r1): a step that can create something (any
   * call after the key copy starts) ended without a proved success: a timeout (reported or cut), any non-zero exit, no
   * exit code, a malformed result or a throw.
   * No finite set of label snapshots proves the daemon has finished it, so the run's end is never confirmed by the
   * launcher; the c2 sweep (AT9) frees it.
   */
  #indeterminate = false;
  /**
   * Design note "No Docker work outlives cleanup" (Codex PR384-r1/r2): every driver call the run starts through `call`
   * (preflight, steps, `start`, `wait`), and (Codex PR389-r1) cleanup's planned removals and every `#confirmGone` call,
   * held from the moment the driver is invoked until its own promise settles, even after the launcher has cut the call at
   * its backstop. Cleanup's drain and `reclaim` both wait on this set.
   */
  readonly #pending = new Set<Promise<void>>();
  #track = (p: Promise<unknown>): void => {
    const settled = p.then(() => undefined, () => undefined);
    this.#pending.add(settled);
    void settled.then(() => { this.#pending.delete(settled); });
  };
  /** The key copy itself, which may outlive its call limit; cleanup waits for it to settle before removing the key. */
  #keyPut: Promise<unknown> | null = null;
  /** Whether the key copy has settled (the sweep frees a held run only then). */
  #keySettled = false;
  /** The newest key removal (cleanup's or reclaim's) until it settles, so reclaim never runs beside one (pre-review c2-a, low). */
  #keyRemoving: Promise<void> | null = null;
  #removeKey(): Promise<boolean> {
    const raw = Promise.resolve().then(() => this.l.keys.remove(this.runId));
    const settled = raw.then(() => undefined, () => undefined);
    this.#keyRemoving = settled;
    void settled.then(() => { if (this.#keyRemoving === settled) this.#keyRemoving = null; });
    return this.l.bounded(raw).then((v) => v !== "timeout", () => false);
  }
  /** When the run was admitted, on the run's monotonic clock: the sweep frees a held run only once it is this old. */
  readonly bornAt: number;
  constructor(readonly runId: string, private readonly l: Launcher) { this.bornAt = l.clock.now(); }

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

  /**
   * Runs one step as the run's step in flight, so cleanup can wait for it.
   * Design note "An unknown end is unsure" (Codex PR380-r1): only a Docker step that exited 0 is known to have ended at
   * the daemon. A timeout, an exit with no code (the CLI killed or failed to spawn) or any non-zero exit (the CLI can lose
   * the daemon after sending a create, pre-review) leaves the run unsure, so cleanup re-checks by label as after a timeout; after the key copy starts it is also indeterminate, so the run is held
   * (design note "An unknown end is held, not guessed", Codex PR385-r1).
   * The cost is the settle checks (about 10 s) after a failed step. `Launcher.call` turns a driver throw into
   * `{code: null}`, so the catch below is a guard for a direct promise, not the path the "driver threw" case takes. The key copy is not a Docker step (`docker`
   * false); design note "No key work outlives cleanup" covers it.
   */
  async #run<T>(p: Promise<T>, docker = true): Promise<T> {
    this.#step = p;
    try {
      const v = await p;
      // Design note "Every Docker result is judged by one rule" (Codex PR383-r3): only a result `proved` accepts is a
      // known end; anything else leaves the run unsure, so cleanup runs every settle round.
      // Design note "An unknown end is held, not guessed" (Codex PR385-r1): after the key copy starts, any step without a
      // proved success is an indeterminate end, a well-formed non-zero exit included, since the CLI exits 1 both for a
      // daemon rejection and for a connection lost after the daemon took the create.
      if (docker && proved(v) === null) {
        this.#unsure = true;
        if (this.#keyStarted) this.#indeterminate = true;
      }
      return v;
    } catch (e) {
      if (docker) this.#unsure = true;
      if (docker && this.#keyStarted) this.#indeterminate = true;
      throw e;
    } finally { this.#step = null; }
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
      const r = await this.#run(this.l.call(p.argv, undefined, this.#track));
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
    const put = Promise.resolve().then(() => this.l.keys.put(this.runId));
    this.#keyPut = put;
    void put.then(() => { this.#keySettled = true; }, () => { this.#keySettled = true; });
    let keyed: "ok" | "timeout";
    try { keyed = await this.#run(this.l.bounded(put.then(() => "ok" as const)), false); } catch { return this.end("key-failed"); }
    if (keyed === "timeout") return this.end("timeout");
    const steps = [...plan.steps, ["start", plan.names.sandbox]];
    for (const [i, argv] of steps.entries()) {
      if (this.#ending) return;
      if (this.#overdue()) return this.end("wall-clock");
      const env = plan.stepEnv[i];
      const r = await this.#run(this.l.call(argv, undefined, this.#track, env !== undefined && Object.keys(env).length > 0 ? env : undefined));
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
    // The wait is tracked like every other call: once `rm -f` has removed the sandbox it returns, so it drains in cleanup.
    const w = await this.l.call(["wait", plan.names.sandbox], left + 1_000, this.#track);
    if (this.#ending) return;
    if (w.timeout || this.#overdue()) return this.end("wall-clock");
    if (w.code !== 0) return this.end("wait-failed");
    // Read outside the sandbox, so nothing in it can write it. Output that is not one exit code leaves it unknown.
    const code = /^(0|[1-9]\d{0,2})\r?\n?$/.exec(w.stdout)?.[1];
    if (code !== undefined && Number(code) <= 255) this.exitCode = Number(code);
    return this.end("exited");
  }

  /**
   * Design note "A step's end is the daemon's, not the CLI's" (Codex PR376-r2): a killed CLI does not stop the daemon,
   * which can still finish a `create` after the removals ran (they exit 0 for an object not there yet). So after the
   * removals, the run's objects are listed by its label: anything found is removed by id and the list is checked again.
   * After a timed-out step the check is repeated `settleChecks` times, `settleMs` apart, every round running even after
   * a failed one. Any check that fails or still finds something leaves the run unconfirmed (`cleanup-failed`, slot held).
   */
  async #confirmGone(rounds = this.#unsure ? this.l.settleChecks : 1): Promise<boolean> {
    const label = `label=io.devos.sandbox.run=${this.runId}`;
    // Design note "Confirmation has one budget, not an early exit" (Codex PR380-r3): every settle round runs, since a
    // late object can appear in any of them; what bounds a hung daemon is one budget (`rmMs`) for the whole label
    // check, each call getting at most what is left of it (and bounded by the launcher itself, 1 s past that, should the
    // driver ignore its limit). Once the budget is spent the run is unconfirmed.
    const until = this.l.clock.now() + this.l.rmMs;
    const left = (): number => until - this.l.clock.now();
    // Design note "A call is judged where it is made" (Codex PR383-r1): each label-check call's result is judged right
    // where it is made, inside its own try, so a malformed or throwing result fails only that call (the other kind's
    // listing and the later settle rounds still run), and the budget is checked again after the await, so a result that
    // arrives once the budget is spent counts as failed even when it reports success.
    const ok = async (argv: string[]): Promise<{ stdout: string } | null> => {
      const ms = left();
      if (ms <= 0) return null;
      try {
        // Design note "A result is proved, not presumed" (pre-review PR383-r3, low): the launcher bounds the call itself,
        // 1 s past the limit it gives the driver, so a driver that never settles is unconfirmed, not a run stuck cleaning.
        const lim = Math.min(this.l.rmMs, Math.ceil(ms));
        // Design note "A held run is freed by age, never by a guess" (Codex PR389-r1): every Docker call the run makes,
        // cleanup's included, is tracked until its own promise settles, so `reclaim` never frees a run beside one.
        const raw = Promise.resolve().then(() => this.l.docker(argv, lim));
        this.#track(raw);
        const r: unknown = await this.l.bounded(raw, lim + CALL_MARGIN_MS);
        if (left() <= 0) return null;
        return proved(r);
      } catch {
        return null;
      }
    };
    const ids = async (argv: string[]): Promise<string[] | null> => {
      const r = await ok(argv);
      if (r === null) return null;
      const out = r.stdout.split(/\s+/).filter((x) => x !== "");
      // Design note "A result is proved, not presumed" (Codex PR383-r2): the listings ask for full ids (`--no-trunc`), so
      // only full 64-hex ids are taken; a shorter token would make the removal a Docker prefix lookup outside the label.
      return out.every((x) => /^[0-9a-f]{64}$/.test(x)) ? out : null;
    };
    // Design note "Each listing stands on its own" (Codex PR380-r2): containers and networks are listed, removed and
    // re-checked separately, so a failed `ps` does not stop the removal of a network `network ls` found (and the other
    // way round). Any listing or removal that fails, or a re-check that still finds something, leaves the run unconfirmed,
    // but the remaining checks and removals still run. Containers go first: a network in use cannot be removed.
    const kinds: Array<{ list: string[]; rm: string[] }> = [
      { list: ["ps", "-a", "-q", "--no-trunc", "--filter", label], rm: ["rm", "-f"] },
      { list: ["network", "ls", "-q", "--no-trunc", "--filter", label], rm: ["network", "rm", "-f"] },
    ];
    let confirmed = true;
    for (let i = 0; i < rounds; i++) {
      // Once the budget is spent every remaining call would fail at once, so the result is already unconfirmed; stopping
      // here only spares the event loop (pre-review c1-a-ii r2, low).
      if (left() <= 0) { confirmed = false; break; }
      // The wait between rounds is part of the one budget too (pre-review c1-a-ii, low): it is cut to what is left, and
      // skipped once the budget is spent (every later call then counts as failed at once).
      if (i > 0 && left() > 0) {
        const wait = Math.min(this.l.settleMs, Math.ceil(left()));
        // The real clock's timer is unref'd, so this wait never keeps the process alive by itself: the launcher's socket
        // server (`server()`) holds the event loop while it listens (DEVOS-290 checklist, pre-review PR385-r2).
        await new Promise<void>((r) => { this.l.clock.setTimer(r, wait); });
      }
      for (const k of kinds) {
        const found = await ids(k.list);
        if (found === null) { confirmed = false; continue; }
        if (found.length === 0) continue;
        if ((await ok([...k.rm, ...found])) === null) confirmed = false;
        const again = await ids(k.list);
        if (again === null || again.length > 0) confirmed = false;
      }
    }
    return confirmed;
  }

  /**
   * Design note "A held run is freed by age, never by a guess" (AT9, the c2 sweep): a `cleanup-failed` run is freed only
   * when it is older than the cap plus 5 minutes (so its wall clock is long over and no step of it can still be in its
   * call limit), no driver call it started is still pending, its key copy has settled, its key removal is confirmed, and
   * one label check finds none of its objects (anything found is removed by id and checked again). Any other outcome keeps
   * it held, to be tried again by the next sweep. A freed run is `ended`, logs `swept`, and its slot is released.
   */
  async reclaim(ageMs: number): Promise<boolean> {
    if (this.state !== "cleanup-failed" || this.#reclaiming) return false;
    // "Older than" the cap plus 5 minutes (pre-review c2-a, nit): the age itself is not enough.
    if (this.l.clock.now() - this.bornAt <= ageMs) return false;
    // A run held for good is not silent (pre-review c2-a, nit): each sweep that cannot free it logs why.
    const held = (why: string): boolean => {
      try { this.l.log({ runId: this.runId, event: "sweep-failed", reason: `reclaim-${why}` }); } catch { /* best effort */ }
      return false;
    };
    if (this.#pending.size > 0 || this.#step !== null) return held("pending");
    if (this.#keyStarted && (!this.#keySettled || this.#keyRemoving !== null)) return held("key-pending");
    this.#reclaiming = true;
    try {
      if (this.#keyStarted) {
        if (!(await this.#removeKey())) return held("key");
      }
      if (!(await this.#confirmGone(1).catch(() => false))) return held("label");
      this.state = "ended";
      try { this.l.log({ runId: this.runId, event: "swept", reason: this.reason ?? "unknown" }); } catch { /* best effort */ }
      this.l.release(this);
      return true;
    } finally {
      this.#reclaiming = false;
    }
  }
  #reclaiming = false;

  end(reason: EndReason): Promise<void> {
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
          // Tracked like every call of the run (Codex PR389-r1), so a removal cut at its backstop is still pending to
          // the drain below and to `reclaim`.
          const raw = Promise.resolve().then(() => this.l.docker(argv, this.l.rmMs));
          this.#track(raw);
          const r = await this.l.bounded(raw, this.l.rmMs + CALL_MARGIN_MS).catch(() => null);
          if (proved(r) === null) confirmed = false;
        }
      }
      // Design note "No Docker work outlives cleanup" (Codex PR384-r1/r2): a driver call the launcher cut at its backstop
      // may still be running, and may yet create something. So after the removals (which also end a `docker wait`) and
      // before the label check, cleanup waits for every call the run started to settle, bounded by the call limit from
      // here, the same way it waits for the key copy. Whatever a late call created is then found by the label check that
      // follows (pre-review PR384 r3, high: the drain used to come after it). A call still pending at the bound (a hung
      // preflight inspection included) leaves the run `cleanup-failed`, slot and id held, so pending calls stay bounded by
      // `caps.concurrent`. Cleanup's own removals are tracked too (Codex PR389-r1): one cut at its bound is already unconfirmed, and its
      // pending call keeps `reclaim` from freeing the run until it settles. The wait runs
      // even when the end is already unconfirmed (Codex PR385-r2): the slot is held either way, but a late object the
      // pending call creates is still found and removed by the label check that follows, not left for the c2 sweep.
      if (this.#pending.size > 0) {
        let stop = false;
        const drain = async (): Promise<"drained"> => {
          // `stop` ends the loop once the bound has passed (pre-review PR384 r3, low).
          while (!stop && this.#pending.size > 0) await Promise.all([...this.#pending]);
          return "drained";
        };
        const d = await this.l.bounded(drain());
        stop = true;
        if (d === "timeout") confirmed = false;
      }
      // A throw in the label check is unconfirmed, and never skips the key copy's removal below (pre-review c1-a-ii r2, low).
      if (started && !(await this.#confirmGone().catch(() => false))) confirmed = false;
      // Design note "An unknown end is held, not guessed": everything above still ran and removed what it found, but an
      // indeterminate step's end is never confirmed here (`cleanup-failed`, slot and id held until the c2 sweep).
      if (this.#indeterminate) confirmed = false;
      if (this.#keyStarted && this.#keyPut !== null) {
        // Design note "No key work outlives cleanup" (Codex PR381-r3, replacing the late-copy rules of PR376-r3 and
        // PR381-r1/r2): the key is removed only after its copy has settled, and both are bounded. A copy still running at
        // the call limit, or a removal that fails or times out, leaves the run unconfirmed (`cleanup-failed`, slot and id
        // held, cancel failing). Nothing of the run's key work is ever left running after a confirmed end, so nothing can
        // write or remove `<runId>`'s key after the slot or the id is freed.
        const copied = await this.l.bounded(this.#keyPut.then(() => "settled" as const, () => "settled" as const));
        if (copied === "timeout") confirmed = false;
        if (!(await this.#removeKey())) confirmed = false;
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

/** What one sweep did: the ids it removed, the held runs it freed, and how many of its calls were not proved. */
export interface SweepResult { removed: string[]; freed: string[]; failed: number }

export class Launcher {
  readonly runs = new Map<string, Run>();
  readonly docker: DockerRun;
  readonly keys: RunKeys;
  readonly log: (e: LauncherLog) => void;
  readonly rmMs: number;
  readonly clock: LauncherClock;
  readonly settleChecks: number;
  readonly settleMs: number;
  readonly #callMs: number;
  /** The call limit in use (read by the tests). */
  get callMs(): number { return this.#callMs; }
  /** The socket's idle limit in use (read by the tests). */
  get requestIdleMs(): number { return this.#idleMs; }
  /** The socket's whole-request limit in use (read by the tests). */
  get requestTotalMs(): number { return this.#totalMs; }
  readonly #idleMs: number;
  readonly #totalMs: number;
  readonly #maxConns: number;
  /** Runs with a cancel waiting for their cleanup (design note "A slow answer holds few places"). */
  readonly #cancelling = new Set<string>();
  readonly #cat: Catalogue;
  #held = 0;
  readonly #ended: string[] = [];
  readonly #maxEnded: number;
  /** Cancelled ids that no run had, oldest first, with the time of their last cancel (design note "A cancelled id never starts"). */
  readonly #cancelled = new Map<string, number>();
  readonly #maxCancelled: number;
  readonly #wallNow: () => number;
  #sweeping: Promise<SweepResult> | null = null;
  readonly #sweepDocker: DockerRun;
  readonly #sweepBudgetMs: number;
  /** Per kind, the last id the sweep reached; the next sweep starts after it (design note "A sweep is one bounded pass…"). */
  readonly #sweepAfter = new Map<string, string>();
  constructor(o: LauncherOptions) {
    this.#cat = readCatalogue(o.catalogue);
    this.docker = o.docker;
    this.keys = o.keys;
    this.log = o.log;
    // DEVOS-290 checklist (pre-review PR385-r2, low): a non-finite or non-positive call limit falls back to the default,
    // like the other overrides, instead of failing every call at once. So does one past Node's timer limit, which
    // `setTimeout` would fire after 1 ms (pre-review c1-a-iii, low), counting the margin `call` adds (Codex PR386-r1, low).
    const c = wholeMs(o.callTimeoutMs, CALL_MS);
    this.#callMs = Number.isFinite(c) && c > 0 && c <= MAX_TIMER_MS - CALL_MARGIN_MS ? c : CALL_MS;
    // A non-finite or non-positive idle limit would leave a silent client holding its socket (c1-a-iii).
    const idle = wholeMs(o.requestIdleMs, REQUEST_IDLE_MS);
    this.#idleMs = Number.isFinite(idle) && idle > 0 && idle <= MAX_TIMER_MS ? idle : REQUEST_IDLE_MS;
    // Like the idle limit: only a whole, positive limit up to the default is taken, so an override can only tighten it.
    const total = wholeMs(o.requestTotalMs, REQUEST_TOTAL_MS);
    this.#totalMs = Number.isFinite(total) && total > 0 && total <= REQUEST_TOTAL_MS ? total : REQUEST_TOTAL_MS;
    const mc = o.maxConnections ?? MAX_CONNECTIONS;
    this.#maxConns = Number.isInteger(mc) && mc >= 1 && mc <= MAX_CONNECTIONS ? mc : MAX_CONNECTIONS;
    // Pre-review PR383-r2 (low): a non-finite or non-positive override would lose the label check's one budget.
    const rm = wholeMs(o.rmTimeoutMs, RM_MS);
    // Codex PR386-r1 (low): past Node's timer limit, less the backstop margin, the bound would fire at once. The limits are
    // whole milliseconds (pre-review PR386-r2, nit), so a fraction cannot carry a bound past the timer limit.
    this.rmMs = Number.isFinite(rm) && rm > 0 && rm <= MAX_TIMER_MS - CALL_MARGIN_MS ? rm : RM_MS;
    this.clock = o.clock ?? realClock;
    this.#wallNow = o.wallNow ?? Date.now;
    this.#sweepDocker = o.sweepDocker ?? o.docker;
    const b = wholeMs(o.sweepBudgetMs, SWEEP_BUDGET_MS);
    this.#sweepBudgetMs = Number.isFinite(b) && b > 0 && b <= SWEEP_BUDGET_MS ? b : SWEEP_BUDGET_MS;
    // Codex PR382-r1 (low): a non-finite override (NaN, Infinity) would turn pruning off, so only a finite integer ≥ 1 is taken.
    const m = o.maxEnded ?? MAX_ENDED;
    this.#maxEnded = Number.isFinite(m) ? Math.max(1, Math.floor(m)) : MAX_ENDED;
    const mk = o.maxCancelled ?? MAX_CANCELLED;
    this.#maxCancelled = Number.isFinite(mk) ? Math.max(1, Math.floor(mk)) : MAX_CANCELLED;
    // Pre-review c1-a-ii (low): 0 or a non-finite count would skip the label check (fail open) or never end it.
    const n = o.settleChecks ?? SETTLE_CHECKS;
    this.settleChecks = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : SETTLE_CHECKS;
    const w = o.settleMs ?? SETTLE_MS;
    this.settleMs = Number.isFinite(w) ? Math.max(0, w) : SETTLE_MS;
  }
  /** `p`, or "timeout" once the call limit passes (`p` itself is not stopped; a call's limit is real time, not the run's clock). */
  bounded<T>(p: Promise<T>, ms = this.#callMs, unref = false): Promise<T | "timeout"> {
    return new Promise((resolve, reject) => {
      const h = setTimeout(() => resolve("timeout"), ms);
      // A step's backstop (up to the whole wall clock for `docker wait`) never holds the process open on its own.
      if (unref) h.unref();
      p.then((v) => { clearTimeout(h); resolve(v); }, (e: unknown) => { clearTimeout(h); reject(e); });
    });
  }
  call(argv: string[], timeoutMs = this.#callMs, track?: (p: Promise<unknown>) => void, env?: Readonly<Record<string, string>>): Promise<DockerResult> {
    // Design note "A driver is reached only through a promise" (Codex PR380-r2): the driver is invoked inside `then`, so
    // a driver that throws synchronously gives the same `{code: null}` (and so the same unsure path) as one that rejects.
    // Design note "Every Docker result is judged by one rule" (Codex PR383-r3): a step's result is trusted only in the
    // driver's exact shape. A timeout that is exactly `true` stays a timeout; any other result that `proved` does not
    // accept fails the step and leaves the run unsure, exactly as cleanup would judge it. No exit code is kept: every
    // result that is not proved becomes `{code: null}` (Codex PR385-r1; design note "An unknown end is held, not guessed").
    // The step is also bounded by the launcher, 1 s past the driver's limit (pre-review c1-a-ii v3, low), so a driver
    // that never settles is a timeout (and the run unsure), and cleanup's wait on the step in flight is bounded too.
    // What is returned is a fresh object built from the one read `judge` makes, so the driver's object is never read
    // again (the read-once rule of Codex PR381-r1 and PR384-r2). `track` receives the driver's own promise (design note
    // "No Docker work outlives cleanup"), so a call cut at the backstop is still known to be pending.
    // A step that names no secret calls the driver with exactly (argv, timeoutMs), as before.
    const raw = Promise.resolve().then(() => (env === undefined ? this.docker(argv, timeoutMs) : this.docker(argv, timeoutMs, env)));
    track?.(raw);
    return this.bounded(raw, timeoutMs + CALL_MARGIN_MS, true)
      .then((r: unknown): DockerResult => {
        if (r === "timeout") return { code: null, stdout: "", timeout: true };
        const j = judge(r);
        return j.ok ? { code: 0, stdout: j.stdout, timeout: false } : { code: null, stdout: "", timeout: j.timeout };
      })
      .catch(() => ({ code: null, stdout: "", timeout: false }));
  }
  /**
   * Frees the run's slot; called only after a confirmed end, so no Docker object and no key work of the run is left
   * (design note "No key work outlives cleanup"). The ended run stays visible to `status` and `list`; only the newest
   * `maxEnded` ended runs are kept, so the map is bounded (a pruned id would be accepted again; run ids are fresh uuids,
   * and nothing of a pruned run can still act on its id). A `cleanup-failed` run is never released or pruned, so its id
   * is never reused and its slot stays held.
   */
  release(r: Run): void {
    this.#held -= 1;
    this.#ended.push(r.runId);
    while (this.#ended.length > this.#maxEnded) this.runs.delete(this.#ended.shift() as string);
  }
  get held(): number { return this.#held; }

  /**
   * Remembers that a run id without a run was cancelled, so a `start` of it that is still on its way is refused whenever
   * it arrives. A request is dispatched within the whole-request limit of its connection, so an id older than that has no
   * such start left and may make room when the memory is full. False when it is full of younger ones: then nothing is promised.
   */
  #rememberCancel(runId: string): boolean {
    const now = this.clock.now();
    if (!this.#cancelled.delete(runId) && this.#cancelled.size >= this.#maxCancelled) {
      const [oldest, at] = this.#cancelled.entries().next().value as [string, number];
      if (now - at <= this.#totalMs) return false;
      this.#cancelled.delete(oldest);
    }
    this.#cancelled.set(runId, now);
    return true;
  }

  /**
   * AT9 (decision 8; design note "The sweep removes by age, by label, by id"): removes every Docker container and network
   * that carries the run label and was created more than the cap plus 5 minutes ago, unless the launcher holds that run
   * in a live state (preflight, steps, running, cleaning). Nothing unlabelled is ever listed, and each object is removed
   * by its full id, only after its own inspection proved its label and its age. Each `cleanup-failed` run is offered
   * to `reclaim` first, before any listing. A listing, inspection or removal that is not proved is skipped (logged `sweep-failed`), never guessed;
   * the next sweep tries again. One sweep at a time: a call while one runs gets that one's result.
   */
  sweep(): Promise<SweepResult> {
    if (this.#sweeping) return this.#sweeping;
    const p = this.#sweep().finally(() => { this.#sweeping = null; });
    this.#sweeping = p;
    return p;
  }
  async #sweep(): Promise<SweepResult> {
    const ageMs = (this.#cat.caps.wallMinutes * 60_000) + SWEEP_GRACE_MS;
    const out: SweepResult = { removed: [], freed: [], failed: 0 };
    const fail = (reason: string): void => {
      out.failed += 1;
      try { this.log({ runId: "-", event: "sweep-failed", reason }); } catch { /* best effort */ }
    };
    const ask = async (argv: readonly string[], ms: number, driver = this.docker): Promise<string | null> => {
      try {
        const r: unknown = await this.bounded(Promise.resolve().then(() => driver([...argv], ms)), ms + CALL_MARGIN_MS);
        return proved(r)?.stdout ?? null;
      } catch { return null; }
    };
    const live = (runId: string): boolean => {
      const s = this.runs.get(runId)?.state;
      return s !== undefined && s !== "ended" && s !== "cleanup-failed";
    };
    // Design note "A sweep is one bounded pass that reaches every object" (Codex PR389-r3, PR390-r1): held runs are
    // offered to `reclaim` first, so a slow scan never delays them. Each kind then has its own share of time, counted from
    // when it starts, and starts no call that could not finish inside it (a listing needs one call limit left, an id one
    // call limit plus one rm limit), so nothing before a kind can eat into its share. Each kind starts after the id the
    // previous sweep reached and wraps round, so a persistent prefix of failing ids cannot hide the rest. A kind whose
    // share runs out stops (`<kind>-budget`) and the next sweep carries on from its cursor.
    for (const r of [...this.runs.values()]) {
      if (r.state === "cleanup-failed" && (await r.reclaim(ageMs).catch(() => false))) out.freed.push(r.runId);
    }
    const listNeeds = this.#callMs + CALL_MARGIN_MS;
    const idNeeds = this.#callMs + this.rmMs + (2 * CALL_MARGIN_MS);
    for (const k of SWEEP_KINDS) {
      const until = this.clock.now() + this.#sweepBudgetMs;
      if (until - this.clock.now() < listNeeds) { fail(`${k.kind}-budget`); continue; }
      const listed = await ask(k.list, this.#callMs, this.#sweepDocker);
      const got = listed === null ? null : listingIds(listed);
      if (got === null) { fail(`${k.kind}-list`); continue; }
      if (got.cut) fail(`${k.kind}-list-cut`);
      const after = this.#sweepAfter.get(k.kind) ?? "";
      const sorted = [...new Set(got.ids)].sort();
      const order = [...sorted.filter((x) => x > after), ...sorted.filter((x) => x <= after)];
      for (const id of order) {
        if (until - this.clock.now() < idNeeds) { fail(`${k.kind}-budget`); break; }
        this.#sweepAfter.set(k.kind, id);
        const ok = inspected(await ask([...k.inspect, id], this.#callMs), id);
        if (!ok) { fail(`${k.kind}-inspect`); continue; }
        const { runId, created } = ok;
        if (this.#wallNow() - created <= ageMs || live(runId)) continue;
        if ((await ask([...k.rm, id], this.rmMs)) === null) { fail(`${k.kind}-rm`); continue; }
        out.removed.push(id);
        try { this.log({ runId, event: "swept", reason: k.kind }); } catch { /* best effort */ }
      }
    }
    return out;
  }
  /** Runs the sweep now and every 10 minutes (decision 8); the returned function stops it. The timer never holds the process. */
  startSweeps(everyMs = SWEEP_EVERY_MS): () => void {
    void this.sweep().catch(() => undefined);
    const h = setInterval(() => { void this.sweep().catch(() => undefined); }, everyMs);
    h.unref();
    return () => { clearInterval(h); };
  }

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
      return r ? { ok: true, runId: r.runId, state: r.state, reason: r.reason, ...(r.exitCode === null ? {} : { exitCode: r.exitCode }) } : { ok: false, error: "unknown_run" };
    }
    if (req.op === "cancel") {
      const r = this.runs.get(req.runId);
      if (!r && !this.#rememberCancel(req.runId)) return { ok: false, error: "internal" };
      if (r && r.state !== "ended") {
        // Design note "A slow answer holds few places" (Codex PR391-r1, medium): at most one cancel per run waits for its
        // cleanup; another cancel of that run answers `cancel_pending` at once. Starts beyond the cap answer `busy` at
        // once, so at most 2 × caps.concurrent connections (4) ever wait on a slow answer, well inside the 16-place cap.
        if (this.#cancelling.has(req.runId)) return { ok: false, error: "cancel_pending", runId: req.runId };
        this.#cancelling.add(req.runId);
        try { await r.end("cancel"); } finally { this.#cancelling.delete(req.runId); }
      }
      // Codex PR376-r1: success only once the run's end is confirmed.
      if (r && r.state === "cleanup-failed") return { ok: false, error: "cleanup-failed", runId: req.runId };
      return { ok: true, runId: req.runId };
    }
    if (this.runs.has(req.runId)) return { ok: false, error: "bad_request" };
    if (this.#cancelled.has(req.runId)) return { ok: false, error: "cancelled" };
    if (this.#held >= this.#cat.caps.concurrent) return { ok: false, error: "busy" };
    const run = new Run(req.runId, this);
    this.runs.set(req.runId, run);
    this.#held += 1;
    return run.start(req as StartRequest, this.#cat);
  }

  /** One JSON request per connection, newline-terminated, at most 4 KiB with its newline, idle-timed; one answer, then close. */
  server(): net.Server {
    // Codex PR376-r1: half-open allowed, so a client that sends its request and then ends its side still gets the answer.
    const srv = net.createServer({ allowHalfOpen: true }, (sock) => {
      let buf = Buffer.alloc(0);
      let done = false;
      // Design note "A request has a whole-time limit" (c1 pre-review, low): the idle timer restarts on every byte, so a
      // client could drip a request for ever; a whole request must also arrive within the total limit of the connection.
      // Codex PR393-r1 (medium): the deadline is also checked when the request completes, because Node can run a data
      // callback before an overdue timer; a request whose newline arrives at or after the deadline is never dispatched.
      const deadline = performance.now() + this.#totalMs;
      const whole = setTimeout(() => { if (!done) sock.destroy(); }, this.#totalMs);
      whole.unref();
      sock.on("close", () => clearTimeout(whole));
      let answered = false;
      let cutting = false;
      // Bytes after the answer end the connection, but never before the answer has left (pre-review PR386-r2, low):
      // reading stops at once, and the socket is destroyed when the answer is written out (the idle timer stays a backstop).
      const cut = (): void => {
        if (cutting) return;
        cutting = true;
        sock.pause();
        if (sock.writableLength === 0) sock.destroy();
        else sock.once("finish", () => sock.destroy());
      };
      sock.setTimeout(this.#idleMs, () => sock.destroy());
      const reply = (a: Answer): void => {
        if (sock.destroyed) return;
        answered = true;
        // The idle timer runs again once the answer is sent (pre-review r3, low): with half-open allowed, a client that
        // never ends its side would otherwise hold the socket for good.
        sock.setTimeout(this.#idleMs, () => sock.destroy());
        sock.end(`${JSON.stringify(a)}\n`);
      };
      sock.on("error", () => sock.destroy());
      // A client that ends its side before a whole request is refused (with half-open allowed, Node no longer ends ours).
      sock.on("end", () => { if (!done) { done = true; reply({ ok: false, error: "bad_request" }); } });
      // The 4 KiB cap counts bytes (pre-review c1), not UTF-16 units.
      sock.on("data", (d: Buffer) => {
        // One request per connection (Codex PR380-r1): bytes after the answer end the connection at once, so a peer that
        // keeps writing cannot hold a completed socket. Bytes after the request but before the answer are ignored; the
        // answer is bounded by the start's own steps, and then this rule applies.
        if (answered) { cut(); return; }
        if (done) return;
        buf = Buffer.concat([buf, d]);
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          // A request with its newline fits in MAX_REQUEST bytes, so MAX_REQUEST bytes with no newline yet can never fit.
          if (buf.length >= MAX_REQUEST) { done = true; reply({ ok: false, error: "bad_request" }); }
          return;
        }
        done = true;
        if (performance.now() >= deadline) { sock.destroy(); return; }
        // Codex PR386-r2: the cap counts the whole request on the wire, the newline included (`nl` is the count before it).
        if (nl + 1 > MAX_REQUEST) return reply({ ok: false, error: "bad_request" });
        let v: unknown;
        // Codex PR386-r3 (low): malformed UTF-8 is refused, never replaced with U+FFFD and parsed.
        try { v = JSON.parse(UTF8.decode(buf.subarray(0, nl))); } catch { return reply({ ok: false, error: "bad_request" }); }
        buf = Buffer.alloc(0);
        // The answer may wait for a whole start; the connection is not idle-timed while the launcher works on it.
        sock.setTimeout(0);
        void this.handle(v).then(reply, () => reply({ ok: false, error: "internal" }));
      });
    });
    // c1 pre-review (low): open connections are capped; Node closes a connection beyond the cap as it is accepted.
    srv.maxConnections = this.#maxConns;
    return srv;
  }
}
