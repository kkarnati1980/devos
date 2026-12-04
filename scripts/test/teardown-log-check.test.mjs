// DEVOS-284 follow-up (docs/modules/server-agent.md "teardown-log.sh"): the teardown-log server check against a fake
// `docker` on PATH. AT-TL1 skipped without docker / container; AT-TL2 keeps only fixed-shape teardown lines, rebuilt;
// AT-TL3 drops anything else (free text, secrets, bad ids) and counts it; AT-TL4 shows only the newest 15; AT-TL5 fails
// when docker or jq fails, and a log over the byte cap is cut short, not failed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, symlinkSync, existsSync, chmodSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../", import.meta.url).pathname;
const CHECK = join(root, "scripts/server/checks/teardown-log.sh");
const ID = "abcdef012345";
const P = "5d245990-9221-4e50-ae31-dca84bc8c791";
const A = "a1c2755e-1111-4222-8333-444455556666";

const FAKE = `#!/usr/bin/env bash
case "$1" in
  ps) [[ -n "\${FAKE_PS:-}" ]] && echo "$FAKE_PS"; exit "\${FAKE_PS_RC:-0}" ;;
  logs) echo "stderr noise" >&2; [[ -n "\${FAKE_LOGS_RC:-}" ]] && exit "$FAKE_LOGS_RC"; exec cat "$FAKE_DIR/log.txt" ;;
esac
exit 0
`;

function run(lines, env = {}, { docker = true, jq = true, extra = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tl-"));
  for (const tool of ["bash", "sed", "grep", "head", "tail", "timeout", "tr", "cat", "wc", "mktemp", "rm", ...(jq ? ["jq"] : [])]) {
    for (const d of ["/usr/bin", "/bin", "/usr/local/bin"]) if (existsSync(join(d, tool))) { try { symlinkSync(join(d, tool), join(dir, tool)); } catch {} break; }
  }
  if (docker) { writeFileSync(join(dir, "docker"), FAKE); chmodSync(join(dir, "docker"), 0o755); }
  if (extra) symlinkSync(join(extra, "jq"), join(dir, "jq"));
  writeFileSync(join(dir, "log.txt"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + (lines.length ? "\n" : ""));
  const r = spawnSync(join(dir, "bash"), [CHECK], { env: { PATH: dir, FAKE_DIR: dir, FAKE_PS: ID, ...env }, encoding: "utf8", timeout: 30_000 });
  return { code: r.status, out: r.stdout + r.stderr };
}

const ts = "2026-12-04T12:44:01.123Z";
// A real `stopReason` output of 89 characters (stage, provider/kind, Linear call, http status and GraphQL slug).
const LONG = "archive:linear/project:linear-project-complete:http-400-graphql-graphql-validation-failed";

test("AT-TL1: skipped (3) without docker or without a running API container", () => {
  assert.equal(run([], {}, { docker: false }).code, 3);
  const r = run([], { FAKE_PS: "" });
  assert.equal(r.code, 3);
  assert.match(r.out, /^skipped: no running DevOS API container/);
});

test("AT-TL2: fixed-shape teardown lines are kept and rebuilt, with the newest api-started flags", () => {
  const r = run([
    { ts, level: "info", msg: "api-started", port: 3001, teardownSweep: true, linearSync: true },
    { ts, level: "info", msg: "unrelated-line", code: "x" },
    { ts, level: "warn", msg: "teardown-purge-stopped", projectId: P, approvalId: A, code: "provider_error", reason: LONG },
    { ts, level: "warn", msg: "teardown-sweep-off", code: "linear-sync-disabled" },
    { ts, level: "warn", msg: "linear-teardown-off", code: "linear-sync-not-loaded" },
  ]);
  assert.equal(r.code, 0, r.out);
  const out = r.out.trim().split("\n");
  assert.equal(out[0], "teardown log of the running API container: 3 line(s) kept, 0 dropped (unexpected shape)");
  assert.equal(out[1], `api-started: ${ts} teardownSweep=true linearSync=true`);
  assert.equal(out[2], `${ts} teardown-purge-stopped code=provider_error reason=${LONG} project=5d245990 approval=a1c2755e`);
  assert.equal(out[3], `${ts} teardown-sweep-off code=linear-sync-disabled`);
  assert.equal(out[4], `${ts} linear-teardown-off code=linear-sync-not-loaded`);
  assert.doesNotMatch(r.out, /stderr noise|unrelated/);
});

test("AT-TL3: a line with free text, an extra-shaped field or a bad id is dropped and counted, never printed", () => {
  const secret = "lin_api_SECRETSECRET";
  const r = run([
    { ts, level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: `has spaces ${secret}` },
    { ts, level: "warn", msg: "teardown-purge-stopped", code: "provider_error", projectId: "not-a-uuid" },
    { ts: "yesterday", level: "warn", msg: "teardown-purged" },
    `{"ts":"${ts}","msg":"teardown-purged","code":"${secret.toLowerCase()} x"}`,
    `not json "msg":"teardown-purged"`,
    { ts, level: "info", msg: "api-started", teardownSweep: "yes", linearSync: true },
  ]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /0 line\(s\) kept, 5 dropped/);
  assert.match(r.out, /api-started: present but with an unexpected shape/);
  assert.doesNotMatch(r.out, /SECRET|secret|has spaces|not-a-uuid/);
});

test("AT-TL4: only the newest lines are shown (bounded under the agent's 20-line comment)", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ ts, level: "info", msg: "teardown-purge-skipped", code: `http-${100 + (i % 500)}` }));
  const r = run(many);
  assert.equal(r.code, 0);
  const out = r.out.trim().split("\n");
  assert.equal(out.length, 2 + 15);
  assert.match(out[out.length - 1], /code=http-139$/);
  assert.match(out[0], /40 line\(s\) kept/);
});

test("AT-TL5: a docker failure is a failure (1), not a pass", () => {
  assert.equal(run([], { FAKE_PS_RC: "1" }).code, 1);
  const r = run([{ ts, msg: "teardown-purged" }], { FAKE_LOGS_RC: "1" });
  assert.equal(r.code, 1);
  assert.match(r.out, /could not be read/);
  assert.equal(run([], { FAKE_PS: "NOT-AN-ID" }).code, 1);
});

test("AT-TL5: jq missing is a failure (1)", () => {
  const r = run([], {}, { jq: false });
  assert.equal(r.code, 1);
  assert.match(r.out, /jq is not installed/);
});

test("AT-TL5: a log over the byte cap is read cut short (exit 0, reported), not failed", () => {
  const many = Array.from({ length: 3000 }, (_, i) => ({ ts, level: "info", msg: "teardown-purge-skipped", code: `http-${100 + (i % 500)}` }));
  const r = run(many, { TEARDOWN_LOG_MAX_BYTES: "4096" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /read cut short: only the newest 4096 bytes/);
  assert.match(r.out, /code=http-599\n?$/);
  const kept = Number(/: (\d+) line\(s\) kept/.exec(r.out)[1]);
  assert.ok(kept > 0 && kept < 3000, r.out);
});

test("AT-TL5: a docker logs timeout (124) or a jq failure at run time is a failure (1)", () => {
  assert.equal(run([{ ts, msg: "teardown-purged" }], { FAKE_LOGS_RC: "124" }).code, 1);
  const dir = mkdtempSync(join(tmpdir(), "tl-jq-"));
  // A jq that always fails, linked into the run() bin in place of the real one.
  writeFileSync(join(dir, "jq"), "#!/usr/bin/env bash\nexit 5\n"); chmodSync(join(dir, "jq"), 0o755);
  const r = run([{ ts, msg: "teardown-purged" }], {}, { jq: false, extra: dir });
  assert.equal(r.code, 1);
  assert.match(r.out, /jq failed \(exit 5\)/);
});

test("AT-TL3: a token-shaped or free-text value (no spaces, any prefix) is shown as ?, never printed; the line stays", () => {
  const tok = "lin_api_" + "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
  const r = run([
    { ts, level: "warn", msg: "teardown-purge-stopped", code: tok },
    { ts, level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: `delete:linear/project:${tok}` },
    { ts, level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: "delete:linear/project:abcdefghijklmnopqrstuvwxyz" },
  ]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /3 line\(s\) kept, 0 dropped/);
  assert.match(r.out, /teardown-purge-stopped code=\?\n/);
  assert.match(r.out, /teardown-purge-stopped code=provider_error reason=\?\n/);
  assert.doesNotMatch(r.out, /lin_api|a1b2c3|abcdefghijklmnopq/);
});

test("AT-TL2/TL4: the newest api-started line and every valid line are kept, however many rejected records come after", () => {
  const many = Array.from({ length: 2100 }, (_, i) => ({ ts, level: "info", msg: "teardown-purge-skipped", code: `http-${100 + (i % 500)}` }));
  const r = run([{ ts, level: "info", msg: "api-started", teardownSweep: true, linearSync: false }, ...many]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /api-started: [^ ]+ teardownSweep=true linearSync=false/);
  assert.match(r.out, /2100 line\(s\) kept/);
});

test("AT-TL4: 3,000 rejected records after a valid stop never hide it", () => {
  const bad = Array.from({ length: 3000 }, () => ({ ts, level: "warn", msg: "teardown-purge-stopped", projectId: "not-a-uuid" }));
  const r = run([{ ts, level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: LONG }, ...bad]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 line\(s\) kept, 3000 dropped/);
  assert.match(r.out, /teardown-purge-stopped code=provider_error reason=archive:linear\/project/);
});

test("AT-TL2: every fixed code and msg in the teardown and Linear teardown sources is in the vocabulary (printed whole)", () => {
  const dir = join(root, "apps/api/src");
  const src = readdirSync(dir).filter((f) => /^teardown.*\.ts$|^linear-sync-runtime\.ts$/.test(f)).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  const codes = [...new Set([...src.matchAll(/(?:code|off|msg): "([a-z0-9_:/.-]+)"/g)].map((m) => m[1]))];
  assert.ok(codes.length > 20, `found ${codes.length}`);
  for (let i = 0; i < codes.length; i += 15) {
    const part = codes.slice(i, i + 15);
    const r = run(part.map((c) => ({ ts, level: "warn", msg: "teardown-purge-stopped", code: c })));
    for (const c of part) assert.ok(r.out.includes(` code=${c}\n`), `${c} not printed whole:\n${r.out}`);
  }
});
