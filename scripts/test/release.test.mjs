// R1 AT3 (static half): deploy/compose.yaml and the Dockerfile keep the R1-b deploy rules
// (docs/modules/R1.md). The live half (compose config refuses a missing DEVOS_BIND_IP, images carry no
// secret) runs in .github/workflows/release-images.yml.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { childEnv, databaseUrl } from "../../deploy/with-db-url.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const composeText = readFileSync(`${root}deploy/compose.yaml`, "utf8");
const compose = parse(composeText, { merge: true });
const dockerfile = readFileSync(`${root}Dockerfile`, "utf8");
const dockerignore = readFileSync(`${root}.dockerignore`, "utf8");

test("AT3 the stack has exactly the R1-b services", () => {
  assert.deepEqual(Object.keys(compose.services).sort(), ["api", "dashboard", "migrate", "postgres", "redis", "worker"]);
});

test("AT3 only api and dashboard publish ports, each on the required DEVOS_BIND_IP", () => {
  for (const [name, svc] of Object.entries(compose.services)) {
    const ports = svc.ports ?? [];
    if (name === "api" || name === "dashboard") {
      // S4-t2 (DEVOS-200): the api has exactly one more publish, the isolation state listener, pinned to the
      // host's loopback and container port 3002 (docs/modules/S4.md, S4-a2b decision 1). Nothing else is admitted.
      const extra = name === "api" ? ["127.0.0.1:${API_INTERNAL_PORT:-3002}:3002"] : [];
      assert.equal(ports.length, 1 + extra.length, `${name} publishes ${1 + extra.length} port(s)`);
      assert.match(String(ports[0]), /^\$\{DEVOS_BIND_IP:\?[^}]*\}:/, `${name} binds only to the required DEVOS_BIND_IP`);
      assert.deepEqual(ports.slice(1).map(String), extra, `${name}: any other publish is on 127.0.0.1:…:3002 only`);
    } else {
      assert.equal(ports.length, 0, `${name} publishes nothing`);
      assert.equal(svc.network_mode, undefined, `${name} is not on the host network`);
    }
  }
});

test("AT3 the tailscaled socket and the cert directory are read-only bind mounts that are never created", () => {
  const sock = compose.services.api.volumes.find((v) => v.target === "/var/run/tailscale/tailscaled.sock");
  const certs = compose.services.dashboard.volumes.find((v) => v.target === "/certs");
  // R3-a (DEVOS-81): the api mounts the same certificate directory, read-only.
  const apiCerts = compose.services.api.volumes.find((v) => v.target === "/certs");
  assert.equal(apiCerts?.source, certs?.source, "api and dashboard share one cert directory");
  for (const m of [sock, certs, apiCerts]) {
    assert.ok(m, "mount present");
    assert.equal(m.type, "bind");
    assert.equal(m.read_only, true);
    assert.equal(m.bind?.create_host_path, false);
  }
});

test("AT3 M1.3-a: secure cookies are on by default; migrate gates the api and the worker", () => {
  assert.equal(compose.services.api.environment.DEVOS_COOKIE_SECURE, "${DEVOS_COOKIE_SECURE:-1}");
  // DEVOS-86: the dashboard needs the same flag, or DEVOS-84's config-tls-required never fires on the server.
  assert.equal(compose.services.dashboard.environment.DEVOS_COOKIE_SECURE, "${DEVOS_COOKIE_SECURE:-1}");
  for (const s of ["api", "worker"]) assert.equal(compose.services[s].depends_on.migrate.condition, "service_completed_successfully");
  assert.equal(compose.services.migrate.depends_on.postgres.condition, "service_healthy");
});

// DEVOS-81: Coolify dropped the values of optional variables on 9 Nov; every one the server needs is required.
test("R3 AT3 every server-required variable is required (:?) in compose; the dashboard gets DEVOS_API_ORIGIN", () => {
  const req = (svc, name) => assert.equal(compose.services[svc].environment[name], `\${${name}:?${name} is required}`, `${svc}.${name}`);
  for (const n of ["DEVOS_POLICY_HMAC_KEY", "DEVOS_VAULT_KEY", "DEVOS_TLS_CERT_FILE", "DEVOS_TLS_KEY_FILE", "DEVOS_ISOLATION_STATE_TOKEN"]) req("api", n);
  // S4-t2: the listener binds 0.0.0.0 inside the container only because the publish above is loopback-only.
  assert.equal(compose.services.api.environment.API_INTERNAL_BIND, "0.0.0.0");
  assert.equal(compose.services.api.environment.API_INTERNAL_PORT, "3002");
  for (const n of ["DEVOS_TLS_CERT_FILE", "DEVOS_TLS_KEY_FILE", "DEVOS_API_ORIGIN"]) req("dashboard", n);
  req("worker", "DEVOS_POLICY_HMAC_KEY");
});

// M2.4-d4a (DEVOS-21): the provisioning settings reach the api by name; the fallbacks live in the api (PR20-r2).
test("M2.4-d4a/d4b-2 the api gets three provisioning settings by name, DEVOS_BIND_IP for their fallbacks, and requires the owner and server uuid", () => {
  const e = compose.services.api.environment;
  assert.equal(e.DEVOS_BIND_IP, "${DEVOS_BIND_IP:?DEVOS_BIND_IP is required}");
  for (const k of ["DEVOS_TAILNET_IP", "DEVOS_COOLIFY_URL", "DEVOS_PROJECT_PORTS"]) assert.equal(e[k], `\${${k}:-}`, k);
  // M2.4-d4b-2: required (:?, DEVOS-81: Coolify keeps required values); the server agent v1.7.0 upserts both (d4b-1).
  for (const k of ["DEVOS_GITHUB_OWNER", "DEVOS_COOLIFY_SERVER_UUID"]) assert.equal(e[k], `\${${k}:?${k} is required}`, k);
  for (const s of ["dashboard", "worker", "migrate"]) {
    for (const k of ["DEVOS_TAILNET_IP", "DEVOS_COOLIFY_URL", "DEVOS_PROJECT_PORTS", "DEVOS_GITHUB_OWNER", "DEVOS_COOLIFY_SERVER_UUID"]) {
      assert.equal(compose.services[s].environment?.[k], undefined, `${s} does not get ${k}`);
    }
  }
});

test("R3 AT1 the api image healthcheck follows the api's protocol (HTTPS whenever a certificate file is set)", () => {
  const hc = dockerfile.match(/FROM runtime AS api[\s\S]*?HEALTHCHECK[^\n]*\n\s*CMD ([^\n]*)/)?.[1] ?? "";
  assert.match(hc, /DEVOS_TLS_CERT_FILE/);
  assert.match(hc, /node:https/);
  assert.doesNotMatch(hc, /fetch\('http:/);
});

test("AT3 no secret value is written in the compose file: every secret is a required or empty ${NAME}", () => {
  const secretish = /(PASSWORD|SECRET|_KEY|TOKEN)$/;
  const envs = Object.values(compose.services).flatMap((s) => Object.entries(s.environment ?? {}));
  for (const [k, v] of envs) {
    if (!secretish.test(k)) continue;
    assert.match(String(v), /^\$\{[A-Z0-9_]+(:\?[^}]*|:-)?\}$/, `${k} comes from the environment by name`);
  }
  assert.match(compose["x-db-env"].POSTGRES_PASSWORD, /^\$\{POSTGRES_PASSWORD:\?[^}]*\}$/);
  assert.doesNotMatch(composeText, /^\s*DATABASE_URL:/m, "DATABASE_URL is built in the container (PR20-r1), never interpolated");
  assert.doesNotMatch(composeText, /sk-[A-Za-z0-9]|ghp_|github_pat_|BEGIN [A-Z ]*PRIVATE KEY/);
});

test("AT3 images: four targets, unprivileged runtime, no secret build argument, secrets kept out of the context", () => {
  for (const t of ["api", "dashboard", "worker", "migrate"]) assert.match(dockerfile, new RegExp(`^FROM runtime AS ${t}$`, "m"));
  assert.match(dockerfile, /^USER node$/m);
  const args = [...dockerfile.matchAll(/^ARG\s+([A-Z0-9_]+)/gm)].map((m) => m[1]);
  assert.deepEqual(args, ["GIT_SHA"]);
  for (const line of [".env", ".env.*", ".git", "**/node_modules"]) assert.ok(dockerignore.split("\n").includes(line), `.dockerignore has ${line}`);
});

test("S5 rule 23: the image holds the build standard's index and modules, which the provisioner commits to each project's repo", () => {
  const ignore = dockerignore.split("\n");
  const build = dockerfile.slice(dockerfile.indexOf("AS build"), dockerfile.indexOf("AS runtime"));
  for (const path of ["docs/standards/index.md", "docs/standards/modules"]) {
    assert.ok(ignore.indexOf(`!${path}`) > ignore.indexOf("docs"), `${path} is let through after docs is left out`);
    assert.ok(build.split("\n").includes(`COPY ${path} ${path}`), path);
  }
});

// R1 AT5: the health-sha server check against fake `tailscale` and `curl` on PATH.

const CHECK = `${root}scripts/server/checks/health-sha.sh`;
const SHA = "a".repeat(40);

function runCheck({ code, body = "", tsIp = "100.64.0.7", sha = SHA, rc = 0, dns = "devos.tail1234.ts.net." }) {
  const bin = mkdtempSync(join(tmpdir(), "r1-check-"));
  writeFileSync(join(bin, "tailscale"), `#!/usr/bin/env bash\nif [[ "$1" == ip ]]; then echo ${tsIp}; else printf '%s' "$FAKE_TS_JSON"; fi\n`);
  // Fake curl: records its arguments, prints the body, a newline and the HTTP code (what -w '\n%{http_code}'
  // produces) and exits with FAKE_RC (7 = connection refused, 35/60 = TLS failure).
  writeFileSync(join(bin, "curl"), `#!/usr/bin/env bash\necho "$*" > "$FAKE_DIR/curl.args"\nprintf '%s\\n%s' "$FAKE_BODY" "$FAKE_CODE"\nexit "$FAKE_RC"\n`);
  for (const f of ["tailscale", "curl"]) chmodSync(join(bin, f), 0o755);
  const r = spawnSync("bash", [CHECK], {
    env: { PATH: `${bin}:${process.env.PATH}`, DEVOS_DIR: bin, FAKE_DIR: bin, DEVOS_SHA: sha, FAKE_BODY: body, FAKE_CODE: code,
           FAKE_RC: String(rc), FAKE_TS_JSON: JSON.stringify({ Self: { DNSName: dns } }) },
    encoding: "utf8",
  });
  let args = "";
  try { args = readFileSync(join(bin, "curl.args"), "utf8"); } catch {}
  return Object.assign(r, { args });
}

test("AT5 health-sha: pass when /health reports the deployed SHA", () => {
  const r = runCheck({ code: "200", body: JSON.stringify({ status: "ok", sha: SHA, startedAt: "x" }) });
  assert.equal(r.status, 0, r.stdout);
});

// R3-c (DEVOS-81): HTTPS on the MagicDNS name, pinned to the tailnet IP, with the certificate verified.
test("R3 AT4 health-sha: calls https://<MagicDNS name>:<port>/health pinned to the tailnet IP, never with -k", () => {
  const r = runCheck({ code: "200", body: JSON.stringify({ sha: SHA }) });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.args, /https:\/\/devos\.tail1234\.ts\.net:3001\/health/);
  assert.match(r.args, /--resolve devos\.tail1234\.ts\.net:3001:100\.64\.0\.7/);
  assert.doesNotMatch(r.args, /(^|\s)(-k|--insecure)(\s|$)|http:\/\//, "no plain HTTP, verification never off");
  assert.match(r.stdout, /certificate verified/);
});

test("R3 AT4 health-sha: plain HTTP, a bad certificate or a timeout fails; no MagicDNS name fails", () => {
  for (const rc of [35, 60, 28]) {
    const r = runCheck({ code: "000", rc });
    assert.equal(r.status, 1, `curl exit ${rc}: ${r.stdout}`);
  }
  assert.match(runCheck({ code: "000", rc: 60 }).stdout, /no valid HTTPS \(curl exit 60\)/);
  assert.equal(runCheck({ code: "200", body: JSON.stringify({ sha: SHA }), dns: "" }).status, 1);
});

test("AT5 health-sha: skipped (3) only while the connection is refused, never counted as a pass", () => {
  assert.equal(runCheck({ code: "000", rc: 7 }).status, 3);
});

test("AT5 health-sha: fail on another SHA, a non-200, no tailnet IP or a bad DEVOS_SHA", () => {
  assert.equal(runCheck({ code: "200", body: JSON.stringify({ sha: "b".repeat(40) }) }).status, 1);
  assert.equal(runCheck({ code: "200", body: JSON.stringify({ sha: "unknown" }) }).status, 1);
  assert.equal(runCheck({ code: "503", body: "{}" }).status, 1);
  assert.equal(runCheck({ code: "200", body: JSON.stringify({ sha: SHA }), tsIp: "203.0.113.9" }).status, 1);
  assert.equal(runCheck({ code: "200", body: JSON.stringify({ sha: SHA }), sha: "abc" }).status, 1);
});

// PR20-r1: a password with URL-reserved characters still gives a valid DATABASE_URL.
test("AT3 PR20-r1: with-db-url encodes every reserved character and round-trips the password", () => {
  const password = "p#a/s@s:w%o?r&d= +[x]";
  const url = new URL(databaseUrl({ POSTGRES_PASSWORD: password, POSTGRES_HOST: "postgres" }));
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "postgres");
  assert.equal(url.port, "5432");
  assert.equal(url.pathname, "/devos");
  assert.equal(decodeURIComponent(url.password), password);
  assert.throws(() => databaseUrl({}), /^Error: config-postgres-password-required$/);
  assert.throws(() => databaseUrl({ POSTGRES_PASSWORD: "x", POSTGRES_HOST: "a/b" }), /^Error: config-postgres-host-invalid$/);
});

test("AT3 PR20-r1: with-db-url passes DATABASE_URL to the command, drops the raw password, prints no value", () => {
  const password = "r1#/@:%-" + "z".repeat(12);
  const r = spawnSync(process.execPath, [`${root}deploy/with-db-url.mjs`, process.execPath, "-e",
    "const u=new URL(process.env.DATABASE_URL);process.stdout.write(JSON.stringify({pw:decodeURIComponent(u.password),raw:process.env.POSTGRES_PASSWORD??null}))"],
    { env: { PATH: process.env.PATH, POSTGRES_PASSWORD: password }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.pw, password);
  assert.equal(out.raw, null);
  const bad = spawnSync(process.execPath, [`${root}deploy/with-db-url.mjs`, "true"], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /config-postgres-password-required/);
});

test("AT4 PR20-r1: the worker's stop grace period covers the drain budget", () => {
  assert.equal(compose.services.worker.stop_grace_period, "60s");
});

// PR20-r2: an unset optional setting reaches the service as unset, not as an empty string.
test("AT3 PR20-r2: empty DEVOS_* settings are removed before the service starts; set ones are kept", () => {
  const env = childEnv({ PATH: "/bin", POSTGRES_PASSWORD: "x", DEVOS_SMTP_PORT: "", DEVOS_SMTP_SECURITY: "", DEVOS_SMTP_HOST: "smtp.example.com", DEVOS_COOKIE_SECURE: "1", OTHER: "" }, "postgresql://u@h/d");
  assert.equal("DEVOS_SMTP_PORT" in env, false);
  assert.equal("DEVOS_SMTP_SECURITY" in env, false);
  assert.equal(env.DEVOS_SMTP_HOST, "smtp.example.com");
  assert.equal(env.DEVOS_COOKIE_SECURE, "1");
  assert.equal(env.OTHER, "", "only DEVOS_* settings are normalised");
  assert.equal("POSTGRES_PASSWORD" in env, false);
  assert.equal(env.DATABASE_URL, "postgresql://u@h/d");
});

test("AT3 PR20-r2: every optional DEVOS_* setting in compose defaults to empty (= unset), never to a guessed value", () => {
  for (const s of ["api", "worker", "dashboard"]) {
    for (const [k, v] of Object.entries(compose.services[s].environment ?? {})) {
      if (!k.startsWith("DEVOS_") || k === "DEVOS_COOKIE_SECURE" || k === "DEVOS_TAILSCALE_SOCKET") continue;
      assert.match(String(v), /^\$\{[A-Z0-9_]+(:\?[^}]*|:-)\}$/, `${s}.${k}`);
    }
  }
});
