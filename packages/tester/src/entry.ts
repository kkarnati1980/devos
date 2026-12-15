// M3.3-c2-a (docs/modules/M3.3.md, decision 13): what the tester role image starts. It runs the one command of
// `/work/command.json` in `/work/repo` without a shell, sends its output to `/work/output.log`, and ends with the
// command's own exit code, which the launcher reads from outside (decision 11). It reads the command before any code of
// the commit runs. It must stay free of imports outside Node, so the image needs only this file, `entry-main.js` and the package's `package.json`.
import { spawn } from "node:child_process";
import { openSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";

export const REPO_DIR = "repo";
export const COMMAND_FILE = "command.json";
export const OUTPUT_FILE = "output.log";

/** Resolves the exit code: the command's own, 128 + n after signal n (as a shell gives it), 127 when it cannot start. */
export async function runEntry(work: string): Promise<number> {
  const { command, cwd } = JSON.parse(readFileSync(path.join(work, COMMAND_FILE), "utf8")) as { command: string[]; cwd: string };
  // `ax`: a new file, written at its end by both streams. The command writes it itself, so it is there after a kill too.
  const out = openSync(path.join(work, OUTPUT_FILE), "ax", 0o644);
  return new Promise<number>((resolve) => {
    const child = spawn(command[0] as string, command.slice(1), { cwd: path.join(work, REPO_DIR, cwd), stdio: ["ignore", out, out], shell: false });
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => resolve(code ?? 128 + (signal ? constants.signals[signal] : 0)));
  });
}
