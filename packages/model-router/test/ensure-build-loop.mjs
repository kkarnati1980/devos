// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// Design (PR477/PR478 design notes): no lock, and nothing is moved out of or replaced in a `dist` this process did not create; it is written into only after a 30 s wait, to recover an interrupted build.
// Each process compiles into its own private temp directory next to `dist`, then claims `dist` with an exclusive
// `mkdir` (EEXIST means a peer or build-loop's own tsc owns it, so nothing is renamed over any directory, empty or not).
// The winner copies the build in and publishes `index.js` last, by one rename of a temp file inside `dist`, so a reader
// that sees `dist/index.js` sees a complete file. A process that loses the claim waits (bounded) for `dist/index.js`.
// A killed compiler leaves only an orphan temp directory (gitignored). A `dist` that stays without `index.js` for
// 30 s (an interrupted build) is rebuilt in place with build-loop's own `build` script, the same as main's helper.
import { copyFileSync, cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
const dist = `${loopDir}dist`;
const built = `${dist}/index.js`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!existsSync(built)) {
  const tmp = `${loopDir}dist.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    mkdirSync(tmp);
    execFileSync("pnpm", ["--filter", "@devos/build-loop", "exec", "tsc", "-p", "tsconfig.json", "--outDir", tmp], { cwd: loopDir, stdio: "inherit" });
    if (!existsSync(`${tmp}/index.js`)) throw new Error("@devos/build-loop compiled without dist/index.js");
    // Exclusive claim: mkdir fails with EEXIST when `dist` exists. Any other error is a real filesystem error and is rethrown.
    let claimed = false;
    try { mkdirSync(dist); claimed = true; } catch (e) { if (e?.code !== "EEXIST") throw e; }
    if (claimed) {
      cpSync(tmp, dist, { recursive: true, filter: (src) => src !== `${tmp}/index.js` });
      const part = `${dist}/index.js.tmp-${process.pid}`;
      copyFileSync(`${tmp}/index.js`, part);
      renameSync(part, built);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  // A peer (or build-loop's own tsc) that owns `dist` gets 30 s to produce index.js. If none appears, no publisher remains
  // (an interrupted build): rebuild into `dist` as main's helper does (`build` script), so a retry recovers without manual cleanup.
  for (let i = 0; i < 60 && !existsSync(built); i++) await sleep(500);
  if (!existsSync(built)) execFileSync("pnpm", ["--filter", "@devos/build-loop", "run", "build"], { cwd: loopDir, stdio: "inherit" });
  for (let i = 0; i < 20 && !existsSync(built); i++) await sleep(500);
}
if (!existsSync(built)) throw new Error("@devos/build-loop did not build: dist/index.js is missing after the wait and a rebuild (remove packages/build-loop/dist and run again)");
