// S6-c1: the program that `runScan` starts for one scan. It reads the job from stdin and writes the result to stdout.
import { text } from "node:stream/consumers";
import { dependencyScan, migrationScan } from "./change-scan.js";
import { imageScan } from "./image-scan.js";
import { ReadinessError } from "./index.js";
import type { ScanJob } from "./scan-process.js";
import { floorScan, secretScan, templateTests } from "./source-scan.js";

function scan(job: ScanJob): Promise<unknown> {
  switch (job.scan) {
    case "secrets": return secretScan(job.src, job.gitleaks);
    case "floor": return floorScan(job.src, job.floorCheck);
    case "dependencies": return dependencyScan(job.src, job.tools);
    case "migrations": return migrationScan(job.src, job.since, job.migrationsCheck);
    case "tests": return templateTests(job.src, job.template, job.checks);
    case "image": return imageScan(job.input, job.tools);
  }
}

let answer: { result: unknown } | { error: { code: string; message: string } };
try { answer = { result: await scan(JSON.parse(await text(process.stdin)) as ScanJob) }; } catch (e) {
  // Anything else ends this program with an error of its own, which is no result either.
  if (!(e instanceof ReadinessError)) throw e;
  answer = { error: { code: e.code, message: e.message } };
}
process.stdout.write(JSON.stringify(answer));
