// M3.1-c4 (docs/modules/M3.1.md, AT11): the probe's entry point, run as root by scripts/server/checks/sandbox-probe.sh from the
// installed build (`current/node current/app/dist/probe-main.js`), so it probes the images, plan and catalogue that serve.
// Exit 0 pass, 1 fail. It prints fixed words, counts and ports only.
import { randomUUID } from "node:crypto";
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { dockerCli, fileKeys } from "./host.js";
import { clearProbeRun, runProbe } from "./probe.js";
import { hostPaths } from "./sandboxd-start.js";
import { UUID } from "./schema.js";

/** One directory per probe run; a name left here is a probe that was killed, so the next one clears its run first. */
const ROOT = "/root/.devos/sandbox-probe";
const say = (l: string): void => { process.stdout.write(`${l}\n`); };
/** The serving launcher answers `list` on its own socket. */
const answers = (socket: string): Promise<boolean> => new Promise((resolve) => {
  let b = "";
  const s = connect(socket);
  const t = setTimeout(() => s.destroy(), 5_000);
  s.on("connect", () => s.write('{"op":"list"}\n'));
  s.on("data", (d: Buffer) => { if (b.length < 65_536) b += d.toString("utf8"); });
  s.on("error", () => undefined);
  s.on("close", () => { clearTimeout(t); try { resolve((JSON.parse(b) as { ok?: unknown }).ok === true); } catch { resolve(false); } });
});

const paths = hostPaths(new URL("./sandboxd-main.js", import.meta.url).href);
const docker = dockerCli(paths.docker);
const failures: string[] = [];
let summary = "";
const stop = new AbortController();
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => stop.abort());
try {
  if (!(await answers(paths.socket))) failures.push("the launcher does not answer on its socket");
  const catalogue = JSON.parse(readFileSync(paths.catalogue, "utf8")) as { modelKeyFile?: unknown };
  const keys = fileKeys(typeof catalogue.modelKeyFile === "string" ? catalogue.modelKeyFile : "", paths.keyRoot);
  mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  for (const old of readdirSync(ROOT).filter((n) => UUID.test(n))) {
    if (await clearProbeRun({ docker, keys }, old)) rmSync(`${ROOT}/${old}`, { recursive: true, force: true });
    else failures.push("an earlier probe's run could not be cleared");
  }
  // Pre-review low: a signal before the run starts ends the probe here, so no run is started that a kill would leave behind.
  if (stop.signal.aborted) throw new Error("stopped");
  const runId = randomUUID();
  const work = `${ROOT}/${runId}/work`;
  mkdirSync(work, { recursive: true, mode: 0o700 });
  chownSync(work, 1000, 1000);
  const nics = (): [string, string[]][] => Object.entries(networkInterfaces()).map(([n, as]) => [n, (as ?? []).map((a) => (a.family === "IPv6" && a.address.startsWith("fe80:") ? `${a.address}%eth0` : a.address))]);
  const r = await runProbe({
    runId, catalogue, docker, keys, worktreeRoot: `${ROOT}/${runId}`,
    readKey: (id) => readFile(`${paths.keyRoot}/${id}/model-key`, "utf8"),
    bridgeAddresses: (id) => {
      const br = `br-${id.slice(0, 12)}`;
      return existsSync(`/sys/class/net/${br}`) ? nics().filter(([n]) => n === br).flatMap(([, as]) => as) : null;
    },
    hostAddresses: () => nics().filter(([n]) => n !== "lo").flatMap(([, as]) => as).filter((a) => !a.includes(":")),
  }, stop.signal);
  summary = r.summary;
  failures.push(...r.failures);
  // Kept when something of the run is left, so the next probe clears it.
  if (await clearProbeRun({ docker, keys }, runId)) rmSync(`${ROOT}/${runId}`, { recursive: true, force: true });
  else failures.push("the probe's run could not be proved gone"); // pre-review low: an unproved clear is a failure
} catch {
  failures.push("the probe could not run (the installed build's catalogue or a directory)");
}
for (const f of failures.slice(0, 10)) say(`AT11 ${f}`);
say(failures.length > 0 ? `fail: ${failures.length} problem(s)` : `ok: AT11 passed (${summary})`);
process.exit(failures.length > 0 ? 1 : 0);
