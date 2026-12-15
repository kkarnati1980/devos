// M3.5-a (docs/modules/M3.5.md): the decisions of the preview pipeline, with no I/O. The caller reads the facts from
// DevOS's database and GitHub; nothing here trusts a fact about one commit for another.

export class ReleaseError extends Error {
  constructor(readonly code: "bad_input", message: string) { super(message); this.name = "ReleaseError"; }
}
const bad = (message: string): never => { throw new ReleaseError("bad_input", message); };

const SHA = /^[0-9a-f]{40}$/;
/** M3.2's `planModules` takes at most this many modules. */
const MAX_MODULES = 500;
/** Decision 7: the same SHA is submitted at most twice. */
export const MAX_DEPLOY_ATTEMPTS = 2;

/** One stored result and the commit it was produced on. */
export interface Proof { sha: string; ok: boolean }
export type ProofName = "tests" | "review" | "readiness";
export type Evidence = Readonly<Record<ProofName, Proof | null>>;

/** ADR-0012 AT13: a commit may go to preview only with all three results ok on that commit itself. */
export function previewReady(sha: string, evidence: Evidence): { ready: boolean; missing: ProofName[] } {
  if (!SHA.test(sha)) bad("sha must be 40 lower-case hex characters");
  const names: ProofName[] = ["tests", "review", "readiness"];
  const missing = names.filter((n) => { const p = evidence[n]; return !(p && p.ok === true && p.sha === sha); });
  return { ready: missing.length === 0, missing };
}

/** A result for one commit: not asked for, being produced, or in. */
export type Result = "none" | "running" | "green" | "red";
export type Results = Readonly<Record<ProofName, Result>>;

export interface ReleaseModule {
  id: string;
  dependsOn: readonly string[];
  /** `building`: with its Builder, first time or for a fix. `handed_off`: its PR head is the Builder's finished work. */
  status: "building" | "handed_off" | "merged" | "deadlocked";
  head: string | null;
  /** `main`'s commit is an ancestor of `head`. */
  hasMain: boolean;
}

export interface ReleaseProject {
  /** `module`: whose head `main` was moved to; null for the template's own commit. */
  main: { sha: string; module: string | null };
  /** In plan order (M3.2 `planModules`). */
  modules: readonly ReleaseModule[];
  evidence(sha: string): Results;
  /** The newest preview deploy. `attempts`: how often that commit was submitted. */
  preview: { sha: string; status: "running" | "succeeded" | "failed"; attempts: number } | null;
}

export type Step =
  | { step: "idle" }
  | { step: "wait"; for: ProofName | "preview" | "module"; sha: string }
  | { step: "deploy"; sha: string }
  | { step: "fix"; module: string; sha: string; reason: ProofName | "preview" }
  | { step: "update"; module: string; head: string }
  | { step: "test" | "readiness" | "review" | "merge"; module: string; sha: string };

/** Decision 3: the paid proof is asked for last. */
const PROOFS: readonly [ProofName, "test" | "readiness" | "review"][] = [["tests", "test"], ["readiness", "readiness"], ["review", "review"]];

function check(p: ReleaseProject): Map<string, ReleaseModule> {
  if (!SHA.test(p.main.sha)) bad("main.sha must be 40 lower-case hex characters");
  if (p.modules.length > MAX_MODULES) bad(`at most ${MAX_MODULES} modules`);
  const byId = new Map<string, ReleaseModule>();
  for (const m of p.modules) {
    if (byId.has(m.id)) bad("a module is listed twice");
    if (m.head !== null && !SHA.test(m.head)) bad("a module head must be 40 lower-case hex characters");
    if (m.status === "handed_off" && m.head === null) bad("a handed-off module has no head");
    byId.set(m.id, m);
  }
  for (const m of p.modules) if (m.dependsOn.some((d) => !byId.has(d))) bad("a module depends on one that is not in the plan");
  if (p.main.module !== null && !byId.has(p.main.module)) bad("main.module is not in the plan");
  return byId;
}

/** The one next step of a project (contract, "Behaviour of `releaseStep`"). */
export function releaseStep(p: ReleaseProject): Step {
  const byId = check(p);
  const { sha } = p.main;
  if (p.preview?.status === "running") return { step: "wait", for: "preview", sha: p.preview.sha };

  // The module whose commit broke preview; only it may take the turn until `main` is good again (decision 11).
  let broke: ReleaseModule | null = null;
  const onPreview = p.preview?.sha === sha ? p.preview : null;
  if (onPreview?.status !== "succeeded") {
    const r = p.evidence(sha);
    // `main` without all three is the template's commit (decision 1): nothing to deploy yet.
    if (PROOFS.every(([name]) => r[name] === "green")) {
      if (onPreview === null || onPreview.attempts < MAX_DEPLOY_ATTEMPTS) return { step: "deploy", sha };
      if (p.main.module === null) return bad("a proven main commit names no module");
      broke = byId.get(p.main.module) as ReleaseModule;
      if (broke.status === "merged") return { step: "fix", module: broke.id, sha, reason: "preview" };
      if (broke.status !== "handed_off") return { step: "wait", for: "module", sha };
    }
  }

  const ready = (m: ReleaseModule): boolean => m.status === "handed_off" && m.dependsOn.every((d) => byId.get(d)?.status === "merged");
  const turn = broke ?? p.modules.find(ready);
  if (!turn) return { step: "idle" };
  const module = turn.id;
  const head = turn.head as string;
  if (!turn.hasMain) return { step: "update", module, head };
  const r = p.evidence(head);
  for (const [name, step] of PROOFS) {
    if (r[name] === "none") return { step, module, sha: head };
    if (r[name] === "running") return { step: "wait", for: name, sha: head };
    if (r[name] !== "green") return { step: "fix", module, sha: head, reason: name };
  }
  return { step: "merge", module, sha: head };
}
