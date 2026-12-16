// M3.4-c3-c-2a (docs/modules/M3.4.md, design note "The API mounts a directory that nothing removes"): what
// deploy/compose.yaml gives of the host review service, and to whom. The service's side is in packages/review-host/test.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
const compose = parse(read("deploy/compose.yaml"), { merge: true });
const socket = /^ {8}socket: "([^"]+)", root: "([^"]+)"/m.exec(read("packages/review-host/src/install.ts"));
const [, SOCKET, CHECKOUTS] = socket;
const sourceOf = (v) => (typeof v === "string" ? v.split(":")[0] : v.source);
const covers = (dir, p) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

test("the API mounts the directory of the service's socket read-only, and Docker may make it", () => {
  assert.deepEqual(compose.services.api.volumes.filter((v) => v.target === "/run/devos-review"), [{
    type: "bind", source: path.dirname(SOCKET), target: "/run/devos-review", read_only: true, bind: { create_host_path: true },
  }]);
});

test("it is off by default, only the API gets it, and the README names the value that turns it on", () => {
  assert.equal(compose.services.api.environment.DEVOS_REVIEW_SOCKET, "${DEVOS_REVIEW_SOCKET:-}");
  for (const [name, svc] of Object.entries(compose.services)) {
    if (name !== "api") assert.equal(svc.environment?.DEVOS_REVIEW_SOCKET, undefined, name);
    for (const v of svc.volumes ?? []) {
      // `${NAME:-/default}` stands for its default.
      const src = /^\$\{[A-Z_]+:-(\/[^}]*)\}$/.exec(sourceOf(v))?.[1] ?? sourceOf(v);
      if (name !== "api") assert.ok(!covers(src, SOCKET), `${name}: ${src}`);
      for (const p of [`${CHECKOUTS}/x`, "/root/.devos/review/keys/openai"]) assert.ok(!covers(src, p), `${name}: ${src} holds ${p}`);
    }
  }
  assert.ok(read("deploy/README.md").includes(`| \`DEVOS_REVIEW_SOCKET\` | \`/run/devos-review/${path.basename(SOCKET)}\``));
});

test("the socket's parent is a directory of the unit's own, on disk, apart from the one the model's user enters", () => {
  const unit = read("scripts/server/reviewd/devos-reviewd.service");
  const dirs = /^StateDirectory=(.+)$/m.exec(unit)[1].split(" ").map((d) => `/var/lib/${d}`);
  assert.deepEqual(dirs, [CHECKOUTS, path.dirname(path.dirname(SOCKET))]);
  assert.match(unit, /^StateDirectoryMode=0750$/m);
});
