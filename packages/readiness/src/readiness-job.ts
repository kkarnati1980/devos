// S6-c2-b-4a (docs/modules/S6.md, decision 21): from the tests' results and the host's scans to the stored report of one
// commit. It waits for the scans, counts the outages and says what the feed shows. What it reads and where it stores are
// given to it, so nothing here needs the run engine.
import { provenBy, readinessReport, ReadinessError, type CheckResult, type ReadinessReport, type ReadinessInput } from "./index.js";
import type { Saved } from "./report-store.js";
import type { OutageCause, ScanAnswer, ScanRequest, ScansDone } from "./scan-request.js";
import type { Finding } from "./source-scan.js";

export interface JobInput extends Omit<ReadinessInput, "results" | "contracts"> {
  project: string;
  since: string | null;
  env: ScanRequest["env"];
  approved: ScanRequest["approved"];
  /** M3.3's results of the template's tests. */
  tests: readonly CheckResult[];
}
export interface JobDeps {
  ask: (request: ScanRequest) => Promise<ScanAnswer | { state: "no_answer" }>;
  save: (report: ReadinessReport) => Promise<Saved>;
  /** M3.3's redaction. Every text of the app goes through it before it leaves this function. */
  redact: (text: string) => string;
  signal: AbortSignal;
  /** Tests only. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}
/** A place and a rule, for the Builder and the feed. `reason` instead where a test failed or does not count (decision 6). */
export interface Told { check: string; total: number; findings: Finding[]; reason?: "test_failed" | "test_changed" | "demo_unchanged" }
export type JobEnd =
  /** `saved` is `differs` when this commit had another report: that one stays, and the feed says so. */
  | { state: "green" | "red"; report: ReadinessReport; saved: Saved; failed: Told[]; contracts: Finding[]; licences: ScansDone["licences"] }
  /** Nothing failed and nothing was stored: these checks have no result. */
  | { state: "incomplete"; missing: string[] }
  /** The scans could not be run: the module is `deadlocked` for a technical reason. */
  | { state: "outage"; cause: OutageCause | "no_answer" | "refused" | "busy" | "running"; tries: number }
  | { state: "stopped" };

/** Outages in a row that end the job (decision 8). */
export const TRIES = 3;
const ASK_MS = 10_000, AGAIN_MS = 60_000;
/** How long the service may be silent (it restarts at an install), busy with other apps, or at work on this one. */
const SILENT_MS = 10 * 60_000, BUSY_MS = 6 * 3_600_000, RUNNING_MS = 4 * 3_600_000;

const wait = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) return resolve();
  const end = (): void => { clearTimeout(timer); signal.removeEventListener("abort", end); resolve(); };
  const timer = setTimeout(end, ms);
  signal.addEventListener("abort", end, { once: true });
});

/** Asks until the scans are done, or until it is clear that they will not be. */
async function scans(request: ScanRequest, d: JobDeps): Promise<ScansDone | Extract<JobEnd, { state: "outage" | "stopped" }>> {
  const sleep = d.sleep ?? wait, now = d.now ?? (() => performance.now());
  let tries = 0, began: Partial<Record<"no_answer" | "busy" | "running", number>> = {};
  for (;;) {
    if (d.signal.aborted) return { state: "stopped" };
    const a = await d.ask(request);
    if (a.state === "done") return a;
    // The same request is refused each time.
    if (a.state === "refused") return { state: "outage", cause: "refused", tries: tries + 1 };
    if (a.state === "outage") {
      tries += 1;
      if (tries === TRIES) return { state: "outage", cause: a.cause, tries };
      began = {};
      await sleep(AGAIN_MS, d.signal);
      continue;
    }
    // Work and waiting count from their first answer, also across a silence: a service that a scan brings down starts the
    // same scan again each time, and would never be done. Only silence begins anew with any answer.
    if (a.state !== "no_answer") delete began.no_answer;
    const since = began[a.state] ??= now();
    const most = { no_answer: SILENT_MS, busy: BUSY_MS, running: RUNNING_MS }[a.state];
    if (now() - since >= most) return { state: "outage", cause: a.state, tries: tries + 1 };
    await sleep(ASK_MS, d.signal);
  }
}

export async function readinessJob(input: JobInput, d: JobDeps): Promise<JobEnd> {
  const { project, sha, since, env, approved, checks, standard, unselected, tests } = input;
  // The service's results are the only ones for its own checks: one from elsewhere would be the app's word.
  if (tests.some((t) => !checks.some((c) => c.id === t.check && provenBy(c) === "test"))) throw new ReadinessError("bad_input", "a test's result is for a check that no test proves");
  const asked = checks.map(({ id, module, how }) => ({ id, module, how }));
  const done = await scans({ project, sha, since, checks: asked, env, approved }, d);
  if (done.state !== "done") return done;

  const voided = new Set(done.tests.map((t) => t.check));
  const report = readinessReport({
    sha, standard, checks, unselected, contracts: done.contracts.length > 0,
    results: [
      ...tests,
      ...done.results.map((r) => ({ check: r.check, sha, ok: r.ok, evidence: null })),
      ...[...voided].map((check) => ({ check, sha, ok: false, evidence: null })),
    ],
  });
  if (report.result === "incomplete") return { state: "incomplete", missing: report.checks.filter((c) => c.state === "missing").map((c) => c.id) };
  const clean = (f: Finding): Finding => ({
    ...f, file: d.redact(f.file), object: f.object === null ? null : d.redact(f.object),
    ...(f.package === undefined ? {} : { package: d.redact(f.package) }), ...(f.name === undefined ? {} : { name: d.redact(f.name) }),
  });
  const failed: Told[] = [
    ...new Map(tests.filter((t) => !t.ok && t.sha === sha && !voided.has(t.check)).map((t) => [t.check, { check: t.check, total: 1, findings: [], reason: "test_failed" as const }])).values(),
    ...done.results.filter((r) => !r.ok).map((r) => ({ check: r.check, total: r.total, findings: r.findings.map(clean) })),
    ...done.tests.map((t) => ({ check: t.check, total: 1, findings: [], reason: t.reason })),
  ];
  return { state: report.result, report, saved: await d.save(report), failed, contracts: done.contracts.map(clean), licences: done.licences };
}
