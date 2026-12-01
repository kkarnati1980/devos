// DEVOS-163 (M2.6-b2b1, docs/modules/M2.6.md "M2.6-b2b split and M2.6-b2b1 decisions"): the scheduled Linear sync's
// runtime wiring. The schedule starts and stops with the process, and it is off, with a fixed code, unless switched on.
// The module is faked here (the api test build does not build @devos/linear-sync); its sweep and schedule follow the
// package's contract (one project at a time, failures isolated; ticks never overlap; stop waits), which the package's
// own tests (packages/linear-sync/test/schedule.test.mjs) prove on the real code.
import { test } from "node:test";
import assert from "node:assert/strict";

/** As @devos/linear-sync's syncActiveProjects: one at a time, in order; a throw is recorded, the rest still sync. */
async function syncActiveProjects({ list, syncOne }) {
  const r = { synced: [], skipped: [], inactive: [], failed: [] };
  for (const id of await list()) {
    try { r[await syncOne(id)].push(id); } catch (e) { r.failed.push({ projectId: id, error: e instanceof Error ? e.message : String(e) }); }
  }
  return r;
}

/** As @devos/linear-sync's startSchedule: the next tick only after the current one ends; stop waits for a running tick. */
function startSchedule(tick, { intervalMs, log }) {
  let timer = null;
  let running = null;
  let stopped = false;
  const arm = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = (async () => { try { await tick(); } catch (e) { log?.(String(e)); } })().finally(() => { running = null; arm(); });
    }, intervalMs);
  };
  arm();
  return { stop: async () => { stopped = true; clearTimeout(timer); await running; } };
}
import { buildLinearSync, buildLinearTeardown, linearSyncOn, linearSyncScope, sharedLinearClient, syncProjectSlugs, SYNC_PROJECTS_MAX } from "../dist/linear-sync-runtime.js";

const P1 = "11111111-2222-4333-8444-555555555555";
const P2 = "22222222-2222-4333-8444-555555555555";
const KEY = "lin_api_TESTONLY_not_a_real_key_0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeModule({ projects = [P1, P2], failFor = null } = {}) {
  const seen = { clients: [], keys: [], lists: 0, synced: [], teamKeys: [] };
  const mod = {
    LinearClient: class { constructor(o) { this.o = o; seen.clients.push(this); } },
    graphqlApi: (client) => ({ client }),
    listActiveProjects: async (db, opts) => { seen.lists++; seen.listOpts = [...(seen.listOpts ?? []), opts]; assert.equal(db.tag, "db"); return projects; },
    lockedSyncOne: (db, api, opts) => {
      seen.teamKeys.push(opts.teamKey);
      return async (id) => {
        seen.keys.push(await api.client.o.apiKey());
        if (id === failFor) throw new Error(`Linear said: token ${KEY} refused`);
        opts.log?.(`linear-sync: project ${id}: task t-1 "${"Build the search page ".repeat(30)}": state started -> unstarted (reverted)`);
        opts.log?.(`linear-sync: project ${id} inbound: task t-2 completed in Linear`);
        seen.synced.push(id);
        return "synced";
      };
    },
    syncActiveProjects,
    startSchedule: (tick, opts) => { seen.intervals = [...(seen.intervals ?? []), opts.intervalMs]; return startSchedule(tick, opts); },
  };
  return { mod, seen };
}

const vault = (key = KEY) => ({ reveal: async (name) => (name === "linear_api_key" ? key : null) });
const ON = { DEVOS_LINEAR_SYNC: "on" };

test("AT (wiring): switched on, the schedule ticks every interval over active projects and stops with the process", async () => {
  const { mod, seen } = fakeModule();
  const logs = [];
  const job = buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env: ON, log: (e) => logs.push(e), intervalMs: 20 });
  assert.equal(typeof job.start, "function");
  assert.equal(seen.lists, 0, "nothing runs before start");
  job.start();
  job.start();
  await sleep(150);
  await job.stop();
  const ticks = seen.lists;
  assert.ok(ticks >= 3, `ticked ${ticks} times`);
  assert.equal(seen.clients.length, 1, "one client; a second start is a no-op");
  assert.deepEqual(seen.teamKeys, ["DEVOS"]);
  assert.deepEqual(seen.synced.slice(0, 2), [P1, P2], "one project at a time, in list order");
  assert.ok(seen.keys.every((k) => k === KEY), "the key is read from the vault by name at call time");
  assert.ok(logs.some((l) => l.msg === "linear-sync-started"));
  assert.ok(logs.some((l) => l.msg === "linear-sync-swept" && l.synced === 2 && l.failed === 0));
  // Pre-review 1 (AT6 "and logged"): the sync's divergence and inbound lines reach the log, structured and capped.
  const div = logs.find((l) => l.msg === "linear-sync-divergence" && l.projectId === P1);
  assert.ok(div && div.detail.startsWith('task t-1 "Build the search page') && div.detail.length <= 300);
  assert.deepEqual(logs.find((l) => l.msg === "linear-sync-inbound" && l.projectId === P2), { level: "info", msg: "linear-sync-inbound", projectId: P2, detail: "task t-2 completed in Linear" });
  await sleep(80);
  assert.equal(seen.lists, ticks, "no tick after stop");
  await job.stop();
});

test("decision 4: a failing project is logged by fixed code and id only; a missing key fails ticks, never the process", async () => {
  const { mod, seen } = fakeModule({ failFor: P1 });
  const logs = [];
  const job = buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env: { ...ON, DEVOS_LINEAR_TEAM_KEY: "ACME" }, log: (e) => logs.push(e), intervalMs: 20 });
  job.start();
  await sleep(70);
  await job.stop();
  assert.deepEqual(seen.teamKeys, ["ACME"]);
  assert.ok(seen.synced.includes(P2), "the other project still syncs");
  const failed = logs.filter((l) => l.msg === "linear-sync-project-failed");
  assert.ok(failed.length >= 1);
  assert.deepEqual(failed[0], { level: "warn", msg: "linear-sync-project-failed", code: "linear-sync-failed", projectId: P1 });
  assert.ok(!JSON.stringify(logs).includes(KEY), "no key in the logs");
  assert.ok(!JSON.stringify(logs).includes("Linear said"), "no error text in the logs");

  const noKey = fakeModule();
  const logs2 = [];
  const job2 = buildLinearSync({ mod: noKey.mod, db: { tag: "db" }, vault: vault(null), env: ON, log: (e) => logs2.push(e), intervalMs: 20 });
  job2.start();
  await sleep(70);
  await job2.stop();
  assert.equal(noKey.seen.synced.length, 0);
  assert.equal(noKey.seen.lists, 0, "no key: no project is listed, locked or synced");
  const skips = logs2.filter((l) => l.msg === "linear-sync-skipped");
  assert.ok(skips.length >= 2, "one warning per tick; the schedule goes on");
  assert.deepEqual(skips[0], { level: "warn", msg: "linear-sync-skipped", code: "linear-key-not-set" });
  const broken = fakeModule();
  const logs3 = [];
  const job3 = buildLinearSync({ mod: broken.mod, db: { tag: "db" }, vault: { reveal: async () => { throw new Error("vault-key-version-mismatch"); } }, env: ON, log: (e) => logs3.push(e), intervalMs: 20 });
  job3.start();
  await sleep(50);
  await job3.stop();
  assert.deepEqual(logs3.find((l) => l.msg === "linear-sync-skipped"), { level: "warn", msg: "linear-sync-skipped", code: "linear-key-unreadable" });
  assert.equal(broken.seen.lists, 0);
});

test("decision 2–3: off, with a fixed code, unless switched on and fully configured", () => {
  const { mod } = fakeModule();
  const base = { mod, db: { tag: "db" }, vault: vault(), log: () => {} };
  assert.deepEqual(buildLinearSync({ ...base, env: {} }), { off: "linear-sync-disabled" });
  assert.deepEqual(buildLinearSync({ ...base, env: { DEVOS_LINEAR_SYNC: "true" } }), { off: "linear-sync-disabled" });
  assert.deepEqual(buildLinearSync({ ...base, db: null, env: ON }), { off: "linear-sync-no-database" });
  assert.deepEqual(buildLinearSync({ ...base, vault: null, env: ON }), { off: "linear-sync-vault-not-configured" });
  assert.deepEqual(buildLinearSync({ ...base, mod: null, env: ON }), { off: "linear-sync-not-loaded" });
  assert.deepEqual(buildLinearSync({ ...base, env: { ...ON, DEVOS_LINEAR_TEAM_KEY: "DEVOS; drop" } }), { off: "linear-team-key-invalid" });
  for (const k of ["LinearClient", "graphqlApi", "listActiveProjects", "syncActiveProjects", "lockedSyncOne", "startSchedule"]) {
    assert.deepEqual(buildLinearSync({ ...base, mod: { ...mod, [k]: undefined }, env: ON }), { off: "linear-sync-not-loaded" }, `a module without ${k} never stops the API`);
  }
});

test("buildRuntime: the Linear sync is null when switched off, and with no loader; a loader that throws never stops the API", async () => {
  const { buildRuntime } = await import("../dist/runtime.js");
  const { KkSessionRegistry } = await import("../dist/auth.js");
  const env = { DATABASE_URL: "postgresql://x/y", DEVOS_POLICY_HMAC_KEY: "test-only-policy-hmac-key-0123456789abcdef" };
  const db = { $transaction: async (fn) => fn({ $queryRaw: async () => [] }) };
  const opts = { outboundTimeoutMs: 500, kkSessions: new KkSessionRegistry(), loadDb: async () => db };
  let loads = 0;
  const off = await buildRuntime(env, { ...opts, loadLinearSync: async () => (loads++, fakeModule().mod) });
  assert.equal(off.linearSync, null, "off without DEVOS_LINEAR_SYNC=on");
  const thrown = await buildRuntime({ ...env, ...ON }, { ...opts, loadLinearSync: async () => { throw new Error("no module"); } });
  assert.equal(thrown.linearSync, null);
  const none = await buildRuntime({ ...env, ...ON }, opts);
  assert.equal(none.linearSync, null);
  assert.ok(loads <= 1);
  // Switched on, with the vault and the module: a job main.ts starts and stops.
  const { randomBytes } = await import("node:crypto");
  const on = await buildRuntime({ ...env, ...ON, DEVOS_VAULT_KEY: randomBytes(32).toString("base64") }, { ...opts, loadLinearSync: async () => fakeModule().mod });
  assert.equal(typeof on.linearSync?.start, "function");
  assert.equal(typeof on.linearSync?.stop, "function");
});

// M2.6-c (DEVOS-257, docs/modules/M2.6.md "M2.6-c decisions"): the optional project allow-list and the blank team key.
test("M2.6-c AT10: DEVOS_LINEAR_SYNC_PROJECTS narrows the sweep to the listed slugs; unset or blank keeps every project", async () => {
  for (const [raw, want] of [[undefined, [undefined]], ["", [undefined]], ["  ", [undefined]], [" devos-probe-g2 , other-1", [{ slugs: ["devos-probe-g2", "other-1"] }]]]) {
    const { mod, seen } = fakeModule();
    const env = raw === undefined ? ON : { ...ON, DEVOS_LINEAR_SYNC_PROJECTS: raw };
    const job = buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env, log: () => {}, intervalMs: 20 });
    job.start();
    for (let i = 0; i < 100 && seen.lists < 1; i++) await sleep(10); // wait for the first tick, not a fixed time
    await job.stop();
    assert.ok(seen.lists >= 1, `ticked for ${JSON.stringify(raw)}`);
    assert.deepEqual(seen.listOpts.slice(0, 1), want, `list options for ${JSON.stringify(raw)}`);
  }
});

test("M2.6-c AT10: a malformed allow-list turns the sync off with a fixed code, so a typo never mirrors every project", () => {
  const { mod } = fakeModule();
  const base = { mod, db: { tag: "db" }, vault: vault(), log: () => {} };
  const tooMany = Array.from({ length: SYNC_PROJECTS_MAX + 1 }, (_, i) => `p${i}`).join(",");
  for (const raw of ["a,,b", "a,", "Bad-Slug", "a b", "a;b", "a,a", "-a", "x".repeat(64), tooMany]) {
    assert.deepEqual(buildLinearSync({ ...base, env: { ...ON, DEVOS_LINEAR_SYNC_PROJECTS: raw } }), { off: "linear-sync-projects-invalid" }, raw);
    assert.equal(syncProjectSlugs(raw), null, raw);
  }
  assert.deepEqual(syncProjectSlugs(Array.from({ length: SYNC_PROJECTS_MAX }, (_, i) => `p${i}`).join(",")).length, SYNC_PROJECTS_MAX);
  // Off stays off whatever the list says (the switch is checked first).
  assert.deepEqual(buildLinearSync({ ...base, env: { DEVOS_LINEAR_SYNC_PROJECTS: "a,,b" } }), { off: "linear-sync-disabled" });
});

test("M2.6-c: a blank DEVOS_LINEAR_TEAM_KEY (as compose passes an unset value) means DEVOS for the sync and the teardown", async () => {
  const { mod, seen } = fakeModule();
  const job = buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env: { ...ON, DEVOS_LINEAR_TEAM_KEY: "" }, log: () => {}, intervalMs: 20 });
  assert.equal(typeof job.start, "function");
  assert.deepEqual(seen.teamKeys, ["DEVOS"]);
  await job.stop();
  const teams = [];
  const tmod = {
    LinearClient: class { constructor(o) { this.o = o; } },
    graphqlApi: (client) => ({ client }),
    linearTeardownOps: () => [],
    linearScanner: (_api, teamKey) => { teams.push(teamKey); return { name: "linear" }; },
  };
  const parts = buildLinearTeardown({ mod: tmod, db: { tag: "db" }, vault: vault(), env: { ...ON, DEVOS_LINEAR_TEAM_KEY: " " }, providerError: (p, c, m) => new Error(`${p} ${c} ${m}`) });
  assert.equal(typeof parts, "function", JSON.stringify(parts));
  parts("11111111-2222-4333-8444-555555555555");
  assert.deepEqual(teams, ["DEVOS"]);
});

// M2.6-d (DEVOS-271, docs/modules/M2.6.md "M2.6-d decisions"): the fail-closed `listed` mode.
const LISTED = { DEVOS_LINEAR_SYNC: "listed" };

test("M2.6-d AT-d1: `listed` with a valid list sweeps only the listed slugs", async () => {
  const { mod, seen } = fakeModule();
  const job = buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env: { ...LISTED, DEVOS_LINEAR_SYNC_PROJECTS: "devos-g2-run" }, log: () => {}, intervalMs: 20 });
  job.start();
  for (let i = 0; i < 100 && seen.lists < 1; i++) await sleep(10);
  await job.stop();
  assert.ok(seen.lists >= 1);
  assert.deepEqual(seen.listOpts.slice(0, 1), [{ slugs: ["devos-g2-run"] }]);
  assert.equal(linearSyncOn({ ...LISTED, DEVOS_LINEAR_SYNC_PROJECTS: "devos-g2-run" }), true);
});

test("M2.6-d AT-d2: `listed` with the list unset, blank or whitespace is off everywhere, before any Linear client is built", () => {
  for (const raw of [undefined, "", "   "]) {
    const env = raw === undefined ? LISTED : { ...LISTED, DEVOS_LINEAR_SYNC_PROJECTS: raw };
    let built = 0;
    const { mod } = fakeModule();
    const counted = { ...mod, LinearClient: class { constructor() { built++; } } };
    // Even with every other piece missing, the list is what decides: the code names the missing list.
    assert.deepEqual(buildLinearSync({ mod: counted, db: { tag: "db" }, vault: vault(), env, log: () => {} }), { off: "linear-sync-projects-missing" }, JSON.stringify(raw));
    assert.deepEqual(buildLinearSync({ mod: null, db: null, vault: null, env, log: () => {} }), { off: "linear-sync-projects-missing" }, JSON.stringify(raw));
    assert.equal(linearSyncOn(env), false, JSON.stringify(raw));
    assert.equal(sharedLinearClient({ mod: counted, vault: vault(), env }), null, JSON.stringify(raw));
    const tmod = { LinearClient: counted.LinearClient, graphqlApi: () => ({}), linearTeardownOps: () => [], linearScanner: () => ({ name: "linear" }) };
    assert.deepEqual(buildLinearTeardown({ mod: tmod, db: {}, vault: vault(), env, providerError: () => new Error("x") }), { off: "linear-sync-disabled" }, JSON.stringify(raw));
    assert.equal(built, 0, "no Linear client is built");
  }
});

test("M2.6-d AT-d3: `listed` with a malformed list is off with the invalid-list code, as with `on`", () => {
  const { mod } = fakeModule();
  for (const raw of ["a,,b", "a,", "Bad-Slug", "a,a", ","]) {
    const env = { ...LISTED, DEVOS_LINEAR_SYNC_PROJECTS: raw };
    assert.deepEqual(buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env, log: () => {} }), { off: "linear-sync-projects-invalid" }, raw);
    assert.equal(linearSyncOn(env), false, raw);
  }
});

test("M2.6-d AT-d4: `on` keeps its meaning (a blank list is every project), and any other value is off", () => {
  assert.equal(linearSyncOn({ DEVOS_LINEAR_SYNC: "on" }), true);
  assert.equal(linearSyncOn({ DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: "" }), true);
  const { mod } = fakeModule();
  for (const v of [undefined, "", "off", "true", "LISTED", "listed ", " on", "all"]) {
    const env = v === undefined ? { DEVOS_LINEAR_SYNC_PROJECTS: "devos-g2-run" } : { DEVOS_LINEAR_SYNC: v, DEVOS_LINEAR_SYNC_PROJECTS: "devos-g2-run" };
    assert.equal(linearSyncOn(env), false, JSON.stringify(v));
    assert.deepEqual(buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env, log: () => {} }), { off: "linear-sync-disabled" }, JSON.stringify(v));
  }
});

// M2.6-e (DEVOS-272, docs/modules/M2.6.md "M2.6-e decisions"): `listed:<slugs>` carries its own list in one value.
test("M2.6-e AT13: `listed:<slugs>` sweeps only its own slugs and ignores DEVOS_LINEAR_SYNC_PROJECTS (a stale second setting adds nothing)", async () => {
  for (const extra of [{}, { DEVOS_LINEAR_SYNC_PROJECTS: "stale-project" }, { DEVOS_LINEAR_SYNC_PROJECTS: "" }, { DEVOS_LINEAR_SYNC_PROJECTS: "a,,b" }]) {
    const { mod, seen } = fakeModule();
    const env = { DEVOS_LINEAR_SYNC: "listed:devos-g2-run", ...extra };
    assert.deepEqual(linearSyncScope(env), { on: true, slugs: ["devos-g2-run"] }, JSON.stringify(extra));
    const job = buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env, log: () => {}, intervalMs: 20 });
    job.start();
    for (let i = 0; i < 100 && seen.lists < 1; i++) await sleep(10);
    await job.stop();
    assert.deepEqual(seen.listOpts.slice(0, 1), [{ slugs: ["devos-g2-run"] }], JSON.stringify(extra));
  }
  assert.deepEqual(linearSyncScope({ DEVOS_LINEAR_SYNC: "listed:a-1, b-2" }), { on: true, slugs: ["a-1", "b-2"] });
});

test("M2.6-e AT13: `listed:` with an empty or malformed list is off everywhere, and no Linear client is built", () => {
  for (const [v, code] of [["listed:", "linear-sync-projects-missing"], ["listed:  ", "linear-sync-projects-missing"], ["listed:a,,b", "linear-sync-projects-invalid"], ["listed:Bad", "linear-sync-projects-invalid"], ["listed:a,a", "linear-sync-projects-invalid"], ["listed:,", "linear-sync-projects-invalid"]]) {
    const env = { DEVOS_LINEAR_SYNC: v, DEVOS_LINEAR_SYNC_PROJECTS: "devos-g2-run" };
    let built = 0;
    const { mod } = fakeModule();
    const counted = { ...mod, LinearClient: class { constructor() { built++; } } };
    assert.deepEqual(buildLinearSync({ mod: counted, db: { tag: "db" }, vault: vault(), env, log: () => {} }), { off: code }, v);
    assert.equal(linearSyncOn(env), false, v);
    assert.equal(sharedLinearClient({ mod: counted, vault: vault(), env }), null, v);
    const tmod = { LinearClient: counted.LinearClient, graphqlApi: () => ({}), linearTeardownOps: () => [], linearScanner: () => ({ name: "linear" }) };
    assert.deepEqual(buildLinearTeardown({ mod: tmod, db: {}, vault: vault(), env, providerError: () => new Error("x") }), { off: "linear-sync-disabled" }, v);
    assert.equal(built, 0, v);
  }
  // Only the exact prefix counts.
  for (const v of ["Listed:devos-g2-run", " listed:devos-g2-run", "listed :devos-g2-run", "listed;devos-g2-run", "on:devos-g2-run"]) {
    assert.deepEqual(linearSyncScope({ DEVOS_LINEAR_SYNC: v }), { on: false, off: "linear-sync-disabled" }, v);
  }
});

test("M2.6-e AT13: `on` with a malformed list is unchanged: the sync is off, but teardown and the shared client stay on (M2.6-c decision 4)", () => {
  const env = { DEVOS_LINEAR_SYNC: "on", DEVOS_LINEAR_SYNC_PROJECTS: "a,,b" };
  const { mod } = fakeModule();
  assert.equal(linearSyncOn(env), true);
  assert.deepEqual(buildLinearSync({ mod, db: { tag: "db" }, vault: vault(), env, log: () => {} }), { off: "linear-sync-projects-invalid" });
  assert.ok(sharedLinearClient({ mod, vault: vault(), env }));
  const tmod = { LinearClient: class {}, graphqlApi: () => ({}), linearTeardownOps: () => [], linearScanner: () => ({ name: "linear" }) };
  assert.equal(typeof buildLinearTeardown({ mod: tmod, db: {}, vault: vault(), env, providerError: () => new Error("x") }), "function");
});
