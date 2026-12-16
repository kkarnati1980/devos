// The root half of AT24 (start.test.mjs starts it): the real start, `unshare`, `setpriv` and programs, and what a scan can reach.
import assert from "node:assert/strict";
import { chmodSync, chownSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { project, root } from "./project.mjs";
import { askScans } from "../dist/scan-request.js";
import { startScanService } from "../dist/start.js";

const house = fileURLToPath(new URL("../../..", import.meta.url));
// On CI the account that owns the checkout, which is in Docker's group there: the scan must lose that group.
const uid = Number(process.env.SUDO_UID ?? 65534), gid = Number(process.env.SUDO_GID ?? 65534);
const dir = mkdtempSync(join(tmpdir(), "s6-as-user-"));
chmodSync(dir, 0o711);
const own = join(dir, "own"), socket = join(dir, "api", "socket", "scan.sock"), tokenFile = join(dir, "token"), config = join(dir, "config.json");
mkdirSync(join(dir, "api"), { mode: 0o750 });
writeFileSync(tokenFile, `ghs_${"a1".repeat(15)}`, { mode: 0o600 });
writeFileSync(config, JSON.stringify({ socket, root: own, user: { uid, gid }, github: { owner: "kk", tokenFile } }));
const program = (name, body) => { const f = join(dir, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
const gitleaks = join(dir, "gitleaks");
copyFileSync(process.argv[2], gitleaks);
chmodSync(gitleaks, 0o755);

const p = project({ select: ["SM-14", "SM-06"] });
process.env.TMPDIR = own;
process.env.DOCKER_HOST ??= "unix:///var/run/docker.sock";
const docker = program("docker", '[ "$1" = info ] && echo /; exit 0');
const start = (tool, more = {}) => startScanService({ config, house, gitleaks: tool }, () => {}, { docker, free: 1, service: { remoteOf: async () => ({ url: p.repo }), clone: { protocols: "file" } }, ...more });
async function answer(...checks) {
  const req = { project: "shop", sha: p.sha, since: null, checks: checks.map(([id, module]) => ({ id, module, how: "auto" })), env: [], approved: [] };
  for (;;) {
    const a = await askScans(socket, req);
    if (a.state !== "running") return a;
    await new Promise((r) => setTimeout(r, 100));
  }
}
try {
  // Every scan without Docker does its whole work as that account.
  let server = await start(gitleaks);
  const a = await answer(["F1-1", "FLOOR"], ["F2-1", "FLOOR"], ["SM-06-L2", "SM-06"], ["SM-14-L1", "SM-14"], ["SM-14-F1", "SM-14"]);
  assert.equal(a.state, "done", JSON.stringify(a));
  assert.deepEqual(a.results.map((r) => r.check).sort(), ["F1-1", "F2-1", "SM-06-L2", "SM-14-F1", "SM-14-L1"]);
  assert.deepEqual(a.results.filter((r) => !r.ok && r.check !== "SM-14-L1"), []);
  server.close();

  // What a program in gitleaks's place can do.
  const told = join(dir, "told"), job = join(dir, "job");
  writeFileSync(told, "");
  chownSync(told, uid, gid);
  const sock = process.env.DOCKER_HOST.replace(/^unix:\/\//, "");
  const tells = program("tells", `exec >> ${told}; id -u; id -G; grep -E '^(CapPrm|CapEff|CapInh|CapAmb|NoNewPrivs)' /proc/self/status
[ -r ${tokenFile} ] && echo token; [ -w ${sock} ] && echo docker; ls ${own} && echo listed
for d in ${own} "$(cat ${job})" "$(cat ${job})/repo.git"; do touch "$d/x" 2>/dev/null && echo "wrote $d"; done; exit 3`);
  const noted = { remoteOf: async () => { writeFileSync(job, join(own, readdirSync(own).find((f) => f.startsWith("s6-job-")))); return { url: p.repo }; }, clone: { protocols: "file" } };
  server = await start(tells, { service: noted });
  assert.deepEqual(await answer(["F1-1", "FLOOR"]), { state: "outage", cause: "secrets" });
  server.close();
  assert.deepEqual(readFileSync(told, "utf8").trim().split("\n").map((l) => l.replace(/\s+/g, " ")), [`${uid}`, `${gid}`, ...["CapInh", "CapPrm", "CapEff", "CapAmb"].map((c) => `${c}: 0000000000000000`), "NoNewPrivs: 1"]);
  assert.equal(statSync(own).mode & 0o777, 0o710);
  // The dependency scan has a network, for npm's registry, and the same account.
  writeFileSync(told, "");
  server = await start(gitleaks, { service: { ...noted, programs: { npm: program("npm", `id -u >> ${told}; exit 3`) } } });
  await answer(["SM-14-L1", "SM-14"]);
  server.close();
  assert.equal(readFileSync(told, "utf8").split("\n")[0], `${uid}`);

  // The start proves it: an account that can read the token or use Docker, or a file that it cannot read, stops it.
  const offline = (reason) => ({ name: "StartError", reason });
  const open = createServer();
  await new Promise((r) => open.listen(join(dir, "open.sock"), r));
  chmodSync(join(dir, "open.sock"), 0o666);
  const had = process.env.DOCKER_HOST;
  process.env.DOCKER_HOST = `unix://${join(dir, "open.sock")}`;
  await assert.rejects(start(gitleaks), offline("offline"));
  process.env.DOCKER_HOST = had;
  open.close();
  const hidden = join(dir, "hidden");
  mkdirSync(hidden, { mode: 0o700 });
  copyFileSync(gitleaks, join(hidden, "gitleaks"));
  await assert.rejects(start(join(hidden, "gitleaks")), offline("offline"));
  console.log("as-user: ok");
} finally { rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
