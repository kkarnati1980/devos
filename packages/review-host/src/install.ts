// M3.4-c3-b-3c-2b (docs/modules/M3.4.md, design note "The installer changes nothing live before the switch"): what the host
// review service's install needs of its own. The steps, the switch and the way back are `installHostService`, shared with
// the scan service (S6-c2-b-3b).
import { lstat, mkdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { installHostService, InstallError, readSecret, STEP_MS, type HostService, type InstallHost, type InstallOptions, type Run } from "@devos/sandbox";
import { parseConfig } from "./config.js";
import { runProcess } from "./process.js";

export { InstallError };
export const UNIT = "devos-reviewd.service";
const ROOT = "/root/.devos/review";
const CODEX = "/opt/devos-review";
const PROFILE = "devos-review-codex";
const SECRETS = ["openai", "anthropic", "github"] as const;

const hostRun: Run = async (argv, timeoutMs) => {
  const r = await runProcess(argv[0]!, argv.slice(1), {
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C.UTF-8" }, cwd: "/", signal: new AbortController().signal, timeoutMs, maxBytes: 4_000_000,
  });
  if (r.end !== "exit" || r.code !== 0) throw new Error("command-failed");
  return r.stdout.toString("utf8");
};

/** The build's AppArmor profile, loaded now and kept for the next boot. A host without AppArmor needs none: the proof at the start has the last word. */
async function profile({ at, build, run, place }: InstallHost, id: string): Promise<void> {
  const on = await readFile(at("/sys/module/apparmor/parameters/enabled"), "utf8").catch((e: unknown) => { if ((e as NodeJS.ErrnoException).code === "ENOENT") return "N"; throw e; });
  if (on.trim() !== "Y") return;
  const file = join(build(id), "unit", `${PROFILE}.apparmor`);
  await run(["apparmor_parser", "--replace", "--skip-cache", file], STEP_MS);
  await place(at(`/etc/apparmor.d/${PROFILE}`), await readFile(file, "utf8"), 0o644);
}

async function prepare(h: InstallHost): Promise<void> {
  const { id, at, run, step, place } = h, build = h.build(id);
  for (const f of ["/usr/sbin/nft", "/usr/bin/flock", "/usr/bin/git"]) await step(`missing-${basename(f)}`, () => lstat(at(f)));
  // Read as the service reads them, and nothing else is done with them.
  for (const k of SECRETS) await step(`key-${k}`, async () => { if ((await readSecret(join(at(ROOT), "keys", k))).trim() === "") throw new Error("empty"); });
  const account = await step("accounts", () => h.account("devos-reviewer"));
  await step("codex", async () => {
    await mkdir(at(CODEX), { recursive: true, mode: 0o755 });
    await run(["cp", "-R", join(build, "codex"), join(at(CODEX), id)], STEP_MS);
    await run(["chmod", "-R", "u=rwX,go=rX", join(at(CODEX), id)], STEP_MS);
  });
  await step("config", async () => {
    const s = JSON.parse(await readFile(join(build, "settings.json"), "utf8")) as { concurrency: unknown; codex: object; opus: object; github: object };
    const keys = `${ROOT}/keys`;
    const text = `${JSON.stringify(
      {
        socket: "/var/lib/devos-review-api/socket/review.sock", root: "/var/lib/devos-review", concurrency: s.concurrency,
        codex: { ...s.codex, bin: `${CODEX}/${id}/bin/codex`, uid: account.uid, gid: account.gid, keyFile: `${keys}/openai` },
        opus: { ...s.opus, keyFile: `${keys}/anthropic` }, github: { ...s.github, tokenFile: `${keys}/github` },
      }, null, 2,
    )}\n`;
    parseConfig(text);
    await place(join(build, "config.json"), text, 0o600);
  });
  await step("apparmor", () => profile(h, id));
}

const SERVICE: HostService = { name: "reviewd", unit: UNIT, root: ROOT, beside: [CODEX], events: { listening: "review-listening", failed: "review-start-failed" }, prepare, restore: profile };

/** Installs the build. Any failure is an `InstallError`. The sandbox proof alone may take 30 s of a start. */
export const installReviewd = (o: InstallOptions): Promise<void> => installHostService({ ...o, run: o.run ?? hostRun }, SERVICE);
