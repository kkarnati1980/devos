// M3.4-c3-b-3c-2b (docs/modules/M3.4.md, design note "The installer changes nothing live before the switch"): puts one
// build on the host. Every step before the switch writes to new names or is the same each time it is done, so an
// interruption there leaves the running service as it was. Run from the new build itself, by root, under the install lock.
import { lstat, mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isToken, parseConfig, readSecret } from "./config.js";
import { isKey } from "./keys.js";
import { runProcess } from "./process.js";

/** Runs one command to its end and gives its stdout. It throws for anything but exit 0 within the time. */
export type Run = (argv: readonly string[], timeoutMs: number) => Promise<string>;
export interface InstallOptions {
  /** The new build's name under `builds`. */
  id: string;
  /** Tests only: the directory that stands for `/`. */
  host?: string;
  run?: Run;
  /** How long a start may take to prove itself and listen. The sandbox proof alone may take 30 s. */
  startMs?: number;
  pollMs?: number;
}
/** `live` is what runs after a failure: what ran before, nothing, or not known. */
export type Live = "unchanged" | "previous" | "none" | "unknown";
/** A fixed word, never a command's output or a file's content. */
export class InstallError extends Error {
  constructor(readonly reason: string, readonly live: Live = "unchanged") { super(`reviewd-install-${reason}`); this.name = "InstallError"; }
}

export const BUILD_ID = /^[0-9a-f]{12}-[0-9]{10}$/;
export const UNIT = "devos-reviewd.service";
const MODEL_USER = "devos-reviewer";
const SOCKET_GROUP = "devos-review";
const PROFILE = "devos-review-codex";
const STEP_MS = 60_000;
const SECRETS = ["openai", "anthropic", "github"] as const;

const hostRun: Run = async (argv, timeoutMs) => {
  const r = await runProcess(argv[0]!, argv.slice(1), {
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C.UTF-8" }, cwd: "/", signal: new AbortController().signal, timeoutMs, maxBytes: 4_000_000,
  });
  if (r.end !== "exit" || r.code !== 0) throw new Error("command-failed");
  return r.stdout.toString("utf8");
};
const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

/** Replaces a file in one step. The dot keeps systemd and AppArmor from reading a half-written one. */
async function place(file: string, text: string, mode: number): Promise<void> {
  const tmp = join(dirname(file), `.${basename(file)}.new`);
  await rm(tmp, { force: true });
  await writeFile(tmp, text, { mode });
  await rename(tmp, file);
}

/** Installs the build and returns the socket group's id, which the API's worker joins. Any failure is an `InstallError`. */
export async function installReviewd(o: InstallOptions): Promise<{ socketGid: number }> {
  if (!BUILD_ID.test(o.id)) throw new InstallError("build");
  const at = (p: string): string => join(o.host ?? "/", p);
  const run = o.run ?? hostRun;
  const root = at("/root/.devos/review");
  const build = join(root, "builds", o.id);
  const codexRoot = at("/opt/devos-review");
  const step = async <T>(reason: string, fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { throw e instanceof InstallError ? e : new InstallError(reason); }
  };
  /** The build a link names; null when there is no link. Anything else there is an error. */
  const target = async (link: "current" | "proved"): Promise<string | null> => {
    let t: string;
    try { t = await readlink(join(root, link)); } catch (e) { if (code(e) === "ENOENT") return null; throw e; }
    const id = t.startsWith("builds/") ? t.slice(7) : "";
    if (!BUILD_ID.test(id)) throw new Error("link");
    return id;
  };
  const point = async (link: "current" | "proved", id: string): Promise<void> => {
    const tmp = join(root, `.${link}.new`);
    await rm(tmp, { force: true });
    await symlink(`builds/${id}`, tmp);
    await rename(tmp, join(root, link));
  };

  /** The one step that touches what runs: this build's link and unit, and a restart. */
  const activate = async (id: string): Promise<void> => {
    await point("current", id);
    await place(at(`/etc/systemd/system/${UNIT}`), await readFile(join(root, "builds", id, "unit", UNIT), "utf8"), 0o644);
    await run(["systemctl", "daemon-reload"], STEP_MS);
    await run(["systemctl", "restart", UNIT], STEP_MS);
    await listening();
  };
  /** Waits until the start made just now says that it listens. A later start of the same unit is not that start. */
  const listening = async (): Promise<void> => {
    const invocation = async (): Promise<string> => (await run(["systemctl", "show", "--property=InvocationID", "--value", UNIT], STEP_MS)).trim();
    const id = await invocation();
    if (!/^[0-9a-f]{32}$/.test(id)) throw new InstallError("start");
    const until = performance.now() + (o.startMs ?? 90_000);
    for (;;) {
      // Asked before the log is read, so a start that ended has its last line in what is read next.
      const same = (await invocation()) === id;
      for (const line of (await run(["journalctl", "--no-pager", "--quiet", "--output=cat", `_SYSTEMD_INVOCATION_ID=${id}`], STEP_MS)).split("\n")) {
        let l = null as { event?: unknown; reason?: unknown } | null;
        try { l = JSON.parse(line) as typeof l; } catch { /* not a line of the service */ }
        if (l?.event === "review-start-failed") throw new InstallError(`start-${typeof l.reason === "string" && /^[a-z]{1,20}$/.test(l.reason) ? l.reason : "unknown"}`);
        if (same && l?.event === "review-listening") return;
      }
      if (!same) throw new InstallError("start");
      if (performance.now() > until) throw new InstallError("start-timeout");
      await new Promise((r) => setTimeout(r, o.pollMs ?? 1_000));
    }
  };

  /** Removes every build that neither link names, its Codex too. Best effort: what is left is removed by the next run. */
  const prune = async (): Promise<void> => {
    try {
      const keep = [await target("current"), await target("proved")];
      for (const dir of [join(root, "builds"), codexRoot]) {
        for (const name of await readdir(dir).catch(() => [])) if (BUILD_ID.test(name) && !keep.includes(name)) await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
      }
    } catch { /* a link that cannot be read: nothing is removed */ }
  };

  // Builds are pruned only by a run that settled what runs (Codex PR566-r1, pre-review r2): it switched and proved its
  // build, or its way back ended "previous" or "none". A run that fails before its switch settled nothing, so it removes
  // only its own build (never started); an "unknown" run removes nothing, and a build that may still run keeps its Codex.
  let settled = false;
  let switched = false;
  try {
    const before = await step("links", async () => { await target("current"); return target("proved"); });
    const socketGid = await step("prepare", prepare);
    switched = true;
    try { await activate(o.id); } catch (e) {
      const reason = e instanceof InstallError ? e.reason : "switch";
      const live = await back(before);
      settled = live === "previous" || live === "none";
      throw new InstallError(reason, live);
    }
    // The order matters: a host boots the service only once a proved build is recorded.
    await step("record", async () => { await point("proved", o.id); await run(["systemctl", "enable", UNIT], STEP_MS); }).catch(() => { throw new InstallError("record", "unknown"); });
    settled = true;
    return { socketGid };
  } finally {
    if (settled) await prune();
    else if (!switched) await dropOwn();
  }

  /** This run's own build, before its switch: never started, so removed unless a link names it (a re-run of a proved id). */
  async function dropOwn(): Promise<void> {
    try {
      const keep = [await target("current"), await target("proved")];
      if (!keep.includes(o.id)) for (const dir of [join(root, "builds"), codexRoot]) await rm(join(dir, o.id), { recursive: true, force: true }).catch(() => {});
    } catch { /* a link that cannot be read: nothing is removed */ }
  }

  /** The build's AppArmor profile, loaded now and kept for the next boot. A host without AppArmor needs none: the proof at the start has the last word. */
  async function profile(id: string): Promise<void> {
    const on = await readFile(at("/sys/module/apparmor/parameters/enabled"), "utf8").catch((e: unknown) => { if (code(e) === "ENOENT") return "N"; throw e; });
    if (on.trim() !== "Y") return;
    const file = join(root, "builds", id, "unit", `${PROFILE}.apparmor`);
    await run(["apparmor_parser", "--replace", "--skip-cache", file], STEP_MS);
    await place(at(`/etc/apparmor.d/${PROFILE}`), await readFile(file, "utf8"), 0o644);
  }

  /**
   * Back to the last proved build, proved again; without one, nothing runs. "previous" means its unit and its AppArmor
   * profile are both back (Codex PR566-r1): when the profile cannot be put back, the build is still started, so reviews
   * go on under whatever profile is loaded, but what runs is reported as unknown.
   */
  async function back(proved: string | null): Promise<Live> {
    try {
      if (proved !== null) {
        let profiled = true;
        try { await profile(proved); } catch { profiled = false; }
        await activate(proved);
        return profiled ? "previous" : "unknown";
      }
      await run(["systemctl", "stop", UNIT], STEP_MS);
      await rm(join(root, "current"), { force: true });
      return "none";
    } catch { return "unknown"; }
  }

  /** Everything the new build needs, made beside what runs. */
  async function prepare(): Promise<number> {
    for (const f of ["/usr/sbin/nft", "/usr/bin/flock", "/usr/bin/git"]) await step(`missing-${basename(f)}`, () => lstat(at(f)));
    // Read and judged as the service does, and nothing else is done with them.
    for (const k of SECRETS) await step(`key-${k}`, async () => { if (!(k === "github" ? isToken : isKey)(await readSecret(join(root, "keys", k)))) throw new Error("no key"); });

    const exists = async (db: string, name: string): Promise<boolean> => (await run(["getent", db], STEP_MS)).split("\n").some((l) => l.startsWith(`${name}:`));
    const account = await step("accounts", async () => {
      if (!(await exists("group", SOCKET_GROUP))) await run(["groupadd", "--system", SOCKET_GROUP], STEP_MS);
      if (!(await exists("passwd", MODEL_USER))) await run(["useradd", "--system", "--user-group", "--no-create-home", "--home-dir", "/nonexistent", "--shell", "/usr/sbin/nologin", MODEL_USER], STEP_MS);
      const user = /^[^:]+:[^:]*:(\d+):(\d+):/.exec(await run(["getent", "passwd", MODEL_USER], STEP_MS));
      const group = /^[^:]+:[^:]*:(\d+):/.exec(await run(["getent", "group", SOCKET_GROUP], STEP_MS));
      if (!user || !group) throw new Error("accounts");
      return { uid: Number(user[1]), gid: Number(user[2]), socketGid: Number(group[1]) };
    });

    await step("codex", async () => {
      await mkdir(codexRoot, { recursive: true, mode: 0o755 });
      await run(["cp", "-R", join(build, "codex"), join(codexRoot, o.id)], STEP_MS);
      await run(["chmod", "-R", "u=rwX,go=rX", join(codexRoot, o.id)], STEP_MS);
    });
    await step("config", async () => {
      const s = JSON.parse(await readFile(join(build, "settings.json"), "utf8")) as { concurrency: unknown; codex: object; opus: object; github: object };
      const keys = "/root/.devos/review/keys";
      const text = `${JSON.stringify({
        socket: "/run/devos-review/review.sock", root: "/var/lib/devos-review", concurrency: s.concurrency,
        codex: { ...s.codex, bin: `/opt/devos-review/${o.id}/bin/codex`, uid: account.uid, gid: account.gid, keyFile: `${keys}/openai` },
        opus: { ...s.opus, keyFile: `${keys}/anthropic` }, github: { ...s.github, tokenFile: `${keys}/github` },
      }, null, 2)}\n`;
      parseConfig(text);
      await place(join(build, "config.json"), text, 0o600);
    });
    await mkdir(join(root, "lock"), { recursive: true, mode: 0o700 });
    await step("apparmor", () => profile(o.id));
    return account.socketGid;
  }
}
