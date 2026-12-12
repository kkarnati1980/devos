// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// No lock (Codex PR467-r2): each process compiles into its own private temp directory next to `dist`, then publishes it
// with one atomic `rename(tmp, dist)`. A process that loses the race finds `dist` already built and discards its temp
// directory. A killed compiler leaves only an orphan temp directory, never a partial `dist`. A valid `dist` is never moved or overwritten; into an index-less `dist` it only renames in this build's files (atomic, one at a time) and publishes `index.js` last by a no-replace hard link.
import { existsSync, linkSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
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
      // An interrupted earlier build can leave a `dist` without `index.js`. A valid `dist` is never touched (PR475-r2): a missing `dist` is published by one atomic rename; an existing index-less `dist` is completed by renaming this build's files in one at a time (stale twins are replaced, which is intended; it stops as soon as `index.js` exists), `index.js` last by a no-replace hard link.
      if (!existsSync(dist)) { try { renameSync(tmp, dist); } catch { /* a peer published first: wait for it below */ } }
      if (existsSync(dist) && !existsSync(built)) {
        // Recovery of an index-less `dist` (PR477-r1): every compiled file of THIS build replaces its stale twin by one atomic rename (same compiler and sources, so a peer's copy has the same bytes; no reader sees a partial file and no stale declaration survives), then `index.js` is published LAST by hard-linking a private copy: `linkSync` never replaces, so a peer's completed `index.js` is never touched (EEXIST means it is done).
        for (const rel of readdirSync(tmp, { recursive: true })) {
          if (existsSync(built)) break; // a peer finished: stop touching `dist` (PR477-r2)
          if (rel === "index.js" || statSync(`${tmp}/${rel}`).isDirectory()) continue;
          mkdirSync(dirname(`${dist}/${rel}`), { recursive: true });
          renameSync(`${tmp}/${rel}`, `${dist}/${rel}`);
        }
        try { linkSync(`${tmp}/index.js`, built); } catch (e) { if (e.code !== "EEXIST") throw e; }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  for (let i = 0; i < 240 && !existsSync(built); i++) await sleep(500);
}
if (!existsSync(built)) throw new Error("@devos/build-loop did not build: dist/index.js is missing after 120 s (dist exists but incomplete? remove packages/build-loop/dist and run again)");
