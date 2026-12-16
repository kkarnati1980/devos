// S6-c2-b-1 (docs/modules/S6.md, decision 17): what is asked of the host's scan service and what it answers, and the
// asking side. An answer comes at once: a scan takes minutes, so the caller asks again until it is done.
import { createConnection } from "node:net";
import { NAME, VERSION } from "./change-scan.js";
import { provenBy, ReadinessError, type StandardCheck } from "./index.js";
import type { Finding, ScanResult } from "./source-scan.js";

export type AskedCheck = Pick<StandardCheck, "id" | "module" | "how">;
export interface ScanRequest {
  project: string;
  sha: string;
  /** The commit of the last release, or null. */
  since: string | null;
  /** The selected checks, all of them: the service works out which are scans and which tests it compares. */
  checks: readonly AskedCheck[];
  /** The names of the variables that DevOS sets on the app. */
  env: readonly string[];
  /** Copyleft that KK approved for this app (D13). */
  approved: readonly { name: string; versions: readonly string[]; licence: string }[];
}
export const CAUSES = ["clone", "secrets", "floor", "tests", "migrations", "dependencies", "build", "image", "too_large"] as const;
/** The step that could not run. */
export type OutageCause = (typeof CAUSES)[number];
export interface ScansDone {
  state: "done";
  /** One for each asked check that a scan proves, and one for F1-4. */
  results: ScanResult[];
  /** Destructive steps that the app declared: with any, SM-06-L2 stays open for Codex (decision 13). At most 200. */
  contracts: Finding[];
  /** Decision 6: the checks whose test in this commit does not count. */
  tests: { check: string; reason: "test_changed" | "demo_unchanged" }[];
  /** The licence report, when SM-14-F1 is asked for. */
  licences: Record<string, string[]> | null;
}
/** `busy`: another job is running, and this one was not started. `refused`: the request is not one the service takes. */
export type ScanAnswer = { state: "running" | "busy" | "refused" } | { state: "outage"; cause: OutageCause } | ScansDone;

/** A request with every check, 200 variables and 200 approvals is far below it. */
export const MAX_REQUEST = 1024 * 1024;
export const MAX_ANSWER = 16 * 1024 * 1024;
const MAX_ITEMS = 200;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (v: unknown, names: readonly string[]): v is Record<string, unknown> => isObj(v) && Object.keys(v).length === names.length && names.every((n) => Object.hasOwn(v, n));
const says = (v: unknown, form: RegExp, max = 300): v is string => typeof v === "string" && v.length <= max && form.test(v);
const list = <T>(v: unknown, item: (x: unknown) => x is T, min = 0): v is T[] => Array.isArray(v) && v.length >= min && v.length <= MAX_ITEMS && v.every(item);

const SHA = /^[0-9a-f]{40}$/;
const isCheck = (v: unknown): v is AskedCheck => keys(v, ["id", "module", "how"]) && says(v.id, /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/, 20) && says(v.module, /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/, 20) && ["auto", "review", "both"].includes(v.how as string);
const isEnv = (v: unknown): v is string => says(v, /^[A-Za-z_][A-Za-z0-9_]*$/, 128);
const isVersion = (v: unknown): v is string => says(v, VERSION);
const isApproval = (v: unknown): v is ScanRequest["approved"][number] => keys(v, ["name", "versions", "licence"]) && says(v.name, NAME) && list(v.versions, isVersion, 1) && says(v.licence, /^[ -~]+$/);

/** The request as plain data with its keys in one order, so equal requests have equal text; null for anything else. */
export function parseScanRequest(v: unknown): ScanRequest | null {
  if (!keys(v, ["project", "sha", "since", "checks", "env", "approved"])) return null;
  const { project, sha, since, checks, env, approved } = v;
  if (!says(project, /^[a-z0-9][a-z0-9-]*$/, 63) || !says(sha, SHA) || !(since === null || says(since, SHA))) return null;
  if (!list(checks, isCheck, 1) || new Set(checks.map((c) => c.id)).size !== checks.length || !list(env, isEnv) || !list(approved, isApproval)) return null;
  return {
    project, sha, since, checks: checks.map(({ id, module, how }) => ({ id, module, how })), env: [...env],
    approved: approved.map(({ name, versions, licence }) => ({ name, versions: [...versions], licence })),
  };
}

/** The asked checks that the service gives a result for. */
export const scanned = (checks: readonly AskedCheck[]): string[] => checks.filter((c) => provenBy(c) === "scan" || c.id === "F1-4").map((c) => c.id);

const isFinding = (v: unknown): v is Finding => isObj(v) && typeof v.rule === "string" && typeof v.file === "string" && (v.line === null || typeof v.line === "number") && (v.object === null || typeof v.object === "string");
const isResult = (v: unknown): v is ScanResult => keys(v, ["check", "ok", "total", "findings"]) && typeof v.check === "string" && Number.isSafeInteger(v.total) && v.ok === (v.total === 0) && list(v.findings, isFinding) && (v.findings.length === 0) === v.ok;

/** The answer to `req`, or null: one that leaves an asked check out, or says more than was asked, is none. */
export function parseScanAnswer(v: unknown, req: ScanRequest): ScanAnswer | null {
  if (!isObj(v)) return null;
  if (keys(v, ["state"]) && (v.state === "running" || v.state === "busy" || v.state === "refused")) return { state: v.state };
  if (keys(v, ["state", "cause"]) && v.state === "outage") { const cause = CAUSES.find((c) => c === v.cause); return cause === undefined ? null : { state: "outage", cause }; }
  if (!keys(v, ["state", "results", "contracts", "tests", "licences"]) || v.state !== "done") return null;
  const asked = scanned(req.checks), tested = req.checks.filter((c) => provenBy(c) === "test").map((c) => c.id);
  const { results, contracts, tests, licences } = v;
  const isTest = (t: unknown): t is ScansDone["tests"][number] => keys(t, ["check", "reason"]) && tested.includes(t.check as string) && (t.reason === "test_changed" || t.reason === "demo_unchanged");
  if (!list(results, isResult) || !list(contracts, isFinding) || !list(tests, isTest)) return null;
  if (results.length !== asked.length || !asked.every((id) => results.some((r) => r.check === id))) return null;
  if (licences === null ? asked.includes("SM-14-F1") : !isObj(licences) || !Object.values(licences).every((l) => Array.isArray(l) && l.every((p) => typeof p === "string"))) return null;
  return { state: "done", results, contracts, tests, licences: licences as ScansDone["licences"] };
}

/**
 * Asks once. `no_answer`: the service could not be reached, or what it said is no answer; nothing is known of the job then,
 * and asking again is always safe, because the service starts a job once and a finished one answers again.
 */
export function askScans(socketPath: string, request: ScanRequest, { timeoutMs = 30_000 }: { timeoutMs?: number } = {}): Promise<ScanAnswer | { state: "no_answer" }> {
  const req = parseScanRequest(request);
  if (req === null) throw new ReadinessError("bad_input", "the scan request is not valid");
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    let size = 0;
    const sock = createConnection({ path: socketPath });
    const end = (a: ScanAnswer | null): void => { clearTimeout(timer); sock.destroy(); resolve(a ?? { state: "no_answer" }); };
    const timer = setTimeout(() => end(null), timeoutMs);
    sock.on("connect", () => sock.write(`${JSON.stringify(req)}\n`));
    sock.on("data", (c: Buffer) => { size += c.length; if (size > MAX_ANSWER) end(null); else parts.push(c); });
    sock.on("error", () => end(null));
    sock.on("close", () => end(null));
    sock.on("end", () => {
      const text = Buffer.concat(parts).toString("utf8");
      // The line end says that the answer is whole.
      let said: unknown = null;
      if (text.endsWith("\n")) try { said = JSON.parse(text); } catch { /* no answer */ }
      end(parseScanAnswer(said, req));
    });
  });
}
