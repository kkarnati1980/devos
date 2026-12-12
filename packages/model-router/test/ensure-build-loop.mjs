// M3.6-b1-ii-a: `pnpm --filter @devos/model-router test` (standalone) must exit 0 on a clean checkout, but the lane code
// loads @devos/build-loop's `dist` at run time (src/build-loop-port.ts). The `test` script cannot chain a build (the
// floor guard reads that as `test-script-changed`), so the lane test builds the dependency here when its `dist` is
// missing. Same compiler, same tsconfig as build-loop's own `build` script; nothing is skipped or relaxed.
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const loopDir = fileURLToPath(new URL("../../build-loop/", import.meta.url));
if (!existsSync(`${loopDir}dist/index.js`)) {
  execFileSync("pnpm", ["--filter", "@devos/build-loop", "run", "build"], { cwd: loopDir, stdio: "inherit" });
  if (!existsSync(`${loopDir}dist/index.js`)) throw new Error("@devos/build-loop did not build: dist/index.js is missing");
}
