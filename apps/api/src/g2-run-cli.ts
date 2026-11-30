// DEVOS-258 (docs/modules/G2-run.md): the G2 run CLI's output shape. Part 1a (DEVOS-260) holds the pure core: the
// command grammar, the fixed error codes and the one JSON line per answer. The entry point that runs it inside the
// deployed API container on the lock connection (`step`, `report`) is part 1b (DEVOS-266).
// Exit codes: 0 done, 1 fail, 3 waiting / off, 2 usage.
import type { G2Report } from "./g2-run.js";

export type G2Command = "report" | "step";
export interface G2CliResult { code: 0 | 1 | 2 | 3; out: Record<string, unknown> }
export const G2_USAGE = "g2-run-cli.js report|step";

export function parseG2Command(argv: string[]): G2Command | null {
  return argv.length === 1 && (argv[0] === "report" || argv[0] === "step") ? argv[0] : null;
}

/** The only error codes this CLI prints (Codex PR278-r2: a fixed list, not a pattern). */
export const G2_ERRORS = ["g2-run-seed-failed", "g2-run-not-wired", "g2-run-error"] as const;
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
export async function g2Cli(argv: string[], run: (cmd: G2Command) => Promise<G2Report>): Promise<G2CliResult> {
  const cmd = parseG2Command(argv);
  if (!cmd) return { code: 2, out: { error: "usage", usage: G2_USAGE } };
  try {
    const r = await run(cmd);
    return { code: r.exit, out: { command: cmd, ...r } };
  } catch (e) {
    return { code: 1, out: { command: cmd, error: g2ErrorCode(e) } };
  }
}
