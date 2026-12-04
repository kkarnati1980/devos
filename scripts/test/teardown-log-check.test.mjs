// DEVOS-284 follow-up (docs/modules/server-agent.md "teardown-log.sh"): the teardown-log server check against a fake
// `docker` on PATH. AT-TL1 skipped without docker / container; AT-TL2 keeps only fixed-shape teardown lines, rebuilt;
// AT-TL3 drops anything else (free text, secrets, bad ids) and counts it, and shows a code or reason that is not on the
// exact list (or in the exact stopReason grammar) as `?`; AT-TL4 shows only the newest 15; AT-TL5 fails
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
// A distinct timestamp per record (the codes are an exact list now, so records are told apart by time).
const tsN = (i) => new Date(Date.UTC(2026, 11, 4, 12, 0, 0) + i * 1000).toISOString();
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
  const many = Array.from({ length: 40 }, (_, i) => ({ ts: tsN(i), level: "info", msg: "teardown-purge-skipped", code: "purge-running" }));
  const r = run(many);
  assert.equal(r.code, 0);
  const out = r.out.trim().split("\n");
  assert.equal(out.length, 2 + 15);
  assert.equal(out[2], `${tsN(25)} teardown-purge-skipped code=purge-running`);
  assert.equal(out[out.length - 1], `${tsN(39)} teardown-purge-skipped code=purge-running`);
  assert.match(out[0], /40 line\(s\) kept/);
});

test("AT-TL5: a docker failure is a failure (1), not a pass", () => {
  assert.equal(run([], { FAKE_PS_RC: "1" }).code, 1);
  const r = run([{ ts, msg: "teardown-purged" }], { FAKE_LOGS_RC: "1" });
  assert.equal(r.code, 1);
  assert.match(r.out, /could not be read/);
  assert.equal(run([], { FAKE_PS: "NOT-AN-ID" }).code, 1);
});

test("AT-TL1 (Codex PR336-r5): without a running API container the check is skipped (3) even when jq is missing", () => {
  const r = run([], { FAKE_PS: "" }, { jq: false });
  assert.equal(r.code, 3, r.out);
  assert.match(r.out, /^skipped: no running DevOS API container/);
});

test("AT-TL5: jq missing is a failure (1)", () => {
  const r = run([], {}, { jq: false });
  assert.equal(r.code, 1);
  assert.match(r.out, /jq is not installed/);
});

test("AT-TL5: a log over the byte cap is read cut short (exit 0, reported), not failed", () => {
  const many = Array.from({ length: 3000 }, (_, i) => ({ ts: tsN(i), level: "info", msg: "teardown-purge-skipped", code: "purge-running" }));
  const r = run(many, { TEARDOWN_LOG_MAX_BYTES: "4096" });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /read cut short: only the newest 4096 bytes/);
  assert.ok(r.out.endsWith(`${tsN(2999)} teardown-purge-skipped code=purge-running\n`), r.out);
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
  const many = Array.from({ length: 2100 }, (_, i) => ({ ts: tsN(i), level: "info", msg: "teardown-purge-skipped", code: "purge-running" }));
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

// The same extraction the allow-list was built from (design note "exact allow-list"): every fixed code literal in the
// teardown, approvals, Linear and provision sources, the TeardownErrorCode union, and the teardown msg literals.
function sourceCodes() {
  const dir = join(root, "apps/api/src");
  const files = readdirSync(dir).filter((f) => /^(teardown.*|runtime|approvals|linear-.*|provision-.*)\.ts$/.test(f) && !/\.(spec|test)\.ts$/.test(f));
  const src = files.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  const codes = new Set();
  // Every quoted literal in a `code:` / `refused:` / `off:` value, ternary branches included (pre-review: `project-missing`).
  for (const m of src.matchAll(/\b(?:code|refused|off): ([^,}\n]{1,200})/g)) {
    for (const q of m[1].matchAll(/"([a-z][a-z0-9_-]{1,60})"/g)) codes.add(q[1]);
  }
  for (const m of src.matchAll(/step\("([a-z][a-z0-9_-]{1,60})"/g)) codes.add(m[1]);
  const td = readFileSync(join(root, "packages/teardown/src/teardown.ts"), "utf8");
  for (const m of /TeardownErrorCode =([\s\S]*?);/.exec(td)[1].matchAll(/"([a-z_]+)"/g)) codes.add(m[1]);
  const msgLits = new Set([...src.matchAll(/msg: (?:[a-z.]+ \? )?"(teardown-[a-z-]+|linear-teardown-off)"(?: : "(teardown-[a-z-]+)")?/g)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
  return { codes: [...codes], msgs: [...msgLits] };
}

test("AT-TL2: every fixed code and msg in the API sources is on the exact list (printed whole)", () => {
  const { codes, msgs } = sourceCodes();
  assert.ok(codes.length > 60 && msgs.length > 15, `found ${codes.length} codes, ${msgs.length} msgs`);
  const recs = [...codes.map((c) => ({ msg: "teardown-purge-stopped", code: c })), ...msgs.map((m) => ({ msg: m }))];
  for (let i = 0; i < recs.length; i += 15) {
    const part = recs.slice(i, i + 15);
    const r = run(part.map((x, k) => ({ ts: tsN(k), level: "warn", ...x })));
    assert.match(r.out, /, 0 dropped/, r.out);
    for (const [k, x] of part.entries()) {
      const want = `${tsN(k)} ${x.msg}${x.code ? ` code=${x.code}` : ""}\n`;
      assert.ok(r.out.includes(want), `${want.trim()} not printed whole:\n${r.out}`);
    }
  }
});

test("AT-TL3 (Codex PR336-r3): a value made of allowed words is not on the list, so it is shown as ?", () => {
  const r = run([
    { ts: tsN(0), level: "warn", msg: "teardown-purge-stopped", code: "secret-key-found-in-environment" },
    { ts: tsN(1), level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: "secret-key-found-in-environment" },
    { ts: tsN(2), level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: "delete:linear/project:secret-key-found" },
    { ts: tsN(3), level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: "delete:linear/secret-key:provider" },
    { ts: tsN(4), level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason: "delete:linear/project:linear-project-trash:graphql-secret-key" },
    { ts: tsN(5), level: "warn", msg: "teardown-purge-stopped", code: "provider_error-x" },
    { ts: tsN(6), level: "warn", msg: "teardown-secret-key-found", code: "provider_error" },
  ]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /6 line\(s\) kept, 1 dropped/);
  assert.doesNotMatch(r.out, /secret|key-found|error-x/);
  assert.match(r.out, new RegExp(`${tsN(0)} teardown-purge-stopped code=\\?\\n`));
  for (const k of [1, 2, 3, 4]) assert.match(r.out, new RegExp(`${tsN(k)} teardown-purge-stopped code=provider_error reason=\\?\\n`));
});

test("AT-TL2: every reason form stopReason produces is printed whole", () => {
  const ok = [
    "lookup", "delete:github/repo", "archive:coolify/application:timeout", "delete:coolify/app", "delete:coolify/app:timeout",
    "delete:provider", "archive:linear/project:http-403", "delete:vault/secret:no-token",
    "restore:coolify/inventory:project:network", "delete:github/repo:http-403", "delete:coolify/project:provider",
    "lookup:linear/project:linear-project-lookup", "delete:linear/project:linear-project-trash:refused",
    "lookup:linear/milestone:linear-leftover-scan:graphql-nocode", "archive:linear/project:linear-project-complete:http-502",
    LONG, "restore:linear/project:linear-project-restart:http-429-graphql-ratelimited",
  ];
  for (let i = 0; i < ok.length; i += 15) {
    const part = ok.slice(i, i + 15);
    const r = run(part.map((reason, k) => ({ ts: tsN(k), level: "warn", msg: "teardown-purge-stopped", code: "provider_error", reason })));
    assert.equal(r.code, 0, r.out);
    for (const [k, reason] of part.entries()) assert.ok(r.out.includes(`${tsN(k)} teardown-purge-stopped code=provider_error reason=${reason}\n`), `${reason}:\n${r.out}`);
  }
});

test("AT-TL2: the reason grammar's stages, Linear calls and GraphQL codes match teardown-sweep.ts", () => {
  const sweep = readFileSync(join(root, "apps/api/src/teardown-sweep.ts"), "utf8");
  const script = readFileSync(CHECK, "utf8");
  const arr = (name) => [...new RegExp(`(?:const|export const) ${name}(?::[^=]+)? = \\[([\\s\\S]*?)\\]`).exec(sweep)[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const stages = arr("STOP_STAGES"), calls = arr("LINEAR_CALLS"), gql = arr("LINEAR_DETAIL_CODES");
  assert.deepEqual(stages, ["lookup", "archive", "restore", "delete"]);
  assert.ok(script.includes(`def where: "(${stages.join("|")})`), "stages differ");
  assert.ok(script.includes(`def call: "(${calls.map((c) => c.replace(" ", "-")).join("|")})"`), "Linear calls differ");
  const slugs = ["other", "nocode", ...gql.map((c) => c.toLowerCase().replace(/_/g, "-"))].sort();
  const got = /def gql: "graphql-\(([^)]+)\)"/.exec(script)[1].split("|").sort();
  assert.deepEqual(got, slugs);
  assert.match(sweep, /failed \\\(\(network\|timeout\|http\|bad-response\|no-token\)\\\)/);
  assert.ok(script.includes("(network|timeout|http|bad-response|no-token|provider|"), "retry codes differ");
});

test("AT-TL2 (Codex PR336-r3): a later record that only nests api-started never hides the real start record", () => {
  const r = run([
    { ts: tsN(0), level: "info", msg: "api-started", teardownSweep: true, linearSync: true },
    { ts: tsN(1), level: "info", msg: "other", detail: { msg: "api-started" } },
    `{"ts":"${tsN(2)}","msg":"other","note":"\\"msg\\":\\"api-started\\""}`,
  ]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`api-started: ${tsN(0)} teardownSweep=true linearSync=true`));
});

test("AT-TL3 (Codex PR336-r3): a valid start record with no teardown lines counts nothing as dropped", () => {
  const r = run([{ ts, level: "info", msg: "api-started", teardownSweep: false, linearSync: true }]);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out.split("\n")[0], "teardown log of the running API container: 0 line(s) kept, 0 dropped (unexpected shape)");
  assert.match(r.out, /teardownSweep=false linearSync=true/);
});
