// S6-c2-b-1 (docs/modules/S6.md, decision 17): the host's scan service. It makes the clone, runs the asked scans one
// after the other and keeps the answer until it is asked for. It stores nothing and holds none of DevOS's keys but the
// one that reads the repos, which only git sees.
import { chmod, chown, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { cloneCommits, type CloneOptions, type Remote } from "./clone.js";
import type { DependencyTools } from "./change-scan.js";
import { provenBy, ReadinessError } from "./index.js";
import { runScan, type ScanUser } from "./scan-process.js";
import { MAX_ANSWER, MAX_REQUEST, parseScanRequest, scanned, type OutageCause, type ScanAnswer, type ScanRequest, type ScansDone } from "./scan-request.js";
import { MAX_FINDINGS, type Finding, type ScanResult, type SourceInput } from "./source-scan.js";

/** An image of the commit that was built for the scan only. */
export interface BuiltImage { image: string; bases: readonly string[]; remove(): Promise<void> }
export interface ScanServiceOptions {
  /** The service's own folder, on a disk with room for an image. Its process has it as `TMPDIR`, so the scans write there too. */
  root: string;
  remoteOf: (project: string) => Promise<Remote>;
  clone?: CloneOptions;
  /** Builds the commit's image, with limits of its own; null when the app's own build fails. It throws when it could not try. */
  build: (src: SourceInput) => Promise<BuiltImage | null>;
  /** Paths of DevOS's own programs, rules and template; never files of an app. */
  files: Pick<DependencyTools, "depsCheck" | "licenceCheck" | "licencePolicy"> & { gitleaks: string; floorCheck: string; migrationsCheck: string; template: string };
  /** The account of every scan that needs no Docker. The caller lets its group enter `root`. */
  user?: ScanUser;
  /** For tests: the docker and npm programs, and the program that takes the network away. */
  programs?: { docker?: string; npm?: string; offline?: readonly string[] };
  /** Ids and fixed words only. */
  log?: (line: Record<string, unknown>) => void;
  /** How long a caller may take to send its line, and to read the answer (default 10 s). */
  ioTimeoutMs?: number;
}

/** A root service may do this; where it cannot, the scan does not start and is an outage. */
export const OFFLINE = ["unshare", "--net", "--"];
/** Finished jobs that are kept for a caller that asks late. */
const KEPT = 8;
const MAX_NAME = 500;
/** Every text of a finding can hold a name that the app chose. */
const short = (f: Finding): Finding => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === "string" && v.length > MAX_NAME ? `${v.slice(0, MAX_NAME)}…` : v])) as unknown as Finding;
const brief = (r: ScanResult): ScanResult => ({ check: r.check, ok: r.ok, total: r.total, findings: r.findings.map(short) });

/** Empties the service's folder of what an earlier process left. Returns what could not be removed. */
async function sweep(root: string): Promise<number> {
  let left = 0;
  for (const name of await readdir(root)) if (name.startsWith("s6-")) await rm(join(root, name), { recursive: true, force: true }).catch(() => { left += 1; });
  return left;
}

/** The server; the caller listens on the socket and sets its owner and mode. Call it once, before anything else uses `root`. */
export async function createScanServer(o: ScanServiceOptions): Promise<Server> {
  const log = (line: Record<string, unknown>): void => { try { o.log?.(line); } catch { /* a log never changes an answer */ } };
  const left = await sweep(o.root);
  if (left > 0) log({ event: "scan-sweep-left", count: left });
  const user = o.user === undefined ? {} : { user: o.user };
  const alone = { within: o.programs?.offline ?? OFFLINE, ...user };
  const { gitleaks, floorCheck, migrationsCheck, template, ...deps } = o.files;

  async function scans(req: ScanRequest, home: string, at: (step: OutageCause) => void): Promise<ScansDone> {
    const wanted = new Set(scanned(req.checks));
    const tested = req.checks.filter((c) => provenBy(c) === "test");
    const results: ScanResult[] = [];
    const add = (r: ScanResult): void => { if (wanted.has(r.check)) results.push(brief(r)); };
    const done: ScansDone = { state: "done", results, contracts: [], tests: [], licences: null };

    at("clone");
    const src: SourceInput = { repo: join(home, "repo.git"), sha: req.sha };
    await cloneCommits(src.repo, await o.remoteOf(req.project), req.since === null ? [req.sha] : [req.sha, req.since], o.clone);
    if (wanted.has("F1-1")) { at("secrets"); add(await runScan({ scan: "secrets", src, gitleaks }, alone)); }
    if (wanted.has("F2-1") || wanted.has("F1-4")) {
      at("floor");
      const r = await runScan({ scan: "floor", src, floorCheck }, alone);
      add(r.clients); add(r.browser);
    }
    if (tested.length > 0) { at("tests"); done.tests = await runScan({ scan: "tests", src, template, checks: tested }, alone); }
    if (wanted.has("SM-06-L2")) {
      at("migrations");
      const r = await runScan({ scan: "migrations", src, since: req.since, migrationsCheck }, alone);
      add(r);
      done.contracts = r.contracts.slice(0, MAX_FINDINGS).map(short);
    }
    if (wanted.has("SM-14-L1") || wanted.has("SM-14-F1")) {
      at("dependencies");
      const r = await runScan({ scan: "dependencies", src, tools: { ...deps, approved: req.approved, ...(o.programs?.npm === undefined ? {} : { npm: o.programs.npm }) } }, user);
      add(r.audit); add(r.licences);
      if (wanted.has("SM-14-F1")) done.licences = r.licences.report;
    }
    if (wanted.has("F1-2") || wanted.has("F1-3")) {
      at("build");
      const built = await o.build(src);
      if (built === null) {
        const findings = [{ rule: "build_failed", file: "Dockerfile", line: null, object: null }];
        for (const check of ["F1-2", "F1-3"]) add({ check, ok: false, total: 1, findings });
      } else try {
        at("image");
        const r = await runScan({ scan: "image", input: { image: built.image, bases: built.bases, env: req.env }, tools: { gitleaks, ...(o.programs?.docker === undefined ? {} : { docker: o.programs.docker }) } });
        add(r.image); add(r.bundle);
      } finally { await built.remove().catch(() => log({ event: "scan-image-left", project: req.project, sha: req.sha })); }
    }
    return done;
  }

  /** Never rejects. A step that could not run ends the job: the report would be incomplete without it (decision 8). */
  async function job(req: ScanRequest): Promise<ScanAnswer> {
    const { project, sha } = req, from = performance.now();
    let cause: OutageCause = "clone", home: string | null = null, why = "";
    let answer: ScanAnswer;
    try {
      home = await mkdtemp(join(o.root, "s6-job-"));
      // The scans read the clone and can change nothing in it.
      if (o.user !== undefined) { await chown(home, -1, o.user.gid); await chmod(home, 0o750); }
      answer = await scans(req, home, (step) => { cause = step; });
      if (Buffer.byteLength(JSON.stringify(answer)) >= MAX_ANSWER) answer = { state: "outage", cause: cause = "too_large" };
    } catch (e) {
      why = e instanceof ReadinessError ? e.message : "unknown"; // the package's own fixed words
      answer = { state: "outage", cause };
    }
    if (home !== null) await rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => log({ event: "scan-folder-left", project, sha }));
    log({ event: "scan-job", project, sha, state: answer.state, ...(answer.state === "outage" ? { cause, why } : {}), ms: Math.round(performance.now() - from) });
    return answer;
  }

  let running: string | null = null;
  const finished = new Map<string, ScanAnswer>();
  function answerTo(line: string): ScanAnswer {
    let v: unknown;
    try { v = JSON.parse(line); } catch { return { state: "refused" }; }
    const req = parseScanRequest(v);
    if (req === null) return { state: "refused" };
    const key = JSON.stringify(req);
    const had = finished.get(key);
    // An outage is told once: the next time that it is asked for, the job runs again.
    if (had !== undefined) { if (had.state === "outage") finished.delete(key); return had; }
    if (running !== null) return { state: running === key ? "running" : "busy" };
    running = key;
    void job(req).then((a) => {
      running = null;
      finished.set(key, a);
      for (const old of finished.keys()) { if (finished.size <= KEPT) break; finished.delete(old); }
    });
    return { state: "running" };
  }

  const io = o.ioTimeoutMs ?? 10_000;
  return createServer((sock) => {
    const parts: Buffer[] = [];
    let size = 0, taken = false;
    let timer = setTimeout(() => sock.destroy(), io);
    sock.on("data", (c: Buffer) => {
      if (taken) return void sock.destroy(); // nothing may follow the line
      size += c.length;
      parts.push(c);
      const nl = c.indexOf(0x0a);
      if (nl === -1 && size <= MAX_REQUEST) return;
      taken = true;
      clearTimeout(timer);
      timer = setTimeout(() => sock.destroy(), io);
      const whole = size <= MAX_REQUEST && nl === c.length - 1;
      sock.end(`${JSON.stringify(whole ? answerTo(Buffer.concat(parts).toString("utf8")) : { state: "refused" })}\n`);
    });
    sock.on("error", () => {});
    sock.on("close", () => clearTimeout(timer));
  });
}
