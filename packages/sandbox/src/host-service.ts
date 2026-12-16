// The installer that DevOS's host services share (docs/modules/M3.4.md, design note "The installer changes nothing live
// before the switch"; S6 decision 20). It puts one build on the host. Every step before the switch writes to new names or
// is the same each time it is done, so an interruption there leaves the running service as it was. What a service needs of
// its own is its `HostService`.
import { mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Runs one command to its end and gives its stdout. It throws for anything but exit 0 within the time. */
export type Run = (argv: readonly string[], timeoutMs: number) => Promise<string>;
export interface InstallOptions {
  /** The new build's name under `builds`. */
  id: string;
  /** Tests only: the directory that stands for `/`. */
  host?: string;
  run?: Run;
  /** How long a start may take to prove itself and listen. */
  startMs?: number;
  pollMs?: number;
}
/** `live` is what runs after a failure: what ran before, nothing, or not known. */
export type Live = "unchanged" | "previous" | "none" | "unknown";
/** A fixed word, never a command's output or a file's content. */
export class InstallError extends Error {
  constructor(readonly reason: string, readonly live: Live = "unchanged", service = "service") { super(`${service}-install-${reason}`); this.name = "InstallError"; }
}

export const BUILD_ID = /^[0-9a-f]{12}-[0-9]{10}$/;
export const STEP_MS = 60_000;

/** What a service's own steps may use. */
export interface InstallHost {
  id: string;
  /** A path of the host. */
  at: (path: string) => string;
  /** The folder of a build. */
  build: (id: string) => string;
  run: Run;
  /** Any failure in `fn` becomes `reason`. */
  step: <T>(reason: string, fn: () => Promise<T>) => Promise<T>;
  place: (file: string, text: string, mode: number) => Promise<void>;
  /** The system account `name` and its group, made when it is missing. */
  account: (name: string) => Promise<{ uid: number; gid: number }>;
}
export interface HostService {
  /** The first word of every failure. */
  name: string;
  unit: string;
  /** The folder of `builds`, `current`, `proved` and `lock`. */
  root: string;
  /** Other folders that hold one entry for each build, pruned with it. */
  beside?: readonly string[];
  /** The log's `event` when the service listens, and when its start failed (with a `reason`). */
  events: { listening: string; failed: string };
  /** Everything the new build needs, made beside what runs. */
  prepare: (host: InstallHost) => Promise<void>;
  /** Before the proved build is started again. Best effort: that build's own start decides. */
  restore?: (host: InstallHost, proved: string) => Promise<void>;
}

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

/** Replaces a file in one step. The dot keeps systemd and AppArmor from reading a half-written one. */
async function place(file: string, text: string, mode: number): Promise<void> {
  const tmp = join(dirname(file), `.${basename(file)}.new`);
  await rm(tmp, { force: true });
  await writeFile(tmp, text, { mode });
  await rename(tmp, file);
}

/** Installs the build. Run from the new build itself, by root, under the install lock. Any failure is an `InstallError`. */
export async function installHostService(o: InstallOptions & { run: Run }, s: HostService): Promise<void> {
  const { run } = o;
  const fail = (reason: string, live?: Live): InstallError => new InstallError(reason, live, s.name);
  if (!BUILD_ID.test(o.id)) throw fail("build");
  const at = (p: string): string => join(o.host ?? "/", p);
  const root = at(s.root);
  const step = async <T>(reason: string, fn: () => Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { throw e instanceof InstallError ? e : fail(reason); }
  };
  const account = async (name: string): Promise<{ uid: number; gid: number }> => {
    if (!(await run(["getent", "passwd"], STEP_MS)).split("\n").some((l) => l.startsWith(`${name}:`))) await run(["useradd", "--system", "--user-group", "--no-create-home", "--home-dir", "/nonexistent", "--shell", "/usr/sbin/nologin", name], STEP_MS);
    const user = /^[^:]+:[^:]*:(\d+):(\d+):/.exec(await run(["getent", "passwd", name], STEP_MS));
    if (!user) throw new Error("accounts");
    return { uid: Number(user[1]), gid: Number(user[2]) };
  };
  const host: InstallHost = { id: o.id, at, build: (id) => join(root, "builds", id), run, step, place, account };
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
    await place(at(`/etc/systemd/system/${s.unit}`), await readFile(join(host.build(id), "unit", s.unit), "utf8"), 0o644);
    await run(["systemctl", "daemon-reload"], STEP_MS);
    await run(["systemctl", "restart", s.unit], STEP_MS);
    await listening();
  };
  /** Waits until the start made just now says that it listens. A later start of the same unit is not that start. */
  const listening = async (): Promise<void> => {
    const invocation = async (): Promise<string> => (await run(["systemctl", "show", "--property=InvocationID", "--value", s.unit], STEP_MS)).trim();
    const id = await invocation();
    if (!/^[0-9a-f]{32}$/.test(id)) throw fail("start");
    const until = performance.now() + (o.startMs ?? 90_000);
    for (;;) {
      // Asked before the log is read, so a start that ended has its last line in what is read next.
      const same = (await invocation()) === id;
      for (const line of (await run(["journalctl", "--no-pager", "--quiet", "--output=cat", `_SYSTEMD_INVOCATION_ID=${id}`], STEP_MS)).split("\n")) {
        let l = null as { event?: unknown; reason?: unknown } | null;
        try { l = JSON.parse(line) as typeof l; } catch { /* not a line of the service */ }
        if (l?.event === s.events.failed) throw fail(`start-${typeof l.reason === "string" && /^[a-z]{1,20}$/.test(l.reason) ? l.reason : "unknown"}`);
        if (same && l?.event === s.events.listening) return;
      }
      if (!same) throw fail("start");
      if (performance.now() > until) throw fail("start-timeout");
      await new Promise((r) => setTimeout(r, o.pollMs ?? 1_000));
    }
  };

  /** Removes every build that neither link names. Best effort: what is left is removed by the next run. */
  const prune = async (): Promise<void> => {
    try {
      const keep = [await target("current"), await target("proved")];
      for (const dir of [join(root, "builds"), ...(s.beside ?? []).map(at)]) {
        for (const name of await readdir(dir).catch(() => [])) if (BUILD_ID.test(name) && !keep.includes(name)) await rm(join(dir, name), { recursive: true, force: true }).catch(() => {});
      }
    } catch { /* a link that cannot be read: nothing is removed */ }
  };
  /** Back to the last proved build, proved again; without one, nothing runs. */
  const back = async (proved: string | null): Promise<Live> => {
    try {
      if (proved !== null) { await s.restore?.(host, proved).catch(() => {}); await activate(proved); return "previous"; }
      await run(["systemctl", "stop", s.unit], STEP_MS);
      await rm(join(root, "current"), { force: true });
      return "none";
    } catch { return "unknown"; }
  };

  try {
    const before = await step("links", async () => { await target("current"); return target("proved"); });
    await step("prepare", async () => { await s.prepare(host); await mkdir(join(root, "lock"), { recursive: true, mode: 0o700 }); });
    try { await activate(o.id); } catch (e) {
      const reason = e instanceof InstallError ? e.reason : "switch";
      throw fail(reason, await back(before));
    }
    // The order matters: a host boots the service only once a proved build is recorded.
    await step("record", async () => { await point("proved", o.id); await run(["systemctl", "enable", s.unit], STEP_MS); }).catch(() => { throw fail("record", "unknown"); });
  } finally { await prune(); }
}
