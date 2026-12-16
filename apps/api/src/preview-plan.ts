// M3.5-d1 (docs/modules/M3.5.md, decision 5; AT12b): the one test plan that must be green on a commit, joined from the
// contracts of every merged module and of the candidate, and its place in Postgres, where it is a fixed fact of its
// commit. What a plan may hold is M3.3's `testPlan`'s to say; this only makes the lists fit together.
import { createHash } from "node:crypto";

/** M3.3's own limits (`packages/tester/src/plan.ts`; a test pins them together). */
const MAX_TESTS = 500;
const MAX_TEXT = 2 * 2 ** 20;
const MAX_ID = 40;
const MAX_REQS = 20;
const DEFAULT_TIMEOUT = 600;

/** One module's contract tests, as the JSON text its contract holds. M3.2 checked them with `testPlan` when it was made. */
export interface ModuleTests { id: string; tests: string }
interface ContractTest { id: string; module?: string; requirementIds: string[]; command: string[]; cwd: string; timeoutSec?: number }
/** `fix`: the candidate goes back to its Builder with this reason. `test`: the test or check it is about. */
export type JoinedTests = { tests: string } | { fix: "plan_conflict" | "plan_gap" | "plan_too_large"; test: string | null };

const read = (m: ModuleTests): ContractTest[] => {
  let v: unknown;
  try { v = JSON.parse(m.tests); } catch { v = null; }
  const ok = (t: any): boolean => t !== null && typeof t === "object" && typeof t.id === "string" && Array.isArray(t.requirementIds);
  if (!Array.isArray(v) || !v.every(ok)) throw new Error("preview-plan-contract-unreadable");
  return v as ContractTest[];
};
const same = (a: ContractTest, b: ContractTest): boolean => {
  const what = (t: ContractTest): string => JSON.stringify([t.id, t.module ?? null, t.command, t.cwd, t.timeoutSec ?? DEFAULT_TIMEOUT]);
  return what(a) === what(b);
};

/**
 * The contract tests of everything the candidate's commit holds, as the text `testPlan` takes.
 * - A functional test gets its module's mark in front of its id, so two modules' `AT1` are both run.
 * - Of the standard checks only those in `due` go in: the selection's checks that a test in the sandbox proves (S6's
 *   `provenBy`). Each is listed once, with the requirement ids of every module that lists it, the candidate's first. One
 *   that no contract lists is a gap.
 */
export function joinTests(merged: readonly ModuleTests[], candidate: ModuleTests, due: readonly string[]): JoinedTests {
  const wanted = new Set(due);
  const out: ContractTest[] = [];
  const at = new Map<string, number>();
  for (const m of [...merged, candidate]) {
    const mark = `m${createHash("sha256").update(m.id).digest("hex").slice(0, 8)}.`;
    for (const t of read(m)) {
      if (t.module !== undefined && !wanted.has(t.id)) continue;
      const id = t.module === undefined ? mark + t.id : t.id;
      const key = id.toLowerCase(); // `testPlan` compares ids so
      const had = at.get(key);
      // A check's id starts with its module's. `testPlan` would drop one under another module's tag, and nobody would miss it.
      const astray = t.module !== undefined && t.module !== t.id.slice(0, t.id.lastIndexOf("-"));
      if (astray || id.length > MAX_ID) return { fix: "plan_conflict", test: t.id };
      if (had === undefined) {
        at.set(key, out.length);
        out.push({ ...t, id, requirementIds: [...t.requirementIds] });
        continue;
      }
      const first = out[had]!;
      if (t.module === undefined || !same(first, t)) return { fix: "plan_conflict", test: t.id };
      const ids = m === candidate ? [...t.requirementIds, ...first.requirementIds] : [...first.requirementIds, ...t.requirementIds];
      first.requirementIds = [...new Set(ids)];
    }
  }
  const gap = due.find((id) => !at.has(id.toLowerCase()));
  if (gap !== undefined) return { fix: "plan_gap", test: gap };
  for (const t of out) if (t.module !== undefined) t.requirementIds = t.requirementIds.slice(0, MAX_REQS);
  const tests = JSON.stringify(out);
  if (out.length > MAX_TESTS || tests.length > MAX_TEXT) return { fix: "plan_too_large", test: null };
  return { tests };
}

type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> };
const SHA = /^[0-9a-f]{40}$/;

/** The stored plan of a commit. Postgres refuses a change or a removal; this never asks for one. */
export class PrismaPlanStore {
  constructor(private readonly db: Db, private readonly timeoutMs: number) {}

  private tx<T>(sha: string, fn: (tx: any) => Promise<T>): Promise<T> {
    if (!SHA.test(sha)) throw new Error("preview-plan-sha-invalid");
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
      return fn(tx);
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }

  /** The plan the commit's evidence is read against, or null when none was fixed yet. */
  async of(projectId: string, sha: string): Promise<string | null> {
    return this.tx(sha, async (tx) => (await tx.releasePlan.findFirst({ where: { commit: { projectId, sha } }, select: { plan: true } }))?.plan ?? null);
  }

  /** Fixes `plan` as the commit's, unless it has one, and resolves the one that holds. Call it before the first test runs. */
  async fix(projectId: string, sha: string, plan: string): Promise<string> {
    return this.tx(sha, async (tx) => {
      await tx.$executeRaw`INSERT INTO "commit" ("project_id", "sha") VALUES (${projectId}::uuid, ${sha}) ON CONFLICT ("project_id", "sha") DO NOTHING`;
      await tx.$executeRaw`INSERT INTO "release_plan" ("commit_id", "plan") SELECT "id", ${plan} FROM "commit" WHERE "project_id" = ${projectId}::uuid AND "sha" = ${sha} ON CONFLICT ("commit_id") DO NOTHING`;
      return (await tx.releasePlan.findFirstOrThrow({ where: { commit: { projectId, sha } }, select: { plan: true } })).plan as string;
    });
  }
}
