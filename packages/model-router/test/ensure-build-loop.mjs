// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// Node runs each test file in its own process, so several can reach this at once: one atomic `mkdir` lock lets exactly
// one build, and the others wait until it ends, so none imports a half-written `dist` (Codex PR466-r2).
import { existsSync, mkdirSync, rmSync, renameSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
const built = `${loopDir}dist/index.js`;
const lock = `${loopDir}dist.build.lock`;
const deadline = Date.now() + 180_000;
const STALE_MS = 120_000; // a build takes seconds; an older lock was left by a killed process (Codex PR467-r1)

while (!existsSync(built) || existsSync(lock)) {
  let mine = false;
  try { mkdirSync(lock); mine = true; } catch (e) { if (e?.code !== "EEXIST") throw e; }
  if (mine) {
    try {
      if (!existsSync(built)) execFileSync("pnpm", ["--filter", "@devos/build-loop", "run", "build"], { cwd: loopDir, stdio: "inherit" });
    } finally { rmSync(lock, { recursive: true, force: true }); }
    break;
  }
  // Reclaim an abandoned lock: one atomic rename wins, so only one process clears it, then everyone retries the mkdir.
  try {
    if (Date.now() - statSync(lock).mtimeMs > STALE_MS) { renameSync(lock, `${lock}.stale-${process.pid}`); rmSync(`${lock}.stale-${process.pid}`, { recursive: true, force: true }); continue; }
  } catch { /* the lock was released or reclaimed meanwhile: retry */ }
  if (Date.now() > deadline) throw new Error("@devos/build-loop build lock stayed held for 180 s");
  await sleep(200);
}
if (!existsSync(built)) throw new Error("@devos/build-loop did not build: dist/index.js is missing");
