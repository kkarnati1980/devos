// M3.1-c3-b (docs/modules/M3.1.md, decision 9; "Part c split"): the worker's client for the launcher's unix socket. One
// request per connection, one answer, every call bounded as a whole. What the launcher answers is checked before it is
// returned, and no error carries a byte of it.
import net from "node:net";
import { runNames } from "./plan.js";
import { CEILING, UUID, parseRequest, type StartRequest } from "./schema.js";
import { END_REASONS, LIVE_STATES, PREFLIGHT_REASONS, REFUSALS, RUN_STATES, type EndReason, type RefusalShape, type RunState } from "./launcher.js";

/**
 * Why a call has no usable answer. `unreachable`: no connection, so nothing was asked. `no_answer`: connected, then no
 * whole answer in time, or the launcher's own `internal` failure. `bad_answer`: an answer outside the protocol. After the
 * last two the launcher may have acted.
 * `not_stopped`: the launcher could not confirm that the run's objects are gone.
 */
export type LauncherErrorCode = "unreachable" | "no_answer" | "bad_answer" | "not_stopped";
export class LauncherError extends Error {
  constructor(readonly code: LauncherErrorCode) {
    super(`launcher-${code.replace("_", "-")}`);
    this.name = "LauncherError";
  }
  /** False only when the request never reached the launcher. After a `start` with true, cancel the run. */
  get maybeActed(): boolean { return this.code !== "unreachable"; }
}

export type StartAnswer = { ok: true } | { ok: false; error: string };
/** `exitCode`: the sandbox's own, from outside it; absent unless the run ended by itself with a code the launcher knows. */
export interface StatusAnswer { state: RunState; reason: EndReason | null; exitCode?: number }
export interface LauncherClientOptions {
  /** Whole-call limit of `status` and `list` (ms, default 10 s). */
  askMs?: number;
  /** Whole-call limit of `start` (ms, default 10 min): the launcher answers once the sandbox is started, each of its steps has its own limit. */
  startMs?: number;
  /** Whole limit of `cancel`, retries included (ms, default 5 min; a cleanup usually ends well inside it; one whose every Docker call runs into its own limit can take longer, and the cancel then rejects). */
  cancelMs?: number;
  /** Wait between two questions while a cancel is under way, and the shortest wait after a failed one (ms, default 2 s). */
  pollMs?: number;
}

/** 256 ended runs and the live ones in a `list` take about 25 KiB. */
const MAX_ANSWER = 64 * 1024;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Exactly the fields of one answer: an answer to another question, or one with more to say, is outside the protocol. */
const hasOnly = (a: Record<string, unknown>, must: readonly string[], may: readonly string[] = []): boolean =>
  must.every((k) => Object.hasOwn(a, k)) && Object.keys(a).every((k) => must.includes(k) || may.includes(k));
type Op = keyof typeof REFUSALS;
/** ADR-0011 rule 9: the wait after the n-th failure in a row doubles from `base` up to 16 times it, plus up to as much again at random. */
const backoff = (base: number, n: number): number => base * 2 ** Math.min(n - 1, 4) * (1 + Math.random());
const isOne = <T extends string>(all: readonly T[], v: unknown): v is T => (all as readonly unknown[]).includes(v);
const isState = (v: unknown): v is RunState => isOne(RUN_STATES, v);
const ms = (v: unknown, d: number): number => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 3_600_000 ? v : d);
const sleep = (t: number): Promise<void> => new Promise((r) => setTimeout(r, t));

export class LauncherClient {
  readonly #path: string;
  readonly #askMs: number;
  readonly #startMs: number;
  readonly #cancelMs: number;
  readonly #pollMs: number;
  /** Cancels of this client that are under way, by run id: a repeated cancel joins the first, so it holds one connection. */
  readonly #cancelling = new Map<string, Promise<void>>();

  /** `socketPath`: the launcher's worker socket as this process sees it (the worker's mount). */
  constructor(socketPath: string, o: LauncherClientOptions = {}) {
    if (typeof socketPath !== "string" || !socketPath.startsWith("/") || socketPath.includes("\0") || Buffer.byteLength(socketPath) > 107) throw new Error("launcher-socket-path-invalid");
    this.#path = socketPath;
    this.#askMs = ms(o.askMs, 10_000);
    this.#startMs = ms(o.startMs, 600_000);
    this.#cancelMs = ms(o.cancelMs, 300_000);
    this.#pollMs = ms(o.pollMs, 2_000);
  }

  /**
   * Starts a run. A refusal (`busy`, `bad_request`, `cancelled`, `start-failed`) is an answer; a lost answer rejects, and the
   * caller then cancels the run. The launcher refuses a run id that was cancelled before its start arrived; while this
   * client is cancelling the run, a start of it is refused here (`cancelled`) and never sent.
   */
  async start(req: Omit<StartRequest, "op">): Promise<StartAnswer> {
    const { runId } = req; // read once: the caller may reuse its object while the answer is on its way
    if (this.#cancelling.has(runId)) return { ok: false, error: "cancelled" };
    const a = await this.#ask({ ...req, runId, op: "start" }, performance.now() + this.#startMs);
    if (a.ok === true) {
      if (a.runId !== runId || !hasOnly(a, ["ok", "runId", "names"]) || !isObj(a.names)) throw new LauncherError("bad_answer");
      const names = runNames(runId);
      if (!hasOnly(a.names, Object.keys(names)) || Object.entries(names).some(([k, v]) => (a.names as Record<string, unknown>)[k] !== v)) throw new LauncherError("bad_answer");
      return { ok: true };
    }
    return { ok: false, error: a.error as string };
  }

  /** The run's state, or null when the launcher does not know it (never started, long ended, or the launcher restarted). */
  status(runId: string): Promise<StatusAnswer | null> {
    return this.#status(runId, performance.now() + this.#askMs);
  }

  async list(): Promise<{ runId: string; state: RunState }[]> {
    const a = await this.#ask({ op: "list" }, performance.now() + this.#askMs);
    if (a.ok !== true || !hasOnly(a, ["ok", "runs"]) || !Array.isArray(a.runs)) throw new LauncherError("bad_answer");
    const runs = a.runs.map((r: unknown) => {
      if (!isObj(r) || !hasOnly(r, ["runId", "state"]) || typeof r.runId !== "string" || !UUID.test(r.runId) || !isState(r.state)) throw new LauncherError("bad_answer");
      return { runId: r.runId, state: r.state };
    });
    if (new Set(runs.map((r) => r.runId)).size !== runs.length) throw new LauncherError("bad_answer"); // the launcher names a run once
    // Codex PR528-r1: every state but `ended` holds one of the launcher's slots (a `cleanup-failed` run holds its slot for
    // good), and the launcher never holds more than its catalogue's `caps.concurrent`, which is at most `CEILING.concurrent`.
    if (runs.filter((r) => r.state !== "ended").length > CEILING.concurrent) throw new LauncherError("bad_answer");
    return runs;
  }

  /**
   * Ends a run and resolves only once the launcher confirms that it is gone (also when it does not know the run).
   * `cancel_pending` means another cancel of the run is under way, so the state is asked until that one is done. A
   * launcher that does not answer is asked again, less and less often, until the limit: a cancel is safe to repeat, and a
   * launcher that restarts removes every run before it serves. Rejects `not_stopped` when a removal was not confirmed.
   * A `start` that is still on its way, also one whose answer was lost, needs no wait: the launcher never starts a run id
   * after it has confirmed its cancel (contract, design note "A cancelled id never starts").
   */
  cancel(runId: string): Promise<void> {
    const under = this.#cancelling.get(runId);
    if (under) return under;
    const p = this.#cancel(runId).finally(() => { this.#cancelling.delete(runId); });
    this.#cancelling.set(runId, p);
    return p;
  }

  async #cancel(runId: string): Promise<void> {
    const until = performance.now() + this.#cancelMs;
    let reached = false; // a question of this cancel has got through to the launcher
    const left = (): number => until - performance.now(); // never rounded: design note "A call has one deadline"
    let pending = false;
    let fails = 0; // in a row
    let known: LauncherError | undefined;
    let failed: LauncherError | undefined;
    for (;;) {
      // Codex PR525-r2: the limit is whole. A sleep that overran it (a late timer) asks nothing more; the last answer stands.
      if (failed !== undefined && left() <= 0) throw failed;
      try {
        if (pending) {
          const s = await this.#status(runId, Math.min(performance.now() + this.#askMs, until));
          if (s === null || s.state === "ended") return;
          if (s.state === "cleanup-failed") throw new LauncherError("not_stopped");
          failed = known = new LauncherError("not_stopped");
          pending = !isOne(LIVE_STATES, s.state); // a run that is live has no cancel under way: ask for one again
          fails = 0;
        } else {
          const a = await this.#ask({ op: "cancel", runId }, until);
          if (a.ok === true) {
            if (a.runId !== runId || !hasOnly(a, ["ok", "runId"])) throw new LauncherError("bad_answer");
            return;
          }
          if (a.error === "cleanup-failed") throw new LauncherError("not_stopped");
          reached = pending = true; // `cancel_pending`, the one refusal left
          fails = 0;
          failed = known = new LauncherError("not_stopped");
        }
      } catch (e) {
        if (!(e instanceof LauncherError) || e.code === "not_stopped" || e.code === "bad_answer") throw e;
        // The last question gets only what is left of the limit. When that cuts it off, the answer before it stands.
        failed = e.code === "no_answer" && left() <= this.#pollMs ? known ?? e : e;
        // Once a cancel got through, "nothing was asked" would be untrue, however the last try ends.
        if (e.code !== "unreachable") reached = true;
        else if (reached) failed = known ?? new LauncherError("no_answer");
        pending = false; // the launcher may be a new one: ask it to cancel again
        fails += 1;
      }
      if (left() <= this.#pollMs) throw failed;
      // A longer wait never uses up the limit: one last question is always asked.
      await sleep(fails === 0 ? this.#pollMs : Math.min(backoff(this.#pollMs, fails), left() - this.#pollMs));
    }
  }

  async #status(runId: string, until: number): Promise<StatusAnswer | null> {
    const a = await this.#ask({ op: "status", runId }, until);
    if (a.ok === false) return null; // `unknown_run`, the one refusal of this question
    if (a.ok !== true || !hasOnly(a, ["ok", "runId", "state", "reason"], ["exitCode"]) || a.runId !== runId || !isState(a.state)) throw new LauncherError("bad_answer");
    const reason = a.reason;
    // A run has a reason from its end on, not before; one that ended in preflight made nothing, so it is only ever
    // `ended` (design note "A reason fixes the states it can have", Codex PR525-r4).
    if ((reason === null) !== isOne(LIVE_STATES, a.state) || (isOne(PREFLIGHT_REASONS, reason) && a.state !== "ended")) throw new LauncherError("bad_answer");
    if (reason !== null && !isOne(END_REASONS, reason)) throw new LauncherError("bad_answer");
    if (a.exitCode === undefined) return { state: a.state, reason };
    if (reason !== "exited" || typeof a.exitCode !== "number" || !Number.isInteger(a.exitCode) || a.exitCode < 0 || a.exitCode > 255) throw new LauncherError("bad_answer");
    return { state: a.state, reason, exitCode: a.exitCode };
  }

  /**
   * One request on its own connection. The request passes the launcher's own schema first (a `SandboxError` sends
   * nothing). Resolves the answer object once the launcher has ended the connection, so what counts as one whole
   * answer never depends on how its bytes were cut. `ok` is a boolean, and a refusal is one of `REFUSALS` for this question,
   * `internal` excepted: that is no answer to it. The caller checks the fields of a success.
   */
  async #ask(req: { op: Op; runId?: string }, deadline: number): Promise<Record<string, unknown>> {
    const line = `${JSON.stringify(parseRequest(JSON.parse(JSON.stringify(req)) as unknown))}\n`;
    // Design note "A deadline is checked, not only timed" (Codex PR525-r2): Node can run a socket callback before an
    // overdue timer, so the request is written, and the answer taken, only while the monotonic deadline has not passed.
    // Codex PR528-r3, design note "A call has one deadline": the caller gives the absolute monotonic deadline, so a
    // cancel's questions share its whole limit, and no duration is turned back into a deadline later (or rounded up).
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const sock = net.connect(this.#path);
      let connected = false;
      const chunks: Buffer[] = [];
      let bytes = 0;
      let over = false; // the answer's newline has arrived
      const lost = (): void => settle(connected ? "no_answer" : "unreachable");
      // Codex PR528-r2, design note "Every outcome is judged at one place": the deadline is checked where the request
      // settles, not in each handler, so no outcome taken after it (an answer, or bytes outside the protocol) can stand:
      // past the deadline a call has no answer, whatever arrived.
      const settle = (r: Buffer | LauncherErrorCode): void => {
        if (r !== "unreachable" && r !== "no_answer" && performance.now() >= deadline) r = connected ? "no_answer" : "unreachable";
        clearTimeout(timer);
        sock.destroy();
        if (typeof r === "string") reject(new LauncherError(r));
        else resolve(r);
      };
      const timer = setTimeout(lost, Math.max(0, deadline - performance.now()));
      // Past the deadline nothing is written, so nothing was asked: `unreachable`, as when the connection never came.
      sock.on("connect", () => { if (performance.now() >= deadline) { lost(); return; } connected = true; sock.write(line); });
      sock.on("data", (d: Buffer) => {
        bytes += d.length;
        if (bytes > MAX_ANSWER) { settle("bad_answer"); return; }
        chunks.push(d);
        // One answer, ended by its newline: anything after it is not the protocol, in this chunk or a later one.
        if (over || (d.includes(0x0a) && d.indexOf(0x0a) !== d.length - 1)) { settle("bad_answer"); return; }
        over = d.includes(0x0a);
      });
      // The launcher ends the connection after its answer.
      sock.on("end", () => { if (over) settle(Buffer.concat(chunks)); else lost(); });
      sock.on("error", lost);
      sock.on("close", lost);
    });
    let v: unknown;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      v = JSON.parse(text);
      // The launcher writes `JSON.stringify`'s own form, so any other form (a field named twice, `-0`, spaces) is not its.
      if (`${JSON.stringify(v)}\n` !== text) throw new Error("form");
    } catch { throw new LauncherError("bad_answer"); }
    if (!isObj(v) || typeof v.ok !== "boolean") throw new LauncherError("bad_answer");
    if (v.ok) return v;
    const own: Record<string, RefusalShape> = REFUSALS[req.op];
    const shape = typeof v.error === "string" && Object.hasOwn(own, v.error) ? own[v.error] : undefined;
    if (!shape || !hasOnly(v, ["ok", "error", ...(shape.must ?? [])], shape.may)) throw new LauncherError("bad_answer");
    if ((Object.hasOwn(v, "runId") && v.runId !== req.runId) || (Object.hasOwn(v, "reason") && !isOne(shape.reasons ?? [], v.reason))) throw new LauncherError("bad_answer");
    if (v.error === "internal") throw new LauncherError("no_answer");
    return v;
  }
}
