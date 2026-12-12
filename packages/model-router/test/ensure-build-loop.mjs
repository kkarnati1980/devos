// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// No lock (Codex PR467-r2): each process compiles into its own private temp directory next to `dist`, then publishes it
// with one atomic `rename(tmp, dist)`. A process that loses the race finds `dist` already built and discards its temp
// directory. A killed compiler leaves only an orphan temp directory, never a partial `dist`. A `dist` without
// `dist/index.js` counts as absent and is completed by copying the same output into it; a valid `dist` is never moved.
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
const dist = `${loopDir}dist`;
const built = `${dist}/index.js`;

if (!existsSync(built)) {
  const tmp = `${loopDir}dist.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    mkdirSync(tmp);
    execFileSync("pnpm", ["--filter", "@devos/build-loop", "exec", "tsc", "-p", "tsconfig.json", "--outDir", tmp], { cwd: loopDir, stdio: "inherit" });
    if (!existsSync(`${tmp}/index.js`)) throw new Error("@devos/build-loop compiled without dist/index.js");
    if (!existsSync(built)) {
      // Nothing is ever moved aside or deleted (Codex PR467-r3): a valid `dist` is never touched. With no `dist`, one atomic
      // rename publishes it. With an unusable one (no index.js, left by something outside this helper), the identical
      // compiler output is copied over it, so two processes doing this write the same bytes.
      if (!existsSync(dist)) {
        try { renameSync(tmp, dist); } catch (e) { if (!existsSync(dist)) throw e; /* another process published first */ }
      }
      if (!existsSync(built)) cpSync(tmp, dist, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
if (!existsSync(built)) throw new Error("@devos/build-loop did not build: dist/index.js is missing");
