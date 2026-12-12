// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// No lock (Codex PR467-r2): each process compiles into its own private temp directory next to `dist`, then publishes it
// with one atomic `rename(tmp, dist)`. A process that loses the race finds `dist` already built and discards its temp
// directory. A killed compiler leaves only an orphan temp directory, never a partial `dist`. A valid `dist` is never moved or overwritten; the only write into an existing index-less `dist` is its missing files, and `index.js` is published last by one atomic rename of a private copy.
import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
const dist = `${loopDir}dist`;
const built = `${dist}/index.js`;

// Nothing here ever decides from a single look at `dist` (Codex PR471-r3): the helper compiles into its own temp dir,
// tries one atomic `rename(tmp, dist)`, and then WAITS (poll, bounded) for `dist/index.js`. Whoever else is building
// (a peer helper's rename, or build-loop's own tsc writing into `dist`) makes `index.js` appear; the helper moves or replaces nothing
// in `dist` (it only adds missing files to an index-less one, `index.js` last), and only fails when `index.js` has not appeared after the wait.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(built)) {
  const tmp = `${loopDir}dist.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    mkdirSync(tmp);
    execFileSync("pnpm", ["--filter", "@devos/build-loop", "exec", "tsc", "-p", "tsconfig.json", "--outDir", tmp], { cwd: loopDir, stdio: "inherit" });
    if (!existsSync(`${tmp}/index.js`)) throw new Error("@devos/build-loop compiled without dist/index.js");
    // One atomic rename publishes it. If `dist` already exists (peer won, or a peer tsc is writing there) the rename fails and we wait below.
    // Wait first: a live peer publishes `index.js` within seconds, so only a `dist` abandoned by an interrupted build is still index-less after 30 s (PR475-r1).
    for (let i = 0; i < 60 && existsSync(dist) && !existsSync(built); i++) await sleep(500);
    if (!existsSync(built)) {
      // An interrupted earlier build can leave a `dist` without `index.js`. Nothing is ever moved or replaced (PR475-r2): a missing `dist` is published by one atomic rename; an existing index-less `dist` is completed by copying in only the files it lacks (no overwrite), `index.js` last.
      if (!existsSync(dist)) { try { renameSync(tmp, dist); } catch { /* a peer published first: wait for it below */ } }
      if (existsSync(dist) && !existsSync(built)) {
        cpSync(tmp, dist, { recursive: true, force: false, errorOnExist: false, filter: (src) => src !== `${tmp}/index.js` });
        // Atomic publish of index.js (PR475-r3): copy to a private name, then one rename onto index.js, so a peer never reads a truncated file. A peer's identical index.js replaced by ours is the same bytes (same compiler, same sources).
        if (!existsSync(built)) {
          const part = `${dist}/index.js.tmp-${process.pid}`;
          try { copyFileSync(`${tmp}/index.js`, part); renameSync(part, built); } finally { rmSync(part, { force: true }); }
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  for (let i = 0; i < 240 && !existsSync(built); i++) await sleep(500);
}
if (!existsSync(built)) throw new Error("@devos/build-loop did not build: dist/index.js is missing after 120 s (dist exists but incomplete? remove packages/build-loop/dist and run again)");
