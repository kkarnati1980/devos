// M3.4-c3-b-3c-2a (docs/modules/M3.4.md, design note "One build holds everything that runs"): the host review service's
// unit, its packet-filter rule and its build. What they do was run for real by hand (M3.4's build record); these tests keep
// the settings that the service's safety rests on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const repo = new URL("../../", import.meta.url);
const read = (f) => readFileSync(new URL(f, repo), "utf8");
const live = (t) => t.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const unit = live(read("scripts/server/reviewd/devos-reviewd.service"));
const service = unit.slice(unit.indexOf("[Service]") + 1, unit.indexOf("[Install]"));
const value = (k) => service.filter((l) => l.startsWith(`${k}=`)).map((l) => l.slice(k.length + 1));
const BUILD = "/root/.devos/review/current";

test("the unit runs one instance of the proved build, after the packet-filter rule", () => {
  assert.deepEqual(value("ExecStartPre"), [`+/usr/sbin/nft -f ${BUILD}/unit/devos-reviewer.nft`]);
  assert.deepEqual(value("ExecStart"), [`/usr/bin/flock --nonblock --no-fork --conflict-exit-code 75 /root/.devos/review/lock/reviewd.lock ${BUILD}/node ${BUILD}/app/dist/main.js`]);
  assert.ok(!service.some((l) => /^Exec(StartPost|Reload|Stop|StopPost)=/.test(l)));
  assert.deepEqual([value("Restart"), value("KillMode")], [["always"], ["control-group"]]);
  assert.ok(unit.includes("StartLimitIntervalSec=0"));
});

test("the unit bounds what a review can use, and gives root's process only the rights it needs", () => {
  for (const l of ["LimitFSIZE=1G", "LimitCORE=0", "MemoryMax=4G", "TasksMax=512", "NoNewPrivileges=yes", "ProtectSystem=strict", "PrivateTmp=yes", "UMask=0022", "Group=devos-review",
    "RuntimeDirectory=devos-review", "RuntimeDirectoryMode=2750", "RuntimeDirectoryPreserve=restart", "StateDirectory=devos-review", "StateDirectoryMode=0750", "ReadWritePaths=/root/.devos/review/lock"]) assert.ok(service.includes(l), l);
  assert.deepEqual(value("CapabilityBoundingSet"), ["CAP_SETUID CAP_SETGID CAP_CHOWN CAP_FOWNER CAP_DAC_OVERRIDE CAP_KILL"]);
  // Codex's sandbox makes its own namespaces and mounts /proc; a setting that forbids it would stop every start.
  assert.ok(!service.some((l) => /^(RestrictNamespaces|ProtectKernelTunables|ProtectProc|ProcSubset|SystemCallFilter|PrivateUsers)=/.test(l)));
  // No secret and no environment file: the service reads each key from its own file when it uses it.
  assert.ok(!service.some((l) => /^(Environment|EnvironmentFile|PassEnvironment)=/.test(l)));
});

test("the model's user is held to loopback, in a table of its own that is replaced whole", () => {
  const nft = live(read("scripts/server/reviewd/devos-reviewer.nft"));
  assert.deepEqual(nft, [
    "table inet devos_reviewer", "delete table inet devos_reviewer", "table inet devos_reviewer {", "chain output {",
    "type filter hook output priority filter; policy accept;", 'meta skuid "devos-reviewer" oifname != "lo" reject',
    'meta skuid "devos-reviewer" meta nfproto ipv4 ip daddr != 127.0.0.0/8 reject', 'meta skuid "devos-reviewer" meta nfproto ipv6 ip6 daddr != ::1 reject', "}", "}",
  ]);
});

test("a build is made from this commit and from pinned parts, in the layout the unit and the entry point name", () => {
  const build = read("scripts/server/reviewd/build.sh");
  assert.match(build, /codex-(\d+\.\d+\.\d+)-linux-x64\.tgz/);
  assert.match(build, /CODEX_SHA512='[A-Za-z0-9+/]{86}=='/);
  assert.ok(build.includes('digest("base64") !== want) throw'), "a download with another checksum is refused");
  assert.ok(build.includes("pnpm install --frozen-lockfile"));
  for (const f of ['"$OUT/app"', '"$OUT/house/rules.md"', '"$OUT/house/build-standard.json"', '"$OUT/unit/"']) assert.ok(build.includes(f), f);
  assert.match(read("packages/review-host/src/main.ts"), /"\.\.\/\.\."\);\n.*join\(build, "config\.json"\), house: join\(build, "house"\)/);
  const docker = read("scripts/server/reviewd/reviewd.Dockerfile");
  assert.match(docker, /node:22-bookworm-slim@sha256:\*\) ;; \*\) .*exit 1/);
  assert.ok(docker.includes("build.sh /out && cp /usr/local/bin/node /out/node"));
  // What the build reads is in Docker's context.
  assert.ok(read(".dockerignore").split("\n").includes("!docs/standards/build-standard.yaml"));
});

test("the installer's shell half builds exactly the commit, writes only a new build, and hands over to that build's program", () => {
  const sh = live(read("scripts/server/install-reviewd.sh"));
  const text = sh.join("\n");
  assert.match(text, /^git archive --format=tar "\$SHA" \\\n\| timeout --kill-after=30 1800 docker build .*--output "type=local,dest=\$OUT" - /m);
  assert.match(text, /^NODE_IMAGE='node:22-bookworm-slim@sha256:[0-9a-f]{64}'$/m);
  assert.ok(sh.includes("flock -n 9 || fail locked"));
  assert.equal(sh.at(-1), 'exec env -i PATH="$PATH" LC_ALL=C.UTF-8 "$OUT/node" "$OUT/app/dist/install-main.js"');
  assert.doesNotMatch(text, /systemctl|keys\//);
  const build = read("scripts/server/reviewd/build.sh");
  for (const f of ["devos-review-codex.apparmor", '"$OUT/settings.json"']) assert.ok(build.includes(f), f);
  assert.deepEqual(Object.keys(JSON.parse(read("scripts/server/reviewd/settings.json"))), ["concurrency", "codex", "opus", "github"]);
});

test("the AppArmor profile gives user namespaces to the installed Codex and its bwrap, and to nothing else", () => {
  assert.deepEqual(live(read("scripts/server/reviewd/devos-review-codex.apparmor")), [
    "abi <abi/4.0>,", "include <tunables/global>",
    "profile devos-review-codex /opt/devos-review/*/{bin/codex,codex-resources/bwrap} flags=(unconfined) {", "userns,", "}",
  ]);
});
