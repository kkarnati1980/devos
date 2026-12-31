// M3.4-c3-b-3c-2b: the installer against a temporary root. The commands are a fake host that keeps the accounts, the unit
// and the journal; the files, the links and the keys are real.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const { installReviewd, parseConfig } = await import("../dist/index.js");

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const top = mkdtempSync(join(tmpdir(), "ri-"));
after(() => rmSync(top, { recursive: true, force: true }));
const [A, B, C] = ["a", "b", "c"].map((x, i) => `${x.repeat(12)}-170000000${i}`);
const REVIEW = "root/.devos/review";
const put = (file, text, mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }); chmodSync(file, mode); };
let n = 0;

/** A host. `starts[id]` says what a start of that build does: the journal lines, and whether it ends by itself. */
function makeHost({ apparmor = "Y" } = {}) {
  const dir = join(top, `h${n += 1}`);
  const h = { dir, calls: [], groups: {}, users: {}, starts: {}, fail: null, invocation: 0, journal: {}, running: null, enabled: false, loaded: null };
  h.at = (p) => join(dir, p);
  for (const f of ["usr/sbin/nft", "usr/bin/flock", "usr/bin/git"]) put(h.at(f), "");
  for (const k of ["openai", "anthropic", "github"]) put(h.at(`${REVIEW}/keys/${k}`), "fake_value_0123456789\n", 0o600);
  mkdirSync(h.at("etc/systemd/system"), { recursive: true });
  mkdirSync(h.at("etc/apparmor.d"));
  if (apparmor !== null) put(h.at("sys/module/apparmor/parameters/enabled"), `${apparmor}\n`);
  h.build = (id) => {
    const b = h.at(`${REVIEW}/builds/${id}`);
    put(join(b, "codex/bin/codex"), id, 0o755);
    put(join(b, "codex/codex-resources/bwrap"), id, 0o700);
    put(join(b, "unit/devos-reviewd.service"), `unit of ${id}`);
    put(join(b, "unit/devos-review-codex.apparmor"), `profile of ${id}`);
    writeFileSync(join(b, "settings.json"), readFileSync(join(repo, "scripts/server/reviewd/settings.json")));
  };
  const hex = (i) => i.toString(16).padStart(32, "0");
  h.current = () => { try { return readlinkSync(h.at(`${REVIEW}/current`)); } catch { return null; } };
  h.proved = () => { try { return readlinkSync(h.at(`${REVIEW}/proved`)); } catch { return null; } };
  h.run = async (argv, ms) => {
    assert.ok(ms > 0 && ms <= 60_000, "every command has a limit");
    const c = argv.join(" ");
    h.calls.push(c);
    if (h.fail?.(c)) throw new Error("secret detail");
    const [cmd, a, b] = argv;
    if (cmd === "getent" && b === undefined) return Object.values(a === "group" ? h.groups : h.users).join("");
    if (cmd === "getent") { const v = (a === "group" ? h.groups : h.users)[b]; if (!v) throw new Error("2"); return v; }
    if (cmd === "groupadd") { h.groups[argv.at(-1)] = `${argv.at(-1)}:x:991:\n`; return ""; }
    if (cmd === "useradd") { h.users[argv.at(-1)] = `${argv.at(-1)}:x:992:993::/nonexistent:/usr/sbin/nologin\n`; return ""; }
    if (cmd === "cp" || cmd === "chmod") { assert.equal(spawnSync(cmd, argv.slice(1)).status, 0); return ""; }
    if (cmd === "apparmor_parser") return "";
    if (cmd === "journalctl") return h.journal[argv.at(-1).split("=")[1]] ?? "";
    assert.equal(cmd, "systemctl");
    if (a === "daemon-reload") { h.loaded = readFileSync(h.at("etc/systemd/system/devos-reviewd.service"), "utf8"); return ""; }
    if (a === "restart") {
      const id = h.current().slice(7);
      assert.equal(h.loaded, `unit of ${id}`, "the unit that starts is the build's own");
      const s = h.starts[id] ?? { lines: ['{"event":"review-listening"}'] };
      h.invocation += 1;
      h.journal[hex(h.invocation)] = `not json\n${s.lines.join("\n")}\n`;
      h.running = id;
      h.ends = s.ends ?? false;
      h.late = s.late;
      return "";
    }
    if (a === "show") {
      if (h.noInvocation) return "\n";
      if (h.ends && h.calls.at(-2).startsWith("journalctl")) { if (h.late) h.journal[hex(h.invocation)] = h.late; h.invocation += 1; }
      return `${hex(h.invocation)}\n`;
    }
    if (a === "stop") { h.running = null; return ""; }
    if (a === "enable") { assert.ok(h.proved(), "enabled only with a proved build"); h.enabled = true; return ""; }
    throw new Error(c);
  };
  h.install = (id, o = {}) => { h.build(id); return installReviewd({ id, host: dir, run: h.run, pollMs: 1, startMs: 200, ...o }); };
  h.state = () => ({ current: h.current(), proved: h.proved(), running: h.running, builds: readdirSync(h.at(`${REVIEW}/builds`)).sort(), codex: existsSync(h.at("opt/devos-review")) ? readdirSync(h.at("opt/devos-review")).sort() : [] });
  return h;
}
const serves = (id) => ({ current: `builds/${id}`, proved: `builds/${id}`, running: id, builds: [id], codex: [id] });
const refused = (p, reason, live) => assert.rejects(p, (e) => { assert.deepEqual([e.name, e.reason, e.live, e.message], ["InstallError", reason, live, `reviewd-install-${reason}`]); return true; });

test("a first install: accounts, Codex outside /root, the configuration in the build, the profile, then the switch", async () => {
  const h = makeHost();
  assert.deepEqual(await h.install(A), { socketGid: 991 });
  assert.deepEqual(h.state(), serves(A));
  assert.equal(h.enabled, true);
  const file = h.at(`${REVIEW}/builds/${A}/config.json`);
  const c = parseConfig(readFileSync(file, "utf8"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual([c.socket, c.root, c.codex.bin, c.codex.uid, c.codex.gid], ["/run/devos-review/review.sock", "/var/lib/devos-review", `/opt/devos-review/${A}/bin/codex`, 992, 993]);
  assert.deepEqual([c.codex.keyFile, c.opus.keyFile, c.github.tokenFile], ["openai", "anthropic", "github"].map((k) => `/root/.devos/review/keys/${k}`));
  assert.equal(statSync(h.at(`opt/devos-review/${A}/codex-resources/bwrap`)).mode & 0o777, 0o755);
  assert.equal(statSync(h.at(`${REVIEW}/lock`)).mode & 0o777, 0o700);
  assert.equal(readFileSync(h.at("etc/apparmor.d/devos-review-codex"), "utf8"), `profile of ${A}`);
  // Nothing half-written is left, and the profile is loaded before the service starts.
  assert.deepEqual([...readdirSync(h.at("etc/systemd/system")), ...readdirSync(h.at("etc/apparmor.d"))], ["devos-reviewd.service", "devos-review-codex"]);
  const at = (s) => h.calls.findIndex((x) => x.startsWith(s));
  assert.ok(at("apparmor_parser") !== -1 && at("apparmor_parser") < at("systemctl"));
});

test("an upgrade replaces the build and removes the old one; the accounts are made once", async () => {
  const h = makeHost();
  await h.install(A);
  h.build(C); // left by a run that died before its switch
  await h.install(B);
  assert.deepEqual(h.state(), serves(B));
  assert.equal(h.calls.filter((c) => /^(useradd|groupadd)/.test(c)).length, 2);
});

test("a new build that does not prove itself is undone: the last proved build runs again, with its own unit", async () => {
  for (const [start, reason] of [
    [{ lines: ['{"event":"review-start-failed","reason":"sandbox"}'] }, "start-sandbox"],
    [{ lines: ['{"event":"review-start-failed","reason":"../x"}'] }, "start-unknown"],
    [{ lines: [] }, "start-timeout"],
    [{ lines: ['{"event":"review"}'], ends: true }, "start"],
    [{ lines: [], ends: true, late: '{"event":"review-listening"}' }, "start"], // listened, and was already replaced when seen
  ]) {
    const h = makeHost();
    await h.install(A);
    h.starts[B] = start;
    await refused(h.install(B), reason, "previous");
    assert.deepEqual(h.state(), serves(A), reason);
    assert.equal(h.loaded, `unit of ${A}`);
    assert.equal(readFileSync(h.at("etc/apparmor.d/devos-review-codex"), "utf8"), `profile of ${A}`);
    assert.match(h.calls.filter((c) => c.startsWith("apparmor_parser")).at(-1), new RegExp(A), "the proved build runs under its own profile");
  }
  const h = makeHost();
  await h.install(A);
  let once = true;
  h.fail = (c) => c.startsWith("systemctl restart") && once && !(once = false);
  await refused(h.install(B), "switch", "previous");
  assert.deepEqual(h.state(), serves(A));
  // The way back does not stop at its profile, so the proved build runs again; but with its profile not put back, what runs
  // is not "previous" (Codex PR566-r1): it is unknown, and nothing is removed.
  h.starts[B] = { lines: [] };
  h.fail = (c) => c.startsWith("apparmor_parser") && c.includes(A);
  await refused(h.install(B), "start-timeout", "unknown");
  assert.deepEqual(h.state(), { ...serves(A), builds: [A, B], codex: [A, B] });
});

test("Codex PR566-r1: a way back that fails keeps every build that may still run, its Codex too", async () => {
  const h = makeHost();
  await h.install(A);
  h.starts[B] = { lines: [] }; // B starts, never says it listens
  let restarts = 0;
  h.fail = (c) => c.startsWith("systemctl restart") && (restarts += 1) === 2; // the restart of A on the way back
  await refused(h.install(B), "start-timeout", "unknown");
  const s = h.state();
  assert.equal(s.running, B, "B is what still runs");
  assert.deepEqual([s.builds, s.codex], [[A, B], [A, B]], "neither B nor its Codex is removed");
  // The next install that settles removes what neither link names.
  h.fail = null;
  h.starts[B] = undefined;
  await h.install(C);
  assert.deepEqual(h.state(), serves(C));
});

test("pre-review PR566-r2: a later run that fails before its switch removes only its own build, never one that may run", async () => {
  const h = makeHost();
  await h.install(A);
  h.starts[B] = { lines: [] };
  let restarts = 0;
  h.fail = (c) => c.startsWith("systemctl restart") && (restarts += 1) === 2;
  await refused(h.install(B), "start-timeout", "unknown");
  // The re-run as C fails before its switch: it settled nothing, so B, which still runs, keeps its files and its Codex.
  h.fail = null;
  rmSync(h.at(`${REVIEW}/keys/openai`));
  await refused(h.install(C), "key-openai", "unchanged");
  const s = h.state();
  assert.equal(s.running, B);
  assert.deepEqual([s.builds, s.codex], [[A, B], [A, B]], "B and its Codex are kept; C's own build is gone");
});

test("a record that fails reports unknown and removes nothing", async () => {
  const h = makeHost();
  await h.install(A);
  h.fail = (c) => c.startsWith("systemctl enable");
  await refused(h.install(B), "record", "unknown");
  const s = h.state();
  assert.deepEqual([s.builds, s.codex], [[A, B], [A, B]]);
});

test("a first build that does not prove itself leaves nothing running and nothing that starts at boot", async () => {
  const h = makeHost();
  h.starts[A] = { lines: ['{"event":"review-start-failed","reason":"sandbox"}'] };
  await refused(h.install(A), "start-sandbox", "none");
  assert.deepEqual(h.state(), { current: null, proved: null, running: null, builds: [], codex: [] });
  assert.equal(h.enabled, false);
  h.noInvocation = true; // systemd names no start: nothing can be proved
  h.starts[B] = undefined;
  await refused(h.install(B), "start", "none");
  h.noInvocation = false;
  // When the way back fails too, the installer says that it does not know.
  h.fail = (c) => c.startsWith("systemctl stop");
  await refused(h.install(A), "start-sandbox", "unknown");
});

test("a run that died right after its switch is settled by the next one", async () => {
  const h = makeHost();
  await h.install(A);
  h.build(B);
  rmSync(h.at(`${REVIEW}/current`));
  symlinkSync(`builds/${B}`, h.at(`${REVIEW}/current`)); // switched, never proved
  // One that fails before its switch keeps both: what runs, and what can be gone back to.
  h.fail = (c) => c.startsWith("cp ");
  await refused(h.install(C), "codex", "unchanged");
  assert.deepEqual([h.state().builds, h.state().codex], [[A, B], [A]]);
  h.fail = null;
  h.starts[C] = { lines: [] };
  await refused(h.install(C), "start-timeout", "previous");
  assert.deepEqual(h.state(), serves(A), "back to the proved build, not to the one that was only switched to");
});

test("whatever fails before the switch leaves the running service as it was, and no detail is said", async () => {
  const key = (k, text, mode) => (h) => put(h.at(`${REVIEW}/keys/${k}`), text, mode);
  for (const [reason, spoil] of [
    ["missing-nft", (h) => rmSync(h.at("usr/sbin/nft"))],
    ["key-openai", (h) => rmSync(h.at(`${REVIEW}/keys/openai`))],
    ["key-anthropic", key("anthropic", "fake_value_0123456789", 0o644)],
    ["key-github", key("github", "\n", 0o600)],
    ["key-github", key("github", "not a token of any kind\n", 0o600)],
    ["key-openai", key("openai", "two words are no key\n", 0o600)],
    ["accounts", (h) => { h.users = {}; h.fail = (c) => c.startsWith("useradd"); }],
    ["accounts", (h) => { h.fail = (c) => c.startsWith("getent passwd"); }],
    ["config", (h) => { h.users["devos-reviewer"] = "devos-reviewer:x:0:0::/:/bin/sh\n"; }],
    ["codex", (h) => { h.fail = (c) => c.startsWith("cp "); }],
    ["apparmor", (h) => { h.fail = (c) => c.startsWith("apparmor_parser"); }],
    ["links", (h) => { rmSync(h.at(`${REVIEW}/proved`)); symlinkSync("/etc", h.at(`${REVIEW}/proved`)); }],
  ]) {
    const h = makeHost();
    await h.install(A);
    spoil(h);
    h.calls.length = 0;
    await refused(h.install(B), reason, "unchanged");
    assert.equal(h.calls.filter((c) => c.startsWith("systemctl")).length, 0, reason);
    // A lookup that fails is not an account that is missing.
    if (h.users["devos-reviewer"]) assert.equal(h.calls.filter((c) => c.startsWith("useradd")).length, 0, reason);
    assert.deepEqual([h.current(), h.running, h.loaded], [`builds/${A}`, A, `unit of ${A}`], reason);
    assert.ok(h.state().builds.includes(A), reason);
    if (reason !== "links") assert.deepEqual([h.state().builds, h.state().codex], [[A], [A]], reason);
  }
});

test("a host without AppArmor skips the profile", async () => {
  for (const apparmor of [null, "N"]) {
    const h = makeHost({ apparmor });
    await h.install(A);
    assert.ok(!h.calls.some((c) => c.startsWith("apparmor")));
    assert.ok(!existsSync(h.at("etc/apparmor.d/devos-review-codex")));
  }
});

test("only a build's own name is installed", async () => {
  for (const id of ["..", "current", `${A}/x`, ""]) await refused(installReviewd({ id, host: join(top, "none"), run: async () => assert.fail("ran") }), "build", "unchanged");
});
