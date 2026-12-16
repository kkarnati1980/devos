// S6-c2-a (docs/modules/S6.md, decisions 8 and 16): the stored readiness report of a commit. One report per commit, the
// same bytes for the same facts; Postgres refuses a change or a removal, and this never asks for one.
import { reportText, type ReadinessReport } from "@devos/readiness";

/** What `save` did: `differs` leaves the stored report as it is, and `incomplete` stores nothing. */
export type Saved = "stored" | "same" | "differs" | "incomplete";

type Db = { $transaction<T>(fn: (tx: any) => Promise<T>, o?: { timeout?: number; maxWait?: number }): Promise<T> };
const SHA = /^[0-9a-f]{40}$/;

export class PrismaReadinessStore {
  constructor(private readonly db: Db, private readonly timeoutMs: number) {}

  private tx<T>(sha: string, fn: (tx: any) => Promise<T>): Promise<T> {
    if (!SHA.test(sha)) throw new Error("readiness-store-sha-invalid");
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
      return fn(tx);
    }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
  }
  private async body(tx: any, projectId: string, sha: string): Promise<string | null> {
    const rows = await tx.$queryRaw`SELECT r."body" FROM "readiness_report" r JOIN "commit" c ON c."id" = r."commit_id" WHERE c."project_id" = ${projectId}::uuid AND c."sha" = ${sha}` as { body: string }[];
    return rows[0]?.body ?? null;
  }

  /** The stored report of a commit as it was written, or null. */
  async of(projectId: string, sha: string): Promise<ReadinessReport | null> {
    const text = await this.tx(sha, (tx) => this.body(tx, projectId, sha));
    return text === null ? null : JSON.parse(text) as ReadinessReport;
  }

  /** Stores the report of its own commit, unless that has one. Two callers at once: one stores, the other is told how its report compares. */
  async save(projectId: string, report: ReadinessReport): Promise<Saved> {
    const { sha, result } = report;
    if (result === "incomplete") return "incomplete";
    const text = reportText(report);
    return this.tx(sha, async (tx) => {
      await tx.$executeRaw`INSERT INTO "commit" ("project_id", "sha") VALUES (${projectId}::uuid, ${sha}) ON CONFLICT ("project_id", "sha") DO NOTHING`;
      const stored = await tx.$executeRaw`INSERT INTO "readiness_report" ("commit_id", "result", "body") SELECT "id", ${result}, ${text} FROM "commit" WHERE "project_id" = ${projectId}::uuid AND "sha" = ${sha} ON CONFLICT ("commit_id") DO NOTHING` as number;
      if (stored === 1) return "stored";
      return (await this.body(tx, projectId, sha)) === text ? "same" : "differs";
    });
  }
}
