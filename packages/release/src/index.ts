// M3.5-a (docs/modules/M3.5.md): the decisions of the preview pipeline, with no I/O. The caller reads the facts from
// DevOS's database and GitHub; nothing here trusts a fact about one commit for another.

export * from "./github.js";
export * from "./coolify.js";
export * from "./smoke.js";

export class ReleaseError extends Error {
  constructor(readonly code: "bad_input", message: string) { super(message); this.name = "ReleaseError"; }
}
const bad = (message: string): never => { throw new ReleaseError("bad_input", message); };

const SHA = /^[0-9a-f]{40}$/;
/** M3.2's bounds: one plan of 500 modules, and 5,000 merged before it. */
const MAX_MODULES = 5_500;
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
  /** `main`'s commit is an ancestor of `head` (or is `head`). */
  hasMain: boolean;
  /** The newest head of this module that a finished `merge` step recorded. It stays when the module is reopened. */
  mergedSha: string | null;
}

export interface ReleaseProject {
  /** `main`'s commit, read from GitHub. */
  main: string;
  /** Modules merged by earlier plans first (M3.2's `done`), then this plan's, in plan order (M3.2 `planModules`). */
  modules: readonly ReleaseModule[];
  evidence(sha: string): Results;
  /** The merge stored before `main` is moved, and cleared with its outcome (decision 12). */
  merging: { module: string; sha: string } | null;
  /** The newest preview deploy. `attempts`: submissions of that commit, over all its deploys, since the last grant. */
  preview: { sha: string; status: "running" | "succeeded" | "failed"; attempts: number } | null;
}

export type Step =
  | { step: "idle" }
  | { step: "wait"; for: ProofName | "preview" | "module"; sha: string }
  | { step: "deploy"; sha: string }
  | { step: "fix"; module: string; sha: string; reason: ProofName | "preview" | "no_commit" }
  | { step: "update"; module: string; head: string }
  | { step: "test" | "readiness" | "review" | "merge"; module: string; sha: string };

/** Decision 3: the paid proof is asked for last. */
const PROOFS: readonly [ProofName, "test" | "readiness" | "review"][] = [["tests", "test"], ["readiness", "readiness"], ["review", "review"]];

function check(p: ReleaseProject): Map<string, ReleaseModule> {
  if (!SHA.test(p.main)) bad("main must be 40 lower-case hex characters");
  if (p.modules.length > MAX_MODULES) bad(`at most ${MAX_MODULES} modules`);
  const byId = new Map<string, ReleaseModule>();
  for (const m of p.modules) {
    if (byId.has(m.id)) bad("a module is listed twice");
    if ([m.head, m.mergedSha].some((s) => s !== null && !SHA.test(s))) bad("a module's commits must be 40 lower-case hex characters");
    if (m.status === "handed_off" && m.head === null) bad("a handed-off module has no head");
    byId.set(m.id, m);
  }
  for (const m of p.modules) if (m.dependsOn.some((d) => !byId.has(d))) bad("a module depends on one that is not in the plan");
  if (p.merging !== null && (!byId.has(p.merging.module) || !SHA.test(p.merging.sha))) bad("the open merge is not of this plan");
  return byId;
}

/** The one next step of a project (contract, "Behaviour of `releaseStep`"). */
export function releaseStep(p: ReleaseProject): Step {
  const byId = check(p);
  const sha = p.main;
  // Decision 12: a merge that was started is finished or given up before anything else, whatever has changed since.
  if (p.merging !== null) return { step: "merge", module: p.merging.module, sha: p.merging.sha };
  if (p.preview?.status === "running") return { step: "wait", for: "preview", sha: p.preview.sha };

  // The module whose commit broke preview; only it may take the turn until `main` is good again (decision 11).
  let broke: ReleaseModule | null = null;
  const onPreview = p.preview?.sha === sha ? p.preview : null;
  if (onPreview?.status !== "succeeded") {
    const r = p.evidence(sha);
    // `main` without all three is the template's commit (decision 1): nothing to deploy yet.
    if (PROOFS.every(([name]) => r[name] === "green")) {
      if (onPreview === null || onPreview.attempts < MAX_DEPLOY_ATTEMPTS) return { step: "deploy", sha };
      broke = p.modules.find((m) => m.mergedSha === sha) ?? null;
      // Handed off again without a new commit is not a fix.
      if (broke?.status === "merged" || (broke?.status === "handed_off" && broke.head === sha)) return { step: "fix", module: broke.id, sha, reason: "preview" };
      if (broke !== null && broke.status !== "handed_off") return { step: "wait", for: "module", sha };
    }
  }

  const ready = (m: ReleaseModule): boolean => m.status === "handed_off" && m.dependsOn.every((d) => byId.get(d)?.status === "merged");
  // The broken module keeps its turn, but like any other it moves only once its dependencies are merged: a reopened
  // dependency holds it, and nobody else goes first (AT2, D9; Codex PR587-r1).
  if (broke !== null && !ready(broke)) return { step: "wait", for: "module", sha };
  const turn = broke ?? p.modules.find(ready);
  if (!turn) return { step: "idle" };
  const module = turn.id;
  const head = turn.head as string;
  // `main`'s own commit carries nothing of this module, and its proofs are another module's.
  if (head === sha) return { step: "fix", module, sha, reason: "no_commit" };
  if (!turn.hasMain) return { step: "update", module, head };
  const r = p.evidence(head);
  for (const [name, step] of PROOFS) {
    if (r[name] === "none") return { step, module, sha: head };
    if (r[name] === "running") return { step: "wait", for: name, sha: head };
    if (r[name] !== "green") return { step: "fix", module, sha: head, reason: name };
  }
  return { step: "merge", module, sha: head };
}
