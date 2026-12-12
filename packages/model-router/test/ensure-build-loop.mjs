// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// No lock (Codex PR467-r2): each process compiles into its own private temp directory next to `dist`, then publishes it
// with one atomic `rename(tmp, dist)`. A process that loses the race finds `dist` already built and discards its temp
// directory. A killed compiler leaves only an orphan temp directory, never a partial `dist`. A `dist` without
// `dist/index.js` is never written into (another compile may be running there): the helper fails loudly and asks for it to be removed. A valid `dist` is never moved or overwritten.
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
const dist = `${loopDir}dist`;
const built = `${dist}/index.js`;

if (!existsSync(built)) {
  // A `dist` that exists without `index.js` is someone else's compile in progress, or a killed one. The helper never
  // writes into it (Codex PR471-r1 and r2: every write into a live `dist` raced with another writer), and fails loudly.
  if (existsSync(dist)) throw new Error("@devos/build-loop dist exists without index.js (a build in progress or killed): remove packages/build-loop/dist and run again");
  const tmp = `${loopDir}dist.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    mkdirSync(tmp);
    execFileSync("pnpm", ["--filter", "@devos/build-loop", "exec", "tsc", "-p", "tsconfig.json", "--outDir", tmp], { cwd: loopDir, stdio: "inherit" });
    if (!existsSync(`${tmp}/index.js`)) throw new Error("@devos/build-loop compiled without dist/index.js");
    // One atomic rename publishes it. A loser of the race finds `dist` already there (rename onto a non-empty directory fails) and discards its own copy.
    try { renameSync(tmp, dist); } catch (e) { if (!existsSync(built)) throw e; }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
if (!existsSync(built)) throw new Error("@devos/build-loop did not build: dist/index.js is missing");
