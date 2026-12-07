// M3.1-a (docs/modules/M3.1.md): request schema, catalogue, egress decision (AT1, AT3; part a2 adds the plan, AT2 and AT4).
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRequest, readCatalogue, effectiveLimits, egressDecision, canonicalHost, isBlockedAddress, SandboxError } from "../dist/index.js";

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

test("AT1 (Codex PR282-r1): image references follow Docker's grammar; an unknown-key error never echoes the key", () => {
  const img = (builder) => code(() => readCatalogue({ ...CAT, images: { ...CAT.images, builder } }));
  for (const ok of [`ghcr.io/devos/sandbox-builder@sha256:${D}`, `docker.io/library/node@sha256:${D}`, `ghcr.io/${"a".repeat(247)}@sha256:${D}`, `ghcr.io/a__b/c-d/e.f:v1.2_x@sha256:${D}`, `registry-1.docker.io/library/node:22-alpine@sha256:${D}`]) {
    assert.equal(img(ok), "ok", ok);
  }
  for (const no of [`ghcr.io//devos/builder@sha256:${D}`, `ghcr.io/devos/@sha256:${D}`, `/devos/builder@sha256:${D}`, `ghcr.io/devos/builder/@sha256:${D}`,
    `ghcr.io/-devos/builder@sha256:${D}`, `ghcr.io/devos./builder@sha256:${D}`, `ghcr.io/devos/builder:.x@sha256:${D}`, `ghcr.io/devos/builder:@sha256:${D}`,
    `ghcr.io/de...vos/b@sha256:${D}`, `${"a".repeat(256)}@sha256:${D}`,
    // Codex PR282-r2: only names Docker does not normalise, so the length checked is the length Docker checks.
    `${"a".repeat(248)}@sha256:${D}`, `node@sha256:${D}`, `node:22@sha256:${D}`, `devos/builder@sha256:${D}`, `docker.io/node@sha256:${D}`,
    `index.docker.io/library/node@sha256:${D}`, `localhost/devos/b@sha256:${D}`, `ghcr.io/${"a".repeat(248)}@sha256:${D}`, `ghcr.io/${"a".repeat(248)}:v1@sha256:${D}`,
    // Codex PR282-r3: the registry follows Docker's domain grammar.
    `registry_name.example/devos/builder@sha256:${D}`, `gh__cr.io/devos/b@sha256:${D}`, `-ghcr.io/devos/b@sha256:${D}`, `ghcr-.io/devos/b@sha256:${D}`]) {
    assert.equal(img(no), "bad_catalogue", no);
  }
  assert.equal(code(() => readCatalogue({ ...CAT, proxyImage: `ghcr.io//devos/egress@sha256:${D}` })), "bad_catalogue");
  // DEVOS-290 c2-b-ii, "Images are pinned by their local id": exactly `sha256:` + 64 lower-case hex, for a role and the proxy.
  assert.equal(img(`sha256:${D}`), "ok");
  assert.equal(code(() => readCatalogue({ ...CAT, proxyImage: `sha256:${D}` })), "ok");
  for (const no of [`sha256:${D.slice(1)}`, `sha256:${D}0`, `sha256:${D.toUpperCase()}`, `SHA256:${D}`, ` sha256:${D}`, `sha256:${D}\n`, `sha512:${D}`, D,
    `sha256:${"g".repeat(64)}`, `@sha256:${D}`, `sha256:${D}@sha256:${D}`]) {
    assert.equal(img(no), "bad_catalogue", no);
    assert.equal(code(() => readCatalogue({ ...CAT, proxyImage: no })), "bad_catalogue", no);
  }
  const secret = "sk-ant-api03-PLANTEDsecretVALUE";
  for (const fn of [() => parseRequest({ ...START, [secret]: 1 }), () => parseRequest({ op: "list", [secret]: 1 }), () => readCatalogue({ ...CAT, [secret]: 1 }),
    () => parseRequest({ ...START, limits: { [secret]: 1 } })]) {
    let err;
    try { fn(); } catch (e) { err = e; }
    assert.ok(err instanceof SandboxError);
    assert.ok(!err.message.includes("sk-ant") && !err.message.includes("PLANTED"), err.message);
  }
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

