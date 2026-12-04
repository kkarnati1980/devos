// DEVOS-278 (docs/modules/M1.3.md "Decision M1.3-c", AT12a): GET /projects on a real socket. Session only; keyset
// pages by slug with `next`; the query is validated before the store; only the listed fields leave the API; a store
// failure is a fixed code with no store text; without a reader the route answers 503.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../dist/app.js";
import { KkSessionRegistry } from "../dist/auth.js";
import { loadConfig } from "../dist/config.js";
import { PrismaProjectListStore, listProjects, parseListQuery } from "../dist/project-list.js";

const KK = "kk@example.com";
const ORIGIN = "http://devos:3000";
const ENV = { DEVOS_KK_LOGIN: KK, DEVOS_SESSION_KEY: "test-only-session-key-0123456789abcdef", DEVOS_ALLOWED_ORIGINS: ORIGIN };

const T = new Date("2026-12-02T10:00:00.000Z");
function rows(n) {
  return Array.from({ length: n }, (_, i) => ({
    slug: `p-${String(i).padStart(3, "0")}`,
    name: i === 0 ? "<script>alert(1)</script>" : `Project ${i}`,
    stage: i % 2 ? "building" : "intake",
    updatedAt: T,
    pausedAt: i === 1 ? T : null,
    archivedAt: null,
    // A column the route must never send even if a reader returned it.
    repoUrl: "https://github.com/secret/repo",
  }));
}

/** A reader over an in-memory table, recording each call. */
function memReader(table) {
  const calls = [];
  return {
    calls,
    async page(after, take) {
      calls.push({ after, take });
      return table.filter((r) => after === null || r.slug > after).sort((a, b) => (a.slug < b.slug ? -1 : 1)).slice(0, take);
    },
  };
}

async function start(projectList) {
  const app = await createApp({
    config: loadConfig(ENV),
    identity: { async whois() { return { login: KK, node: "kk-laptop" }; } },
    grants: null,
    log: () => {},
    kkSessions: new KkSessionRegistry(),
    ...(projectList === undefined ? {} : { projectList }),
  });
  await app.listen(0, "127.0.0.1");
  return { app, port: app.getHttpServer().address().port };
}

function request(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => { let json; try { json = text ? JSON.parse(text) : undefined; } catch {} resolve({ status: res.statusCode, json, text }); });
    });
    req.on("error", reject);
    req.end();
  });
}

async function session(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/auth/session", agent: false, headers: { origin: ORIGIN } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.headers["set-cookie"][0].split(";")[0]));
    });
    req.on("error", reject);
    req.end();
  });
}

test("AT12a: GET /projects needs a session and never reaches the store without one", async () => {
  const reader = memReader(rows(3));
  const { app, port } = await start(reader);
  try {
    const r = await request(port, "GET", "/projects");
    assert.equal(r.status, 401);
    assert.equal(r.json.code, "session-required");
    assert.equal(reader.calls.length, 0);
  } finally {
    await app.close();
  }
});

test("AT12a: pages in slug order with next, only the listed fields, escaped-safe JSON", async () => {
  const reader = memReader(rows(5));
  const { app, port } = await start(reader);
  try {
    const c = await session(port);
    let r = await request(port, "GET", "/projects?limit=2", { cookie: c });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.projects.map((p) => p.slug), ["p-000", "p-001"]);
    assert.equal(r.json.next, "p-001");
    assert.deepEqual(Object.keys(r.json.projects[0]).sort(), ["archivedAt", "name", "pausedAt", "slug", "stage", "updatedAt"]);
    assert.ok(!r.text.includes("github.com/secret"), "no unlisted column leaves the API");
    assert.equal(r.json.projects[0].name, "<script>alert(1)</script>", "data is returned as data; the dashboard escapes it");
    assert.equal(r.json.projects[1].pausedAt, T.toISOString());
    assert.equal(r.json.projects[0].updatedAt, T.toISOString());
    assert.deepEqual(reader.calls.at(-1), { after: null, take: 3 }, "one row more than the page, to know if another exists");

    r = await request(port, "GET", "/projects?limit=2&after=p-001", { cookie: c });
    assert.deepEqual(r.json.projects.map((p) => p.slug), ["p-002", "p-003"]);
    assert.equal(r.json.next, "p-003");
    r = await request(port, "GET", "/projects?limit=2&after=p-003", { cookie: c });
    assert.deepEqual(r.json.projects.map((p) => p.slug), ["p-004"]);
    assert.equal(r.json.next, null, "the last page has no next");

    r = await request(port, "GET", "/projects", { cookie: c });
    assert.equal(r.json.projects.length, 5);
    assert.equal(r.json.next, null);
    assert.deepEqual(reader.calls.at(-1), { after: null, take: 51 }, "default page is 50");
  } finally {
    await app.close();
  }
});

test("AT12a: a bad query is 400 before the store; no reader → 503; a store failure → fixed code only", async () => {
  const reader = memReader(rows(1));
  let s = await start(reader);
  try {
    const c = await session(s.port);
    for (const [q, code] of [
      ["limit=0", "invalid:limit"], ["limit=101", "invalid:limit"], ["limit=abc", "invalid:limit"], ["limit=1&limit=2", "invalid:limit"],
      ["after=UPPER", "invalid:after"], ["after=%3Cscript%3E", "invalid:after"], ["sort=name", "unknown-field"], ["%3Cimg%3E=1", "unknown-field"],
    ]) {
      const r = await request(s.port, "GET", `/projects?${q}`, { cookie: c });
      assert.equal(r.status, 400, q);
      assert.equal(r.json.code, code, q);
      assert.ok(!r.text.includes("sort") && !r.text.includes("<img"), "the caller's key is never echoed");
    }
    assert.equal(reader.calls.length, 0, "no store call for a bad query");
  } finally {
    await s.app.close();
  }

  s = await start(undefined);
  try {
    const c = await session(s.port);
    const r = await request(s.port, "GET", "/projects", { cookie: c });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, "project-list-not-configured");
  } finally {
    await s.app.close();
  }

  s = await start({ async page() { throw new Error("connect ECONNREFUSED postgres://devos:hunter2@db/devos"); } });
  try {
    const c = await session(s.port);
    const r = await request(s.port, "GET", "/projects", { cookie: c });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, "project-list-store-failed");
    assert.ok(!r.text.includes("hunter2") && !r.text.includes("ECONNREFUSED"), "no store text");
  } finally {
    await s.app.close();
  }
});

test("AT12a: the parser and the page logic on their own", async () => {
  assert.deepEqual(parseListQuery(undefined), { after: null, limit: 50 });
  assert.deepEqual(parseListQuery({ limit: "100", after: "ab" }), { after: "ab", limit: 100 });
  assert.equal(parseListQuery({ after: "a" }), "invalid:after");
  const page = await listProjects(memReader(rows(2)), null, 2);
  assert.equal(page.next, null);
  assert.equal(page.projects.length, 2);
});

test("AT12a: the Postgres reader runs one bounded keyset query and selects only the listed columns", async () => {
  const seen = [];
  const db = {
    async $transaction(fn, opts) {
      seen.push({ opts });
      const tx = {
        async $queryRaw(strings, ...vals) { seen.push({ raw: strings.join("?"), vals }); return [{}]; },
        project: { async findMany(args) { seen.push({ findMany: args }); return []; } },
      };
      return fn(tx);
    },
  };
  await new PrismaProjectListStore(db, 4000).page("p-001", 3);
  assert.deepEqual(seen[0].opts, { timeout: 4000, maxWait: 4000 });
  assert.match(seen[1].raw, /statement_timeout/);
  assert.deepEqual(seen[1].vals, ["4000"]);
  assert.deepEqual(seen[2].findMany, {
    where: { slug: { gt: "p-001" } },
    orderBy: { slug: "asc" },
    take: 3,
    select: { slug: true, name: true, stage: true, updatedAt: true, pausedAt: true, archivedAt: true },
  });
  seen.length = 0;
  await new PrismaProjectListStore(db).page(null, 10_000);
  assert.deepEqual(seen[2].findMany.where, {});
  assert.equal(seen[2].findMany.take, 101, "the take is capped");
});
