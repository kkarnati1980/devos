// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane tests build the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
// M3.6-b1-ii-b (Codex PR472-r1/r2): two test processes can run this helper at once, so the build is published atomically.
// Each process compiles into its own private directory and renames it onto `dist` (which must not exist). A rename
// onto a populated directory fails, so exactly one process publishes; the others discard their copy and use the
// published one (it is already complete when their rename fails). Nobody ever reads or writes a half-built `dist`.
import { existsSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
const dist = `${loopDir}dist`;
const entry = `${dist}/index.js`;

if (!existsSync(entry)) {
  const tmp = `${loopDir}dist.${process.pid}.tmp`;
  try {
    execFileSync("pnpm", ["--filter", "@devos/build-loop", "exec", "tsc", "-p", "tsconfig.json", "--outDir", tmp], { cwd: loopDir, stdio: "inherit" });
    try {
      renameSync(tmp, dist);
    } catch (error) {
      // A peer published first (ENOTEMPTY/EEXIST), which is fine: use its copy. Anything else is a real failure.
      if (!existsSync(entry)) throw error;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (!existsSync(entry)) throw new Error("@devos/build-loop did not build: dist/index.js is missing");
}
