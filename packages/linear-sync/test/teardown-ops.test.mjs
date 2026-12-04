// M2.6-b2b2 (DEVOS-247) AT7 (unit): archive marks the Linear project completed, restore starts it again, purge
// archives it (moving it to Linear's trash only when Linear does not accept the archive and a re-read proves it unchanged, DEVOS-284 parts b and c); every write runs under the sync's per-project advisory lock; errors carry fixed text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LinearClient, LinearError, LINEAR_KEY_NOT_SET, graphqlApi, graphqlDetail, hasRateLimit, isKnownDetail, KNOWN_GRAPHQL_CODES, readGraphqlErrors, classifyGraphqlErrors, linearTeardownOps, linearScanner, withSyncLock, TEARDOWN_LOCK_WAIT_MS } from "../dist/index.js";

const PID = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

class FakeProviderError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}
const makeError = (code, message, status) => new FakeProviderError(code, message, status);

/** A fake Prisma client: records the lock transaction's statements, and whether a write ran inside it. */
function fakeDb({ lockFails = false } = {}) {
  const db = { log: [], inTx: false };
  db.$transaction = async (fn, opts) => {
    db.log.push(["tx", opts]);
    const tx = {
      $executeRawUnsafe: async (sql) => { db.log.push(["exec", sql]); },
      $queryRawUnsafe: async (sql, ...args) => { db.log.push(["query", sql, ...args]); if (lockFails === "timeout") throw Object.assign(new Error("db error"), { cause: { code: "55P03" } }); if (lockFails) throw new Error("connection lost"); return [{ locked: 1 }]; },
    };
    db.inTx = true;
    try { return await fn(tx); } finally { db.inTx = false; }
  };
  return db;
}

function fakeApi(db, project = { id: "lp1", description: `Mirror\n\ndevos-ref: project/${PID}`, archivedAt: null }) {
  const L = { writes: [], project };
  L.api = {
    teamId: async () => "team-1",
    findProjects: async (_t, pid) => [L.project, ...(L.extra ?? [])].filter((p) => p && p.description.includes(`project/${pid}`)).map((p) => ({ id: p.id, archivedAt: p.archivedAt })),
    projectState: async (id) => (L.project && L.project.id === id ? { ...L.project } : null),
    projectStatusId: async (type) => { L.reads = (L.reads ?? []).concat([["statusId", type, db.inTx]]); return `st-${type}`; },
    updateProjectStatus: async (id, sid) => { L.writes.push(["status", id, sid.slice(3), db.inTx]); },
    archiveProject: async (id) => { L.writes.push(["archive", id, db.inTx]); L.project.archivedAt = "2026-11-17T00:00:00Z"; },
    // Linear reports a trashed project archived (M2.6 known gap 7 decision 3).
    trashProject: async (id) => { L.writes.push(["trash", id, db.inTx]); L.project.archivedAt = "2026-12-04T00:00:00Z"; },
  };
  return L;
}

const row = { provider: "linear", kind: "project", externalId: "lp1", name: PID };

test("AT7: archive marks the Linear project completed, inside the sync's advisory lock for this project", async () => {
  const db = fakeDb(); const L = fakeApi(db);
  const [project] = linearTeardownOps(db, L.api, PID, makeError);
  assert.deepEqual(await project.inspect(row), { owned: true });
  await project.archive(row);
  assert.deepEqual(L.writes, [["status", "lp1", "completed", true]]);
  assert.deepEqual(L.reads, [["statusId", "completed", false]], "the status read runs before the lock, not inside it");
  const q = db.log.find((x) => x[0] === "query");
  assert.match(q[1], /pg_advisory_xact_lock\(hashtext\('devos:linear-sync'\), hashtext\(\$1\)\)/);
  assert.match(q[1], /^SELECT 1 AS locked FROM \(SELECT pg_advisory_xact_lock/);
  assert.equal(q[2], PID);
  assert.ok(db.log.some((x) => x[0] === "exec" && x[1] === `SET LOCAL lock_timeout = ${TEARDOWN_LOCK_WAIT_MS}`));
});

test("AT7: restore marks it started again, under the same lock", async () => {
  const db = fakeDb(); const L = fakeApi(db);
  const [project] = linearTeardownOps(db, L.api, PID, makeError);
  await project.unarchive(row);
  assert.deepEqual(L.writes, [["status", "lp1", "started", true]]);
});

test("AT7: purge archives the Linear project (no delete); afterwards it reads as removed, so a re-run writes nothing", async () => {
  const db = fakeDb(); const L = fakeApi(db);
  const [project] = linearTeardownOps(db, L.api, PID, makeError);
  await project.remove(row);
  assert.deepEqual(L.writes, [["archive", "lp1", true]]);
  assert.equal(await project.inspect(row), null);
  assert.deepEqual(L.writes.filter((w) => w[0] === "trash"), [], "no trash when the archive works");
});

test("DEVOS-284: only when Linear refuses the archive (GraphQL error or success false) does the purge trash the project, under the lock", async () => {
  for (const refusal of [new LinearError("graphql", "Linear GraphQL error (INVALID_INPUT)", undefined, undefined, "graphql-invalid-input", true, true),
    new LinearError("graphql", "Linear refused project archive", undefined, undefined, "refused", true, true)]) {
    const db = fakeDb(); const L = fakeApi(db);
    L.api.archiveProject = async (id) => { L.writes.push(["archive", id, db.inTx]); throw refusal; };
    const [project] = linearTeardownOps(db, L.api, PID, makeError);
    await project.remove(row);
    assert.deepEqual(L.writes, [["archive", "lp1", true], ["trash", "lp1", true]], refusal.detail);
    assert.equal(await project.inspect(row), null, "a trashed project reads as removed (Linear reports it archived)");
    assert.equal(db.log.filter((x) => x[0] === "tx").length, 1, "Codex PR328-r3: archive and trash share one lock transaction");
  }
  // A transient or HTTP failure of the archive never falls back to the trash.
  for (const [err, code] of [[new LinearError("network", "x"), "network"], [new LinearError("timeout", "x"), "timeout"], [new LinearError("http", "x", 403), "http"], [new LinearError("bad-response", "x"), "bad-response"]]) {
    const db = fakeDb(); const L = fakeApi(db);
    L.api.archiveProject = async () => { throw err; };
    const [project] = linearTeardownOps(db, L.api, PID, makeError);
    await assert.rejects(project.remove(row), (e) => e.code === code && /^linear project archive: /.test(e.message));
    assert.deepEqual(L.writes, [], `${code}: no trash`);
  }
  // DEVOS-284 part c (M2.6 decision 9; replaces the Codex PR325-r1 rule): any GraphQL error answer to the archive (no
  // userError flag, no code, an unknown code such as the live G2 run's `graphql-other`) means Linear did not accept it.
  // The re-read under the lock decides: present, unarchived and ours → trash; archived or gone → removed, no trash.
  for (const detail of ["graphql-internal-server-error", "graphql-nocode", "graphql-invalid-input", "graphql-other"]) {
    for (const archivedMeanwhile of [false, true]) {
      const db = fakeDb(); const L = fakeApi(db);
      L.api.archiveProject = async (id) => {
        L.writes.push(["archive", id, db.inTx]);
        if (archivedMeanwhile) L.project.archivedAt = "2026-12-04T00:00:00Z";
        throw new LinearError("graphql", "x", undefined, undefined, detail, false, true);
      };
      const [project] = linearTeardownOps(db, L.api, PID, makeError);
      await project.remove(row);
      assert.deepEqual(L.writes, archivedMeanwhile ? [["archive", "lp1", true]] : [["archive", "lp1", true], ["trash", "lp1", true]], `${detail}, archived meanwhile: ${archivedMeanwhile}`);
      assert.equal(db.log.filter((x) => x[0] === "tx").length, 1, "one lock transaction");
    }
    // Pre-review (part c, medium): the same error next to a partial or malformed `data` (noResult false) may have
    // archived: no lookup, no trash, an ordinary stop.
    const db = fakeDb(); const L = fakeApi(db); let looked = false;
    L.api.projectState = async () => { looked = true; return { ...L.project }; };
    L.api.archiveProject = async (id) => { L.writes.push(["archive", id, db.inTx]); throw new LinearError("graphql", "x", undefined, undefined, detail, false, false); };
    const [project] = linearTeardownOps(db, L.api, PID, makeError);
    await assert.rejects(project.remove(row), (e) => e.code === "bad-response" && e.message === `linear project archive: ${detail}`);
    assert.deepEqual(L.writes, [["archive", "lp1", true]], `${detail} with a result: no trash`);
    assert.equal(looked, false, "no lookup");
  }
  // A held lock on the archive is busy (retryable), not a refusal.
  const busy = fakeDb({ lockFails: "timeout" }); const B = fakeApi(busy);
  const [pb] = linearTeardownOps(busy, B.api, PID, makeError);
  await assert.rejects(pb.remove(row), (e) => e.code === "timeout" && /lock/.test(e.message));
  assert.deepEqual(B.writes, []);
  // Pre-review r5 (low): the project is re-read under the lock after the refusal. Archived or gone meanwhile reads as
  // removed with no trash; a project no longer marked as ours is never trashed.
  for (const [change, stops] of [[(P) => { P.archivedAt = "2026-12-04T00:00:00Z"; }, false], [(_P, L) => { L.project = null; }, false],
    [(P) => { P.description = "Mirror\n\ndevos-ref: project/other"; }, true]]) {
    const db = fakeDb(); const L = fakeApi(db);
    L.api.archiveProject = async (id) => { L.writes.push(["archive", id, db.inTx]); change(L.project, L); throw new LinearError("graphql", "x", undefined, undefined, "graphql-invalid-input", true, true); };
    const [p] = linearTeardownOps(db, L.api, PID, makeError);
    if (stops) await assert.rejects(p.remove(row), (e) => /^linear project lookup: /.test(e.message));
    else await p.remove(row);
    assert.deepEqual(L.writes, [["archive", "lp1", true]], "no trash");
  }
  // Codex PR329-r3: the lookup after a refusal proves the project archived or gone, then the lock transaction itself
  // fails (it expired during the lookup's retries, or its commit failed). The purge still counts as removed, with no
  // trash. If the lookup found the project present and Linear then confirms the trash, that is the same proof (removed).
  for (const [change, writes] of [[(P) => { P.archivedAt = "2026-12-04T00:00:00Z"; }, ["archive"]], [(_P, L) => { L.project = null; }, ["archive"]], [() => {}, ["archive", "trash"]]]) {
    const db = fakeDb(); const L = fakeApi(db);
    const tx0 = db.$transaction;
    db.$transaction = async (fn, opts) => { await tx0(fn, opts); throw Object.assign(new Error("Transaction already closed: the timeout for this transaction was 120000 ms"), { code: "P2028" }); };
    L.api.archiveProject = async (id) => { L.writes.push(["archive", id, db.inTx]); change(L.project, L); throw new LinearError("graphql", "x", undefined, undefined, "graphql-invalid-input", true, true); };
    const [p] = linearTeardownOps(db, L.api, PID, makeError);
    await p.remove(row);
    assert.deepEqual(L.writes, writes.map((w) => [w, "lp1", true]));
  }
  // Pre-review (r5, low): a confirmed archive (`success: true`) followed by a failed transaction is removed as well.
  {
    const db = fakeDb(); const L = fakeApi(db);
    const tx0 = db.$transaction;
    db.$transaction = async (fn, opts) => { await tx0(fn, opts); throw Object.assign(new Error("Transaction already closed"), { code: "P2028" }); };
    const [p] = linearTeardownOps(db, L.api, PID, makeError);
    await p.remove(row);
    assert.deepEqual(L.writes, [["archive", "lp1", true]]);
  }
  // Pre-review (r5, low): a row whose name is not this DevOS project is never trashed after a refusal.
  {
    const db = fakeDb(); const L = fakeApi(db);
    L.api.archiveProject = async (id) => { L.writes.push(["archive", id, db.inTx]); throw new LinearError("graphql", "x", undefined, undefined, "graphql-invalid-input", true, true); };
    const [p] = linearTeardownOps(db, L.api, PID, makeError);
    await assert.rejects(p.remove({ ...row, name: OTHER }), (e) => /^linear project lookup: /.test(e.message));
    assert.deepEqual(L.writes, [["archive", "lp1", true]], "no trash");
  }
  // Present, but the trash is not confirmed (the trash call fails) and the transaction fails too: still a stop, named
  // for the trash, and never "removed".
  {
    const db = fakeDb(); const L = fakeApi(db);
    const tx0 = db.$transaction;
    db.$transaction = async (fn, opts) => { await tx0(fn, opts); throw Object.assign(new Error("Transaction already closed"), { code: "P2028" }); };
    L.api.archiveProject = async (id) => { L.writes.push(["archive", id, db.inTx]); throw new LinearError("graphql", "x", undefined, undefined, "graphql-invalid-input", true, true); };
    L.api.trashProject = async (id) => { L.writes.push(["trash", id, db.inTx]); throw new LinearError("bad-response", "Linear did not confirm project trash"); };
    const [p] = linearTeardownOps(db, L.api, PID, makeError);
    await assert.rejects(p.remove(row), (e) => e.code === "bad-response" && /^linear project trash: /.test(e.message));
    assert.deepEqual(L.writes, [["archive", "lp1", true], ["trash", "lp1", true]]);
  }
  // Codex PR328-r3: the trash runs in the archive's lock transaction, after its own guard. If the lock is lost after
  // the refusal, the trash is never sent and the stop is busy (retryable), naming the trash stage.
  {
    const db = fakeDb(); const L = fakeApi(db); let lost = false;
    const tx0 = db.$transaction;
    db.$transaction = (fn, opts) => tx0(async (tx) => fn({ ...tx, $queryRawUnsafe: async (sql, ...a) => { if (lost && sql === "SELECT 1") throw new Error("connection lost"); return tx.$queryRawUnsafe(sql, ...a); } }), opts);
    L.api.archiveProject = async (id) => { L.writes.push(["archive", id, db.inTx]); lost = true; throw new LinearError("graphql", "x", undefined, undefined, "graphql-invalid-input", true, true); };
    const [p] = linearTeardownOps(db, L.api, PID, makeError);
    await assert.rejects(p.remove(row), (e) => e.code === "timeout" && /^linear project trash: /.test(e.message) && /lock/.test(e.message));
    assert.deepEqual(L.writes, [["archive", "lp1", true]], "no trash once the lock is gone");
  }
  // Both refused: the stop names the trash call and its fixed cause, never Linear's text.
  const db = fakeDb(); const L = fakeApi(db);
  L.api.archiveProject = async () => { throw new LinearError("graphql", "Linear says: <secret>", undefined, undefined, "graphql-forbidden", true, true); };
  L.api.trashProject = async () => { throw new LinearError("graphql", "Linear says: <secret>", undefined, undefined, "refused", true); };
  const [project] = linearTeardownOps(db, L.api, PID, makeError);
  await assert.rejects(project.remove(row), (e) => e.code === "bad-response" && e.message === "linear project trash: refused");
});

test("DEVOS-284: a refusal's provider error carries a fixed-form cause slug; any other detail shape is never passed on", async () => {
  const db = fakeDb(); const L = fakeApi(db);
  const [project] = linearTeardownOps(db, L.api, PID, makeError);
  const cases = [["graphql-invalid-input", "graphql-invalid-input"], ["refused", "refused"], ["Linear says <x>", "graphql-other"], [undefined, "graphql-other"]];
  for (const [detail, want] of cases) {
    L.api.projectState = async () => { throw new LinearError("graphql", "Linear text <secret>", undefined, undefined, detail); };
    await assert.rejects(project.inspect(row), (e) => e.code === "bad-response" && e.message === `linear project lookup: ${want}`);
  }
  L.api.projectState = async () => { throw new LinearError("bad-response", "Linear text <secret>"); };
  await assert.rejects(project.inspect(row), (e) => e.message === "linear project lookup: bad-response");
});

test("AT7: ownership needs both the marker and the row's name; a project gone from Linear reads as removed", async () => {
  const db = fakeDb();
  const [mine] = linearTeardownOps(db, fakeApi(db).api, PID, makeError);
  assert.deepEqual(await mine.inspect({ ...row, name: OTHER }), { owned: false });
  const foreign = fakeApi(db, { id: "lp1", description: `devos-ref: project/${OTHER}`, archivedAt: null });
  const [p2] = linearTeardownOps(db, foreign.api, PID, makeError);
  assert.deepEqual(await p2.inspect(row), { owned: false });
  const gone = fakeApi(db, null);
  const [p3] = linearTeardownOps(db, gone.api, PID, makeError);
  assert.equal(await p3.inspect(row), null);
});

test("AT7: a milestone row has nothing of its own to remove (it is archived with its project)", async () => {
  const db = fakeDb();
  const [, milestone] = linearTeardownOps(db, fakeApi(db).api, PID, makeError);
  assert.equal(milestone.provider, "linear"); assert.equal(milestone.kind, "milestone");
  assert.equal(await milestone.inspect({ provider: "linear", kind: "milestone", externalId: "m1", name: OTHER }), null);
  assert.equal(milestone.archive, undefined);
});

test("errors: Linear failures map to provider errors with fixed text; transient ones stay transient; a held lock is a timeout", async () => {
  const db = fakeDb(); const L = fakeApi(db);
  const [project] = linearTeardownOps(db, L.api, PID, makeError);
  L.api.updateProjectStatus = async () => { throw new LinearError("graphql", "Linear says: <secret-looking text>"); };
  await assert.rejects(project.archive(row), (e) => e instanceof FakeProviderError && e.code === "bad-response" && !/secret/.test(e.message));
  L.api.archiveProject = async () => { throw new LinearError("timeout", "slow"); };
  await assert.rejects(project.remove(row), (e) => e.code === "timeout");
  L.api.projectState = async () => { throw new LinearError("http", "x", 503); };
  await assert.rejects(project.inspect(row), (e) => e.code === "http" && e.status === 503);
  L.api.projectState = async () => { throw new LinearError("rate-limited", "x"); };
  await assert.rejects(project.inspect(row), (e) => e.code === "http" && e.status === 429);
  L.api.projectState = async () => { throw new Error("linear-key-not-set"); };
  await assert.rejects(project.inspect(row), (e) => e.code === "no-token");
  const busy = fakeDb({ lockFails: "timeout" }); const B = fakeApi(busy);
  const [p2] = linearTeardownOps(busy, B.api, PID, makeError);
  await assert.rejects(p2.archive(row), (e) => e.code === "timeout" && /lock/.test(e.message));
  assert.deepEqual(B.writes, []);
  // Pre-review 1: any other lock-query failure is not read as "busy" (not transient, no lock wording).
  const broken = fakeDb({ lockFails: "other" }); const K = fakeApi(broken);
  const [p3] = linearTeardownOps(broken, K.api, PID, makeError);
  await assert.rejects(p3.archive(row), (e) => e.code === "bad-response" && !/lock/.test(e.message));
  assert.deepEqual(K.writes, []);
});

test("DEVOS-97 (Codex PR185-r1): a missing Linear key is no-token through the real LinearClient, for every op and the scan", async () => {
  const calls = [];
  const client = new LinearClient({ apiKey: async () => { throw new Error(LINEAR_KEY_NOT_SET); },
    fetchImpl: async (...a) => { calls.push(a); return new Response("{}", { status: 200 }); }, sleep: async () => {} });
  const api = graphqlApi(client);
  const db = fakeDb();
  const [project] = linearTeardownOps(db, api, PID, makeError);
  const noToken = (e) => e instanceof FakeProviderError && e.code === "no-token" && /key is not set/.test(e.message);
  await assert.rejects(project.inspect(row), noToken);
  await assert.rejects(project.archive(row), noToken);
  await assert.rejects(project.unarchive(row), noToken);
  await assert.rejects(project.remove(row), noToken);
  await assert.rejects(linearScanner(api, "DEVOS", makeError).scan({ id: PID, slug: "demo" }), noToken);
  assert.equal(calls.length, 0, "nothing is sent to Linear without a key");
  // A vault that fails for another reason is still bad-response (not no-token).
  const broken = graphqlApi(new LinearClient({ apiKey: async () => { throw new Error("vault down"); }, fetchImpl: async () => new Response("{}"), sleep: async () => {} }));
  const [p2] = linearTeardownOps(db, broken, PID, makeError);
  await assert.rejects(p2.inspect(row), (e) => e.code === "bad-response");
});

test("pre-review r2: the write is fenced: refused (busy, retryable, nothing written) once less than the write margin is left", async () => {
  const db = fakeDb(); let t = 0; let wrote = false;
  await assert.rejects(withSyncLock(db, PID, async (guard) => { t = 70_000; await guard(); wrote = true; }, { waitMs: 60_000, txMs: 120_000, now: () => t }), /linear-sync-lock-busy/);
  assert.equal(wrote, false);
  t = 0;
  await withSyncLock(db, PID, async (guard) => { t = 50_000; await guard(); wrote = true; }, { waitMs: 60_000, txMs: 120_000, now: () => t });
  assert.equal(wrote, true);
  assert.ok(db.log.some((x) => x[0] === "query" && x[1] === "SELECT 1"), "the guard pings the lock's transaction");
});

test("withSyncLock refuses bounds where the transaction cannot outlive the wait", async () => {
  await assert.rejects(withSyncLock(fakeDb(), PID, async () => {}, { waitMs: 1000, txMs: 1000 }), /bounds/);
});

test("leftover scan: an unarchived Linear project with this project's marker is a hit; an archived one is not; a failed read is a fixed-text error", async () => {
  const db = fakeDb(); const L = fakeApi(db);
  const s = linearScanner(L.api, "DEVOS", makeError);
  assert.equal(s.name, "linear");
  assert.deepEqual(await s.scan({ id: PID, slug: "demo" }), [{ provider: "linear", kind: "project", externalId: "lp1", name: PID }]);
  assert.deepEqual(await s.scan({ id: OTHER, slug: "other" }), []);
  L.project.archivedAt = "2026-11-17T00:00:00Z";
  assert.deepEqual(await s.scan({ id: PID, slug: "demo" }), []);
  // Pre-review 2: a second, unarchived project with the same marker is still a hit.
  L.extra = [{ id: "lp2", description: `devos-ref: project/${PID}`, archivedAt: null }];
  assert.deepEqual(await s.scan({ id: PID, slug: "demo" }), [{ provider: "linear", kind: "project", externalId: "lp2", name: PID }]);
  L.api.teamId = async () => { throw new LinearError("graphql", "Linear text"); };
  await assert.rejects(s.scan({ id: PID, slug: "demo" }), (e) => e.code === "bad-response" && !/Linear text/.test(e.message));
});

function gql(handler) {
  const calls = [];
  const fetchImpl = async (_u, init) => { const b = JSON.parse(init.body); calls.push(b); return new Response(JSON.stringify({ data: handler(b) }), { status: 200 }); };
  return { a: graphqlApi(new LinearClient({ apiKey: () => "k", fetchImpl, sleep: async () => {} })), calls };
}

test("GraphQL: the status id is the lowest-position workspace status of the type; the write sends it; archive uses projectArchive", async () => {
  const { a, calls } = gql((b) => (/projectStatuses/.test(b.query)
    ? { projectStatuses: { nodes: [{ id: "st-late", type: "completed", position: 5 }, { id: "st-done", type: "completed", position: 1 }, { id: "st-go", type: "started", position: 0 }] } }
    : /projectUpdate/.test(b.query) ? { projectUpdate: { success: true } } : { projectArchive: { success: true } }));
  assert.equal(await a.projectStatusId("completed"), "st-done");
  await a.updateProjectStatus("lp1", "st-done");
  assert.deepEqual(calls[1].variables, { id: "lp1", i: { statusId: "st-done" } });
  await a.archiveProject("lp1");
  assert.match(calls[2].query, /projectArchive\(id: \$id\)/);
  assert.deepEqual(calls[2].variables, { id: "lp1" });
});

test("DEVOS-97 known gap 7: unarchive uses projectUnarchive; project reads return archivedAt; a refused unarchive fails closed", async () => {
  const { a, calls } = gql((b) => (/projectUnarchive/.test(b.query) ? { projectUnarchive: { success: true } }
    : /team\(id/.test(b.query) ? { team: { projects: { nodes: [{ id: "lp1", name: "X", description: "Mirrored by DevOS.\n\ndevos-ref: project/00000000-0000-4000-8000-000000000001", archivedAt: "2026-11-17T00:00:00Z" }], pageInfo: { hasNextPage: false, endCursor: null } } } }
    : { projects: { nodes: [{ id: "lp1", name: "X", description: null, archivedAt: null }] } }));
  await a.unarchiveProject("lp1");
  assert.match(calls[0].query, /projectUnarchive\(id: \$id\)/); assert.deepEqual(calls[0].variables, { id: "lp1" });
  const p = await a.project("lp1");
  assert.match(calls[1].query, /archivedAt/); assert.equal(p.archivedAt, null);
  const f = await a.findProject("t1", "00000000-0000-4000-8000-000000000001");
  assert.match(calls[2].query, /archivedAt/); assert.equal(f.archivedAt, "2026-11-17T00:00:00Z");
  const { a: refused } = gql(() => ({ projectUnarchive: { success: false } }));
  await assert.rejects(refused.unarchiveProject("lp1"), /refused/);
});

test("DEVOS-284: a GraphQL error and success false carry fixed detail slugs (graphqlDetail); writes need success true", async () => {
  const { a: archRefused } = gql(() => ({ projectArchive: { success: false } }));
  await assert.rejects(archRefused.archiveProject("lp1"), (e) => e instanceof LinearError && e.code === "graphql" && e.detail === "refused");
  const errsOf = (errors, status = 200) => graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ errors }), { status }) }));
  const errs = (code) => errsOf([{ message: "Linear text <secret>", extensions: code === undefined ? {} : { code } }]);
  for (const [code, want] of [["INVALID_INPUT", "graphql-invalid-input"], ["FORBIDDEN", "graphql-forbidden"], [undefined, "graphql-nocode"], ["bad code <x>", "graphql-other"], [42, "graphql-other"], [["INVALID_INPUT"], "graphql-other"], ["X".repeat(40), "graphql-other"]]) {
    await assert.rejects(errs(code).archiveProject("lp1"), (e) => e.code === "graphql" && e.detail === want && !/secret/.test(e.message) && (typeof code === "string" || e.message === "Linear GraphQL error"), JSON.stringify(code));
  }
  // Codex PR325-r3 (high): a rate limit anywhere in the list is a rate limit (transient), whatever the order.
  const ue = { message: "x", extensions: { code: "INVALID_INPUT", userError: true } };
  const rl = { message: "z", extensions: { code: "RATELIMITED", userError: true } };
  for (const list of [[ue, rl], [rl, ue]]) {
    await assert.rejects(errsOf(list).archiveProject("lp1"), (e) => e.code === "http" && e.status === 429);
  }
  // Codex PR325-r4 (medium): the same on a non-2xx answer: RATELIMITED after another error is still a rate limit.
  for (const list of [[ue, rl], [rl, ue]]) {
    await assert.rejects(errsOf(list, 400).archiveProject("lp1"), (e) => e.code === "http" && e.status === 429 && /rate limited/.test(e.message));
  }
  await assert.rejects(errsOf([ue], 400).archiveProject("lp1"), (e) => e.code === "http" && e.status === 400);  // pre-review: the GraphQL code sent on a 4xx is kept as the fixed slug and reaches the provider error.
  await assert.rejects(errsOf([{ message: "Linear text <secret>", extensions: { code: "INVALID_INPUT" } }], 400).archiveProject("lp1"),
    (e) => e.code === "http" && e.status === 400 && e.detail === "graphql-invalid-input" && !/secret/.test(e.message));
  {
    const db = fakeDb(); const L = fakeApi(db);
    L.api.archiveProject = async () => { throw new LinearError("http", "x", 400, undefined, "graphql-invalid-input"); };
    const [project] = linearTeardownOps(db, L.api, PID, makeError);
    await assert.rejects(project.remove(row), (e) => e.message === "linear project archive: HTTP 400 graphql-invalid-input");
    L.api.archiveProject = async () => { throw new LinearError("http", "x", 400, undefined, "Linear <secret>"); };
    await assert.rejects(project.remove(row), (e) => e.message === "linear project archive: HTTP 400");
  }
  // pre-review: an `errors` value that is not an array is a bad answer, never read for codes.
  const odd = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ errors: { length: 1, 0: { extensions: { code: "RATELIMITED" } } } }), { status: 200 }) }));
  await assert.rejects(odd.archiveProject("lp1"), (e) => e.code === "bad-response" && /malformed error list/.test(e.message));
  // Codex PR327-r4: a present `errors: null` is malformed too, even next to a confirmed write.
  const nul = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ errors: null, data: { projectArchive: { success: true } } }), { status: 200 }) }));
  await assert.rejects(nul.archiveProject("lp1"), (e) => e.code === "bad-response" && /malformed error list/.test(e.message));
  // Only the exact string counts: an array or object code is never a rate limit (no coercion, Codex PR325-r4 high).
  assert.equal(hasRateLimit([{ extensions: { code: ["RATELIMITED"] } }]), false);
  assert.equal(hasRateLimit([{ extensions: { code: { toString: () => "RATELIMITED" } } }]), false);
  assert.equal(hasRateLimit("RATELIMITED"), false);
  assert.equal(hasRateLimit([null, 3, { extensions: null }, { extensions: { code: "RATELIMITED" } }]), true);
  await assert.rejects(errsOf([{ message: "x", extensions: { code: ["RATELIMITED"] } }], 400).archiveProject("lp1"), (e) => e.code === "http" && e.status === 400);
  // Codex PR325-r1 (medium): a null payload or a missing success flag is an unconfirmed write, never a success.
  for (const payload of [null, {}, { success: null }, { success: "true" }]) {
    const { a: unconfirmed } = gql(() => ({ projectArchive: payload }));
    await assert.rejects(unconfirmed.archiveProject("lp1"), (e) => e.code === "bad-response" && /did not confirm project archive/.test(e.message));
  }
  assert.equal(graphqlDetail("ENTITY_NOT_FOUND"), "graphql-entity-not-found");
  // Codex PR327-r1: only a known Linear code is named; any other code-shaped string (an id, a token) is graphql-other.
  for (const v of ["abc123token", "LIN_API_9F8E7D", "invalid_input", "FOO"]) assert.equal(graphqlDetail(v), "graphql-other", v);
  await assert.rejects(errs("SECRET_TOKEN_123").archiveProject("lp1"), (e) => e.detail === "graphql-other");
  await assert.rejects(errsOf([{ message: "x", extensions: { code: "TOKEN_ABC" } }], 400).archiveProject("lp1"), (e) => e.detail === "graphql-other");
  assert.equal(isKnownDetail("graphql-abc123token"), false); assert.equal(isKnownDetail("graphql-forbidden"), true); assert.equal(isKnownDetail("refused"), true);
  {
    const db = fakeDb(); const L = fakeApi(db);
    const [project] = linearTeardownOps(db, L.api, PID, makeError);
    L.api.archiveProject = async () => { throw new LinearError("http", "x", 400, undefined, "graphql-abc123token"); };
    await assert.rejects(project.remove(row), (e) => e.message === "linear project archive: HTTP 400");
  }
  {
    // A GraphQL error answer with an unknown code is not accepted (part c): the trash runs; if the trash fails with an
    // unknown code too, the stop names only the fixed slug.
    const db = fakeDb(); const L = fakeApi(db);
    L.api.archiveProject = async () => { throw new LinearError("graphql", "x", undefined, undefined, "graphql-abc123token", false, true); };
    L.api.trashProject = async () => { throw new LinearError("graphql", "x", undefined, undefined, "graphql-abc123token"); };
    const [project] = linearTeardownOps(db, L.api, PID, makeError);
    await assert.rejects(project.remove(row), (e) => e.message === "linear project trash: graphql-other");
  }
  // The same closed list as apps/api's LINEAR_DETAIL_CODES (pinned there too).
  assert.deepEqual([...KNOWN_GRAPHQL_CODES], ["AUTHENTICATION_ERROR", "BAD_USER_INPUT", "CONFLICT", "ENTITY_NOT_FOUND", "FEATURE_NOT_ACCESSIBLE", "FORBIDDEN",
    "GRAPHQL_ERROR", "GRAPHQL_VALIDATION_FAILED", "INTERNAL", "INTERNAL_SERVER_ERROR", "INVALID_INPUT", "LOCK_TIMEOUT", "RATELIMITED", "UNAUTHENTICATED", "USER_ERROR"]);
});

test("DEVOS-284 part b: one typed parser decides a refusal; trash uses projectDelete", async () => {
  const { a, calls } = gql(() => ({ projectDelete: { success: true } }));
  await a.trashProject("lp1");
  assert.match(calls[0].query, /projectDelete\(id: \$id\)/); assert.deepEqual(calls[0].variables, { id: "lp1" });
  const { a: refused } = gql(() => ({ projectDelete: { success: false } }));
  assert.equal((await refused.trashProject("lp1").catch((e) => e)).refusal, true, "success false is an explicit refusal");
  for (const payload of [null, {}, { success: null }, { success: "true" }]) {
    const { a: unconfirmed } = gql(() => ({ projectDelete: payload }));
    await assert.rejects(unconfirmed.trashProject("lp1"), (e) => e.code === "bad-response" && e.refusal === false && /did not confirm project trash/.test(e.message));
  }
  const errsOf = (errors, status = 200) => graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ errors }), { status }) }));
  // Codex PR328-r4: a refusal is an error on the mutation itself, so every refusal fixture carries path ["projectArchive"].
  const onRoot = (x) => (x && typeof x === "object" && !Array.isArray(x) ? { ...x, path: ["projectArchive"] } : x);
  const ue = onRoot({ message: "x", extensions: { code: "INVALID_INPUT", userError: true } });
  await assert.rejects(errsOf([ue]).archiveProject("lp1"), (e) => e.code === "graphql" && e.refusal === true && e.detail === "graphql-invalid-input");
  await assert.rejects(errsOf([ue, ue]).archiveProject("lp1"), (e) => e.refusal === true);
  // Not refusals: a mix with an unflagged or internal error, a string flag, no code, an empty, internal or unknown code.
  for (const list of [[ue, { message: "y", extensions: { code: "INTERNAL_SERVER_ERROR" } }], [{ message: "x", extensions: { code: "INVALID_INPUT", userError: "true" } }],
    [{ message: "x", extensions: { userError: true } }], [{ message: "x", extensions: { code: "", userError: true } }],
    [{ message: "x", extensions: { code: "INTERNAL_SERVER_ERROR", userError: true } }], [{ message: "x", extensions: { code: "FORBIDDEN", userError: true } }],
    // Codex PR325-r4 (high): a non-string code is never coerced, so ["INVALID_INPUT"] or an object is not a refusal.
    [{ message: "x", extensions: { code: ["INVALID_INPUT"], userError: true } }], [{ message: "x", extensions: { code: { toString: () => "INVALID_INPUT" }, userError: true } }],
    [null], [{ message: "x", extensions: null }]]) {
    await assert.rejects(errsOf(list.map(onRoot)).archiveProject("lp1"), (e) => e.code === "graphql" && e.refusal === false, JSON.stringify(list));
  }
  // A rate limit anywhere is a rate limit, never a refusal, on 2xx and (Codex PR325-r4 medium) on non-2xx.
  const rl = { message: "z", extensions: { code: "RATELIMITED", userError: true } };
  for (const list of [[ue, rl], [rl, ue]]) {
    for (const status of [200, 400]) await assert.rejects(errsOf(list, status).archiveProject("lp1"), (e) => e.code === "http" && e.status === 429 && e.refusal === false);
  }
  // A refusal-shaped answer on an HTTP 4xx is an HTTP error (no trash), with the slug for the log.
  await assert.rejects(errsOf([ue], 400).archiveProject("lp1"), (e) => e.code === "http" && e.status === 400 && e.refusal === false && e.detail === "graphql-invalid-input");
  // The parser itself: only a string code and a strict true flag survive; a non-array is null.
  assert.deepEqual(readGraphqlErrors([{ message: "m", extensions: { code: ["X"], userError: 1 } }, "s", { message: "m", extensions: { code: "A", userError: true } }]), [{ userError: false, oddCode: true }, { userError: false }, { code: "A", userError: true }]);
  // Codex PR328-r1 (high): an entry that is not a well-formed GraphQL error never keeps userError, so never refuses.
  for (const bad of [{ extensions: { code: "INVALID_INPUT", userError: true } }, { message: "", extensions: { code: "INVALID_INPUT", userError: true } },
    { message: 1, extensions: { code: "INVALID_INPUT", userError: true } }, { message: ["x"], extensions: { code: "INVALID_INPUT", userError: true } },
    Object.assign([], { message: "x", extensions: { code: "INVALID_INPUT", userError: true } }),
    { message: "x", extensions: Object.assign([], { code: "INVALID_INPUT", userError: true }) }]) {
    assert.equal(readGraphqlErrors([bad])[0].userError, false, JSON.stringify(bad));
    await assert.rejects(errsOf([onRoot(bad)]).archiveProject("lp1"), (e) => e.code === "graphql" && e.refusal === false, JSON.stringify(bad));
    await assert.rejects(errsOf([ue, onRoot(bad)]).archiveProject("lp1"), (e) => e.refusal === false, "mixed with a valid refusal");
  }
  assert.equal(readGraphqlErrors({ length: 1 }), null);
  assert.deepEqual(classifyGraphqlErrors([]), { rateLimited: false, detail: "graphql-nocode", refusal: false });
  // Pre-review r5 (low; M2.6 7h): `success: false` is a refusal only on a well-formed answer (exactly `projectArchive`).
  for (const [data, want] of [[{ projectArchive: { success: false } }, "refusal"], [{ projectArchive: { success: false }, unrelated: {} }, "bad-response"],
    [{ projectArchive: [] }, "bad-response"], [{ projectArchive: { success: true }, unrelated: null }, "bad-response"],
    // Codex PR329-r4 (high): the payload must be exactly `{ success: <boolean> }`.
    [{ projectArchive: { success: false, unexpected: true } }, "bad-response"], [{ projectArchive: { success: "false" } }, "bad-response"],
    [{ projectArchive: { success: 0 } }, "bad-response"], [{ projectArchive: { success: null } }, "bad-response"], [{ projectArchive: {} }, "bad-response"],
    [{ projectArchive: { success: true, unexpected: 1 } }, "bad-response"]]) {
    const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
      fetchImpl: async () => new Response(JSON.stringify({ data }), { status: 200 }) }));
    await assert.rejects(api.archiveProject("lp1"), (e) => want === "refusal" ? e.code === "graphql" && e.refusal === true : e.code === "bad-response" && e.refusal === false, JSON.stringify(data));
  }
  // 7j: the trash answer is a strict read too (a confirmed trash marks the purge removed).
  for (const [data, want] of [[{ projectDelete: { success: true } }, "ok"], [{ projectDelete: { success: true, entity: {} } }, "bad-response"],
    [{ projectDelete: { success: true }, unrelated: 1 }, "bad-response"], [{ projectDelete: { success: "true" } }, "bad-response"], [{ projectDelete: null }, "bad-response"]]) {
    const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
      fetchImpl: async () => new Response(JSON.stringify({ data }), { status: 200 }) }));
    if (want === "ok") await api.trashProject("lp1");
    else await assert.rejects(api.trashProject("lp1"), (e) => e.code === "bad-response", JSON.stringify(data));
  }
  // Codex PR328-r4 (high): every error must sit on the mutation root itself. No path, a deeper path (a failure resolving
  // `success`), another field, a non-string or empty segment, or one such entry among valid ones is never a refusal.
  const bare = { message: "x", extensions: { code: "INVALID_INPUT", userError: true } };
  for (const path of [undefined, null, [], ["projectArchive", "success"], ["projectDelete"], ["projectArchive", 0], [0], [""], "projectArchive", [["projectArchive"]]]) {
    const e = path === undefined ? bare : { ...bare, path };
    for (const data of [undefined, { projectArchive: null }]) {
      const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
        fetchImpl: async () => new Response(JSON.stringify({ data, errors: [e] }), { status: 200 }) }));
      await assert.rejects(api.archiveProject("lp1"), (x) => x.code === "graphql" && x.refusal === false, JSON.stringify(path));
    }
    await assert.rejects(errsOf([ue, e]).archiveProject("lp1"), (x) => x.refusal === false, `mixed ${JSON.stringify(path)}`);
  }
  assert.equal(readGraphqlErrors([ue])[0].field, "projectArchive");
  // Pre-review (part b): errors next to a confirmed write are a partial answer, never a refusal.
  const partialApi = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ data: { projectArchive: { success: true } }, errors: [ue] }), { status: 200 }) }));
  await assert.rejects(partialApi.archiveProject("lp1"), (e) => e.code === "graphql" && e.refusal === false);
  // Pre-review round 2 (part b): a malformed `data` next to a refusal-shaped list is never a refusal; a clean one is.
  for (const [data, refusal] of [["x", false], [1, false], [true, false], [[], false], [{}, false], [{ projectArchive: null }, true], [null, true],
    // Codex PR328-r2 (high): only the field this mutation selects counts; any other or extra key is malformed.
    [{ unrelated: null }, false], [{ projectArchive: null, unrelated: null }, false], [{ projectDelete: null }, false],
    [{ projectArchive: undefined }, false]]) {
    const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
      fetchImpl: async () => new Response(JSON.stringify({ data, errors: [ue] }), { status: 200 }) }));
    await assert.rejects(api.archiveProject("lp1"), (e) => e.code === "graphql" && e.refusal === refusal, JSON.stringify(data));
  }
  // Codex PR328-r2: a call that names no refusalRoot never reports a refusal, even for a clean refusal-shaped answer.
  for (const data of [undefined, null, { projectArchive: null }]) {
    const c = new LinearClient({ apiKey: () => "k", sleep: async () => {},
      fetchImpl: async () => new Response(JSON.stringify({ data, errors: [ue] }), { status: 200 }) });
    await assert.rejects(c.mutate("mutation { projectArchive(id: \"x\") { success } }"), (e) => e.code === "graphql" && e.refusal === false, String(data));
    const r = await c.mutate("mutation { projectArchive(id: \"x\") { success } }", {}, { refusalRoot: "projectArchive" }).catch((e) => e);
    assert.equal(r.refusal, true, `named root, data ${JSON.stringify(data)}`);
  }
  // M2.6 7i (Codex PR328-r5): the lookup is a strict read. An omitted or mistyped archivedAt/description, or a
  // non-array list, is bad-response; through the ops, a refusal followed by such a lookup never trashes.
  const good = { id: "lp1", description: `Mirror\n\ndevos-ref: project/${PID}`, archivedAt: null };
  const { archivedAt: _a, ...noArch } = good; const { description: _d, ...noDesc } = good;
  for (const projects of [{ nodes: [noArch] }, { nodes: [noDesc] }, { nodes: [{ ...good, archivedAt: 0 }] }, { nodes: [{ ...good, archivedAt: "" }] },
    { nodes: [{ ...good, archivedAt: true }] }, { nodes: [{ ...good, description: 5 }] }, { nodes: null }, {}, null,
    // Codex PR329-r1: a malformed node anywhere is bad-response, never "gone".
    { nodes: [{ id: null, description: null, archivedAt: null }] }, { nodes: [good, { id: 7 }] }, { nodes: [null] }, { nodes: [[good]] }, { nodes: [{ ...good, id: "" }] },
    // Codex PR329-r2: every node is fully checked; the id twice, or another id, is contradictory.
    { nodes: [good, noArch] }, { nodes: [good, { ...good, archivedAt: 0 }] }, { nodes: [good, noDesc] },
    { nodes: [good, { ...good, archivedAt: "2026-12-04T00:00:00Z" }] }, { nodes: [good, good] },
    { nodes: [{ ...good, id: "lp2" }] }, { nodes: [{ ...good, id: "lp2" }, good] }, { nodes: [noArch, good] }]) {
    const fetchImpl = async (_u, init) => {
      const q = JSON.parse(init.body).query; sentStrict.push(/projectDelete/.test(q) ? "trash" : /projectArchive/.test(q) ? "archive" : "lookup");
      if (/projects\(/.test(q)) return new Response(JSON.stringify({ data: { projects } }), { status: 200 });
      return /projectDelete/.test(q) ? new Response(JSON.stringify({ data: { projectDelete: { success: true } } }), { status: 200 })
        : new Response(JSON.stringify({ errors: [ue] }), { status: 200 });
    };
    const sentStrict = [];
    const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {}, fetchImpl }));
    await assert.rejects(api.projectState("lp1"), (e) => e.code === "bad-response", JSON.stringify(projects));
    sentStrict.length = 0;
    const [project] = linearTeardownOps(fakeDb(), api, PID, makeError);
    await assert.rejects(project.remove(row), (e) => e.code === "bad-response" && /^linear project lookup: /.test(e.message), JSON.stringify(projects));
    assert.deepEqual(sentStrict, ["archive", "lookup"], `no trash: ${JSON.stringify(projects)}`);
  }
  assert.deepEqual(await graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({ data: { projects: { nodes: [{ ...good, archivedAt: "2026-12-04T00:00:00Z" }] } } }), { status: 200 }) })).projectState("lp1"),
    { ...good, archivedAt: "2026-12-04T00:00:00Z" });
  // End to end (real client + graphqlApi + ops): a 200 INVALID_INPUT refusal on the archive trashes under the lock;
  // the same body on a 400 does not.
  for (const [status, trashed] of [[200, true], [400, false]]) {
    const db = fakeDb(); const sent = [];
    const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {}, fetchImpl: async (_u, init) => {
      const q = JSON.parse(init.body).query; sent.push(/projectDelete/.test(q) ? "trash" : /projectArchive/.test(q) ? "archive" : /projects\(/.test(q) ? "lookup" : "other");
      if (/projects\(/.test(q)) return new Response(JSON.stringify({ data: { projects: { nodes: [{ id: "lp1", description: `Mirror\n\ndevos-ref: project/${PID}`, archivedAt: null }] } } }), { status: 200 });
      return /projectDelete/.test(q) ? new Response(JSON.stringify({ data: { projectDelete: { success: true } } }), { status: 200 })
        : new Response(JSON.stringify({ errors: [ue] }), { status });
    } }));
    const [project] = linearTeardownOps(db, api, PID, makeError);
    if (trashed) await project.remove(row);
    else await assert.rejects(project.remove(row), (e) => e.code === "http" && e.message === "linear project archive: HTTP 400 graphql-invalid-input");
    assert.deepEqual(sent, trashed ? ["archive", "lookup", "trash"] : ["archive"], `HTTP ${status}`);
  }
  // DEVOS-284 part c, end to end: the live G2 answer (HTTP 200, an error with a code DevOS does not know, no userError,
  // no path) trashes after the strict lookup finds the project unarchived; found archived, it is removed with no trash.
  // A 5xx with the same body never reaches the lookup.
  const unknown = { message: "Linear text <secret>", extensions: { code: "SOMETHING_NEW" } };
  for (const [status, archivedAt, want] of [[200, null, ["archive", "lookup", "trash"]], [200, "2026-12-04T00:00:00Z", ["archive", "lookup"]], [500, null, ["archive"]]]) {
    const db = fakeDb(); const sent = [];
    const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {}, fetchImpl: async (_u, init) => {
      const q = JSON.parse(init.body).query; sent.push(/projectDelete/.test(q) ? "trash" : /projectArchive/.test(q) ? "archive" : /projects\(/.test(q) ? "lookup" : "other");
      if (/projects\(/.test(q)) return new Response(JSON.stringify({ data: { projects: { nodes: [{ id: "lp1", description: `Mirror\n\ndevos-ref: project/${PID}`, archivedAt }] } } }), { status: 200 });
      return /projectDelete/.test(q) ? new Response(JSON.stringify({ data: { projectDelete: { success: true } } }), { status: 200 })
        : new Response(JSON.stringify({ data: null, errors: [unknown] }), { status });
    } }));
    const [project] = linearTeardownOps(db, api, PID, makeError);
    if (status === 200) await project.remove(row);
    else await assert.rejects(project.remove(row), (e) => e.code === "http" && /^linear project archive: HTTP 500/.test(e.message) && !/secret/.test(e.message));
    assert.deepEqual(sent, want, `HTTP ${status}, archivedAt ${archivedAt}`);
  }
  // Pre-review (part c, medium): with a partial or malformed `data` next to the error, the write may have happened, so
  // the purge stops after the archive: no lookup, no trash. Absent data or `{ projectArchive: null }` is a no-result answer.
  for (const [data, want] of [[{ projectArchive: { success: true } }, ["archive"]], [{}, ["archive"]], ["x", ["archive"]], [[], ["archive"]],
    [{ unrelated: null }, ["archive"]], [{ projectArchive: null, unrelated: null }, ["archive"]],
    [undefined, ["archive", "lookup", "trash"]], [{ projectArchive: null }, ["archive", "lookup", "trash"]]]) {
    const db = fakeDb(); const sent = [];
    const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {}, fetchImpl: async (_u, init) => {
      const q = JSON.parse(init.body).query; sent.push(/projectDelete/.test(q) ? "trash" : /projectArchive/.test(q) ? "archive" : /projects\(/.test(q) ? "lookup" : "other");
      if (/projects\(/.test(q)) return new Response(JSON.stringify({ data: { projects: { nodes: [{ id: "lp1", description: `Mirror\n\ndevos-ref: project/${PID}`, archivedAt: null }] } } }), { status: 200 });
      return /projectDelete/.test(q) ? new Response(JSON.stringify({ data: { projectDelete: { success: true } } }), { status: 200 })
        : new Response(JSON.stringify({ data, errors: [unknown] }), { status: 200 });
    } }));
    const [project] = linearTeardownOps(db, api, PID, makeError);
    if (want.length === 1) await assert.rejects(project.remove(row), (e) => e.message === "linear project archive: graphql-other", JSON.stringify(data));
    else await project.remove(row);
    assert.deepEqual(sent, want, JSON.stringify(data));
  }
  // Codex PR340-r1 (high): a malformed error entry (null, no message, an empty or non-string message, an array) is not a
  // GraphQL error answer, so it never reaches the lookup or the trash, even with absent data.
  for (const errors of [[null], ["x"], [1], [[]], [{}], [{ message: "" }], [{ message: 5 }], [{ extensions: { code: "X" } }], [unknown, null], [null, unknown]]) {
    for (const data of [undefined, null, { projectArchive: null }]) {
      const db = fakeDb(); const sent = [];
      const api = graphqlApi(new LinearClient({ apiKey: () => "k", sleep: async () => {}, fetchImpl: async (_u, init) => {
        const q = JSON.parse(init.body).query; sent.push(/projectDelete/.test(q) ? "trash" : /projectArchive/.test(q) ? "archive" : "lookup");
        if (/projects\(/.test(q)) return new Response(JSON.stringify({ data: { projects: { nodes: [{ id: "lp1", description: `Mirror\n\ndevos-ref: project/${PID}`, archivedAt: null }] } } }), { status: 200 });
        return /projectDelete/.test(q) ? new Response(JSON.stringify({ data: { projectDelete: { success: true } } }), { status: 200 })
          : new Response(JSON.stringify({ data, errors }), { status: 200 });
      } }));
      const [project] = linearTeardownOps(db, api, PID, makeError);
      await assert.rejects(project.remove(row), (e) => /^linear project archive: /.test(e.message), JSON.stringify({ errors, data }));
      assert.deepEqual(sent, ["archive"], JSON.stringify({ errors, data }));
    }
  }
});

test("GraphQL: no status of the type, or a refused archive, fails closed", async () => {
  const { a } = gql((b) => (/projectStatuses/.test(b.query) ? { projectStatuses: { nodes: [{ id: "st-go", type: "started", position: 0 }] } } : { projectArchive: { success: false } }));
  await assert.rejects(a.projectStatusId("completed"), /no Linear project status/);
  await assert.rejects(a.archiveProject("lp1"), /refused/);
});

test("GraphQL: projectState reads archivedAt (archived included); teamId fails without a team; findProjects returns every marked project", async () => {
  const { a, calls } = gql((b) => (/teams\(/.test(b.query) ? { teams: { nodes: [] } }
    : /team\(id/.test(b.query) ? (b.variables.after
      ? { team: { projects: { nodes: [{ id: "lp3", description: `devos-ref: project/${PID}`, archivedAt: null }], pageInfo: { hasNextPage: false } } } }
      : { team: { projects: { nodes: [{ id: "lp1", description: `devos-ref: project/${PID}`, archivedAt: "2026-11-17T00:00:00Z" }, { id: "lp2", description: `devos-ref: project/${OTHER}`, archivedAt: null }], pageInfo: { hasNextPage: true, endCursor: "c1" } } } })
    : { projects: { nodes: [{ id: "lp1", description: null, archivedAt: "2026-11-17T00:00:00Z" }] } }));
  assert.deepEqual(await a.projectState("lp1"), { id: "lp1", description: null, archivedAt: "2026-11-17T00:00:00Z" });
  assert.match(calls[0].query, /includeArchived: true/);
  await assert.rejects(a.teamId("DEVOS"), /no Linear team/);
  assert.deepEqual(await a.findProjects("team-1", PID), [{ id: "lp1", archivedAt: "2026-11-17T00:00:00Z" }, { id: "lp3", archivedAt: null }]);
});
