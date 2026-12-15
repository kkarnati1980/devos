// M3.3-c1 (docs/modules/M3.3.md, decisions 9 and 10; AT8): the Tester's evidence on M1.1's `test_evidence`. One row per
// (commit, test), never replaced. The row keeps evidenceFor's whole JSON text, so what moduleStatus reads is what was
// written; the other columns are for queries. Typed structurally, so the package has no runtime dependency on the
// generated client (as @devos/linear-sync). A refusal is a fixed code, never the driver's or the evidence's text.
import { parseEvidence } from "./evidence.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const PG_INT_MAX = 2_147_483_647;
/** One more than the rows moduleStatus accepts on a head: a longer list is refused there, never read as complete. */
const MAX_ROWS_READ = 10_001;

export type EvidenceStoreCode = "evidence-invalid" | "evidence-exists" | "evidence-store-error";
export class EvidenceStoreError extends Error {
  constructor(readonly code: EvidenceStoreCode) {
    super(code);
    this.name = "EvidenceStoreError";
  }
}

/** The few calls of the M1.1 client this store makes, inside one transaction. */
export interface EvidenceTx {
  $queryRaw(sql: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  $executeRaw(sql: TemplateStringsArray, ...values: unknown[]): Promise<number>;
  commit: { findUniqueOrThrow(args: object): Promise<{ id: string }> };
  testEvidence: { create(args: object): Promise<unknown>; findMany(args: object): Promise<{ evidenceRow: string }[]> };
}
export interface EvidenceDb {
  $transaction<T>(fn: (tx: EvidenceTx) => Promise<T>, opts?: { timeout?: number; maxWait?: number }): Promise<T>;
}

export interface EvidenceStore {
  /** Stores one result (the JSON text of one `evidenceFor` row). A second result for the same commit and test is refused. */
  record(projectId: string, row: string): Promise<void>;
  /** Every stored result on one commit, as the JSON list text `moduleStatus` takes (`[]` when there is none). */
  evidenceOn(projectId: string, sha: string): Promise<string>;
}

/** Each call is one transaction bounded by a statement timeout (ADR-0011: timeouts). */
export class PrismaEvidenceStore implements EvidenceStore {
  constructor(private readonly db: EvidenceDb, private readonly timeoutMs = 10_000) {}

  private async tx<T>(fn: (tx: EvidenceTx) => Promise<T>): Promise<T> {
    try {
      return await this.db.$transaction(
        async (tx: EvidenceTx) => {
          await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
          return fn(tx);
        },
        { timeout: this.timeoutMs, maxWait: this.timeoutMs },
      );
    } catch (e) {
      throw new EvidenceStoreError((e as { code?: unknown } | null)?.code === "P2002" ? "evidence-exists" : "evidence-store-error");
    }
  }

  async record(projectId: string, row: string): Promise<void> {
    const e = parseEvidence(row);
    if (e === null || typeof projectId !== "string" || !UUID_RE.test(projectId)) throw new EvidenceStoreError("evidence-invalid");
    // An exit code outside Postgres's integer is kept in the row's text; it is never a pass, so the column may be empty.
    const exitCode = e.exitCode !== null && Math.abs(e.exitCode) <= PG_INT_MAX ? e.exitCode : null;
    await this.tx(async (tx) => {
      await tx.$executeRaw`INSERT INTO "commit" ("project_id", "sha") VALUES (${projectId}::uuid, ${e.commitSha}) ON CONFLICT ("project_id", "sha") DO NOTHING`;
      const commit = await tx.commit.findUniqueOrThrow({ where: { projectId_sha: { projectId, sha: e.commitSha } }, select: { id: true } });
      await tx.testEvidence.create({
        data: {
          commitId: commit.id, check: "acceptance", testId: e.testId.toLowerCase(), command: JSON.stringify(e.command), exitCode,
          passed: e.passed, outputRef: e.outputRef, provenance: "tool_result", evidenceRow: row,
        },
        select: { id: true },
      });
    });
  }

  async evidenceOn(projectId: string, sha: string): Promise<string> {
    if (typeof projectId !== "string" || !UUID_RE.test(projectId) || typeof sha !== "string" || !SHA_RE.test(sha)) throw new EvidenceStoreError("evidence-invalid");
    const rows = await this.tx((tx) => tx.testEvidence.findMany({
      where: { testId: { not: null }, commit: { projectId, sha } }, orderBy: { testId: "asc" }, take: MAX_ROWS_READ, select: { evidenceRow: true },
    }));
    // Each text is canonical JSON (parseEvidence refused any other), so the joined list is too.
    return `[${rows.map((r) => r.evidenceRow).join(",")}]`;
  }
}
