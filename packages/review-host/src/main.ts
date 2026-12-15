// M3.4-c3-b-3b: the host review service's entry point (`devos-reviewd`, installed by part c3-b-3c). The house rules are
// those of this very build: `<build>/app/dist/main.js` reads `<build>/house`, whatever link it was started through. So is
// its configuration, which the installer wrote into the build: one switch of the link changes both.
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { guardStdio } from "@devos/sandbox";
import { StartError, startReviewService } from "./start.js";

guardStdio(); // a failed log stream never ends a review
const log = (line: Record<string, unknown>): void => { try { process.stdout.write(`${JSON.stringify(line)}\n`); } catch { /* best effort */ } };
try {
  const build = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "../..");
  await startReviewService({ config: join(build, "config.json"), house: join(build, "house") }, log);
} catch (e) {
  log({ event: "review-start-failed", reason: e instanceof StartError ? e.reason : "unknown" });
  process.exitCode = 1; // nothing listens, so the process ends by itself once its line is written
}
