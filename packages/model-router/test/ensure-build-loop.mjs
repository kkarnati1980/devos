// M3.6-b1-ii-a: the lane code loads @devos/build-loop at run time (src/build-loop-port.ts), and the `test` script cannot
// chain a build (the floor guard reads that as `test-script-changed`). Design (PR478 design note): this test process
// compiles its OWN private copy of build-loop when `dist/index.js` is absent (same tsc, same tsconfig as its `build` script) into
// `packages/build-loop/dist.tmp-<pid>-<random>/` and points the port at it with DEVOS_BUILD_LOOP_ENTRY. It never writes,
// moves or waits for `packages/build-loop/dist` (it only checks that index.js exists), so no other process (a peer test run, build-loop's own `tsc`,
// an interrupted build) can interfere, and nothing here has a race to lose. The private directory is removed on exit
// (and is gitignored if the process is killed). Nothing is skipped or relaxed: the lane tests run against the real compiled package.
import { rmSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
// A `dist` that already has index.js (built by the dependency's own `test`/`build` script, as `pnpm --filter "@devos/model-router..." test`
// does) is used by package name, exactly as production resolves it; it is only READ here, never written. Only when it is absent
// does this process compile its private copy.
if (!existsSync(`${loopDir}dist/index.js`)) {
  const tmp = `${loopDir}dist.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  mkdirSync(tmp); // exclusive: throws if the name exists, before any cleanup is registered
  process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
  execFileSync("pnpm", ["--filter", "@devos/build-loop", "exec", "tsc", "-p", "tsconfig.json", "--outDir", tmp], { cwd: loopDir, stdio: "inherit" });
  if (!existsSync(`${tmp}/index.js`)) throw new Error("@devos/build-loop compiled without index.js");
  process.env.DEVOS_BUILD_LOOP_ENTRY = `${tmp}/index.js`;
}
