// M3.5-c1 acceptance tests AT8-AT10 (docs/modules/M3.5.md): a fake Coolify, and a real local HTTP server as the app.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { deployPreview, parseProbes, PreviewAddress, PreviewApplication, ReleaseCoolifyError, MAX_BODY } from "../dist/index.js";

const SHA = "a".repeat(40), OLD = "b".repeat(40);
const APP = "/api/v1/applications/app1";

function coolify(o = {}) {
  const c = { calls: [], commit: OLD, envs: o.envs ?? [], states: o.states ?? ["queued", "in_progress", "finished"] };
  c.get = async (path) => {
    c.calls.push(`GET ${path}`);
    if (path === APP) return { status: 200, body: { git_commit_sha: o.stuckCommit ? OLD : c.commit } };
    if (path === `${APP}/envs`) return { status: 200, body: structuredClone(c.envs) };
    const s = c.states.length > 1 ? c.states.shift() : c.states[0];
    if (s === "lost") throw new Error("network");
    return { status: 200, body: { status: s } };
  };
  c.write = async (method, path, body) => {
    c.calls.push(`${method} ${path}`);
    if (path === APP) { c.commit = body.git_commit_sha; return { status: 200, body: {} }; }
    if (path === `${APP}/envs`) {
      if (method === "POST") c.envs.push({ ...body }); else if (!o.stuckEnv) Object.assign(c.envs.find((e) => e.key === body.key && !e.is_preview), body);
      o.afterEnv?.(c.envs);
      return { status: 200, body: {} };
    }
    if (o.submit) return o.submit();
    return { status: 200, body: { deployments: [{ deployment_uuid: "dep1" }] } };
  };
  c.deploys = () => c.calls.filter((x) => x.startsWith("POST /api/v1/deploy")).length;
  return c;
}

const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };
const pass = { ok: true, failed: [], results: [] };
function run(c, o = {}) {
  const log = [], checks = [];
  const p = deployPreview({
    app: new PreviewApplication(c, "app1"), sha: SHA, probes: [], from: "new", ...clock(),
    address: { check: async (sha, probes, ms) => { checks.push([sha, ms]); return o.check ?? pass; } },
    record: { submitting: async () => { log.push(`submitting after ${c.deploys()} deploys`); }, submitted: async (id) => { log.push(id); } },
    ...o.with,
  });
  return { p, log, checks };
}

test("AT8: the deploy is asked for once, only after the commit and GIT_SHA read back, and the attempt is stored first", async () => {
  for (const envs of [[], [{ key: "GIT_SHA", value: OLD, is_preview: false, is_runtime: true }], [{ key: "GIT_SHA", value: OLD, is_preview: true }]]) {
    const c = coolify({ envs });
    const { p, log, checks } = run(c);
    assert.deepEqual(await p, pass);
    assert.deepEqual(log, ["submitting after 0 deploys", "dep1"]);
    assert.deepEqual(checks, [[SHA, 120_000]]);
    assert.equal(c.deploys(), 1);
    const at = c.calls.indexOf("POST /api/v1/deploy?uuid=app1&force=false");
    assert.deepEqual(c.calls.slice(at - 1, at), [`GET ${APP}/envs`]);
    const own = c.envs.filter((e) => !e.is_preview);
    assert.deepEqual([own.length, own[0].value, own[0].is_runtime, own[0].is_buildtime], [1, SHA, true, false]);
  }
  const older = coolify({ envs: [{ key: "X", value: "1", is_build_time: false, is_preview: false }] });
  await run(older).p;
  assert.equal("is_runtime" in older.envs[1], false);
  // M2.4 part 12: runtime-only and not a pull-request preview must be proven by the read, not assumed.
  for (const wrong of [{ is_buildtime: true }, { is_buildtime: null }, { is_runtime: null }, { is_runtime: false }, { is_build_time: true }, { is_preview: null }, { value: null }]) {
    const c = coolify({ afterEnv: (envs) => Object.assign(envs[0], wrong) });
    const { p, log } = run(c);
    await assert.rejects(p, (e) => e.code === "env_not_set", JSON.stringify(wrong));
    assert.deepEqual([c.deploys(), log], [0, []]);
  }
  // Nothing is asked of Coolify, and no attempt is used, when either does not read back.
  const row = { key: "GIT_SHA", value: OLD, is_preview: false, is_runtime: true };
  for (const [o, code] of [[{ stuckCommit: true }, "commit_not_set"], [{ envs: [row], stuckEnv: true }, "env_not_set"], [{ envs: [{ ...row }, { ...row }] }, "env_not_set"], [{ envs: [{ value: "x" }] }, "bad_answer"]]) {
    const c = coolify(o);
    const { p, log } = run(c);
    await assert.rejects(p, (e) => e instanceof ReleaseCoolifyError && e.code === code);
    assert.deepEqual([c.deploys(), log], [0, []]);
  }
});

test("AT8: a lost answer is never asked again here; the app is watched for as long as a deploy may take", async () => {
  for (const submit of [() => { throw new Error("timeout"); }, () => ({ status: 200, body: {} }), () => ({ status: 200, body: null })]) {
    const c = coolify({ submit });
    const { p, log, checks } = run(c);
    assert.deepEqual(await p, pass);
    assert.deepEqual([c.deploys(), log, checks], [1, ["submitting after 0 deploys"], [[SHA, 900_000]]]);
  }
  // A failed check may still be an earlier container of the same commit, so it is asked again until the time is up.
  const answers = [{ ok: false, failed: ["home"], results: [] }, pass];
  const c2 = coolify({ submit: () => { throw new Error("timeout"); } });
  assert.deepEqual(await run(c2, { with: { address: { check: async () => answers.shift() } } }).p, pass);
  // A definite no is not a lost answer: nothing was deployed, and nobody waits for it.
  for (const why of [{ status: 400 }, { status: 403 }, { status: 404 }, { status: 408 }, { status: 422 }, { status: 429 }, { code: "no-token" }]) {
    const c = coolify({ submit: () => { throw Object.assign(new Error("http"), why); } });
    const { p, checks } = run(c);
    assert.deepEqual([await p, checks, c.deploys()], [{ ok: false, failed: ["refused"], results: [] }, [], 1]);
  }
  for (const status of [500, 502, 503]) assert.deepEqual(await run(coolify({ submit: () => { throw Object.assign(new Error("http"), { status }); } })).p, pass);
  // After a crash the deploy that was asked for is followed, not repeated.
  for (const [deployment, ms] of [["dep1", 120_000], [null, 900_000]]) {
    const c = coolify();
    const { p, log, checks } = run(c, { with: { from: { deployment } } });
    assert.deepEqual(await p, pass);
    assert.deepEqual([c.calls.filter((x) => !x.startsWith("GET ")), log, checks], [[], [], [[SHA, ms]]]);
  }
});

test("AT9: Coolify's failure or silence is a failed deploy; its success is not yet a success", async () => {
  const failed = { ok: false, failed: ["deploy"], results: [] };
  for (const s of ["failed", "error", "cancelled-by-user", "in_progress"]) {
    const { p, checks } = run(coolify({ states: [s] }));
    assert.deepEqual(await p, failed, s);
    assert.deepEqual(checks, []);
  }
  const blind = run(coolify({ states: ["lost"] })); // Coolify cannot be asked any more: the app can
  assert.deepEqual([await blind.p, blind.checks], [pass, [[SHA, 120_000]]]);
  const bad = { ok: false, failed: ["health"], results: [] };
  assert.deepEqual(await run(coolify(), { check: bad }).p, bad);
  // One poll that fails ends nothing: the deploy is followed to Coolify's own end before the app is asked.
  for (const [end, want, asked] of [["finished", pass, 1], ["failed", failed, 0]]) {
    const c = coolify({ states: ["lost", "in_progress", end] });
    const r = run(c);
    assert.deepEqual([await r.p, r.checks.length], [want, asked]);
    assert.equal(c.calls.filter((x) => x.startsWith("GET /api/v1/deployments/")).length, 3);
  }
});

/** A real server; the address asks it as if it were the tailnet one. */
async function app(t, handler) {
  const asked = [];
  const server = http.createServer((req, res) => { asked.push(`${req.method} ${req.headers["x-host"]}${req.url}`); handler(req, res); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const fetchImpl = (url, init) => fetch(new URL(url.pathname + url.search, `http://127.0.0.1:${port}`), { ...init, headers: { "x-host": url.host } });
  return { asked, address: new PreviewAddress("100.64.0.9", 20000, { fetchImpl, requestMs: 300, everyMs: 1, ...clock() }) };
}
const site = (o = {}) => (req, res) => {
  const [status, body, headers] = { "/health": [200, JSON.stringify({ status: "ok", sha: SHA })], "/ready": [200, "{}"], ...o }[req.url] ?? [404, "no"];
  res.writeHead(status, headers).end(body);
};

test("AT9: a deploy has succeeded only when the app names the commit, is ready and answers every probe", async (t) => {
  const probes = parseProbes([{ id: "home", requirementIds: ["FR-1"], path: "/", status: 200, contains: "Hello" }, { id: "guard", requirementIds: [], path: "/api/x?y=1", status: 401 }]);
  const good = { "/": [200, "Hello KK"], "/api/x?y=1": [401, ""] };
  const failed = async (o, wait = 5) => (await (await app(t, site({ ...good, ...o }))).address.check(SHA, probes, wait)).failed;
  const a = await app(t, site(good));
  const r = await a.address.check(SHA, probes, 5);
  assert.deepEqual([r.ok, r.failed, r.results.map((x) => [x.id, x.status, x.ok])], [true, [], [["health", 200, true], ["ready", 200, true], ["home", 200, true], ["guard", 401, true]]]);
  assert.deepEqual(a.asked, ["/health", "/ready", "/", "/api/x?y=1"].map((p) => `GET 100.64.0.9:20000${p}`));
  for (const h of [JSON.stringify({ sha: OLD }), JSON.stringify({ sha: "unknown" }), "null", "ok"]) assert.deepEqual(await failed({ "/health": [200, h] }), ["health"], h);
  assert.deepEqual(await failed({ "/health": [503, JSON.stringify({ sha: SHA })] }), ["health"]);
  assert.deepEqual(await failed({ "/ready": [503, "{}"] }), ["ready"]);
  assert.deepEqual(await failed({ "/": [200, "Goodbye"] }), ["home"]);
  assert.deepEqual(await failed({ "/": [500, "Hello"], "/api/x?y=1": [200, ""] }), ["home", "guard"]);
  // The old container answers first; the new one takes over within the wait.
  let n = 0;
  const late = await app(t, (req, res) => site({ ...good, "/health": [200, JSON.stringify({ sha: ++n < 4 ? OLD : SHA })] })(req, res));
  assert.equal((await late.address.check(SHA, probes, 100)).ok, true);
});

test("AT10: a probe can name only a path on the preview address, and nothing of an answer is kept", async (t) => {
  const one = (o) => [{ id: "p", requirementIds: ["DV-FR-006"], path: "/", status: 200, ...o }];
  for (const path of ["http://x/", "//x/", "/\\x/", "\\\\x", "x", "", "/a b", "/a\nb", "/a\u0000", "/é", "/a\\b", "/#x", "/a//b", "/.//x", "/..//x", "/http://x/", `/${"a".repeat(500)}`, 5, null]) {
    assert.throws(() => parseProbes(one({ path })), /release-probe-invalid/, String(path));
  }
  assert.deepEqual(parseProbes(one()), one());
  for (const o of [{ id: "health" }, { id: "deploy" }, { id: "refused" }, { requirementIds: undefined }, { requirementIds: ["fr-1"] }, { requirementIds: Array(21).fill("FR-1") }, { id: "a b" }, { id: 1 }, { status: 302 }, { status: 199 }, { status: "200" }, { contains: "" }, { contains: "x".repeat(201) }]) assert.throws(() => parseProbes(one(o)), /release-probe-invalid/);
  assert.throws(() => parseProbes([...one(), ...one()]), /release-probe-invalid/);
  assert.throws(() => parseProbes(Array.from({ length: 51 }, (_, i) => ({ ...one()[0], id: `p${i}`, path: "/", status: 200 }))), /release-probe-invalid/);
  for (const [ip, port] of [["127.0.0.1", 20000], ["100.63.0.1", 20000], ["100.128.0.1", 20000], ["100.64.0.999", 20000], ["devos", 20000], ["100.64.0.9", 80], ["100.64.0.9", 1.5]]) assert.throws(() => new PreviewAddress(ip, port), /release-address-invalid/);

  const secret = "answer-text-not-kept";
  const a = await app(t, site({
    "/moved": [302, "", { location: "/ready" }],
    "/big": [200, "x".repeat(MAX_BODY) + secret],
    "/said": [200, secret],
  }));
  const r = await a.address.check(SHA, parseProbes([
    { id: "moved", path: "/moved", status: 200 }, { id: "big", path: "/big", status: 200, contains: secret }, { id: "said", path: "/said", status: 200, contains: secret },
  ].map((p) => ({ requirementIds: [], ...p }))), 5);
  assert.deepEqual(r.failed, ["moved", "big"]);
  assert.equal(a.asked.length, 5); // the redirect was not followed
  assert.equal(JSON.stringify(r).includes(secret), false);

  const slow = await app(t, (req, res) => { if (req.url === "/slow") res.writeHead(200).write("x"); else site()(req, res); });
  assert.deepEqual((await slow.address.check(SHA, parseProbes([{ id: "slow", requirementIds: [], path: "/slow", status: 200 }]), 5)).failed, ["slow"]);
});
