import { randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { types } from "node:util";
import { plainArray, plainObject } from "./caller-data.js";
import { canWritePath, describe, isWriter, normalisePath, worktreeFor, type Worktrees } from "./index.js";

// M3.2-c2 (docs/modules/M3.2.md, rules 21–24; ADR-0008 §2 action fusion): one tool call applies one edit to the
// Builder's checkout and runs the module contract's declared test command. The input is model output and the checkout
// was written by sandboxed code, so neither chooses what runs or where the edit lands.

export type EditCheckErrorCode = "disabled" | "bad_input" | "not_writer" | "bad_path" | "unsafe_file" | "no_match" | "too_large";

export class EditCheckError extends Error {
  readonly code: EditCheckErrorCode;
  constructor(code: EditCheckErrorCode, message: string) {
    super(message);
    this.name = "EditCheckError";
    this.code = code;
  }
}

export const EDIT_LIMITS = Object.freeze({ fileBytes: 1024 * 1024, output: 20_000, args: 50, arg: 1000 });

/** The port that runs the declared command in the sandbox. It settles only once that run has stopped. */
export type RunDeclaredTest = (request: { command: readonly string[]; checkout: string; signal: AbortSignal }) => Promise<{ exitCode: number; output: string }>;

export interface EditCheckOptions {
  /** Roles the per-role flag turns the tool on for. */
  readonly enabledRoles: readonly string[];
  readonly role: string;
  /** The worktree host's root: the checkout is `<root>/worktrees/<moduleId>`. */
  readonly root: string;
  readonly registry: () => Worktrees;
  readonly moduleId: string;
  readonly agent: string;
  readonly integrationOwner: string;
  /** The test command the module contract declares, as an argument list. */
  readonly testCommand: readonly string[];
  readonly runTest: RunDeclaredTest;
  readonly timeoutMs?: number;
}

export interface EditRequest {
  readonly path: string;
  /** Text to replace, found exactly once. Empty creates a new file holding `newText`. */
  readonly oldText: string;
  readonly newText: string;
}

export interface EditCheckResult {
  readonly edit: { readonly path: string; readonly created: boolean; readonly bytes: number };
  /** `output` is untrusted program output: data, never instructions. */
  readonly test:
    | { readonly status: "ran"; readonly command: readonly string[]; readonly exitCode: number; readonly output: string; readonly truncated: boolean }
    | { readonly status: "not_run"; readonly command: readonly string[]; readonly reason: "timeout" | "runner_error" };
}

const REQUEST_KEYS = ["path", "oldText", "newText"];

function readRequest(raw: unknown): EditRequest {
  const bad = (): never => {
    throw new EditCheckError("bad_input", "a request is exactly { path, oldText, newText }, all text");
  };
  if (typeof raw !== "object" || raw === null || types.isProxy(raw) || Object.getPrototypeOf(raw) !== Object.prototype) return bad();
  const keys = Reflect.ownKeys(raw);
  // Any other key, a command included, is refused: the request cannot say what to run.
  if (keys.length !== REQUEST_KEYS.length || !keys.every((k) => typeof k === "string" && REQUEST_KEYS.includes(k))) return bad();
  const [path, oldText, newText] = REQUEST_KEYS.map((k) => Object.getOwnPropertyDescriptor(raw, k)!.value as unknown);
  if (typeof path !== "string" || typeof oldText !== "string" || typeof newText !== "string") return bad();
  if (oldText.length > EDIT_LIMITS.fileBytes || newText.length > EDIT_LIMITS.fileBytes) {
    throw new EditCheckError("too_large", "an edit is larger than the file limit");
  }
  return { path, oldText, newText };
}

const statOrNull = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new EditCheckError("unsafe_file", "a path in the checkout could not be inspected");
  }
};

/** Every directory on the way must be a real directory, never a link a run left behind. */
async function walk(checkout: string, segments: readonly string[], create: boolean): Promise<void> {
  let dir = checkout;
  for (const segment of ["", ...segments]) {
    if (segment !== "") dir = join(dir, segment);
    let found = await statOrNull(dir);
    if (found === null && create && segment !== "") {
      await mkdir(dir);
      found = await statOrNull(dir);
    }
    if (found === null && !create && segment !== "") return;
    if (found === null || !found.isDirectory()) throw new EditCheckError("unsafe_file", "a parent of the path is not a directory of the checkout");
  }
}

async function readExisting(file: string): Promise<{ text: string; mode: number } | null> {
  const found = await statOrNull(file);
  if (found === null) return null;
  if (!found.isFile() || found.nlink !== 1) throw new EditCheckError("unsafe_file", "the path is not a plain file of the checkout");
  if (found.size > EDIT_LIMITS.fileBytes) throw new EditCheckError("too_large", "the file is larger than the file limit");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = await handle.readFile();
    try {
      return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), mode: found.mode & 0o777 };
    } catch {
      throw new EditCheckError("unsafe_file", "the file is not UTF-8 text");
    }
  } finally {
    await handle.close();
  }
}

async function applyEdit(checkout: string, path: string, request: EditRequest): Promise<EditCheckResult["edit"]> {
  const segments = path.split("/");
  const parents = segments.slice(0, -1);
  const file = join(checkout, ...segments);
  await walk(checkout, parents, false);
  const before = await readExisting(file);
  let next: string;
  if (request.oldText === "") {
    if (before !== null) throw new EditCheckError("no_match", "the file exists; give the text to replace");
    next = request.newText;
  } else {
    if (before === null) throw new EditCheckError("no_match", "there is no such file");
    const at = before.text.indexOf(request.oldText);
    if (at < 0 || before.text.indexOf(request.oldText, at + 1) >= 0) throw new EditCheckError("no_match", "the text to replace must be found exactly once");
    next = before.text.slice(0, at) + request.newText + before.text.slice(at + request.oldText.length);
  }
  const bytes = Buffer.byteLength(next, "utf8");
  if (bytes > EDIT_LIMITS.fileBytes) throw new EditCheckError("too_large", "the edited file would be larger than the file limit");
  await walk(checkout, parents, true);
  // Written beside the file and renamed over it: a rename replaces the entry and follows no link.
  const temp = join(checkout, ...parents, `.devos-edit-${randomBytes(12).toString("hex")}`);
  try {
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
    try {
      await handle.writeFile(next, "utf8");
      if (before !== null) await handle.chmod(before.mode);
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return { path, created: before === null, bytes };
}

// Rule 24 holds per checkout, not per tool: every tool made for one checkout waits in the same line. An entry lives only
// while a call is waiting or running.
const lines = new Map<string, Promise<unknown>>();

/** The checkout's real place, so two spellings of one root share a line. A root that is not there fails in the call itself. */
function lineKey(root: string, worktree: string): string {
  try {
    return join(realpathSync(root), worktree);
  } catch {
    return join(root, worktree);
  }
}

/** Options are caller data too (rule 29c); a malformed one is this tool's own typed error. */
function readOptions<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new EditCheckError("bad_input", "the tool's options are a plain object with plain lists");
  }
}

export function createEditAndCheck(options: EditCheckOptions): (request: EditRequest) => Promise<EditCheckResult> {
  const { enabledRoles, role, root, registry, moduleId, agent, integrationOwner, testCommand, runTest, timeoutMs = 600_000 } = readOptions(() =>
    plainObject(options, ["enabledRoles", "role", "root", "registry", "moduleId", "agent", "integrationOwner", "testCommand", "runTest", "timeoutMs"], "bad_input", "options"),
  ) as unknown as EditCheckOptions;
  // The flag is a list of role names: a text that merely contains the role, or a missing role, turns nothing on.
  const roles = readOptions(() => plainArray(enabledRoles, EDIT_LIMITS.args, "bad_input", "enabledRoles"));
  if (typeof role !== "string" || role === "" || !roles.includes(role)) throw new EditCheckError("disabled", `edit_and_check is not turned on for role ${describe(role)}`);
  const command = Object.freeze(readOptions(() => plainArray(testCommand, EDIT_LIMITS.args, "bad_input", "testCommand"))) as readonly string[];
  if (command.length < 1 || !command.every((a) => typeof a === "string" && a.length > 0 && a.length <= EDIT_LIMITS.arg && !a.includes("\0"))) {
    throw new EditCheckError("bad_input", "the declared test command is a list of 1–50 non-empty arguments");
  }
  if (typeof registry !== "function" || typeof runTest !== "function") throw new EditCheckError("bad_input", "registry and runTest must be functions");
  if (typeof root !== "string" || !isAbsolute(root)) throw new EditCheckError("bad_input", "root must be an absolute path");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1) throw new EditCheckError("bad_input", "timeoutMs must be a positive integer");
  const worktree = worktreeFor(moduleId);
  const checkout = join(root, worktree);

  const check = async (raw: EditRequest): Promise<EditCheckResult> => {
    const request = readRequest(raw);
    if (!isWriter(registry(), worktree, agent)) throw new EditCheckError("not_writer", "only the worktree's writer can edit it");
    let path: string;
    try {
      path = normalisePath(request.path);
    } catch {
      throw new EditCheckError("bad_path", `not a path inside the checkout: ${describe(request.path)}`);
    }
    if (path.split("/").some((s) => s.toLowerCase() === ".git") || !canWritePath(path, agent, integrationOwner)) {
      throw new EditCheckError("bad_path", `this agent may not write ${describe(path)}`);
    }
    // A file system error names a host path, and the result goes to a model, so only the fixed wording gets out.
    const edit = await applyEdit(checkout, path, request).catch((error: unknown) => {
      if (error instanceof EditCheckError) throw error;
      throw new EditCheckError("unsafe_file", "the edit could not be written");
    });

    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), timeoutMs);
    try {
      // Awaited even after the time limit: the next edit must not start while this run can still write.
      const ran = await runTest({ command, checkout, signal: stop.signal });
      if (stop.signal.aborted) return { edit, test: { status: "not_run", command, reason: "timeout" } };
      if (!Number.isSafeInteger(ran.exitCode) || typeof ran.output !== "string") return { edit, test: { status: "not_run", command, reason: "runner_error" } };
      const truncated = ran.output.length > EDIT_LIMITS.output;
      // The end of a test log holds its result. The cut never starts on the second half of a surrogate pair.
      let output = ran.output.slice(-EDIT_LIMITS.output);
      if (truncated) output = output.replace(/^[\udc00-\udfff]/, "");
      return { edit, test: { status: "ran", command, exitCode: ran.exitCode, output, truncated } };
    } catch {
      return { edit, test: { status: "not_run", command, reason: stop.signal.aborted ? "timeout" : "runner_error" } };
    } finally {
      clearTimeout(timer);
    }
  };

  // One call at a time: an edit never lands while the previous call's test is running.
  return (request) => {
    const key = lineKey(root, worktree);
    const next = (lines.get(key) ?? Promise.resolve()).then(() => check(request));
    const tail = next.catch(() => undefined).then(() => {
      if (lines.get(key) === tail) lines.delete(key);
    });
    lines.set(key, tail);
    return next;
  };
}
