// M3.4-c3-b-1 (docs/modules/M3.4.md, design note "The reviewer reads a commit, and the commit configures nothing"): the one
// way the host service starts a program. Fixed argv, an environment given whole, a time limit, an output cap, and an end
// that covers everything the program started.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { ByteBox } from "@devos/review";

export interface ProcessOptions {
  /** The whole environment; the service's own is never passed on. */
  env: Record<string, string>;
  cwd?: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** More output than this ends the program. */
  maxBytes: number;
  /** Given on stdin, which is then closed; without it the program reads nothing. */
  input?: string;
  /** The user to run as. The service is root, and a model's process never is. */
  user?: { readonly uid: number; readonly gid: number };
  /** SIGTERM to SIGKILL, in ms. */
  graceMs?: number;
}
export type ProcessEnd = "exit" | "aborted" | "timeout" | "too_large" | "spawn_failed";
/** `code` is the exit code of an `exit` (null for a signal). `stdout` is whole only for an `exit`. */
export interface ProcessResult { end: ProcessEnd; code: number | null; stdout: Buffer }

/**
 * Runs one program to its end. It never throws and never reports the program's error text, which may hold anything. The
 * program leads its own process group, and the group is killed on every early end and after every exit. Only a child that
 * calls `setsid` outlives the call: the service's unit has to bound those.
 */
export function runProcess(bin: string, args: readonly string[], o: ProcessOptions): Promise<ProcessResult> {
  const none = (end: ProcessEnd): ProcessResult => ({ end, code: null, stdout: Buffer.alloc(0) });
  if (o.signal.aborted) return Promise.resolve(none("aborted"));
  return new Promise((resolve) => {
    let child: ChildProcessByStdio<Writable | null, Readable, null>;
    // An argument list that is too long, or holds a NUL, is thrown rather than reported as an event.
    try { child = spawn(bin, [...args], { cwd: o.cwd, env: o.env, detached: true, stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "ignore"], ...(o.user ?? {}) }) as typeof child; } catch { return resolve(none("spawn_failed")); }
    const box = new ByteBox(o.maxBytes);
    let size = 0;
    let end: ProcessEnd = "exit";
    let kill: NodeJS.Timeout | undefined;
    let drop: NodeJS.Timeout | undefined;
    const group = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, sig); } catch { /* the group has ended */ }
    };
    const stop = (why: ProcessEnd): void => {
      if (end !== "exit") return;
      end = why;
      group("SIGTERM");
      kill = setTimeout(() => group("SIGKILL"), o.graceMs ?? 2_000);
    };
    const onAbort = (): void => stop("aborted");
    const timer = setTimeout(() => stop("timeout"), o.timeoutMs);
    const finish = (r: ProcessResult): void => {
      clearTimeout(timer);
      clearTimeout(kill);
      clearTimeout(drop);
      o.signal.removeEventListener("abort", onAbort);
      resolve(r);
    };
    o.signal.addEventListener("abort", onAbort, { once: true });
    // A program that ends before it has read its input is judged by its exit, not by the broken pipe.
    child.stdin?.on("error", () => {});
    child.stdin?.end(o.input);
    child.stdout.on("data", (c: Buffer) => {
      if (end !== "exit") return;
      size += c.length;
      if (size > o.maxBytes) return stop("too_large");
      box.add(c);
    });
    child.once("error", () => { if (child.pid === undefined) finish(none("spawn_failed")); });
    // `close` waits for the pipe, which something the program started may still hold. The group is killed, and a holder that
    // left the group gets the grace only: then the pipe is dropped, and an output that may be cut is never an `exit`.
    child.once("exit", () => {
      group("SIGKILL");
      drop = setTimeout(() => { if (end === "exit") end = "timeout"; child.stdout.destroy(); }, o.graceMs ?? 2_000);
    });
    child.once("close", (code) => finish(end === "exit" ? { end, code, stdout: Buffer.from(box.bytes()) } : none(end)));
  });
}
