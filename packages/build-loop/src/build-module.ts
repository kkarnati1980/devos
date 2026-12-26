import { types } from "node:util";
import { describe, makeHandoff, worktreeFor, branchFor, BuildLoopError, type Handoff, type HandoffTest, HANDOFF_LIMITS } from "./index.js";
import { isAborted, plainArray, plainObject, plainSignal } from "./caller-data.js";
import type { OpenedWorktree, WorktreeHost } from "./host.js";
import type { RunDeclaredTest } from "./edit-check.js";

// M3.2-c3 (docs/modules/M3.2.md, rules 25–27): one assignment, built and committed with its handoff. It reaches the
// sandbox only through two ports (the Builder run and the declared test), so it needs no M3.1 piece. It counts no
// attempts and marks no deadlock: its end goes to the router (M3.6 rule 11), which does.

export type BuilderEnd =
  | { readonly status: "completed"; readonly summary: string; readonly openItems: readonly string[] }
  | { readonly status: "failed"; readonly errorType: string };

export interface BuilderRequest {
  readonly moduleId: string;
  readonly checkout: string;
  readonly branch: string;
  readonly headSha: string;
  readonly signal: AbortSignal;
}

export type RunBuilder = (request: BuilderRequest) => Promise<BuilderEnd>;

export type BuildFailure = "checkout" | "builder_failed" | "bad_result" | "no_change" | "tests_failed" | "runner_error" | "timeout";

export type BuildEnd =
  | { readonly kind: "built"; readonly handoff: Handoff }
  | { readonly kind: "cancelled" }
  | { readonly kind: "failed"; readonly reason: BuildFailure; readonly errorType: string | null; readonly headSha: string | null; readonly tests: readonly HandoffTest[] };

export interface BuildModuleOptions {
  readonly host: WorktreeHost;
  readonly runBuilder: RunBuilder;
  readonly runTest: RunDeclaredTest;
  readonly timeoutMs?: number;
}

export interface BuildModuleRequest {
  readonly moduleId: string;
  /** This run's own writer name. */
  readonly agent: string;
  /** The full commit SHA the module branch starts from. */
  readonly base: string;
  /** The module contract's declared test command. */
  readonly testCommand: readonly string[];
  /** Aborted on M3.2's `cancel_run`. */
  readonly signal?: AbortSignal;
}

const ADD_LISTENER = EventTarget.prototype.addEventListener;
const REMOVE_LISTENER = EventTarget.prototype.removeEventListener;
const ERROR_TYPE_RE = /^[a-z_]{1,64}$/;

export function createModuleBuilder(options: BuildModuleOptions): (request: BuildModuleRequest) => Promise<BuildEnd> {
  const { host, runBuilder, runTest, timeoutMs = 3_600_000 } = plainObject(options, ["host", "runBuilder", "runTest", "timeoutMs"], "bad_input", "options") as unknown as BuildModuleOptions;
  // A caller bug is a thrown bad_input, never a failed attempt the router would count (rule 29c).
  const fn = (v: unknown): boolean => typeof v === "function";
  const h = host as unknown as Record<string, unknown>;
  // Each method is read once, from its descriptor, and the captured functions are the ones called later (rules 10b, 29c): a Proxy
  // (the host or its prototype) or a host changed after this check can neither run caller code nor swap a method.
  const picked: Record<string, (...args: never[]) => unknown> = {};
  const method = (m: string): boolean => {
    try {
      if (types.isProxy(h)) return false;
      let d = Object.getOwnPropertyDescriptor(h, m);
      if (d === undefined) {
        const proto = Object.getPrototypeOf(h);
        if (proto === null || types.isProxy(proto)) return false;
        d = Object.getOwnPropertyDescriptor(proto, m);
      }
      if (d === undefined || !("value" in d) || !fn(d.value)) return false;
      picked[m] = d.value as (...args: never[]) => unknown;
      return true;
    } catch {
      return false;
    }
  };
  if (h === null || typeof h !== "object" || !["open", "commit", "release", "exportCommit"].every(method) || !fn(runBuilder) || !fn(runTest)) {
    throw new BuildLoopError("bad_input", "host, runBuilder and runTest must be the worktree host and two functions");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) throw new BuildLoopError("bad_input", "timeoutMs must be a positive integer");

  const cancelled: BuildEnd = Object.freeze({ kind: "cancelled" });

  const build = async (request: BuildModuleRequest): Promise<BuildEnd> => {
    const { moduleId, agent, base, signal } = request;
    try {
      worktreeFor(moduleId);
    } catch {
      throw new BuildLoopError("bad_input", "moduleId is not a module id");
    }
    try {
      branchFor(agent); // the package's own id check (rule 4a): a writer name is an id too
    } catch {
      throw new BuildLoopError("bad_input", "agent is not a writer id");
    }
    if (typeof base !== "string" || !/^[0-9a-f]{40}$/.test(base)) {
      throw new BuildLoopError("bad_input", "base must be a full commit SHA");
    }
    const given: unknown = request.testCommand;
    const bad = () => new BuildLoopError("bad_input", `the declared test command of ${describe(moduleId)} is 1–${HANDOFF_LIMITS.command} characters of non-empty arguments`);
    // Bounded and checked before anything joins it.
    let command: readonly string[];
    try {
      command = Object.freeze(plainArray(given, HANDOFF_LIMITS.command, "bad_input", "testCommand")) as readonly string[];
    } catch {
      throw bad();
    }
    if (command.length === 0 || !command.every((a) => typeof a === "string" && a !== "" && a.length <= HANDOFF_LIMITS.command && !a.includes("\0"))) throw bad();
    const shown = command.join(" ");
    if (shown.length > HANDOFF_LIMITS.command) throw bad();

    const failed = (reason: BuildFailure, headSha: string | null = null, tests: readonly HandoffTest[] = [], errorType: string | null = null): BuildEnd =>
      Object.freeze({ kind: "failed", reason, errorType, headSha, tests: Object.freeze(tests) });
    if (isAborted(signal)) return cancelled;

    // Error text from the host or a port can name host paths or carry run output, so none of it is passed on.
    let opened: OpenedWorktree;
    try {
      opened = await (picked.open as WorktreeHost["open"]).call(host, { moduleId, agent, base, signal });
    } catch {
      // A cancel seen while the checkout was opening is answered by a cancelled end, whatever the open reported (rule 27).
      return isAborted(signal) ? cancelled : failed("checkout");
    }

    const stop = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop.abort();
    }, timeoutMs);
    const cancel = () => stop.abort();
    if (signal !== undefined) ADD_LISTENER.call(signal, "abort", cancel, { once: true }); // the native method: an own property of the signal never runs
    if (isAborted(signal)) stop.abort();
    /** A cancel wins over a time limit: every `cancel_run` is answered by one cancelled end (rule 15). */
    const stopped = (headSha: string | null, tests: readonly HandoffTest[] = []): BuildEnd | null =>
      isAborted(signal) ? cancelled : timedOut ? failed("timeout", headSha, tests) : null;

    try {
      // A cancel seen while the checkout was opened starts no run.
      const beforeBuild = stopped(null);
      if (beforeBuild !== null) return beforeBuild;

      // Both ports are awaited even after an abort: the lane is not free while a run can still write.
      let end: BuilderEnd;
      try {
        end = await runBuilder({ moduleId, checkout: opened.path, branch: opened.branch, headSha: opened.headSha, signal: stop.signal });
      } catch {
        return stopped(null) ?? failed("builder_failed");
      }
      const afterBuild = stopped(null);
      if (afterBuild !== null) return afterBuild;

      let summary: string;
      let openItems: readonly string[];
      try {
        if (end.status === "failed") {
          const { errorType } = end;
          return failed("builder_failed", null, [], typeof errorType === "string" && ERROR_TYPE_RE.test(errorType) ? errorType : null);
        }
        if (end.status !== "completed") return failed("bad_result");
        // Checked before anything is committed, with placeholder evidence, by the one set of handoff bounds.
        const probe = makeHandoff({ moduleId, branch: opened.branch, headSha: opened.headSha, tests: [{ command: shown, exitCode: 0 }], summary: end.summary, openItems: end.openItems, deadlocked: false });
        summary = probe.summary;
        openItems = probe.openItems;
      } catch {
        return failed("bad_result");
      }

      // Committed before the test, so the test runs on exactly the commit the handoff names.
      let headSha: string;
      let changed: boolean;
      try {
        ({ headSha, changed } = await (picked.commit as WorktreeHost["commit"]).call(host, moduleId, { agent, message: `build(${moduleId}): Builder run`, signal: stop.signal }));
      } catch {
        return stopped(null) ?? failed("checkout");
      }
      // Nothing new: this run wrote nothing and the branch holds no earlier work above this base (main may have moved
      // since the branch was cut). A branch with earlier work continues from it (AT23).
      if (headSha === base || (!changed && opened.ownWork === false)) return stopped(null) ?? failed("no_change");
      const beforeTest = stopped(headSha);
      if (beforeTest !== null) return beforeTest;

      // Tested in a throwaway export of the commit: no ignored or left-over file is seen, and nothing the test writes
      // can reach the Builder's checkout or a later commit.
      let copy: Awaited<ReturnType<WorktreeHost["exportCommit"]>>;
      try {
        copy = await (picked.exportCommit as WorktreeHost["exportCommit"]).call(host, headSha);
      } catch {
        return stopped(headSha) ?? failed("checkout", headSha);
      }
      let exitCode: number;
      try {
        const early = stopped(headSha);
        if (early !== null) return early;
        ({ exitCode } = await runTest({ command, checkout: copy.path, signal: stop.signal }));
      } catch {
        return stopped(headSha) ?? failed("runner_error", headSha);
      } finally {
        await copy.remove().catch(() => undefined); // a failed snapshot removal never replaces the run's end (rules 26-27)
      }
      const afterTest = stopped(headSha);
      if (afterTest !== null) return afterTest;

      let handoff: Handoff;
      try {
        handoff = makeHandoff({ moduleId, branch: opened.branch, headSha, tests: [{ command: shown, exitCode }], summary, openItems, deadlocked: false });
      } catch {
        return failed("runner_error", headSha);
      }
      return exitCode === 0 ? Object.freeze({ kind: "built", handoff }) : failed("tests_failed", headSha, handoff.tests);
    } finally {
      clearTimeout(timer);
      if (signal !== undefined) REMOVE_LISTENER.call(signal, "abort", cancel);
      // Released on every end. The checkout stays until cleanup finds it clean (rule 19). A release that is refused
      // (the claim is already gone) never replaces the run's end.
      await (picked.release as WorktreeHost["release"]).call(host, moduleId, agent).catch(() => undefined);
    }
  };

  return async (raw) => {
    // Read once (rule 29c), so the run and the last look at its signal see the same request.
    const request = plainObject(raw, ["moduleId", "agent", "base", "testCommand", "signal"], "bad_input", "build request") as unknown as BuildModuleRequest;
    plainSignal(request.signal, "signal");
    const end = await build(request);
    // The release can wait behind other host work, so a cancel can still arrive after the end was chosen (rule 27).
    return isAborted(request.signal) ? cancelled : end;
  };
}
