// M3.3-c1 (docs/modules/M3.3.md, decisions 11 and 12; AT9): the Tester job's core. It runs a plan's tests on one commit,
// one sandbox run per test and one after another, and stores one row per test. What a test did comes only from the
// sandbox port's answer, which c2 fills from the launcher, outside the sandbox; no file or output of the code under test
// is read here.
import { evidenceFor, moduleStatus } from "./evidence.js";
import type { PlanEntry, TestPlan } from "./plan.js";
import { EvidenceStoreError, type EvidenceStore } from "./store.js";

/**
 * How one sandbox run ended. `ended`: the command ran and its end is known; a timeout has no exit code, and a run
 * that ended with a signal or a sandbox error names it, so it is never a pass (decision 4). `no_result`: nothing is known
 * about the code under test (the launcher was busy or unreachable, the run was lost, or the port stopped it on `signal`,
 * reason `cancelled`), so no row is written: a row on a SHA is final (decision 10). Only the port knows whether it stopped
 * the run itself, so a test that ended on its own is `ended`, also when the job was cancelled meanwhile.
 */
export type SandboxEnd =
  | { kind: "ended"; exitCode: number | null; timedOut: boolean; signal?: string | null; error?: string | null; outputRef?: string | null }
  | { kind: "no_result"; reason: string };

/** Runs one test's declared command in a fresh sandbox on a fresh checkout of `sha`. */
export type TestSandbox = (sha: string, entry: Readonly<PlanEntry>, signal?: AbortSignal) => Promise<SandboxEnd>;

export interface RunPlanDeps { store: EvidenceStore; sandbox: TestSandbox; signal?: AbortSignal }

/** `done`: every test of the plan has a row on the commit. `stopped`: `testId` and any test after it may still need one. */
export type RunPlanResult = { status: "done" } | { status: "stopped"; testId: string; reason: string };

/**
 * `plan` is the stored plan's JSON text. A test that already has a row on the commit is not run again, so a job
 * delivered twice, or resumed after a crash, finishes the rest. A failing test does not stop the others: the Builder
 * gets every failure at once. Bad input is a `TesterError` before anything runs; a store failure is thrown.
 */
export async function runPlan(job: { projectId: string; sha: string; plan: string }, deps: RunPlanDeps): Promise<RunPlanResult> {
  const { projectId, sha, plan } = job;
  moduleStatus(sha, plan, "[]"); // refuses a sha or a plan that testPlan could not have returned
  const entries = (JSON.parse(plan) as TestPlan).entries;
  const stored = JSON.parse(await deps.store.evidenceOn(projectId, sha)) as { testId: string }[];
  const have = new Set(stored.map((r) => r.testId.toLowerCase()));
  for (const entry of entries) {
    if (have.has(entry.id.toLowerCase())) continue;
    const stop = (reason: string): RunPlanResult => ({ status: "stopped", testId: entry.id, reason });
    if (deps.signal?.aborted) return stop("cancelled");
    const end = await deps.sandbox(sha, Object.freeze(entry), deps.signal);
    if (end.kind !== "ended") return stop(end.reason);
    const result = JSON.stringify({ exitCode: end.exitCode, timedOut: end.timedOut, signal: end.signal ?? null, error: end.error ?? null, outputRef: end.outputRef ?? null });
    try {
      await deps.store.record(projectId, JSON.stringify(evidenceFor(sha, JSON.stringify(entry), result)));
    } catch (e) {
      // Another delivery of the job stored this test first, and the first row stands (AT8). c2 allows one running job per
      // commit, so two results of one test do not happen there (decision 12).
      if (!(e instanceof EvidenceStoreError) || e.code !== "evidence-exists") throw e;
    }
  }
  return { status: "done" };
}

/**
 * Decision 12, what M3.5's `evidence(sha).tests` asks: `red` when any test failed on the commit or the plan holds none,
 * `green` when all passed, and `none` while a test has no row yet and none failed. Whether a job is running is the caller's.
 */
export function testsOn(sha: string, plan: string, evidence: string): "none" | "red" | "green" {
  const s = moduleStatus(sha, plan, evidence);
  if (s.status === "green") return "green";
  return s.reason === "no-tests" || s.failing.length > 0 ? "red" : "none";
}
