// S5-c3-a (docs/modules/S5.md, rule 27): POST /projects/{id}/selection on a real socket. The store's Postgres half is
// test-db/selection-rows.test.mjs.
import * as provision from "@devos/provision";
import * as selector from "@devos/selector";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { createApp } from "../dist/app.js";
import { KkSessionRegistry } from "../dist/auth.js";
import { loadConfig } from "../dist/config.js";
import { CAP_MAX, CAP_MIN } from "../dist/selection-routes.js";

const KK = "kk@example.com";
const ORIGIN = "http://devos:3000";
const ENV = { DEVOS_KK_LOGIN: KK, DEVOS_SESSION_KEY: "test-only-session-key-0123456789abcdef", DEVOS_ALLOWED_ORIGINS: ORIGIN };
const P = "4b7d1c1e-2f6a-4a8e-9d55-0c1f2a3b4c5d";
const ADD = { module: "SM-10", do: "add", level: "lite", reason: "KK wants flags." };
const DROP = { module: "SM-13", do: "drop", reason: "KK: not here." };
const STATE = { projectId: P, paused: false, status: "failed", code: "selection_budget", inForce: true, kept: ["SM-10"], capUsd: 0.5, spentUsd: 0.47 };
const apps = [];
after(async () => { for (const a of apps) await a.close(); });

async function signIn(base) {
  const r = await fetch(`${base}/auth/session`, { method: "POST", headers: { origin: ORIGIN } });
  assert.equal(r.status, 201);
  return { origin: ORIGIN, cookie: r.headers.get("set-cookie").split(";")[0], "x-devos-csrf": (await r.json()).csrfToken };
}

async function start(selection) {
  const app = await createApp({ config: loadConfig(ENV), identity: { async whois() { return { login: KK, node: "n" }; } }, grants: null, log: () => {}, kkSessions: new KkSessionRegistry(), selection });
  apps.push(app);
  await app.listen(0, "127.0.0.1");
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  const headers = await signIn(base);
  const post = (body, over = {}, id = P) => fetch(`${base}/projects/${id}/selection`, { method: "POST", headers: { ...headers, "content-type": "application/json", ...over }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.json()]);
  post.get = (slug, h = { cookie: headers.cookie }) => fetch(`${base}/projects/by-slug/${slug}/selection`, { headers: h }).then(async (r) => [r.status, await r.json()]);
  return post;
}
const services = (result = "queued") => { const asked = []; return { asked, redact: provision.redactRequirements, normalize: selector.oneLine, modules: new Map([["SM-10", "Feature flags"], ["SM-13", "Search"]]), store: { state: async (slug) => (slug === "shop" ? STATE : null), request: async (id, o) => { asked.push([id, o]); if (result instanceof Error) throw result; return result; } } }; };
const codeOf = ([status, body]) => [status, body.code ?? body.error ?? body.message];

test("AT-c24: KK's words reach the store as he gave them; without his session or the CSRF token nothing does", async () => {
  const s = services();
  const post = await start(s);
  assert.deepEqual(await post({ instructions: [ADD, DROP], capUsd: 1.25 }), [202, { queued: true }]);
  assert.deepEqual(await post({ instructions: [], capUsd: 0.57 }), [202, { queued: true }]);
  assert.deepEqual(s.asked, [[P, { instructions: [ADD, DROP], capUsd: 1.25 }], [P, { instructions: [], capUsd: 0.57 }]]);
  for (const over of [{ "x-devos-csrf": "wrong" }, { origin: "http://elsewhere" }, { cookie: "" }]) assert.ok([401, 403].includes((await post({ instructions: [ADD] }, over))[0]), JSON.stringify(over));
  assert.equal(s.asked.length, 2);
});

test("AT-c24: a body that is not whole is refused with a fixed code, before the store", async () => {
  const s = services();
  const post = await start(s);
  for (const [body, code] of [
    [[], "invalid:body"], [{}, "invalid:body"], [{ instructions: [ADD], more: 1 }, "invalid:body"], [{ instructions: [ADD, DROP, ADD] }, "invalid:body"],
    [{ instructions: [] }, "invalid:instructions"], [{ instructions: [{ ...DROP, level: "lite" }] }, "invalid:instructions"], [{ instructions: [{ ...ADD, level: "max" }] }, "invalid:instructions"], [{ instructions: [{ ...ADD, do: "raise" }] }, "invalid:instructions"],
    [{ instructions: [{ ...DROP, module: "F1" }] }, "invalid:module"], [{ instructions: [ADD, { ...DROP, module: "SM-10" }] }, "invalid:module"], [{ instructions: [null] }, "invalid:module"],
    [{ instructions: [{ ...ADD, reason: " ​" }] }, "invalid:reason"], [{ instructions: [{ ...ADD, reason: "x".repeat(501) }] }, "invalid:reason"], [{ instructions: [{ ...ADD, reason: "a\u0000" }] }, "invalid:reason"], [{ instructions: [{ ...ADD, reason: "a\ud800" }] }, "invalid:reason"],
    [{ instructions: [{ ...ADD, reason: `use sk-${"a".repeat(30)}` }] }, "reason-contains-secret"],
    // A shape only rule 23's redaction knows (Codex PR576-r1).
    [{ instructions: [{ ...ADD, reason: `key ${["sk", "live", "0123456789abcdefghijklmnopqrstuvwxyzAB"].join("_")}` }] }, "reason-contains-secret"],
    // Design note "What is checked is what is used" (Codex PR577-r2): the reason as the loop reads it is checked too.
    [{ instructions: [{ ...ADD, reason: `Bearer\n${"Zx9".repeat(10)}` }] }, "reason-contains-secret"],
    [{ instructions: [{ ...ADD, reason: "\u3164" }] }, "invalid:reason"], [{ instructions: [{ ...ADD, reason: "\u3164\u200b\u3164" }] }, "invalid:reason"],
    [{ instructions: [ADD], capUsd: CAP_MIN - 0.01 }, "invalid:capUsd"], [{ instructions: [ADD], capUsd: CAP_MAX + 0.01 }, "invalid:capUsd"], [{ instructions: [ADD], capUsd: 0.555 }, "invalid:capUsd"], [{ instructions: [ADD], capUsd: "1" }, "invalid:capUsd"],
    // A key that is present must have its type (Codex PR577-r3): an explicit null is not an omitted cap.
    [{ instructions: [ADD], capUsd: null }, "invalid:capUsd"],
  ]) assert.deepEqual(codeOf(await post(body)), [400, code], JSON.stringify(body));
  assert.equal((await post({ instructions: [ADD] }, {}, "nope"))[0], 400);
  assert.deepEqual(s.asked, []);
});

test("AT-c24: each answer of the store has its own code; a job that is off answers 503", async () => {
  for (const [r, want] of [["not-found", [404, "project-not-found"]], ["not-building", [409, "selection-not-building"]], ["not-chosen-yet", [409, "selection-not-chosen-yet"]], ["pending", [409, "selection-pending"]], [new Error("secret detail"), [503, "selection-store-failed"]]]) {
    assert.deepEqual(codeOf(await (await start(services(r)))({ instructions: [ADD] })), want);
  }
  assert.deepEqual(codeOf(await (await start(undefined))({ instructions: [ADD] })), [503, "selection-not-configured"]);
  assert.deepEqual(codeOf(await (await start({ ...services(), normalize: null }))({ instructions: [ADD] })), [503, "selection-not-configured"]);
});

test("AT-c24: what is stored is the reason as the loop reads it: one line, no hidden characters (Codex PR577-r2)", async () => {
  const s = services();
  const post = await start(s);
  assert.deepEqual(await post({ instructions: [{ ...ADD, reason: "KK\u200b wants\n  flags. " }] }), [202, { queued: true }]);
  assert.deepEqual(s.asked[0][1].instructions, [{ ...ADD, reason: "KK wants flags." }]);
});

test("AT-c24: the API document has the route's bounds", () => {
  const doc = parse(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8"));
  const p = doc.paths["/projects/{id}/selection"].post.requestBody.content["application/json"].schema.properties;
  assert.deepEqual([p.capUsd.minimum, p.capUsd.maximum], [CAP_MIN, CAP_MAX]);
  assert.ok(["SM-01", "SM-C3"].every((m) => new RegExp(p.instructions.items.properties.module.pattern).test(m)));
});

test("AT-c26: the panel's state needs KK's session; a job that is off is an ordinary answer", async () => {
  const { get } = await start(services());
  assert.deepEqual(await get("shop"), [200, { enabled: true, ...STATE, capMinUsd: CAP_MIN, capMaxUsd: CAP_MAX, modules: [{ id: "SM-10", name: "Feature flags" }, { id: "SM-13", name: "Search" }] }]);
  assert.equal((await get("shop", {}))[0], 401);
  assert.deepEqual(codeOf(await get("other")), [404, "project-not-found"]);
  assert.deepEqual(codeOf(await get("No_Slug")), [400, "invalid:slug"]);
  assert.deepEqual(await (await start(undefined)).get("shop"), [200, { enabled: false }]);
});
