// M3.4-c3-b-3b (docs/modules/M3.4.md, design note "The service is put together in one place and starts only whole"): the
// host review service's start-up. A function of its paths, so the test starts exactly what the service starts.
import { chmodSync, chownSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import type { Server } from "node:net";
import { join } from "node:path";
import { buildRulePack, createReviewServer, reviewGuidelinesSection } from "@devos/review";
import { listenPrivate, sweepBindDirs } from "@devos/sandbox";
import { moduleList, parseSelection } from "@devos/selector";
import { sweepReviews } from "./commit.js";
import { githubRemote, MODEL_USER, parseConfig, readSecret, type ReviewConfig } from "./config.js";
import type { HouseRules } from "./input.js";
import { proveSandbox } from "./prove.js";
import { createRunners, type RunnerOptions } from "./runners.js";

export interface StartPaths {
  config: string;
  /** `rules.md` and `build-standard.json` (the catalogue) of the DevOS build this service came with. */
  house: string;
  /** Tests only: the account database read for the model's user. */
  passwd?: string;
}
/** Tests only: how the outside world is reached. */
export interface StartOverrides { commit?: Partial<RunnerOptions["commit"]>; codex?: Partial<RunnerOptions["codex"]>; opus?: Partial<RunnerOptions["opus"]> }
export type Log = (line: Record<string, unknown>) => void;

/** Why the service did not start: a fixed word, never a path's content. */
export class StartError extends Error {
  constructor(readonly reason: string) { super(`review-start-${reason}`); this.name = "StartError"; }
}

/** The directory of the checkouts: this user's own, entered by the model's group and by nobody else. */
function ownRoot(dir: string, gid: number): void {
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.()) throw new Error("not ours");
  chownSync(dir, -1, gid);
  chmodSync(dir, 0o750);
}

/**
 * The config's uid and gid are the model account's as the host has it now (Codex PR566-r2, F3): the unit's nft rules
 * name the account, so a build whose numbers are stale (the account was made again) would run Codex outside them.
 */
function sameAccount(passwd: string, uid: number, gid: number): void {
  const line = readFileSync(passwd, "utf8").split("\n").find((l) => l.startsWith(`${MODEL_USER}:`));
  const m = line === undefined ? null : /^[^:]+:[^:]*:(\d+):(\d+):/.exec(line);
  if (!m || Number(m[1]) !== uid || Number(m[2]) !== gid) throw new Error("account");
}

function houseRules(dir: string): HouseRules {
  const catalogue: unknown = JSON.parse(readFileSync(join(dir, "build-standard.json"), "utf8"));
  const guidelines = reviewGuidelinesSection(readFileSync(join(dir, "rules.md"), "utf8"));
  buildRulePack(catalogue, []); // a catalogue no review could use stops the start
  return { catalogue, guidelines, parseSelection: (t) => moduleList(parseSelection(t)) };
}

/** Starts the service and returns its server. Any step that fails is a `StartError`, and nothing listens. */
export async function startReviewService(paths: StartPaths, log: Log, over: StartOverrides = {}): Promise<Server> {
  const step = async <T>(reason: string, fn: () => T | Promise<T>): Promise<T> => { try { return await fn(); } catch { throw new StartError(reason); } };
  const c: ReviewConfig = await step("config", () => parseConfig(readFileSync(paths.config, "utf8")));
  const rules = await step("rules", () => houseRules(paths.house));
  await step("account", () => sameAccount(paths.passwd ?? "/etc/passwd", c.codex.uid, c.codex.gid));
  await step("root", () => ownRoot(c.root, c.codex.gid));
  const left = await step("sweep", () => sweepReviews(c.root));
  if (left.length > 0) log({ event: "review-sweep-left", names: left });
  if (sweepBindDirs(c.socket) > 0) log({ event: "review-bind-sweep-failed" });
  const { uid, gid, keyFile, ...codex } = c.codex;
  await step("sandbox", () => proveSandbox({ ...codex, user: { uid, gid } }, c.root, [paths.config, keyFile, c.opus.keyFile, c.github.tokenFile]));
  const server = createReviewServer({
    concurrency: c.concurrency,
    log: (l) => log({ event: "review", ...l }),
    runners: createRunners({
      commit: { root: c.root, remoteOf: githubRemote({ owner: c.github.owner, token: () => readSecret(c.github.tokenFile) }), ...over.commit },
      rules,
      codex: { ...codex, user: { uid, gid }, apiKey: () => readSecret(keyFile), ...over.codex },
      opus: { model: c.opus.model, apiKey: () => readSecret(c.opus.keyFile), ...over.opus },
      onLeft: () => log({ event: "review-commit-left" }),
    }),
  });
  await step("listen", () => listenPrivate(server, c.socket));
  // Once listening, an accept error (too many open files, for one) is logged and the service goes on.
  server.on("error", () => log({ event: "review-server-error" }));
  log({ event: "review-listening" });
  return server;
}
