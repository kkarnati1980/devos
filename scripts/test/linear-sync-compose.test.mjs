// M2.6-c (DEVOS-257, docs/modules/M2.6.md "M2.6-c decisions"): the deployed api receives the Linear mirror's switch,
// team key and project allow-list by name, empty by default (PR20-r2: the api reads blank as off, DEVOS and every
// project), and no other service gets them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const compose = parse(readFileSync(`${root}deploy/compose.yaml`, "utf8"), { merge: true });
const readme = readFileSync(`${root}deploy/README.md`, "utf8");
const KEYS = ["DEVOS_LINEAR_SYNC", "DEVOS_LINEAR_TEAM_KEY", "DEVOS_LINEAR_SYNC_PROJECTS"];

test("M2.6-c AT11: the api gets the Linear switch, team key and allow-list by name, each defaulting to empty (= off, DEVOS, every project)", () => {
  const e = compose.services.api.environment;
  assert.equal(e.DEVOS_LINEAR_SYNC, "${DEVOS_LINEAR_SYNC:-}");
  assert.equal(e.DEVOS_LINEAR_TEAM_KEY, "${DEVOS_LINEAR_TEAM_KEY:-}");
  assert.equal(e.DEVOS_LINEAR_SYNC_PROJECTS, "${DEVOS_LINEAR_SYNC_PROJECTS:-}");
  for (const [name, svc] of Object.entries(compose.services)) {
    if (name === "api") continue;
    for (const k of KEYS) assert.equal(svc.environment?.[k], undefined, `${name} does not get ${k}`);
  }
});

test("M2.6-c AT11: each Linear setting is documented in deploy/README.md", () => {
  for (const k of KEYS) assert.match(readme, new RegExp("\\| `" + k + "` \\|"), k);
});
