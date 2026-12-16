// S6-c2-b-3b, AT26 (docs/modules/S6.md): the host scan service's units, build and the installer's shell half. These tests
// keep the settings that the service's safety rests on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
const live = (t) => t.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const unit = live(read("scripts/server/scand/devos-scand.service"));
const service = unit.slice(unit.indexOf("[Service]") + 1, unit.indexOf("[Install]"));
const value = (k) => service.filter((l) => l.startsWith(`${k}=`)).map((l) => l.slice(k.length + 1));
const BUILD = "/opt/devos-scan/current";

test("AT26: the unit runs one instance, and its end is the end of all that it started", () => {
  assert.deepEqual(value("ExecStart"), [`/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /opt/devos-scan/lock/scand.lock ${BUILD}/bin/node ${BUILD}/app/dist/scan-service-main.js`]);
  assert.ok(!service.some((l) => /^Exec(StartPre|StartPost|Reload|Stop|StopPost)=/.test(l)));
  assert.deepEqual([value("Restart"), value("KillMode")], [["always"], ["control-group"]]);
  assert.ok(!service.some((l) => /^(SendSIGKILL|Delegate|RemainAfterExit|User|Group|RuntimeDirectory)=/.test(l)));
  assert.ok(unit.includes("Wants=network-online.target devosscan.slice") && unit.includes("After=network-online.target docker.service devosscan.slice") && unit.includes("StartLimitIntervalSec=0"));
});

test("AT26: the unit names its folder, closes it, bounds the scans and keeps only the rights that it needs", () => {
  assert.deepEqual(value("Environment"), [`PATH=${BUILD}/bin:/usr/sbin:/usr/bin:/sbin:/bin`, "TMPDIR=/var/lib/devos-scan"]);
  for (const l of ["StateDirectory=devos-scan devos-scan-api", "StateDirectoryMode=0700", "UMask=0022", "MemoryMax=5G", "TasksMax=1024", "LimitCORE=0", "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=read-only", "PrivateTmp=yes"]) assert.ok(service.includes(l), l);
  assert.deepEqual(value("CapabilityBoundingSet"), ["CAP_SYS_ADMIN CAP_NET_ADMIN CAP_NET_RAW CAP_SETUID CAP_SETGID CAP_SETPCAP CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_KILL"]);
  assert.deepEqual(value("ReadWritePaths"), ["/opt/devos-scan/lock", "-/run/xtables.lock"]);
  assert.ok(!service.some((l) => /^(EnvironmentFile|PassEnvironment)=/.test(l)));
});

test("AT26: the slice holds the limits of S6 decision 19", () => {
  const slice = live(read("scripts/server/scand/devosscan.slice"));
  assert.deepEqual(slice.slice(slice.indexOf("[Slice]")), ["[Slice]", "MemoryMax=4G", "MemorySwapMax=0", "CPUQuota=200%", "TasksMax=2048"]);
});

test("AT26: a build is this commit and pinned parts, each check loads from it alone, and the shell half touches nothing live", () => {
  const build = read("scripts/server/scand/build.sh");
  for (const l of ["pnpm install --frozen-lockfile", "node scripts/security/install-gitleaks.mjs", "chmod -R u=rwX,go=rX \"$OUT\""]) assert.ok(build.includes(l), l);
  // Every file that the service's start asks for is put in the build.
  const start = read("packages/readiness/src/start.ts");
  for (const [, f] of start.matchAll(/at\("([^"]+)"\)/g)) assert.ok(build.includes(f) || f.startsWith("templates/golden-path"), f);
  assert.match(read("scripts/server/scand/scand.Dockerfile"), /node:22-bookworm-slim@sha256:\*\) ;; \*\) .*exit 1/);
  const ignored = read(".dockerignore").split("\n");
  for (const f of ["!docs/security/licence-policy.json", "!.github/actions/security-tools/action.yml"]) assert.ok(ignored.includes(f), f);
  const sh = live(read("scripts/server/install-scand.sh")), text = sh.join("\n");
  assert.match(text, /^git archive --format=tar "\$SHA" \\\n\| timeout --kill-after=30 1800 docker build .*--output "type=local,dest=\$OUT" - /m);
  assert.equal(/^NODE_IMAGE='(.*)'$/m.exec(text)[1], /^NODE_IMAGE='(.*)'$/m.exec(read("scripts/server/install-reviewd.sh"))[1]);
  assert.ok(sh.includes("flock -n 9 || fail locked"));
  assert.equal(sh.at(-1), 'exec env -i PATH="$PATH" LC_ALL=C.UTF-8 "$OUT/bin/node" "$OUT/app/dist/install-main.js"');
  assert.doesNotMatch(text, /systemctl|keys\//);
});
