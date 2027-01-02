// M2.4-c2a/c2c2 acceptance tests on fake GitHub + Coolify (docs/modules/M2.4.md: AT1–AT4 for applications; the S4 hook;
// the committed deploy Compose and the git-based create).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import {
  allowAll, CoolifyClient, GitHubClient, MemoryStore, coolifyProjectStep, githubRepoStep, stackSteps, applicationSteps,
  applicationStep, applicationName, deployComposeStep, DEPLOY_COMPOSE_HEADER, parseCompose, publishTailnetPort, isTailnetIpv4, parsePortRange, portStep, runProvision, StepError, COMPOSE_MAX_BYTES,
} from "../dist/index.js";
import { fakeProviders } from "./fakes.mjs";

const TOKEN = "ghp_TESTONLY_not_a_real_token_0123456789";
const P = { id: "11111111-2222-4333-8444-555555555555", slug: "acme", name: "Acme" };
const RANGE = parsePortRange("20000-20999");
const SERVER = "srv-0123456789";
const TAILNET_IP = "100.101.102.103";
const noSleep = async () => {};
const FIXTURE_PK = "pkaaaaaaaaaa";
const CORE_COMPOSE = readFileSync(new URL("../../../templates/golden-path/core/compose.yaml", import.meta.url));
const sha1 = (b) => createHash("sha1").update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest("hex");

/** A hook that records its calls and marks the Compose it returns, standing in for S4's isolationHook. */
function recordingHook() {
  const calls = [];
  return { calls, afterStack: async (project, env) => { calls.push({ project, env }); return { compose: { ...env.compose, "x-hardened": env.name } }; } };
}

/** Puts a core commit holding `files` on the fake repo's main and journals the `github/core` step as done. */
async function pushCore(fake, store, files = { "compose.yaml": CORE_COMPOSE }) {
  const g = fake.gitOf(`kkarnati1980/devos-${P.slug}`);
  const tree = [];
  for (const [path, content] of Object.entries(files)) { const s = sha1(content); g.blobs.set(s, content); tree.push({ path, mode: "100644", type: "blob", sha: s }); }
  const t = createHash("sha1").update(JSON.stringify(tree)).digest("hex");
  g.trees.set(t, tree);
  const c = createHash("sha1").update(`commit ${t}`).digest("hex");
  g.commits.set(c, { tree: t, parents: [] });
  g.main = c;
  await store.markDone(P.id, { key: "github/core", provider: "github", kind: "core" }, c);
  return c;
}

/** Journals the c2c1 deploy key rows (a Coolify private key the fake knows, and the GitHub key) as done. */
async function deployKeys(fake, store) {
  fake.keys.set(FIXTURE_PK, { id: 1, uuid: FIXTURE_PK, name: "devos-acme-deploy", description: `devos:${P.id}`, private_key: "-----BEGIN OPENSSH x", is_git_related: true });
  await store.markDone(P.id, { key: "coolify/deploy_key", provider: "coolify", kind: "private_key" }, FIXTURE_PK);
  await store.markDone(P.id, { key: "github/deploy_key", provider: "github", kind: "deploy_key" }, "kkarnati1980/devos-acme#7");
}

async function setup({ fake = fakeProviders(), store = new MemoryStore(), hook = recordingHook(), files } = {}) {
  const gh = new GitHubClient({ token: () => TOKEN, fetchImpl: fake.fetchImpl, sleep: noSleep });
  const cf = new CoolifyClient({ origin: "http://coolify.test:8000", token: () => TOKEN, fetchImpl: fake.fetchImpl, sleep: noSleep });
  const opts = { owner: "kkarnati1980", serverUuid: SERVER, tailnetIp: TAILNET_IP, range: RANGE, hooks: { afterStack: hook.afterStack } };
  const base = [githubRepoStep(gh, P, "kkarnati1980"), coolifyProjectStep(cf, P), ...stackSteps(cf, store, P, RANGE)];
  await runProvision(P.id, base, { store, authorize: allowAll });
  await pushCore(fake, store, files);
  await deployKeys(fake, store);
  const steps = () => [...base, ...applicationSteps(cf, gh, store, P, opts)];
  return { fake, store, hook, gh, cf, opts, steps };
}

/** The two application steps' results (DEVOS-330 added the Compose steps after them). */
const appOut = (out) => out.filter((o) => /^coolify\/application\/[a-z]+$/.test(o.key));
const appCreates = (fake) => fake.creates().filter((c) => c.path === "/api/v1/applications/private-deploy-key");
const repoOf = (fake) => fake.gitOf(`kkarnati1980/devos-${P.slug}`);
/** The bytes of a path in the tree of `main` on the fake repo, or undefined. */
const fileOnMain = (fake, path) => {
  const g = repoOf(fake);
  const e = g.trees.get(g.commits.get(g.main).tree).find((x) => x.path === path);
  return e && g.blobs.get(e.sha);
};

test("AT1 one application per environment, from the repo's Compose after the hook, recorded; nothing deployed", async () => {
  const s = await setup();
  const out = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.deepEqual(appOut(out).map((o) => o.outcome), ["created", "created"]);
  const posts = appCreates(s.fake);
  assert.equal(posts.length, 2);
  const proj = [...s.fake.projects.values()][0];
  for (const [i, env] of [["preview", "preview"], ["production", "live"]].entries()) {
    const b = posts[i].body;
    assert.equal(b.name, `devos-acme-${env[1]}`);
    assert.equal(b.environment_name, env[0]);
    assert.equal(b.project_uuid, proj.uuid);
    assert.equal(b.server_uuid, SERVER);
    assert.equal(b.instant_deploy, false, "M2.4 deploys nothing");
    assert.equal(b.autogenerate_domain, false, "decision 1: no Coolify domain, tailnet only");
    assert.ok(b.description.includes(`devos-owner-${P.id}`), "marker in the create call itself");
    assert.ok(!b.description.includes(":"), "part 6: Coolify refuses a description holding a colon");
    // M2.4-c2c2: the repo is the source, cloned with the c2c1 key; the committed file is the Compose that runs.
    assert.equal(b.private_key_uuid, FIXTURE_PK);
    assert.equal(b.git_repository, "git@github.com:kkarnati1980/devos-acme.git");
    assert.equal(b.git_branch, "main");
    assert.equal(b.build_pack, "dockercompose");
    assert.equal(b.ports_exposes, "3000");
    assert.equal(b.docker_compose_location, `/deploy/compose.${env[0]}.devos.yaml`);
    assert.ok(!("docker_compose_raw" in b), "part 7: the git-based create sends no docker_compose_raw (the live endpoint rejects it)");
    const raw = fileOnMain(s.fake, `deploy/compose.${env[0]}.devos.yaml`);
    assert.ok(raw, "the Compose Coolify loads is committed on main");
    assert.ok(raw.toString().startsWith(DEPLOY_COMPOSE_HEADER), "the file says it is generated");
    const sent = parse(raw.toString("utf8"));
    assert.equal(sent["x-hardened"], env[1], "Coolify gets the hook's Compose");
    const core = parse(CORE_COMPOSE.toString()).services;
    const port = env[1] === "preview" ? 20000 : 20001;
    assert.deepEqual(sent.services, { ...core, app: { ...core.app, ports: [{ target: 3000, published: String(port), host_ip: TAILNET_IP, protocol: "tcp", mode: "host" }] } },
      "built from the repo's compose.yaml, with only the stack's tailnet port published (Codex PR76-r4)");
  }
  assert.deepEqual(s.hook.calls.map((c) => [c.env.name, c.env.port, c.env.portRangeStart, c.project.id]),
    [["preview", 20000, 20000, P.id], ["live", 20001, 20000, P.id]]);
  const apps = s.store.resources.filter((r) => r.kind === "application");
  assert.deepEqual(apps.map((r) => r.name).sort(), ["devos-acme-live", "devos-acme-preview"]);
  assert.ok(!s.fake.calls.some((c) => c.path.startsWith("/api/v1/deploy")), "no deploy call");
  assert.ok([...s.fake.apps.values()].every((a) => a.fqdn === undefined), "no generated domain");
});

test("AT2 a re-run creates nothing; a lost journal adopts both applications by name and marker", async () => {
  const s = await setup();
  await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  const before = s.fake.creates().length;
  const again = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.ok(again.every((o) => o.outcome === "recorded"));
  for (const env of ["preview", "production"]) s.store.steps.delete(`${P.id}/coolify/application/${env}`);
  const out = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.deepEqual(appOut(out).map((o) => o.outcome), ["adopted", "adopted"]);
  assert.equal(s.fake.creates().length, before);
  assert.equal(s.hook.calls.length, 2, "the hook runs only for a create");
});

test("AT3/AT4 a create that times out after it happened is adopted with one POST", async () => {
  const s = await setup();
  s.fake.faults.push({ match: (m, p) => m === "POST" && p === "/api/v1/applications/private-deploy-key", action: "timeout-after" });
  const out = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.equal(appOut(out).at(-2).outcome, "adopted");
  assert.equal(appCreates(s.fake).length, 2, "one POST per environment");
  assert.equal(s.fake.apps.size, 2);
});

test("AT3 crash after the create returns, before the DB write: the re-run adopts, total creates per application = 1", async () => {
  const s = await setup();
  const orig = s.store.recordResource.bind(s.store);
  let crash = true;
  s.store.recordResource = async (pid, r) => { if (crash && r.kind === "application") { crash = false; throw new Error("killed"); } return orig(pid, r); };
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }), /killed/);
  const out = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.deepEqual(appOut(out).map((o) => o.outcome), ["adopted", "created"]);
  assert.equal(appCreates(s.fake).length, 2);
});

test("AT5-style: a same-named application without our marker is a name_conflict; nothing is created", async () => {
  const s = await setup();
  const commits = repoOf(s.fake).commits.size;
  s.fake.apps.set("apforeign0001", { uuid: "apforeign0001", name: "devos-acme-preview", description: "someone else's" });
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.code === "name_conflict" && e.retryable === false);
  assert.equal(appCreates(s.fake).length, 0);
  // Intended (contract, c2c2 build notes): the repo file is DevOS-owned and harmless without an application.
  assert.equal(repoOf(s.fake).commits.size, commits + 1, "the deploy Compose commit is still made, once");
});

test("the S4 hook is required, and its refusal creates nothing", async () => {
  const s = await setup();
  assert.throws(() => applicationStep(s.cf, s.gh, s.store, P, "preview", { ...s.opts, hooks: undefined }), /provision-hooks-required/);
  assert.throws(() => applicationStep(s.cf, s.gh, s.store, P, "preview", { ...s.opts, hooks: {} }), /provision-hooks-required/);
  const refuse = { calls: [], afterStack: async () => { const e = new Error("compose_unsafe: privileged"); e.name = "IsolationError"; throw e; } };
  const steps = [...s.steps().slice(0, 6), ...applicationSteps(s.cf, s.gh, s.store, P, { ...s.opts, hooks: refuse })];
  await assert.rejects(runProvision(P.id, steps, { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.code === "provider_error" && e.retryable === false);
  assert.equal(appCreates(s.fake).length, 0);
});

test("AT12-style: a policy deny on provision.coolify.application creates nothing; on the deploy Compose, no hook and no commit", async () => {
  const s = await setup();
  const authorize = async (a) => (a === "provision.coolify.application" ? "deny" : "allow");
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize }), (e) => e.code === "policy_denied");
  assert.equal(appCreates(s.fake).length, 0);

  const t = await setup();
  const commits = repoOf(t.fake).commits.size;
  const deny = async (a) => (a === "provision.github.deploy_compose" ? "deny" : "allow");
  await assert.rejects(runProvision(P.id, t.steps(), { store: t.store, authorize: deny }), (e) => e.code === "policy_denied");
  assert.equal(t.hook.calls.length, 0);
  assert.equal(repoOf(t.fake).commits.size, commits);
  assert.equal(appCreates(t.fake).length, 0);
});

test("missing inputs fail before any write: no core commit, no compose.yaml, a lost lock", async () => {
  const s = await setup();
  s.store.steps.delete(`${P.id}/github/core`);
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }), (e) => e.code === "provider_error");
  assert.equal(appCreates(s.fake).length, 0);

  const t = await setup({ files: { "README.md": Buffer.from("no compose\n") } });
  await assert.rejects(runProvision(P.id, t.steps(), { store: t.store, authorize: allowAll }), (e) => e.code === "provider_error");
  assert.equal(appCreates(t.fake).length, 0);

  const u = await setup();
  const hook = u.hook.afterStack;
  u.opts.hooks.afterStack = async (...a) => { const r = await hook(...a); u.store.lockLost = true; return r; };
  const steps = [...u.steps().slice(0, 6), ...applicationSteps(u.cf, u.gh, u.store, P, u.opts)];
  const commits = repoOf(u.fake).commits.size;
  await assert.rejects(runProvision(P.id, steps, { store: u.store, authorize: allowAll }), (e) => e instanceof StepError && e.code === "provider_error");
  assert.equal(repoOf(u.fake).commits.size, commits, "the lock is checked after the hook, before any Git write");
  assert.equal(appCreates(u.fake).length, 0);
});

test("an inconclusive application list creates nothing", async () => {
  const bad = [[404, { message: "Not Found" }], [200, { not: "a list" }], [200, [{ name: "x" }]], [200, [{ name: "x", uuid: "a/b" }]], [200, [{ name: "x", uuid: "ab1", description: 7 }]]];
  for (const [status, body] of bad) {
    const s = await setup();
    const real = s.fake.fetchImpl;
    const cf = new CoolifyClient({ origin: "http://coolify.test:8000", token: () => TOKEN, sleep: noSleep,
      fetchImpl: async (url, init = {}) => ((init.method ?? "GET") === "GET" && new URL(url).pathname === "/api/v1/applications"
        ? new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }) : real(url, init)) });
    const steps = [...s.steps().slice(0, 6), ...applicationSteps(cf, s.gh, s.store, P, s.opts)];
    await assert.rejects(runProvision(P.id, steps, { store: s.store, authorize: allowAll }), (e) => e.code === "provider_error", JSON.stringify(body));
    assert.equal(appCreates(s.fake).length, 0, JSON.stringify(body));
  }
});

test("Compose parsing: size cap, YAML errors, a non-mapping, merge keys stay literal, names and validation", () => {
  assert.throws(() => parseCompose(Buffer.alloc(COMPOSE_MAX_BYTES + 1, 0x20)), /compose-too-large/);
  assert.throws(() => parseCompose(Buffer.from("services: [unclosed")), /compose-invalid/);
  assert.throws(() => parseCompose(Buffer.from("- a\n- b\n")), /compose-invalid/);
  assert.throws(() => parseCompose(Buffer.from("a: 1\na: 2\n")), /compose-invalid/);
  const d = parseCompose(Buffer.from("x-base: &b {cpus: '1'}\nservices:\n  app:\n    <<: *b\n    image: nginx\n"));
  assert.ok(Object.hasOwn(d.services.app, "<<"), "a merge key is left for S4 to refuse");
  assert.equal(applicationName("acme", "production"), "devos-acme-live");
  assert.equal(applicationName("acme", "preview"), "devos-acme-preview");
  const s = { cf: null, gh: null, store: new MemoryStore() };
  const base = { owner: "kkarnati1980", serverUuid: SERVER, tailnetIp: TAILNET_IP, range: RANGE, hooks: recordingHook() };
  assert.throws(() => applicationStep(s.cf, s.gh, s.store, { id: P.id, slug: "Bad Slug" }, "preview", base), /slug-invalid/);
  assert.throws(() => applicationStep(s.cf, s.gh, s.store, P, "preview", { ...base, serverUuid: "../x" }), /server-uuid-invalid/);
});

test("c1 note 2: a DB failure while allocating a port is retryable; the re-run keeps the port", async () => {
  const store = new MemoryStore();
  const orig = store.recordResource.bind(store);
  let fail = true;
  store.recordResource = async (pid, r) => { if (fail && r.kind === "port") { fail = false; await orig(pid, r); throw new Error("statement timeout"); } return orig(pid, r); };
  await assert.rejects(runProvision(P.id, [portStep(store, P, "preview", RANGE)], { store, authorize: allowAll }),
    (e) => e instanceof StepError && e.code === "provider_error" && e.retryable === true);
  const out = await runProvision(P.id, [portStep(store, P, "preview", RANGE)], { store, authorize: allowAll });
  assert.deepEqual(out.map((o) => [o.outcome, o.externalId]), [["adopted", "20000"]]);
  assert.equal(store.resources.filter((r) => r.kind === "port").length, 1);
});

test("pre-review: not listed after the create → create_unconfirmed with one POST; the next run adopts", async () => {
  const s = await setup();
  const real = s.fake.fetchImpl;
  let hide = true;
  const cf = new CoolifyClient({ origin: "http://coolify.test:8000", token: () => TOKEN, sleep: noSleep,
    fetchImpl: async (url, init = {}) => {
      const res = await real(url, init);
      if (hide && (init.method ?? "GET") === "GET" && new URL(url).pathname === "/api/v1/applications") return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      return res;
    } });
  const steps = [...s.steps().slice(0, 6), ...applicationSteps(cf, s.gh, s.store, P, s.opts)];
  await assert.rejects(runProvision(P.id, steps, { store: s.store, authorize: allowAll }), (e) => e.code === "create_unconfirmed" && e.retryable === true);
  assert.equal(appCreates(s.fake).length, 1);
  hide = false;
  const out = await runProvision(P.id, steps, { store: s.store, authorize: allowAll });
  assert.equal(appOut(out).at(-2).outcome, "adopted");
  assert.equal(appCreates(s.fake).length, 2, "one POST per environment");
});

test("pre-review: a 2xx POST with no uuid is looked up and adopted, never POSTed again", async () => {
  const s = await setup();
  const real = s.fake.fetchImpl;
  let once = true;
  const cf = new CoolifyClient({ origin: "http://coolify.test:8000", token: () => TOKEN, sleep: noSleep,
    fetchImpl: async (url, init = {}) => {
      const res = await real(url, init);
      if (once && init.method === "POST" && new URL(url).pathname === "/api/v1/applications/private-deploy-key") { once = false; return new Response("{}", { status: 201, headers: { "content-type": "application/json" } }); }
      return res;
    } });
  const out = await runProvision(P.id, [...s.steps().slice(0, 6), ...applicationSteps(cf, s.gh, s.store, P, s.opts)], { store: s.store, authorize: allowAll });
  assert.equal(appOut(out).at(-2).outcome, "adopted");
  assert.equal(appCreates(s.fake).length, 2);
});

test("pre-review: two owned applications with our name are inconclusive; nothing is created or adopted", async () => {
  const s = await setup();
  for (const id of ["apdup0001", "apdup0002"]) s.fake.apps.set(id, { uuid: id, name: "devos-acme-preview", description: `x devos:${P.id}` });
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }), (e) => e.code === "provider_error");
  assert.equal(appCreates(s.fake).length, 0);
  assert.equal(s.store.resources.filter((r) => r.kind === "application").length, 0);
});

test("pre-review: a hook that hangs fails retryable within its bound; a hook returning an array is refused; nothing is created", async () => {
  const s = await setup();
  const hang = { afterStack: () => new Promise(() => {}) };
  const t0 = Date.now();
  await assert.rejects(runProvision(P.id, [...s.steps().slice(0, 6), ...applicationSteps(s.cf, s.gh, s.store, P, { ...s.opts, hooks: hang, hookTimeoutMs: 50 })], { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.code === "provider_error" && e.retryable === true);
  assert.ok(Date.now() - t0 < 5000);
  const arr = { afterStack: async () => ({ compose: [] }) };
  await assert.rejects(runProvision(P.id, [...s.steps().slice(0, 6), ...applicationSteps(s.cf, s.gh, s.store, P, { ...s.opts, hooks: arr })], { store: s.store, authorize: allowAll }),
    (e) => e.code === "provider_error" && e.retryable === false);
  assert.equal(appCreates(s.fake).length, 0);
});

test("Codex PR76-r4: the allocated port is published on the tailnet address only, and refusals create nothing", async () => {
  const s = await setup();
  assert.throws(() => applicationStep(s.cf, s.gh, s.store, P, "preview", { ...s.opts, tailnetIp: undefined }), /tailnet-ip-invalid/);
  for (const bad of ["0.0.0.0", "10.0.0.1", "100.128.0.1", "100.064.0.1", "100.64.0.1/32", "::1", "100.64.0.256"]) {
    assert.throws(() => applicationStep(s.cf, s.gh, s.store, P, "preview", { ...s.opts, tailnetIp: bad }), /tailnet-ip-invalid/, bad);
  }
  assert.ok(isTailnetIpv4("100.64.0.1") && isTailnetIpv4("100.127.255.254"));
  const doc = { services: { app: { image: "x" }, db: { image: "y" } } };
  const out = publishTailnetPort(doc, 20004, TAILNET_IP);
  assert.deepEqual(out.services.app.ports, [{ target: 3000, published: "20004", host_ip: TAILNET_IP, protocol: "tcp", mode: "host" }]);
  assert.equal(out.services.db.ports, undefined, "only the app service is published");
  assert.equal(doc.services.app.ports, undefined, "the input is not mutated");
  assert.throws(() => publishTailnetPort({ services: { web: {} } }, 20004, TAILNET_IP), /no app service/);
  assert.throws(() => publishTailnetPort({ services: { app: {}, db: { ports: ["5432:5432"] } } }, 20004, TAILNET_IP), /compose-ports-unexpected: service db/);

  // A hook that leaves a ports entry (S4 not run as specified) fails the step, and no application is created.
  const leaky = { afterStack: async (_p, env) => ({ compose: { ...env.compose, services: { ...env.compose.services, app: { ...env.compose.services.app, ports: ["0.0.0.0:80:3000"] } } } }) };
  await assert.rejects(runProvision(P.id, [...s.steps().slice(0, 6), ...applicationSteps(s.cf, s.gh, s.store, P, { ...s.opts, hooks: leaky })], { store: s.store, authorize: allowAll }));
  assert.equal(appCreates(s.fake).length, 0);
});

test("c2c2: one commit adds both deploy files on top of the core; a re-run with the files present commits nothing", async () => {
  const s = await setup();
  const core = repoOf(s.fake).main;
  await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  const g = repoOf(s.fake);
  assert.deepEqual(g.commits.get(g.main).parents, [core], "one fast-forward commit on the core");
  const paths = g.trees.get(g.commits.get(g.main).tree).map((e) => e.path).sort();
  assert.deepEqual(paths, ["compose.yaml", "deploy/compose.preview.devos.yaml", "deploy/compose.production.devos.yaml"]);
  assert.equal(s.store.steps.get(`${P.id}/github/deploy_compose`).externalId, g.main);
  assert.equal(s.store.resources.filter((r) => r.kind === "deploy_compose").length, 0, "journalled, not an inventory row");

  // A lost journal: the byte-equal files are recognised; no commit, no ref move, no new application.
  const head = g.main;
  const commits = g.commits.size;
  s.store.steps.delete(`${P.id}/github/deploy_compose`);
  await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.equal(g.main, head);
  assert.equal(g.commits.size, commits);
  assert.equal(s.store.steps.get(`${P.id}/github/deploy_compose`).externalId, head);
  assert.equal(appCreates(s.fake).length, 2);
});

test("c2c2: a changed deploy file on main is compose_drift; it is not overwritten and nothing is created", async () => {
  const s = await setup();
  const g = repoOf(s.fake);
  const tree = [...g.trees.get(g.commits.get(g.main).tree)];
  const edited = Buffer.from("services:\n  app:\n    privileged: true\n");
  g.blobs.set(sha1(edited), edited);
  tree.push({ path: "deploy/compose.production.devos.yaml", mode: "100644", type: "blob", sha: sha1(edited) });
  const t = createHash("sha1").update(JSON.stringify(tree)).digest("hex");
  g.trees.set(t, tree);
  const c = createHash("sha1").update(`commit ${t} edited`).digest("hex");
  g.commits.set(c, { tree: t, parents: [g.main] });
  g.main = c;
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.code === "compose_drift" && e.retryable === false);
  assert.equal(g.main, c, "main is not moved");
  assert.ok(fileOnMain(s.fake, "deploy/compose.production.devos.yaml").equals(edited));
  assert.equal(appCreates(s.fake).length, 0);
});

test("c2c2: a missing deploy key row, or a missing deploy Compose row, fails the application before any write", async () => {
  for (const missing of ["coolify/deploy_key", "github/deploy_key"]) {
    const s = await setup();
    s.store.steps.delete(`${P.id}/${missing}`);
    await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }), (e) => e.code === "provider_error", missing);
    assert.equal(appCreates(s.fake).length, 0, missing);
    assert.ok(fileOnMain(s.fake, "deploy/compose.preview.devos.yaml"), "the DevOS-owned deploy commit is still made (recorded)");
  }
  const s = await setup();
  await assert.rejects(runProvision(P.id, [...s.steps().slice(0, 6), applicationStep(s.cf, s.gh, s.store, P, "preview", s.opts)], { store: s.store, authorize: allowAll }),
    (e) => e.code === "provider_error");
  assert.equal(appCreates(s.fake).length, 0);
});

test("c2c2: a deploy file that no longer publishes exactly the stack's tailnet port is refused before the create", async () => {
  const s = await setup();
  await runProvision(P.id, [...s.steps().slice(0, 6), deployComposeStep(s.gh, s.store, P, s.opts)], { store: s.store, authorize: allowAll });
  // Journal a commit whose preview file publishes 0.0.0.0 (as if the row pointed at an edited commit).
  const g = repoOf(s.fake);
  const tree = g.trees.get(g.commits.get(g.main).tree).map((e) => ({ ...e }));
  const bad = Buffer.from("services:\n  app:\n    ports: ['0.0.0.0:80:3000']\n");
  g.blobs.set(sha1(bad), bad);
  tree.find((e) => e.path === "deploy/compose.preview.devos.yaml").sha = sha1(bad);
  const t = createHash("sha1").update(JSON.stringify(tree) + "bad").digest("hex");
  g.trees.set(t, tree);
  const c = createHash("sha1").update(`commit ${t}`).digest("hex");
  g.commits.set(c, { tree: t, parents: [g.main] });
  // The bad file is on main too, so the PR115-r1 drift check passes and the publish check is what refuses it.
  g.main = c;
  await s.store.markDone(P.id, { key: "github/deploy_compose", provider: "github", kind: "deploy_compose" }, c);
  await assert.rejects(runProvision(P.id, [...s.steps().slice(0, 6), applicationStep(s.cf, s.gh, s.store, P, "preview", s.opts)], { store: s.store, authorize: allowAll }),
    (e) => e.code === "provider_error");
  assert.equal(appCreates(s.fake).length, 0);
});

test("c2c2 (Codex PR115-r1): a run interrupted after the deploy commit, then main edited or the file deleted, is compose_drift; no application", async () => {
  for (const change of ["edit", "delete"]) {
    const s = await setup();
    // The interrupted run: everything up to and including github/deploy_compose is done.
    await runProvision(P.id, [...s.steps().slice(0, 6), deployComposeStep(s.gh, s.store, P, s.opts)], { store: s.store, authorize: allowAll });
    const g = repoOf(s.fake);
    const journalled = s.store.steps.get(`${P.id}/github/deploy_compose`).externalId;
    assert.equal(journalled, g.main);
    // Someone commits on main afterwards.
    let tree = g.trees.get(g.commits.get(g.main).tree).map((e) => ({ ...e }));
    if (change === "edit") {
      const edited = Buffer.from("services:\n  app:\n    privileged: true\n");
      g.blobs.set(sha1(edited), edited);
      tree.find((e) => e.path === "deploy/compose.preview.devos.yaml").sha = sha1(edited);
    } else {
      tree = tree.filter((e) => e.path !== "deploy/compose.preview.devos.yaml");
    }
    const t = createHash("sha1").update(JSON.stringify(tree) + change).digest("hex");
    g.trees.set(t, tree);
    const c = createHash("sha1").update(`commit ${t} ${change}`).digest("hex");
    g.commits.set(c, { tree: t, parents: [g.main] });
    g.main = c;
    // The retry skips the done deploy step (still journalled at the old commit) and reaches the application.
    await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }),
      (e) => e instanceof StepError && e.code === "compose_drift" && e.retryable === false, change);
    assert.equal(s.store.steps.get(`${P.id}/github/deploy_compose`).externalId, journalled, change);
    assert.equal(appCreates(s.fake).length, 0, change);
    assert.equal(g.main, c, `${change}: main is not moved`);
  }
});

test("c2c2 AT3/AT4: a fast-forward that times out after it happened is adopted; one commit", async () => {
  const s = await setup();
  const commits = repoOf(s.fake).commits.size;
  s.fake.faults.push({ match: (m, p) => m === "PATCH" && p.endsWith("/git/refs/heads/main"), action: "timeout-after", once: true });
  const out = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  const row = out.find((o) => o.key === "github/deploy_compose");
  assert.equal(row.outcome, "adopted");
  assert.equal(repoOf(s.fake).commits.size, commits + 1);
  assert.equal(row.externalId, repoOf(s.fake).main);
  assert.equal(appCreates(s.fake).length, 2);
});

test("c2c2: a non-blob entry (submodule) on main is refused before any Git write", async () => {
  const s = await setup();
  const g = repoOf(s.fake);
  const tree = [...g.trees.get(g.commits.get(g.main).tree), { path: "vendor/x", mode: "160000", type: "commit", sha: "e".repeat(40) }];
  g.trees.set("f".repeat(40), tree);
  g.commits.set("9".repeat(40), { tree: "f".repeat(40), parents: [g.main] });
  g.main = "9".repeat(40);
  const writes = s.fake.creates().length;
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }), (e) => e.code === "provider_error");
  assert.equal(s.fake.creates().length, writes);
  assert.equal(g.main, "9".repeat(40));
});

// DEVOS-330 (docs/modules/M2.4.md, part 15, design notes 17 and 18): the stored Compose is checked, never written.
// Probe cycle 32 found that Coolify's update refuses `docker_compose_raw` with 422 (the fake answers the same). Coolify
// loads the committed file itself after the create; cycle 31 found production's still absent, so the check waits for
// that load within a bound and fails closed (`app-compose-not-loaded`) when it never comes.
const composePatches = (fake) => fake.creates().filter((c) => c.method === "PATCH" && /^\/api\/v1\/applications\/[^/]+$/.test(c.path));
const appOf = (fake, envName) => [...fake.apps.values()].find((a) => a.environment_name === envName);
const composeOut = (out) => out.filter((o) => o.key.startsWith("coolify/application_compose/")).map((o) => [o.key, o.outcome]);
/** A fake clock: each sleep moves it on, so a bound is reached without waiting. */
const fakeClock = () => { let t = 0; const sleeps = []; return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps }; };
const withClock = (s, c, o = {}) => [...s.steps().slice(0, 6), ...applicationSteps(s.cf, s.gh, s.store, P, { ...s.opts, now: c.now, sleep: c.sleep, ...o })];

test("DEVOS-330 (note 18): a Compose Coolify loads from the committed file is done with no write, after waiting for a late load", async () => {
  const s = await setup();
  s.fake.state.composeLoadReads = 3; // each app is read 3 times before Coolify has loaded it
  const c = fakeClock();
  const out = await runProvision(P.id, withClock(s, c), { store: s.store, authorize: allowAll });
  assert.deepEqual(composeOut(out), [["coolify/application_compose/preview", "adopted"], ["coolify/application_compose/production", "adopted"]]);
  assert.equal(composePatches(s.fake).length, 0, "nothing is written: Coolify's update refuses docker_compose_raw");
  for (const env of ["preview", "production"]) {
    assert.equal((await s.store.getStep(P.id, `coolify/application_compose/${env}`))?.status, "done");
    assert.equal(appOf(s.fake, env).docker_compose_location, `/deploy/compose.${env}.devos.yaml`);
  }
  assert.deepEqual(c.sleeps, Array(6).fill(2_000), "3 sleeps of 2 s per environment before the load");
  for (const env of ["preview", "production"]) {
    assert.equal(appOf(s.fake, env).reads, 4, `${env}: read until the 4th read saw the load`);
  }
  assert.equal(appCreates(s.fake).length, 2, "still one create per environment");
  assert.ok(!s.store.resources.some((r) => r.kind === "application_compose"), "journal-only: no inventory row");
});

test("DEVOS-330 (note 18): a Compose still absent at the bound fails closed (app-compose-not-loaded), never done; a re-run checks again", async () => {
  const s = await setup();
  s.fake.state.composeNeverLoad = "production";
  const c = fakeClock();
  await assert.rejects(runProvision(P.id, withClock(s, c), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/production" && e.code === "provider_error"
      && e.cause?.code === "app-compose-not-loaded" && e.cause?.status === undefined && e.cause?.transient === false);
  assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done", "an absent Compose is never done");
  assert.equal((await s.store.getStep(P.id, "coolify/application_compose/preview"))?.status, "done");
  assert.equal(c.sleeps.reduce((a, b) => a + b, 0), 60_000, "it waited the whole 60 s bound");
  assert.ok(c.sleeps.every((ms) => ms === 2_000), "every 2 s");
  assert.equal(appOf(s.fake, "production").reads, 30, "30 reads in 60 s: one at once, one after each sleep but the last (the bound is spent)");
  assert.equal(appOf(s.fake, "preview").reads, 1, "preview was loaded at its first read");
  assert.equal(composePatches(s.fake).length, 0);
  assert.equal(appCreates(s.fake).length, 2, "the failed check creates nothing");
  // Codex PR600-r2: the failed check still leaves both applications in the inventory, so a purge can remove them.
  assert.deepEqual(s.store.resources.filter((r) => r.kind === "application").map((r) => r.name).sort(), ["devos-acme-live", "devos-acme-preview"],
    "both applications are recorded, so a purge can remove them");
  // Once Coolify has loaded it, a re-run is done.
  delete s.fake.state.composeNeverLoad;
  const out = await runProvision(P.id, withClock(s, fakeClock()), { store: s.store, authorize: allowAll });
  assert.deepEqual(composeOut(out), [["coolify/application_compose/preview", "recorded"], ["coolify/application_compose/production", "adopted"]]);
  assert.equal((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done");
  assert.equal(composePatches(s.fake).length, 0, "the re-run writes nothing either");
});

test("DEVOS-330 (note 18), Codex PR600-r1: the bound covers a slow read; an answer after it is dropped, never done", async () => {
  const s = await setup();
  const orig = s.cf.http.get.bind(s.cf.http);
  let slow = 0;
  // Production's app read answers a stored Compose, but only after 1.5 s: past the 200 ms bound given to the step.
  s.cf.http.get = async (path) => {
    const r = await orig(path);
    const id = /^\/api\/v1\/applications\/([^/]+)$/.exec(path)?.[1];
    if (id && s.fake.apps.get(id)?.environment_name === "production" && r.body?.docker_compose_raw) { slow++; await new Promise((res) => setTimeout(res, 1_500)); }
    return r;
  };
  const started = Date.now();
  const steps = [...s.steps().slice(0, 6), ...applicationSteps(s.cf, s.gh, s.store, P, { ...s.opts, composeLoadMs: 200, composePollMs: 50 })];
  await assert.rejects(runProvision(P.id, steps, { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/production" && e.cause?.code === "app-compose-not-loaded");
  assert.ok(slow >= 1, "the slow read was made");
  assert.ok(Date.now() - started < 1_400, "the step ended at its bound, not when the slow read answered");
  assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done", "a late answer is never done");
  assert.equal(composePatches(s.fake).length, 0);
});

test("DEVOS-330 (note 18), Codex PR600-r2: an answer that comes back after the bound is late, even before the timer runs", async () => {
  const s = await setup();
  let t = 0;
  const c = { now: () => t, sleep: async (ms) => { t += ms; } };
  const orig = s.cf.http.get.bind(s.cf.http);
  // Production's read answers a stored Compose at once, but the clock has moved past the 5 s bound while it ran:
  // the answer wins the race against the timer, and must still not be judged done.
  s.cf.http.get = async (path) => {
    const r = await orig(path);
    const id = /^\/api\/v1\/applications\/([^/]+)$/.exec(path)?.[1];
    if (id && s.fake.apps.get(id)?.environment_name === "production" && r.body?.docker_compose_raw) t += 6_000;
    return r;
  };
  await assert.rejects(runProvision(P.id, withClock(s, c, { composeLoadMs: 5_000 }), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/production" && e.cause?.code === "app-compose-not-loaded");
  assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done", "a late answer is never done");
  assert.equal(composePatches(s.fake).length, 0);
});

test("DEVOS-330 (note 19), Codex PR600-r3: a read that fails after the bound is late too; its error never decides the outcome", async () => {
  for (const late of ["404", "network"]) {
    const s = await setup();
    let t = 0;
    const c = { now: () => t, sleep: async (ms) => { t += ms; } };
    const orig = s.cf.http.get.bind(s.cf.http);
    // Production's read fails at once, but the clock has moved past the 5 s bound while it ran: the failure wins the
    // race against the timer, and must still end as app-compose-not-loaded, not as the read's own error.
    s.cf.http.get = async (path) => {
      const id = /^\/api\/v1\/applications\/([^/]+)$/.exec(path)?.[1];
      if (id && s.fake.apps.get(id)?.environment_name === "production") {
        t += 6_000;
        if (late === "404") return { status: 404, body: { message: "not found" } };
        throw new Error("socket hang up");
      }
      return orig(path);
    };
    await assert.rejects(runProvision(P.id, withClock(s, c, { composeLoadMs: 5_000 }), { store: s.store, authorize: allowAll }),
      (e) => e instanceof StepError && e.step === "coolify/application_compose/production"
        && e.cause?.code === "app-compose-not-loaded" && e.cause?.status === undefined && e.cause?.transient === false, late);
    assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done", late);
  }
});

test("DEVOS-330 (note 19): a read that fails before the bound keeps its own error", async () => {
  const s = await setup();
  const c = fakeClock();
  const orig = s.cf.http.get.bind(s.cf.http);
  s.cf.http.get = async (path) => {
    const id = /^\/api\/v1\/applications\/([^/]+)$/.exec(path)?.[1];
    if (id && s.fake.apps.get(id)?.environment_name === "production") return { status: 404, body: { message: "not found" } };
    return orig(path);
  };
  await assert.rejects(runProvision(P.id, withClock(s, c), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/production" && e.cause?.code === "bad-response");
});

test("DEVOS-330 (note 18), Codex PR600-r1: no sleep runs past the bound", async () => {
  const s = await setup();
  s.fake.state.composeNeverLoad = "production";
  const c = fakeClock();
  await assert.rejects(runProvision(P.id, withClock(s, c, { composeLoadMs: 5_000, composePollMs: 2_000 }), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.cause?.code === "app-compose-not-loaded");
  assert.deepEqual(c.sleeps, [2_000, 2_000, 1_000], "the last sleep is cut to what is left of the bound");
});

test("DEVOS-330 (note 18): a foreign marker or a hidden field seen while waiting ends the wait at once", async () => {
  const s = await setup();
  s.fake.state.composeNeverLoad = "preview";
  let n = 0;
  s.fake.state.onAppGet = (a) => { if (a.environment_name === "preview" && ++n === 3) a.description = "no longer ours"; };
  const c = fakeClock();
  await assert.rejects(runProvision(P.id, withClock(s, c), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/preview" && e.code === "name_conflict");
  assert.equal(c.sleeps.length, 2, "the wait stopped at the read that saw the change");
  assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/preview"))?.status, "done");
  const t = await setup();
  t.fake.state.composeNeverLoad = "preview";
  let m = 0;
  t.fake.state.onAppGet = (a) => { if (a.environment_name === "preview" && ++m === 3) t.fake.state.composeHidden = true; };
  const d = fakeClock();
  await assert.rejects(runProvision(P.id, withClock(t, d), { store: t.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/preview" && e.cause?.code === "app-compose-hidden");
  assert.equal(d.sleeps.length, 2, "the wait stopped at the read that saw the change");
  assert.notEqual((await t.store.getStep(P.id, "coolify/application_compose/preview"))?.status, "done");
  assert.equal(composePatches(t.fake).length, 0);
});

test("DEVOS-330 (note 18): a stored Compose emptied later is re-checked on the next run of its step: absent fails closed, a reload is done", async () => {
  const s = await setup();
  await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  const writes = s.fake.creates().length;
  appOf(s.fake, "production").docker_compose_raw = "";
  s.store.steps.delete(`${P.id}/coolify/application_compose/production`);
  const c = fakeClock();
  await assert.rejects(runProvision(P.id, withClock(s, c), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/production" && e.cause?.code === "app-compose-not-loaded");
  assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done", "an emptied Compose is never journalled done");
  assert.equal(appOf(s.fake, "production").reads, 1 + 30, "one read in the first run, 30 in the 60 s wait");
  assert.equal((await s.store.getStep(P.id, "coolify/application_compose/preview"))?.status, "done", "the other environment keeps its row");
  assert.equal(c.sleeps.reduce((a, b) => a + b, 0), 60_000);
  appOf(s.fake, "production").docker_compose_raw = null; // Coolify loads it again
  const out = await runProvision(P.id, withClock(s, fakeClock()), { store: s.store, authorize: allowAll });
  assert.equal(out.at(-1).key, "coolify/application_compose/production");
  assert.equal(out.at(-1).outcome, "adopted");
  assert.equal((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done", "done once Coolify has loaded it again");
  assert.equal(s.fake.creates().length, writes, "nothing is written in either run");
  assert.equal(composePatches(s.fake).length, 0);
});

test("DEVOS-330 (note 17): a policy deny of an application create stops the run before any Compose check", async () => {
  const d = await setup();
  let apps = 0;
  const authorize = async (action) => (action === "provision.coolify.application" && ++apps > 1 ? "deny" : "allow");
  await assert.rejects(runProvision(P.id, d.steps(), { store: d.store, authorize }),
    (e) => e instanceof StepError && e.code === "policy_denied" && e.step === "coolify/application/production");
  assert.equal(appCreates(d.fake).length, 1, "only preview was created");
  for (const env of ["preview", "production"]) {
    assert.equal((await d.store.getStep(P.id, `coolify/application_compose/${env}`))?.status ?? null, null, `${env}: no Compose check ran`);
  }
  assert.equal(composePatches(d.fake).length, 0);
});

test("DEVOS-330 (note 17): a re-run or a lost journal writes nothing", async () => {
  const s = await setup();
  await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  const before = s.fake.creates().length;
  const again = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.ok(again.every((o) => o.outcome === "recorded"));
  for (const env of ["preview", "production"]) s.store.steps.delete(`${P.id}/coolify/application_compose/${env}`);
  const out = await runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll });
  assert.deepEqual(composeOut(out).map((x) => x[1]), ["adopted", "adopted"]);
  assert.equal(s.fake.creates().length, before);
});

test("DEVOS-330 (note 17): an absent Compose whose application loads another file fails the step, never done", async () => {
  for (const loc of ["/compose.yaml", null, "/deploy/compose.preview.devos.yaml"]) {
    const s = await setup();
    s.fake.state.onAppGet = (a) => { if (a.environment_name === "production") a.docker_compose_location = loc; };
    await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }),
      (e) => e instanceof StepError && e.step === "coolify/application_compose/production" && e.code === "provider_error" && e.cause?.code === "bad-response", String(loc));
    assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done", String(loc));
    assert.equal(composePatches(s.fake).length, 0);
  }
  // A stored Compose is done whatever the location says: the probe's assert judges it against the committed file.
  const t = await setup();
  t.fake.state.onAppGet = (a) => { if (a.environment_name === "production") { a.docker_compose_location = "/compose.yaml"; a.docker_compose_raw = "services: {}\n"; } };
  await runProvision(P.id, t.steps(), { store: t.store, authorize: allowAll });
  assert.equal((await t.store.getStep(P.id, "coolify/application_compose/production"))?.status, "done");
  assert.equal(appOf(t.fake, "production").docker_compose_raw, "services: {}\n", "a differing stored Compose is left for the probe's assert");
});

test("DEVOS-330: a hidden field fails the step (design note 16); a foreign same-named application is a conflict", async () => {
  const s = await setup();
  s.fake.state.composeHidden = true;
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/preview" && e.code === "provider_error" && e.cause?.code === "app-compose-hidden" && e.cause?.status === undefined && e.cause?.transient === false);
  assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/preview"))?.status, "done", "a read that cannot see the Compose is never done");

  const t = await setup();
  const proj = [...t.fake.projects.values()][0];
  t.fake.apps.set("apforeign0000000000001", { uuid: "apforeign0000000000001", name: "devos-acme-preview", description: "someone else", environment_name: "preview", project_uuid: proj.uuid, docker_compose_raw: null });
  await assert.rejects(runProvision(P.id, t.steps(), { store: t.store, authorize: allowAll }), (e) => e instanceof StepError && e.code === "name_conflict");
  assert.equal(composePatches(t.fake).length, 0);
});

test("DEVOS-330 (Codex PR594-r1 medium 1): after an interrupted run, an application whose marker was removed is a conflict", async () => {
  const s = await setup();
  s.fake.state.composeHidden = true;
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }), (e) => e instanceof StepError && e.step === "coolify/application_compose/preview");
  s.fake.state.composeHidden = false;
  appOf(s.fake, "preview").description = "no longer ours";
  await assert.rejects(runProvision(P.id, s.steps(), { store: s.store, authorize: allowAll }),
    (e) => e instanceof StepError && e.step === "coolify/application_compose/preview" && e.code === "name_conflict");
  assert.notEqual((await s.store.getStep(P.id, "coolify/application_compose/preview"))?.status, "done", "the journalled uuid alone is never proof");
});

test("DEVOS-330 (note 17): the check writes nothing, so it needs no policy decision (ADR-0006 gates writes only)", async () => {
  const d = await setup();
  let apps = 0;
  const authorize = async (action) => (action === "provision.coolify.application" && ++apps > 2 ? "deny" : "allow");
  await runProvision(P.id, d.steps(), { store: d.store, authorize });
  assert.equal(apps, 2, "only the two application creates asked the policy");
  for (const env of ["preview", "production"]) assert.equal((await d.store.getStep(P.id, `coolify/application_compose/${env}`))?.status, "done");
  assert.equal(composePatches(d.fake).length, 0);
});
