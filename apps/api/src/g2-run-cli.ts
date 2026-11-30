// DEVOS-258 (docs/modules/G2-run.md): the G2 run CLI's output shape. Part 1a (DEVOS-260) holds the pure core: the
// command grammar, the fixed error codes and the one JSON line per answer. The entry point that runs it inside the
// deployed API container on the lock connection (`step`, `report`) is at the end (part 1b, DEVOS-266).
// Exit codes: 0 done, 1 fail, 3 waiting / off, 2 usage.
import { fileURLToPath } from "node:url";
import type { G2Report } from "./g2-run.js";

export type G2Command = "report" | "step";
export interface G2CliResult { code: 0 | 1 | 2 | 3; out: Record<string, unknown> }
export const G2_USAGE = "g2-run-cli.js report|step";

export function parseG2Command(argv: string[]): G2Command | null {
  return argv.length === 1 && (argv[0] === "report" || argv[0] === "step") ? argv[0] : null;
}

/** The only error codes this CLI prints (Codex PR278-r2: a fixed list, not a pattern). */
export const G2_ERRORS = ["g2-run-seed-failed", "g2-run-not-wired", "g2-run-error", "g2-run-outcome-unknown"] as const;
/** A thrown error's message only when it is one of the fixed codes; anything else (a DB text) is hidden. */
export function g2ErrorCode(e: unknown): string {
  const m = e instanceof Error ? e.message : "";
  return (G2_ERRORS as readonly string[]).includes(m) ? m : "g2-run-error";
}

/**
 * The CLI's core over an injected runner (part 1b passes the step and the report on the lock connection), so the output
 * shape is tested without a database: one line, the report's exit as the process exit, and a thrown error reduced to
 * a fixed code.
 */
export async function g2Cli(argv: string[], run: (cmd: G2Command) => Promise<G2Report>, deadlineMs?: number): Promise<G2CliResult> {
  const cmd = parseG2Command(argv);
  if (!cmd) return { code: 2, out: { error: "usage", usage: G2_USAGE } };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Design note "The deadline reports, it does not decide" (Codex PR290-r6/r7): Prisma's transaction timeout and the
    // server-side statement_timeout do not interrupt a driver call on a stalled connection, so the answer has its own
    // client-side deadline, set after the transaction's own limit. Past it, this run cannot know whether a COMMIT in
    // flight landed, so it says exactly that (`g2-run-outcome-unknown`, exit 1) and the process exits, which closes the
    // connection. The seed and both raises are one transaction: the server commits all of it or none of it, and the next
    // step reads what is there (the seed is idempotent on the slug).
    const deadline = deadlineMs === undefined ? null : new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("g2-run-outcome-unknown")), deadlineMs); });
    const r = await (deadline === null ? run(cmd) : Promise.race([run(cmd), deadline]));
    return { code: r.exit, out: { command: cmd, ...r } };
  } catch (e) {
    // Codex PR290-r8 (same design note): a `step` writes, and an unrecognised error can come after the server committed
    // (a connection dropped before the COMMIT acknowledgement), so for `step` it is `g2-run-outcome-unknown`, never a
    // known failure. Only `g2-run-not-wired` is a known failure: it is thrown only by the grant stubs inside a raise, on
    // the lock transaction before COMMIT, so that transaction is rolled back. `report` only reads; its errors stay as they are.
    const c = g2ErrorCode(e);
    return { code: 1, out: { command: cmd, error: cmd === "step" && c !== "g2-run-not-wired" ? "g2-run-outcome-unknown" : c } };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The lock transaction's own limit: an 8 s connection wait plus a 96 s life (12 per-call timeouts of 8 s). */
export const G2_TX_LIMIT_MS = 8_000 + 12 * 8_000;
/**
 * The CLI's own bound (contract part 2): later than the transaction's own limit, so in every case but a stalled
 * connection Prisma ends (and rolls back) the transaction first, and the deadline fires only when the driver is stuck.
 */
export const G2_DEADLINE_MS = G2_TX_LIMIT_MS + 4_000;
/** Closing the connection after an answer gets at most this long; then the process exits regardless. */
export const G2_CLOSE_MS = 1_000;

// Part 1b (DEVOS-266): the entry point, run inside the deployed API container by `scripts/server/checks/g2-run.sh`
// (`docker exec … node deploy/with-db-url.mjs node apps/api/dist/g2-run-cli.js <command>`).
async function main(env: NodeJS.ProcessEnv): Promise<G2CliResult> {
  // 8 s per statement: the run lock lives 12× that (96 s) plus an 8 s connection wait, under the check's 115 s exec timeout.
  const timeoutMs = G2_TX_LIMIT_MS / 13; // 8 s (G2_TX_LIMIT_MS is maxWait 1× plus life 12× this)
  const argv = process.argv.slice(2);
  const cmd = parseG2Command(argv);
  if (!cmd) return { code: 2, out: { error: "usage", usage: G2_USAGE } };
  // No database here: the same report shape as every other answer (the check validates the shape).
  if (!env.DATABASE_URL) return { code: 3, out: { command: cmd, phase: "not-seeded", code: "database-not-configured", exit: 3 } };
  const dbModuleName = "@devos/db";
  const { createDb } = (await import(dbModuleName)) as { createDb: (u: string) => any };
  const db = createDb(env.DATABASE_URL);
  try {
    const { g2ReadReport, g2Step, PrismaG2Store } = await import("./g2-run.js");
    // M2.3 as the probe CLI wires it: it never approves (no KK session verifies, no grant issuer). No notifier: KK is
    // sent step-by-step instructions for this run, and the cards show in the dashboard (decision 8).
    const { Approvals, PrismaApprovalStore } = await import("./approvals.js");
    const notWired = async (): Promise<never> => { throw new Error("g2-run-not-wired"); };
    const raise = (h: any, input: unknown, blocks: string[]) =>
      new Approvals({ store: new PrismaApprovalStore(h, timeoutMs), grants: { issueGrant: notWired, revokeGrant: notWired }, notifier: null, verifyKkSession: () => false }).raiseCard(input, blocks);
    const store = new PrismaG2Store(db, raise, timeoutMs);
    return await g2Cli(argv, (c) => (c === "step" ? g2Step(store, env) : g2ReadReport(store)), G2_DEADLINE_MS);
  } finally {
    // A stalled connection must not hold the answer back either: closing is bounded, then main returns and exits.
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.resolve(db.$disconnect?.()).catch(() => {}), new Promise<void>((r) => { t = setTimeout(r, G2_CLOSE_MS); })]);
    clearTimeout(t);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.env).then(
    (r) => { process.stdout.write(`${JSON.stringify(r.out)}\n`, () => process.exit(r.code)); },
    // Codex PR278-r3: a failure outside g2Cli (e.g. the database module fails to load) keeps the command key too.
    (e) => { process.stdout.write(`${JSON.stringify({ command: parseG2Command(process.argv.slice(2)) ?? "usage", error: g2ErrorCode(e) })}\n`, () => process.exit(1)); },
  );
}
