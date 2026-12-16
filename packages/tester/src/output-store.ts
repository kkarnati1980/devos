// M3.3-c2-b-2b (docs/modules/M3.3.md, decisions 8 and 18; AT9d): what a test printed, in Postgres. The text comes redacted
// and capped from the sandbox port; nothing here decides a result. Errors are a fixed code, never the driver's text.
import type { EvidenceTx } from "./store.js";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID}$`);
const REF_RE = new RegExp(`^output:(${UUID})$`);
const MAX_BYTES = 1024 * 1024;

export class OutputStoreError extends Error {
  constructor(readonly code: "output-invalid" | "output-store-error") {
    super(code);
    this.name = "OutputStoreError";
  }
}

export interface OutputDb {
  $transaction<T>(fn: (tx: Pick<EvidenceTx, "$queryRaw" | "$executeRaw">) => Promise<T>, opts?: { timeout?: number; maxWait?: number }): Promise<T>;
}

export class PrismaOutputStore {
  constructor(private readonly db: OutputDb, private readonly timeoutMs = 10_000) {}

  /** Stores one run's output and resolves its reference, the `outputRef` of that run's evidence. */
  async save(projectId: string, runId: string, text: string): Promise<string> {
    // Postgres text holds no NUL, and a test may print one. A space keeps the length, so the cap still holds.
    const body = text.replaceAll("\0", " ");
    if (!UUID_RE.test(projectId) || !UUID_RE.test(runId) || Buffer.byteLength(body) > MAX_BYTES) throw new OutputStoreError("output-invalid");
    await this.tx((tx) => tx.$executeRaw`INSERT INTO "test_output" ("id", "project_id", "body") VALUES (${runId}::uuid, ${projectId}::uuid, ${body})`);
    return `output:${runId}`;
  }

  /** The text behind a reference of this project's evidence; null when there is none, or no longer. */
  async read(projectId: string, ref: string): Promise<string | null> {
    const id = REF_RE.exec(ref)?.[1];
    if (!UUID_RE.test(projectId) || id === undefined) throw new OutputStoreError("output-invalid");
    const rows = await this.tx((tx) => tx.$queryRaw`SELECT "body" FROM "test_output" WHERE "id" = ${id}::uuid AND "project_id" = ${projectId}::uuid`) as { body: string }[];
    return rows[0]?.body ?? null;
  }

  private async tx<T>(fn: (tx: Pick<EvidenceTx, "$queryRaw" | "$executeRaw">) => Promise<T>): Promise<T> {
    try {
      return await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(this.timeoutMs)}, true) AS statement_timeout`;
        return fn(tx);
      }, { timeout: this.timeoutMs, maxWait: this.timeoutMs });
    } catch { throw new OutputStoreError("output-store-error"); }
  }
}
