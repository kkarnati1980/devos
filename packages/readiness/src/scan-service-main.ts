// S6-c2-b-3a: the host scan service's entry point (`devos-scand`, installed by part c2-b-3b). Its files and its
// configuration are those of this very build: `<build>/app/dist/scan-service-main.js` reads `<build>/house` and
// `<build>/config.json`, whatever link it was started through, so one switch of the link changes all of it.
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { guardStdio } from "@devos/sandbox";
import { StartError, startScanService } from "./start.js";

guardStdio(); // a failed log stream never ends a scan
const log = (line: Record<string, unknown>): void => { try { process.stdout.write(`${JSON.stringify(line)}\n`); } catch { /* best effort */ } };
try {
  const build = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "../..");
  await startScanService({ config: join(build, "config.json"), house: join(build, "house"), gitleaks: join(build, "gitleaks") }, log);
} catch (e) {
  log({ event: "scan-start-failed", reason: e instanceof StartError ? e.reason : "unknown" });
  process.exitCode = 1; // nothing listens, so the process ends by itself once its line is written
}
