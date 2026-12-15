// M3.1-a2 (DEVOS-263, docs/modules/M3.1.md): the Docker argv plan, env allow-lists and image preflight (AT2, AT4).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseRequest, readCatalogue, sandboxPlan, sandboxEnv, checkImageConfig, imageEnvMap, plainCopy, IMAGE_ENV_VALUE, SANDBOX_ENV, PROXY_ENV, SandboxError, WORKTREE, UUID, SLUG, IMAGE, HOST, CEILING, FLOOR, ROLES, TOKEN as TOKEN_SHAPE } from "../dist/index.js";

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
const flagValue = (argv, flag) => { const i = argv.indexOf(flag); return i < 0 ? undefined : argv[i + 1]; };
const all = (argv, flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));
test("AT2: the sandbox carries every hardening flag and the requested limits, and nothing unsafe", () => {
  const cat = readCatalogue(CAT);
  const p = sandboxPlan(parseRequest({ ...START, limits: { memoryMb: 1024, cpus: 1, pids: 200 } }), cat, TOKEN);
  const [net, proxy, connect, start, sb] = p.steps;
  assert.deepEqual(net, ["network", "create", "--internal", "--opt", "com.docker.network.bridge.gateway_mode_ipv4=isolated", "--opt", "com.docker.network.bridge.gateway_mode_ipv6=isolated", "--label", "io.devos.sandbox=1", "--label", `io.devos.sandbox.run=${RUN}`, `devos-sb-${RUN}`]);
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
  // Pre-review PR360 r3: the proxy gets 512 MB, twice the model route's measured peak (AT6 memory test).
  assert.deepEqual([flagValue(proxy, "--memory"), flagValue(proxy, "--memory-swap")], ["512m", "512m"]);
  assert.equal(proxy.at(-1), CAT.proxyImage);
  assert.deepEqual(connect, ["network", "connect", "devos-sb-egress", `devos-sb-${RUN}-egress`], "only the proxy joins the egress bridge");
  assert.deepEqual(start, ["start", `devos-sb-${RUN}-egress`]);
  assert.deepEqual(p.cleanup, [["rm", "-f", `devos-sb-${RUN}-run`], ["rm", "-f", `devos-sb-${RUN}-egress`], ["network", "rm", "-f", `devos-sb-${RUN}`]]);
  // The env: exactly the decision-6 names; the token only inside the two proxy URLs and the model base URL.
  const env = all(sb, "-e");
  assert.deepEqual(env.map((e) => e.split("=")[0]), [...SANDBOX_ENV]);
  // Design note "Secrets reach Docker by name, never by value" (Codex PR387-r3): the five token-bearing names are passed
  // as bare names; their values are in the step's env map, and no argv element of any step holds the token.
  const byName = ["HTTPS_PROXY", "HTTP_PROXY", "ANTHROPIC_BASE_URL", "https_proxy", "http_proxy"];
  assert.deepEqual(env.filter((e) => !e.includes("=")), byName);
  assert.deepEqual(p.stepEnv[4], Object.fromEntries(byName.map((k) => [k, sandboxEnv(RUN, TOKEN)[k]])));
  assert.deepEqual(p.stepEnv[1], { DEVOS_PROXY_TOKEN: TOKEN });
  assert.ok(all(proxy, "-e").includes("DEVOS_PROXY_TOKEN"), "the proxy's token is passed by name");
  assert.deepEqual([p.stepEnv[0], p.stepEnv[2], p.stepEnv[3]], [{}, {}, {}]);
  assert.equal(p.stepEnv.length, p.steps.length);
  assert.ok(!p.steps.flat().some((a) => a.includes(TOKEN)), "no argv element holds the token");
  assert.ok(!JSON.stringify([p.steps, p.preflight, p.cleanup]).includes(TOKEN), "nor any other argv of the plan");
  // Codex PR342-r2: every name the Docker client config can inject is set on both containers (so none is injected).
  const proxyNames = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "FTP_PROXY", "ftp_proxy", "ALL_PROXY", "all_proxy"];
  for (const k of proxyNames) assert.ok(env.some((e) => e === k || e.startsWith(`${k}=`)), `sandbox sets ${k}`);
  for (const k of ["FTP_PROXY", "ftp_proxy", "ALL_PROXY", "all_proxy"]) assert.ok(env.includes(`${k}=`), `${k} is empty on the sandbox`);
  for (const k of proxyNames) assert.ok(proxy.includes(`${k}=`), `proxy sets ${k} empty`);
  assert.equal(sandboxEnv(RUN, TOKEN).ANTHROPIC_BASE_URL, `http://egress:8080/anthropic/${TOKEN}`);
  assert.equal(sandboxEnv(RUN, TOKEN).HTTPS_PROXY, `http://run:${TOKEN}@egress:3128`);
  // Each role gets its own image and host list.
  const t = sandboxPlan(parseRequest({ ...START, role: "architect" }), cat, TOKEN);
  assert.equal(t.steps[4].at(-1), CAT.images.architect);
  assert.ok(t.steps[1].includes("DEVOS_EGRESS_HOSTS="), "the architect has no extra host");
  // Every name the plan sets on the proxy is exactly PROXY_ENV (so the preflight's proxy allow-list matches the argv).
  const proxyEnv = t.steps[1].filter((x, i) => t.steps[1][i - 1] === "-e").map((e) => e.split("=")[0]);
  assert.deepEqual(t.stepEnv[1], { DEVOS_PROXY_TOKEN: TOKEN });
  assert.deepEqual(proxyEnv, [...PROXY_ENV]);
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
  for (const e of ["HTTPS_PROXY=http://elsewhere:1", "HTTP_PROXY=http://x:1", "NO_PROXY=*", "ANTHROPIC_BASE_URL=http://x"]) {
    assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: [e] }), "proxy")), "bad_image", e);
  }
  assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: ["DEVOS_EGRESS_HOSTS=evil.example", "NODE_VERSION=22.1.0"] }), "proxy")), "ok", "a name the plan sets on the proxy");
  // Pre-review (5 Dec): the plan sets PATH on the proxy with -e, so a base image's own PATH is allowed there.
  assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "NODE_VERSION=22.11.0"] }), "proxy")), "ok", "a base image PATH on the proxy");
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
    // The proxy mounts the launcher's per-run copy, never the vault file itself; the sandbox sees neither path.
    assert.ok(p.steps[1].includes(`type=bind,source=/run/devos-sandbox/keys/${RUN}/model-key,target=/run/devos/model-key,readonly`));
    assert.ok(!text.includes(keyFile), "the vault path is in no argv");
    assert.ok(!p.steps[4].some((a) => a.includes("model-key") || a.includes("/run/devos-sandbox")));
    // The only credential-like value is the proxy token, which the caller passed in.
    const values = [...p.steps[4].filter((_, i, a) => a[i - 1] === "-e" && a[i].includes("=")).map((e) => e.slice(e.indexOf("=") + 1)), ...Object.values(p.stepEnv[4])];
    for (const v of values) assert.ok(!/key|secret|password/i.test(v.replace(TOKEN, "")), v);
  } finally {
    for (const k of NAMES) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AT2 (design note \"One map, then the rules\", Codex PR279-r5): a repeated env name is refused, whatever its values", () => {
  for (const env of [["NODE_VERSION=22.1.0", "NODE_VERSION=22.1.0"], ["HTTPS_PROXY=http://x:1", "HTTPS_PROXY=http://y:1"], ["LANG=C", "LANG=$(id)"], ["PATH=/bin", "NODE_VERSION=1", "PATH=/usr/bin"]]) {
    for (const k of ["proxy", "sandbox"]) assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: env }), k)), "bad_image", `${k} ${env}`);
  }
  assert.deepEqual([...imageEnvMap(JSON.stringify({ Env: ["A=1", "B=x=y"] }))], [["A", "1"], ["B", "x=y"]]);
  assert.equal(code(() => imageEnvMap(`{"Env":[],"Labels":{"x":"${"y".repeat(1024 * 1024)}"}}`)), "bad_image", "the output size is bounded");
  assert.equal(code(() => imageEnvMap(JSON.stringify({ Env: new Array(257).fill(0).map((_, i) => `N${i}=1`) }))), "bad_image");
  // An own "__proto__" key in the JSON is a key, not a prototype supplying Env.
  assert.equal(code(() => checkImageConfig('{"__proto__": {"Env": ["GITHUB_TOKEN=x"]}}', "sandbox")), "ok");
  assert.equal(code(() => checkImageConfig('{"__proto__": {"Volumes": {"/d": {}}}, "Env": ["X_TOKEN=1"]}', "sandbox")), "bad_image");
});

test("AT2 (one read per input value): a getter or proxy in the request or catalogue never reaches the argv", () => {
  let n = 0;
  const flip = { ...START, get worktree() { return n++ === 0 ? "demo-app-t42" : "../../etc"; } };
  assert.equal(code(() => sandboxPlan(flip, readCatalogue(CAT), TOKEN)), "bad_request");
  let m = 0;
  const catFlip = { ...CAT, get worktreeRoot() { return m++ === 0 ? "/srv/devos/worktrees" : "/"; } };
  assert.equal(code(() => sandboxPlan(parseRequest(START), catFlip, TOKEN)), "bad_catalogue");
  const hosts = ["registry.npmjs.org"];
  Object.defineProperty(hosts, 0, { get: () => "registry.npmjs.org", enumerable: true });
  assert.equal(code(() => sandboxPlan(parseRequest(START), { ...CAT, hosts: { ...CAT.hosts, builder: hosts } }, TOKEN)), "bad_catalogue");
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(code(() => sandboxPlan(proxy, readCatalogue(CAT), TOKEN)), "bad_request");
  assert.equal(code(() => sandboxPlan(parseRequest(START), { ...CAT, caps: new Map() }, TOKEN)), "bad_catalogue", "a non-plain object is refused");
  // A proxy that reports a shorter length is refused; the exported allow-lists cannot be changed at run time.
  const shortHosts = new Proxy(["registry.npmjs.org", "evil.example.org"], { get: (o, k) => (k === "length" ? 1 : Reflect.get(o, k)) });
  assert.equal(code(() => sandboxPlan(parseRequest(START), { ...CAT, hosts: { ...CAT.hosts, builder: shortHosts } }, TOKEN)), "bad_catalogue");
  assert.equal(code(() => sandboxPlan(new Proxy({ ...START }, {}), readCatalogue(CAT), TOKEN)), "bad_request");
  for (const o of [SANDBOX_ENV, PROXY_ENV, IMAGE_ENV_VALUE]) assert.ok(Object.isFrozen(o));
  // Codex PR342-r2: the exported value patterns are strings, so changing an export cannot change the check.
  for (const v of Object.values(IMAGE_ENV_VALUE)) assert.equal(typeof v, "string");
  assert.equal(code(() => checkImageConfig(JSON.stringify({ Env: ["LANG=$(id)"] }), "sandbox")), "bad_image");
  // The copy is plain data equal to the input.
  assert.deepEqual(plainCopy(CAT, "bad_catalogue"), CAT);
  // Codex PR342-r5: an array with any own key other than `length` and its indices is refused, not copied.
  const withProto = ["registry.npmjs.org"];
  Object.defineProperty(withProto, "__proto__", { value: { polluted: true }, enumerable: true });
  const withAccessor = ["registry.npmjs.org"];
  Object.defineProperty(withAccessor, "extra", { get: () => "evil.example.org", enumerable: false });
  const withNamed = Object.assign(["registry.npmjs.org"], { extra: 1 });
  const withSymbol = Object.assign(["registry.npmjs.org"], { [Symbol("s")]: 1 });
  class Sub extends Array {}
  const sub = Sub.from(["registry.npmjs.org"]);
  for (const bad of [withProto, withAccessor, withNamed, withSymbol, sub]) {
    assert.equal(code(() => sandboxPlan(parseRequest(START), { ...CAT, hosts: { ...CAT.hosts, builder: bad } }, TOKEN)), "bad_catalogue");
  }
});

test("AT2 (design note \"No exported value is validation state\", Codex PR342-r4): exports are frozen copies; no check reads them", () => {
  // Every exported pattern, limit table and list is frozen: a caller cannot replace `test` or raise a cap.
  for (const v of [WORKTREE, UUID, SLUG, IMAGE, HOST, TOKEN_SHAPE, CEILING, FLOOR, ROLES]) assert.ok(Object.isFrozen(v));
  assert.throws(() => { "use strict"; WORKTREE.test = () => true; }, TypeError);
  assert.throws(() => { "use strict"; CEILING.cpus = 64; }, TypeError);
  assert.throws(() => { "use strict"; ROLES.push("root"); }, TypeError);
  // Even if a copy were changed, the planner's final validation uses private values: traversal and over-cap stay refused.
  const cat = readCatalogue(CAT);
  assert.notEqual(code(() => sandboxPlan({ ...START, worktree: "../../etc" }, cat, TOKEN)), "ok");
  assert.equal(code(() => sandboxPlan({ ...START, limits: { cpus: 4 } }, cat, TOKEN)), "bad_request");
  assert.equal(code(() => readCatalogue({ ...CAT, caps: { ...CAT.caps, memoryMb: 4096 } })), "bad_catalogue");
});

