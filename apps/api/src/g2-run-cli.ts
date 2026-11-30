// DEVOS-258 (docs/modules/G2-run.md): the G2 run CLI. Runs inside the deployed API container, started by
// `scripts/server/checks/g2-run.sh` through `docker exec … node deploy/with-db-url.mjs node apps/api/dist/g2-run-cli.js <command>`.
// It prints one JSON line (fixed codes, ids and counts only) and exits 0 done, 1 fail, 3 waiting / off, 2 usage.
//
// Commands:
//   report   the run's phase from stored rows (read-only)
//   step     seed the throwaway project and its two test cards when allowed (decision 6), then report
import { fileURLToPath } from "node:url";
import { g2ReadReport, g2Step, PrismaG2Store, type G2Report, type G2Store } from "./g2-run.js";

export interface G2CliResult { code: 0 | 1 | 2 | 3; out: Record<string, unknown> }
export const G2_USAGE = "g2-run-cli.js report|step";

export function parseG2Command(argv: string[]): "report" | "step" | null {
  return argv.length === 1 && (argv[0] === "report" || argv[0] === "step") ? argv[0] : null;
}

/** The only error codes this CLI prints (Codex PR278-r2: a fixed list, not a pattern). */
export const G2_ERRORS = ["g2-run-seed-failed", "g2-run-not-wired", "g2-run-error"] as const;
/** A thrown error's message only when it is one of the fixed codes; anything else (a DB text) is hidden. */
export function g2ErrorCode(e: unknown): string {
  const m = e instanceof Error ? e.message : "";
  return (G2_ERRORS as readonly string[]).includes(m) ? m : "g2-run-error";
}

const line = (cmd: string, r: G2Report): G2CliResult => ({ code: r.exit, out: { command: cmd, ...r } });

/** The CLI's core over an injected store, so it is tested without a database. */
export async function g2Cli(argv: string[], store: () => Promise<G2Store>, env: NodeJS.ProcessEnv): Promise<G2CliResult> {
  const cmd = parseG2Command(argv);
  if (!cmd) return { code: 2, out: { error: "usage", usage: G2_USAGE } };
  try {
    const s = await store();
    return line(cmd, cmd === "step" ? await g2Step(s, env) : await g2ReadReport(s));
  } catch (e) {
    return { code: 1, out: { command: cmd, error: g2ErrorCode(e) } };
  }
}

async function main(env: NodeJS.ProcessEnv): Promise<G2CliResult> {
  // 8 s per call: the run lock lives 12× that (96 s) plus an 8 s connection wait, under the check's 115 s exec timeout.
  const timeoutMs = 8_000;
  const argv = process.argv.slice(2);
  const cmd = parseG2Command(argv);
  if (!cmd) return { code: 2, out: { error: "usage", usage: G2_USAGE } };
  // No database here: the same report shape as every other answer (the check validates the shape).
  if (!env.DATABASE_URL) return { code: 3, out: { command: cmd, phase: "not-seeded", code: "database-not-configured", exit: 3 } };
  const dbModuleName = "@devos/db";
  const { createDb } = (await import(dbModuleName)) as { createDb: (u: string) => any };
  const db = createDb(env.DATABASE_URL);
  try {
    return await g2Cli(argv, async () => {
      // The M2.3 core, as the probe CLI wires it: it never approves (no KK session verifies, no grant issuer). No
      // notifier: KK is sent step-by-step instructions for this run, and the cards show in the dashboard (decision 8).
      const { Approvals, PrismaApprovalStore } = await import("./approvals.js");
      const notWired = async (): Promise<never> => { throw new Error("g2-run-not-wired"); };
      // Codex PR283-r3: the M2.3 store is built on the handle the G2 store passes (its lock transaction).
      const raise = (h: any, input: unknown, blocks: string[]) =>
        new Approvals({ store: new PrismaApprovalStore(h, timeoutMs), grants: { issueGrant: notWired, revokeGrant: notWired }, notifier: null, verifyKkSession: () => false }).raiseCard(input, blocks);
      return new PrismaG2Store(db, raise, timeoutMs);
    }, env);
  } finally {
    await db.$disconnect?.().catch(() => {});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.env).then(
    (r) => { process.stdout.write(`${JSON.stringify(r.out)}\n`, () => process.exit(r.code)); },
    // Codex PR278-r3: a failure outside g2Cli (e.g. the database module fails to load) keeps the command key too.
    (e) => { process.stdout.write(`${JSON.stringify({ command: parseG2Command(process.argv.slice(2)) ?? "usage", error: g2ErrorCode(e) })}\n`, () => process.exit(1)); },
  );
}
