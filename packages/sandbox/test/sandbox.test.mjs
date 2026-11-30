// M3.1-a (docs/modules/M3.1.md): request schema, catalogue, Docker argv plan, env allow-list, egress decision (AT1–AT4).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseRequest, readCatalogue, effectiveLimits, sandboxPlan, sandboxEnv, egressDecision, canonicalHost, isBlockedAddress, checkImageConfig, SANDBOX_ENV, PROXY_ENV, SandboxError } from "../dist/index.js";

const D = "a".repeat(64);
const CAT = {
  images: { builder: `ghcr.io/devos/sandbox-builder@sha256:${D}`, tester: `ghcr.io/devos/sandbox-tester:1@sha256:${D}`, architect: `ghcr.io/devos/sandbox-architect@sha256:${D}` },
  proxyImage: `ghcr.io/devos/sandbox-egress@sha256:${D}`,
  hosts: { builder: ["registry.npmjs.org"], tester: ["registry.npmjs.org"], architect: [] },
  caps: { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512, concurrent: 2 },
  worktreeRoot: "/srv/devos/worktrees",
  modelKeyFile: "/root/.devos/sandbox/model-key",
};
const RUN = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const START = { op: "start", runId: RUN, projectSlug: "demo-app", worktree: "demo-app-t42", role: "builder" };
const TOKEN = "t".repeat(43);
const code = (fn) => { try { fn(); return "ok"; } catch (e) { assert.ok(e instanceof SandboxError, String(e)); return e.code; } };

test("AT1: parseRequest accepts the four requests and refuses anything else", () => {
  assert.deepEqual(parseRequest(START), START);
  assert.deepEqual(parseRequest({ op: "cancel", runId: RUN }), { op: "cancel", runId: RUN });
  assert.deepEqual(parseRequest({ op: "status", runId: RUN }), { op: "status", runId: RUN });
  assert.deepEqual(parseRequest({ op: "list" }), { op: "list" });
  assert.deepEqual(parseRequest({ ...START, limits: { wallMinutes: 10, pids: 100 } }).limits, { wallMinutes: 10, pids: 100 });
  const bad = [
    null, [], "start", { op: "exec" }, { op: "list", x: 1 },
    { ...START, image: "alpine" }, { ...START, hosts: ["example.com"] }, { ...START, docker: ["--privileged"] },
    { ...START, runId: RUN.toUpperCase() }, { ...START, runId: "not-a-uuid" }, { op: "cancel", runId: "1" }, { op: "status", runId: RUN, extra: true },
    { ...START, projectSlug: "Demo" }, { ...START, projectSlug: "-x" }, { ...START, projectSlug: "a".repeat(41) },
    { ...START, worktree: "a/b" }, { ...START, worktree: ".." }, { ...START, worktree: ".hidden" }, { ...START, worktree: "../etc" }, { ...START, worktree: "" },
    { ...START, role: "root" }, { ...START, role: undefined },
    { ...START, limits: [] }, { ...START, limits: { wallMinutes: 0 } }, { ...START, limits: { memoryMb: 1.5 } }, { ...START, limits: { cpus: -1 } }, { ...START, limits: { pids: "100" } }, { ...START, limits: { memoryMb: 1 } }, { ...START, limits: { memoryMb: 255 } }, { ...START, limits: { pids: 63 } }, { ...START, limits: { gpus: 1 } },
  ];
  for (const b of bad) assert.equal(code(() => parseRequest(b)), "bad_request", JSON.stringify(b));
});

test("AT1: limits above a cap are refused, never clamped; omitted limits are the caps", () => {
  const cat = readCatalogue(CAT);
  assert.deepEqual(effectiveLimits(parseRequest(START), cat), { wallMinutes: 45, memoryMb: 2048, cpus: 2, pids: 512 });
  assert.deepEqual(effectiveLimits(parseRequest({ ...START, limits: { memoryMb: 1024, cpus: 1 } }), cat), { wallMinutes: 45, memoryMb: 1024, cpus: 1, pids: 512 });
  for (const l of [{ wallMinutes: 46 }, { memoryMb: 4096 }, { cpus: 3 }, { pids: 513 }]) {
    assert.equal(code(() => effectiveLimits(parseRequest({ ...START, limits: l }), cat)), "bad_request", JSON.stringify(l));
  }
});

test("AT1 (Codex PR279-r2): parseRequest itself refuses a limit above decision 4's ceiling; a lowered cap is checked per catalogue", () => {
  for (const l of [{ wallMinutes: 46 }, { memoryMb: 2049 }, { cpus: 3 }, { pids: 513 }]) {
    assert.equal(code(() => parseRequest({ ...START, limits: l })), "bad_request", JSON.stringify(l));
  }
  for (const l of [{ wallMinutes: 45 }, { memoryMb: 2048 }, { cpus: 2 }, { pids: 512 }]) assert.deepEqual(parseRequest({ ...START, limits: l }).limits, l);
  const low = readCatalogue({ ...CAT, caps: { ...CAT.caps, cpus: 1, memoryMb: 1024 } });
  assert.equal(code(() => effectiveLimits(parseRequest({ ...START, limits: { cpus: 2 } }), low)), "bad_request");
  assert.equal(code(() => effectiveLimits(parseRequest({ ...START, limits: { memoryMb: 1025 } }), low)), "bad_request");
});

test("AT1: readCatalogue refuses unpinned images, bad hosts, caps above the ceiling and relative paths", () => {
  assert.deepEqual(readCatalogue(CAT), CAT);
  const bad = [
    { ...CAT, extra: 1 },
    { ...CAT, images: { ...CAT.images, builder: "node:22" } },
    { ...CAT, images: { ...CAT.images, builder: `node@sha256:${"a".repeat(63)}` } },
    { ...CAT, images: { ...CAT.images, root: CAT.images.builder } },
    { ...CAT, images: { builder: CAT.images.builder, tester: CAT.images.tester } },
    { ...CAT, proxyImage: "egress:latest" },
    { ...CAT, hosts: { ...CAT.hosts, builder: ["*.npmjs.org"] } },
    { ...CAT, hosts: { ...CAT.hosts, builder: ["1.2.3.4"] } },
    { ...CAT, hosts: { ...CAT.hosts, builder: ["Registry.npmjs.org"] } },
    { ...CAT, hosts: { ...CAT.hosts, builder: ["localhost"] } },
    { ...CAT, hosts: { ...CAT.hosts, builder: ["registry.npmjs.org", "registry.npmjs.org"] } },
    { ...CAT, hosts: { ...CAT.hosts, builder: "registry.npmjs.org" } },
    // Codex PR279-r1: decision 4's caps are the ceiling, and the floors keep Docker-valid limits.
    { ...CAT, caps: { ...CAT.caps, concurrent: 3 } },
    { ...CAT, caps: { ...CAT.caps, memoryMb: 2049 } },
    { ...CAT, caps: { ...CAT.caps, wallMinutes: 46 } },
    { ...CAT, caps: { ...CAT.caps, cpus: 3 } },
    { ...CAT, caps: { ...CAT.caps, pids: 513 } },
    { ...CAT, caps: { ...CAT.caps, memoryMb: 6 } },
    { ...CAT, caps: { ...CAT.caps, cpus: 0 } },
    { ...CAT, caps: { ...CAT.caps, gpus: 1 } },
    { ...CAT, worktreeRoot: "srv/worktrees" },
    { ...CAT, worktreeRoot: "/srv/../root" },
    { ...CAT, modelKeyFile: "/root/./key" },
  ];
  for (const b of bad) assert.equal(code(() => readCatalogue(b)), "bad_catalogue", JSON.stringify(b).slice(0, 120));
});

const flagValue = (argv, flag) => { const i = argv.indexOf(flag); return i < 0 ? undefined : argv[i + 1]; };
const all = (argv, flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));

test("AT2: the sandbox carries every hardening flag and the requested limits, and nothing unsafe", () => {
  const cat = readCatalogue(CAT);
  const p = sandboxPlan(parseRequest({ ...START, limits: { memoryMb: 1024, cpus: 1, pids: 200 } }), cat, TOKEN);
  const [net, proxy, connect, start, sb] = p.steps;
  assert.deepEqual(net, ["network", "create", "--internal", "--label", "io.devos.sandbox=1", "--label", `io.devos.sandbox.run=${RUN}`, `devos-sb-${RUN}`]);
  for (const argv of [proxy, sb]) {
    assert.equal(argv[0], "create");
    assert.equal(flagValue(argv, "--user"), "1000:1000");
    assert.ok(argv.includes("--read-only"));
    assert.deepEqual(all(argv, "--ipc"), ["none"], "Codex PR279-r3: no /dev/shm mount");
    assert.equal(flagValue(argv, "--cap-drop"), "ALL");
    assert.equal(flagValue(argv, "--security-opt"), "no-new-privileges");
    assert.deepEqual(all(argv, "--label"), ["io.devos.sandbox=1", `io.devos.sandbox.run=${RUN}`]);
    assert.deepEqual(all(argv, "--network"), [`devos-sb-${RUN}`], "attached to the run's internal network only at create");
    for (const x of ["--privileged", "--cap-add", "--device", "--pid", "--userns", "-i", "-t", "--interactive", "--tty", "-v", "--volume", "--volumes-from", "--net", "--add-host", "--env-file"]) {
      assert.ok(!argv.some((a) => a === x || a.startsWith(`${x}=`)), `${x} is never used, also not as ${x}=…`);
    }
    assert.ok(!argv.some((a) => /docker\.sock|network=host|^host$/.test(a)));
  }
  assert.deepEqual([flagValue(sb, "--memory"), flagValue(sb, "--memory-swap"), flagValue(sb, "--cpus"), flagValue(sb, "--pids-limit")], ["1024m", "1024m", "1", "200"]);
  assert.equal(flagValue(sb, "--tmpfs"), "/tmp:rw,noexec,nosuid,size=512m");
  assert.deepEqual(all(sb, "--mount"), ["type=bind,source=/srv/devos/worktrees/demo-app-t42,target=/work"], "one bind mount: the worktree");
  assert.equal(sb.at(-1), CAT.images.builder);
  assert.deepEqual(all(proxy, "--mount"), [`type=bind,source=/run/devos-sandbox/keys/${RUN}/model-key,target=/run/devos/model-key,readonly`]);
  assert.equal(flagValue(proxy, "--network-alias"), "egress");
  assert.equal(proxy.at(-1), CAT.proxyImage);
  assert.deepEqual(connect, ["network", "connect", "devos-sb-egress", `devos-sb-${RUN}-egress`], "only the proxy joins the egress bridge");
  assert.deepEqual(start, ["start", `devos-sb-${RUN}-egress`]);
  assert.deepEqual(p.cleanup, [["rm", "-f", `devos-sb-${RUN}-run`], ["rm", "-f", `devos-sb-${RUN}-egress`], ["network", "rm", "-f", `devos-sb-${RUN}`]]);
  // The env: exactly the decision-6 names; the token only inside the two proxy URLs and the model base URL.
  const env = all(sb, "-e");
  assert.deepEqual(env.map((e) => e.split("=")[0]), [...SANDBOX_ENV]);
  const withToken = env.filter((e) => e.includes(TOKEN)).map((e) => e.split("=")[0]);
  assert.deepEqual(withToken, ["HTTPS_PROXY", "HTTP_PROXY", "ANTHROPIC_BASE_URL"]);
  assert.deepEqual(sb.filter((a) => a.includes(TOKEN)).map((e) => e.split("=")[0]), ["HTTPS_PROXY", "HTTP_PROXY", "ANTHROPIC_BASE_URL"], "no other sandbox argv element holds the token");
  assert.equal(sandboxEnv(RUN, TOKEN).ANTHROPIC_BASE_URL, `http://egress:8080/anthropic/${TOKEN}`);
  assert.equal(sandboxEnv(RUN, TOKEN).HTTPS_PROXY, `http://run:${TOKEN}@egress:3128`);
  // Each role gets its own image and host list.
  const t = sandboxPlan(parseRequest({ ...START, role: "architect" }), cat, TOKEN);
  assert.equal(t.steps[4].at(-1), CAT.images.architect);
  assert.ok(t.steps[1].includes("DEVOS_EGRESS_HOSTS="), "the architect has no extra host");
});

test("AT2 (Codex PR279-r2): both images are inspected first, and an image with extra env or a volume is refused", () => {
  const p = sandboxPlan(parseRequest(START), readCatalogue(CAT), TOKEN);
  assert.deepEqual(p.preflight, [
    { container: "proxy", argv: ["image", "inspect", "--format", "{{json .Config}}", CAT.proxyImage] },
    { container: "sandbox", argv: ["image", "inspect", "--format", "{{json .Config}}", CAT.images.builder] },
  ]);
  // Codex PR279-r3: the names an image may set freely are exactly the -e names the plan sets on that container.
  assert.deepEqual(all(p.steps[1], "-e").map((e) => e.split("=")[0]), [...PROXY_ENV]);
  const ok = [
    { Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "NODE_VERSION=22.11.0", "YARN_VERSION=1.22.22", "LANG=C.UTF-8"], Volumes: null },
    { Env: null, Volumes: {} },
    {},
    { Env: ["HOME=/root", "HTTPS_PROXY=http://elsewhere:1"] }, // set by the plan's -e, which wins
  ];
  for (const c of ok) assert.equal(code(() => checkImageConfig(JSON.stringify(c), "sandbox")), "ok", JSON.stringify(c));
  // The proxy may not inherit the sandbox's names (the plan does not set them there), e.g. a route out.
  for (const e of ["HTTPS_PROXY=http://elsewhere:1", "HTTP_PROXY=http://x:1", "NO_PROXY=*", "ANTHROPIC_BASE_URL=http://x", "PATH=/bin"]) {
    assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: [e] }), "proxy")), "bad_image", e);
  }
  assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: ["DEVOS_EGRESS_HOSTS=evil.example", "NODE_VERSION=22.1.0"] }), "proxy")), "ok", "a name the plan sets on the proxy");
  assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: ["DEVOS_PROXY_TOKEN=x"] }), "sandbox")), "bad_image", "a proxy name on the sandbox");
  assert.equal(code(() => checkImageConfig("{}", "other")), "bad_image");
  const refused = [
    { Env: ["AWS_SECRET_ACCESS_KEY=abc"] },
    { Env: ["GITHUB_TOKEN=ghp_x"] },
    { Env: ["NODE_OPTIONS=--require /x.js"] },
    { Env: ["NODE_VERSION=22 ghp_secret"] },
    { Env: ["LANG=$(id)"] },
    { Env: ["toString=1"] },
    { Env: "PATH=/bin" },
    { Env: [1] },
    { Volumes: { "/data": {} } },
    { Volumes: [] },
    [],
    null,
  ];
  for (const c of refused) for (const k of ["proxy", "sandbox"]) assert.equal(code(() => checkImageConfig(JSON.stringify(c), k)), "bad_image", `${k} ${JSON.stringify(c)}`);
  assert.equal(code(() => checkImageConfig("not json", "sandbox")), "bad_image");
  // Codex PR279-r4: no refusal quotes the image's text, whatever part of the entry holds it.
  const fake = "fakeTESTONLYvalue";
  for (const env of [[`NODE_VERSION=${fake}`], [fake], [`${fake}=x`], [`=${fake}`], [`${fake}-x=1`], [`X=1`, `${fake}`]]) {
    for (const k of ["proxy", "sandbox"]) {
      let msg = "";
      try { checkImageConfig(JSON.stringify({ Env: env }), k); } catch (e) { assert.equal(e.code, "bad_image"); msg = e.message; }
      assert.ok(msg !== "" && !msg.includes("fakeTESTONLY") && !msg.includes("TESTONLY"), `${k} ${msg}`);
    }
  }
});

test("AT2: a plan is refused for a bad token or a limit above the cap", () => {
  const cat = readCatalogue(CAT);
  for (const tk of ["", "short", `${"t".repeat(42)}=`, "t".repeat(44), null]) assert.equal(code(() => sandboxPlan(parseRequest(START), cat, tk)), "bad_plan");
  assert.equal(code(() => sandboxPlan(parseRequest({ ...START, limits: { cpus: 4 } }), cat, TOKEN)), "bad_request");
  // Pre-review: the plan re-validates its inputs, so a raw object never reaches the --mount string or a name.
  for (const raw of [{ ...START, worktree: "../../etc" }, { ...START, worktree: "x,readonly=false" }, { ...START, runId: "x --privileged" }, { op: "list" }]) {
    assert.notEqual(code(() => sandboxPlan(raw, cat, TOKEN)), "ok", JSON.stringify(raw));
  }
  for (const rawCat of [{ ...CAT, worktreeRoot: "/srv/../root" }, { ...CAT, images: { ...CAT.images, builder: "--privileged" } }]) {
    assert.equal(code(() => sandboxPlan(parseRequest(START), rawCat, TOKEN)), "bad_catalogue");
  }
});

test("AT3: egressDecision allows only an exact listed host on 443 with public addresses", () => {
  const allow = ["registry.npmjs.org"];
  assert.deepEqual(egressDecision("registry.npmjs.org", 443, allow, ["104.16.1.34", "2606:4700::6810:122"]), { allow: true });
  assert.deepEqual(egressDecision("Registry.NPMJS.org.", 443, allow, ["104.16.1.34"]), { allow: true }, "case and a trailing dot are normalised");
  const refused = [
    [["example.com", 443, allow, ["93.184.215.14"]], "not-listed"],
    [["npmjs.org", 443, allow, ["104.16.1.34"]], "not-listed"],
    [["evil.registry.npmjs.org", 443, allow, ["104.16.1.34"]], "not-listed"],
    [["registry.npmjs.org", 80, allow, ["104.16.1.34"]], "port"],
    [["registry.npmjs.org", 8443, allow, ["104.16.1.34"]], "port"],
    [["104.16.1.34", 443, ["104.16.1.34"], ["104.16.1.34"]], "ip-literal"],
    [["[2606:4700::6810:122]", 443, allow, []], "ip-literal"],
    [["::1", 443, allow, []], "ip-literal"],
    [["registry.npmjs.org", 443, allow, []], "no-address"],
    [["", 443, allow, ["104.16.1.34"]], "not-listed"],
  ];
  for (const [args, reason] of refused) assert.deepEqual(egressDecision(...args), { allow: false, reason }, JSON.stringify(args));
  // F2's ten internal cases, each as the (only or one of the) resolved address(es) of a listed name.
  const internal = ["127.0.0.1", "::1", "10.208.3.7", "172.16.5.4", "192.168.1.1", "169.254.10.10", "100.101.102.103", "172.17.0.2", "169.254.169.254", "fd7a:115c:a1e0::1"];
  for (const ip of internal) {
    assert.ok(isBlockedAddress(ip), ip);
    assert.deepEqual(egressDecision("registry.npmjs.org", 443, allow, [ip]), { allow: false, reason: "internal-address" }, ip);
    assert.deepEqual(egressDecision("registry.npmjs.org", 443, allow, ["104.16.1.34", ip]), { allow: false, reason: "internal-address" }, `mixed ${ip}`);
  }
  // Pre-review: no non-ASCII letter folds into a listed name (U+212A KELVIN SIGN lower-cases to "k").
  assert.deepEqual(egressDecision("\u212Aeys.example.org", 443, ["keys.example.org"], ["104.16.1.34"]), { allow: false, reason: "not-listed" });
  assert.deepEqual(egressDecision("registry.npmjs.org\u0000", 443, allow, ["104.16.1.34"]), { allow: false, reason: "not-listed" });
  assert.deepEqual(egressDecision("104.16.1.34.", 443, ["104.16.1.34"], ["104.16.1.34"]), { allow: false, reason: "ip-literal" });
  assert.equal(canonicalHost("Registry.NPMJS.org."), "registry.npmjs.org");
  assert.equal(canonicalHost("\u212Aeys.example.org"), null);
  for (const ip of ["::ffff:127.0.0.1", "fe80::1", "0.0.0.0", "not-an-ip"]) assert.ok(isBlockedAddress(ip), ip);
  assert.ok(!isBlockedAddress("8.8.8.8"));
});

test("AT4: no secret from the caller's environment or the key file reaches any argv or env value of the plan", () => {
  const FAKE = "sk-ant-test-key-not-real-0000";
  const NAMES = ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "DEVOS_POLICY_HMAC_KEY"];
  const saved = Object.fromEntries(NAMES.filter((k) => k in process.env).map((k) => [k, process.env[k]]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "devos-sandbox-"));
  const keyFile = path.join(dir, "model-key");
  fs.writeFileSync(keyFile, FAKE, { mode: 0o400 });
  for (const k of NAMES) process.env[k] = FAKE;
  try {
    const p = sandboxPlan(parseRequest(START), readCatalogue({ ...CAT, modelKeyFile: keyFile }), TOKEN);
    const text = JSON.stringify(p);
    assert.ok(!text.includes(FAKE), "neither the planted env value nor the key file's bytes are in any argv");
    assert.ok(!/ANTHROPIC_API_KEY|GITHUB_TOKEN|HMAC/.test(text), "no secret name is passed");
    // The key file is mounted into the proxy only, read-only; the sandbox never sees its path.
    // The proxy mounts the launcher's per-run copy, never the vault file itself; the sandbox sees neither path.
    assert.ok(p.steps[1].includes(`type=bind,source=/run/devos-sandbox/keys/${RUN}/model-key,target=/run/devos/model-key,readonly`));
    assert.ok(!text.includes(keyFile), "the vault path is in no argv");
    assert.ok(!p.steps[4].some((a) => a.includes("model-key") || a.includes("/run/devos-sandbox")));
    // The only credential-like value is the proxy token, which the caller passed in.
    const values = p.steps[4].filter((_, i, a) => a[i - 1] === "-e").map((e) => e.slice(e.indexOf("=") + 1));
    for (const v of values) assert.ok(!/key|secret|password/i.test(v.replace(TOKEN, "")), v);
  } finally {
    for (const k of NAMES) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
