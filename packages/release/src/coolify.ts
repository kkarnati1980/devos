// M3.5-c1 (docs/modules/M3.5.md, decisions 7 and 8): one preview deploy of one commit. Coolify's word ends the wait;
// only the app's own `/health`, `/ready` and probes make the deploy succeed.
import type { ReleaseHttp } from "./github.js";
import type { PreviewAddress, PreviewCheck, SmokeProbe } from "./smoke.js";

export class ReleaseCoolifyError extends Error {
  constructor(readonly code: "bad_answer" | "commit_not_set" | "env_not_set", readonly what: string) {
    super(`coolify ${what}: ${code}`);
    this.name = "ReleaseCoolifyError";
  }
}

const UUID = /^[A-Za-z0-9-]{1,64}$/;
const SHA = /^[0-9a-f]{40}$/;
const KEY = "GIT_SHA";

/** The calls on one Coolify application. Its uuid comes from M2.4's journal. */
export class PreviewApplication {
  private readonly app: string;
  constructor(private readonly http: ReleaseHttp, private readonly uuid: string) {
    if (!UUID.test(uuid)) throw new Error("coolify-uuid-invalid");
    this.app = `/api/v1/applications/${uuid}`;
  }

  /** `GIT_SHA`'s own entries (pull-request previews are not DevOS's), and the flag names this Coolify uses (M2.4 part 12). */
  private async env(): Promise<{ own: Record<string, unknown>[]; older: boolean }> {
    const r = await this.http.get<unknown>(`${this.app}/envs`);
    const list = r.body;
    if (r.status !== 200 || !Array.isArray(list) || list.some((e) => typeof (e as { key?: unknown } | null)?.key !== "string")) throw new ReleaseCoolifyError("bad_answer", "env list");
    const rows = list as Record<string, unknown>[];
    const newer = rows.some((e) => "is_buildtime" in e || "is_runtime" in e);
    return { own: rows.filter((e) => e.key === KEY && e.is_preview !== true), older: !newer && rows.some((e) => "is_build_time" in e) };
  }

  /** Pins the application to `sha` and tells the app its commit, each proven by a read. It deploys nothing and may be repeated. */
  async prepare(sha: string): Promise<void> {
    if (!SHA.test(sha)) throw new Error("release-sha-invalid");
    await this.http.write("PATCH", this.app, { git_commit_sha: sha });
    const got = await this.http.get<{ git_commit_sha?: unknown }>(this.app);
    if (got.status !== 200 || got.body?.git_commit_sha !== sha) throw new ReleaseCoolifyError("commit_not_set", "application");
    const { own, older } = await this.env();
    const flags = older ? { is_build_time: false } : { is_buildtime: false, is_runtime: true };
    await this.http.write(own.length ? "PATCH" : "POST", `${this.app}/envs`, { key: KEY, value: sha, is_preview: false, is_literal: true, ...flags });
    const back = (await this.env()).own;
    // Two entries, or a value Coolify hides, prove nothing about which one the app gets.
    if (back.length !== 1 || back[0]?.value !== sha || back[0]?.is_runtime === false) throw new ReleaseCoolifyError("env_not_set", KEY);
  }

  /** Asks for the deploy, once. */
  async submit(): Promise<string> {
    const r = await this.http.write<{ deployments?: { deployment_uuid?: unknown }[] } | null>("POST", `/api/v1/deploy?uuid=${this.uuid}&force=false`, {});
    const id = Array.isArray(r.body?.deployments) ? r.body.deployments[0]?.deployment_uuid : undefined;
    if (typeof id !== "string" || !UUID.test(id)) throw new ReleaseCoolifyError("bad_answer", "deploy");
    return id;
  }

  async state(deployment: string): Promise<"running" | "finished" | "failed"> {
    if (!UUID.test(deployment)) throw new Error("coolify-uuid-invalid");
    const r = await this.http.get<{ status?: unknown }>(`/api/v1/deployments/${deployment}`);
    const s = r.body?.status;
    if (r.status !== 200 || typeof s !== "string") throw new ReleaseCoolifyError("bad_answer", "deployment");
    if (s === "finished" || s === "success") return "finished";
    return s === "failed" || s === "error" || s.startsWith("cancelled") ? "failed" : "running";
  }
}

/** The deploy row, written by the caller. `submitting` counts the attempt and is stored before Coolify is asked. */
export interface DeployRecord {
  submitting(): Promise<void>;
  submitted(deployment: string): Promise<void>;
}

export interface PreviewDeploy {
  app: PreviewApplication;
  address: Pick<PreviewAddress, "check">;
  record: DeployRecord;
  sha: string;
  probes: readonly SmokeProbe[];
  /** What the row says: `new`, or a deploy that was asked for before a crash (`deployment` null: its answer was lost). */
  from: "new" | { deployment: string | null };
  deployMs?: number;
  healthMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** `failed` as in `PreviewCheck`, or `deploy` when Coolify says the deploy failed, or it did not end in time. */
export type DeployOutcome = Omit<PreviewCheck, "ok"> & { ok: boolean };

export const DEPLOY_MS = 15 * 60_000;
export const HEALTH_MS = 2 * 60_000;

/**
 * Deploys one commit to preview and checks it. It throws only before Coolify was asked (nothing submitted, no attempt
 * used) or when the row cannot be written; from then on every fault is an outcome.
 */
export async function deployPreview(d: PreviewDeploy): Promise<DeployOutcome> {
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deployMs = d.deployMs ?? DEPLOY_MS;
  let id: string | null;
  if (d.from === "new") {
    await d.app.prepare(d.sha);
    await d.record.submitting();
    id = await d.app.submit().catch(() => null);
    if (id !== null) await d.record.submitted(id);
  } else id = d.from.deployment;

  // With a lost answer the deploy may well be running: the app itself is asked for as long as a deploy may take.
  if (id === null) return d.address.check(d.sha, d.probes, deployMs);
  const deadline = now() + deployMs;
  for (;;) {
    // A poll that fails says nothing about the deploy.
    const s = await d.app.state(id).catch(() => "running" as const);
    if (s === "finished") return d.address.check(d.sha, d.probes, d.healthMs ?? HEALTH_MS);
    if (s === "failed" || now() >= deadline) return { ok: false, failed: ["deploy"], results: [] };
    await sleep(d.pollMs ?? 5_000);
  }
}
