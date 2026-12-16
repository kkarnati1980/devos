// CI trial only, never in a PR: the template's real image from Docker Hub, with the default list of registries.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { install } from "../../../scripts/security/install-gitleaks.mjs";
import { project } from "./project.mjs";
import { imageBuilder } from "../dist/image-build.js";
import { runScan } from "../dist/scan-process.js";
test("trial: the template's image is built, its base is found and both image scans pass", async () => {
  const gitleaks = await install(), build = imageBuilder({ guarded: async () => true, cgroup: "devos-s6-test", disk: { path: "/", free: 1 } });
  console.log(execFileSync("docker", ["info", "--format", "{{.ServerVersion}} {{.Driver}} {{.CgroupDriver}}"], { encoding: "utf8" }), execFileSync("docker", ["buildx", "version"], { encoding: "utf8" }));
  for (const steps of [[], [(s) => s.put("Dockerfile", "# syntax=docker/dockerfile:1\nFROM node:22-alpine\nCOPY package.json /app/\n")]]) {
    const p = project({ steps }), b = await build({ repo: p.repo, sha: p.sha });
    assert.equal(b?.bases.length, 1);
    const r = await runScan({ scan: "image", input: { image: b.image, bases: b.bases, env: ["DATABASE_URL"] }, tools: { gitleaks } });
    assert.deepEqual([r.image.findings, r.bundle.findings], [[], []]);
    await b.remove();
  }
});
