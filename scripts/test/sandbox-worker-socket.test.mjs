// M3.1 c2-b-ii-b (AT16z, docs/modules/M3.1.md, design note "The worker mounts a directory of its own"): what deploy/compose.yaml
// gives the worker of the sandbox launcher. The launcher's side (the real start-up) is in sandbox-host.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { hostPaths } from "../../packages/sandbox/dist/sandboxd-start.js";

const compose = parse(readFileSync(new URL("../../deploy/compose.yaml", import.meta.url), "utf8"), { merge: true });
const host = hostPaths("file:///not-installed");
/** The services that start sandbox runs (design note, "Who mounts it"). */
const STARTS_RUNS = ["worker", "api"];
/** A mount's host side, for the long syntax and for a short `source:target[:mode]` string. */
const sourceOf = (v) => (typeof v === "string" ? v.split(":")[0] : v.source);

test("AT16z: the worker mounts the launcher's worker directory read-only, at the fixed socket path, and may make it", () => {
  assert.deepEqual(compose.services.worker.volumes, [{
    type: "bind",
    source: path.dirname(host.workerSocket),
    target: "/run/devos-sandbox",
    read_only: true,
    bind: { create_host_path: true },
  }]);
});

test("AT16z: each service that starts runs mounts that directory and nothing above it, on the worker's terms", () => {
  for (const name of STARTS_RUNS) {
    assert.deepEqual(compose.services[name].volumes.filter((v) => sourceOf(v).startsWith("/var/lib/devos-sandbox") || v.target === "/run/devos-sandbox"), compose.services.worker.volumes, name);
  }
});

test("AT16z: only the services that start runs get it, and no service gets the launcher's own directory, its keys or a Docker socket", () => {
  const covers = (dir, p) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
  for (const [name, svc] of Object.entries(compose.services)) {
    for (const v of svc.volumes ?? []) {
      const src = sourceOf(v);
      // Read only as a path: `${NAME:-/default}` stands for its default.
      const p = /^\$\{[A-Z_]+:-(\/[^}]*)\}$/.exec(src)?.[1] ?? src;
      if (!STARTS_RUNS.includes(name)) assert.ok(!covers(p, host.workerSocket), `${name}: ${src}`);
      for (const secret of [host.socket, `${host.keyRoot}/x/model-key`, "/run/docker.sock", "/var/run/docker.sock"]) {
        assert.ok(!covers(p, secret), `${name}: ${src} holds ${secret}`);
      }
    }
  }
});

test("AT16z: the directory the worker gets never holds the key copies or the launcher's own socket", () => {
  const worker = path.dirname(host.workerSocket);
  for (const p of [host.keyRoot, host.socket]) assert.ok(path.relative(worker, p).startsWith(".."), p);
  assert.ok(!worker.startsWith("/run/") && !worker.startsWith("/tmp/"), "on disk, so it is there when Docker starts the worker at boot");
});
