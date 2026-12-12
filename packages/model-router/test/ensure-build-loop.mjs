// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// No lock (Codex PR467-r2): each process compiles into its own private temp directory next to `dist`, then publishes it
// with one atomic `rename(tmp, dist)`. A process that loses the race finds `dist` already built and discards its temp
// directory. A killed compiler leaves only an orphan temp directory, never a partial `dist`. A `dist` without
// `dist/index.js` counts as absent and is completed by hard-linking each compiled file in without replacing anything, `index.js` last; a valid `dist` is never moved or overwritten.
import { existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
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
      // rename publishes it. With an unusable one (no index.js, left by something outside this helper), the compiled
      // files are hard-linked in one by one (index.js last, nothing replaced), so a reader never sees a half-written file.
      if (!existsSync(dist)) {
        try { renameSync(tmp, dist); } catch (e) { if (!existsSync(dist)) throw e; /* another process published first */ }
      }
      if (!existsSync(built)) {
        // Every file lands by an atomic hard link that never replaces anything, `index.js` last (Codex PR471-r1): a file
        // another process already put in place is left as it is (same compiler, same bytes), so a completed `dist` is never
        // overwritten, and the file readers trust appears only once the rest is in, never half-written.
        const files = readdirSync(tmp, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
        const rel = (f) => relative(tmp, join(f.parentPath ?? f.path, f.name));
        files.sort((a, b) => Number(rel(a) === "index.js") - Number(rel(b) === "index.js"));
        for (const f of files) {
          const to = join(dist, rel(f));
          mkdirSync(dirname(to), { recursive: true });
          try { linkSync(join(tmp, rel(f)), to); } catch (e) { if (e.code !== "EEXIST") throw e; }
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
if (!existsSync(built)) throw new Error("@devos/build-loop did not build: dist/index.js is missing");
