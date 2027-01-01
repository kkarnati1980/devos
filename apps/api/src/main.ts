// Entry point. Secrets are read by name from the environment (Coolify env / server vault), never logged.
import { createApp } from "./app.js";
import { KkSessionRegistry } from "./auth.js";
import { loadConfig, loadTls, startupErrorCode } from "./config.js";
import { stdoutSink } from "./http.js";
import { TailscaleWhoisResolver } from "./identity.js";
import { buildRuntime, type DbClient } from "./runtime.js";
import type { ProjectRunCancel } from "./teardown-runtime.js";
import type { LinearReader } from "./runner-watchdog-runtime.js";
import type { DeadLetterQueue } from "./dead-letters.js";
import { analystModelPass, buildAnalystEngine, type RunEngineModule } from "./analyst-adapter.js";
import { ANALYST_MAX_SECONDS } from "./analyst-runner.js";
import { readFileSync } from "node:fs";
import { readStandardFiles } from "./standard-files.js";
import { isolationStateConfig, readDefaultGateway, startIsolationStateServer } from "./isolation-state.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  // S4-a2b: a malformed isolation token or port stops start-up with a code (never the value).
  const isolationState = isolationStateConfig(process.env);
  // R3-a: read the certificate files before anything else starts, so a missing file stops start-up early.
  const tls = loadTls(process.env, config.secureCookies);
  const kkSessions = new KkSessionRegistry();
  const { grants, readiness, setup, notify, deadLetters, approvals, requirements, requirementsSync, analystSweep, isolation, cardBatch, runnerWatchdog, provisionSweep, selection, selectionRoute, provision, teardown, teardownSweep, linearSync, linearLinks, projectList, reviewVerdicts } = await buildRuntime(process.env, {
    outboundTimeoutMs: config.outboundTimeoutMs,
    kkSessions,
    loadLinear: async (apiKey) => {
      // DEVOS-220: M2.6's LinearClient (endpoint pinned to api.linear.app, timeout, read-only retries), imported at
      // runtime like @devos/db so the API typechecks on its own.
      const linearModuleName = "@devos/linear-sync";
      const { LinearClient } = (await import(linearModuleName)) as { LinearClient: new (o: { apiKey: () => Promise<string> }) => LinearReader };
      return new LinearClient({ apiKey });
    },
    loadProvision: async () => {
      // DEVOS-224: the provisioner, S3's template apply() and S4's afterStack hook, imported at runtime like @devos/db.
      // apply.mjs is resolved from the image's /app/scripts/template (Dockerfile), relative to apps/api/dist.
      const provisionModuleName = "@devos/provision";
      const isolationModuleName = "@devos/isolation";
      const applyUrl = new URL("../../../scripts/template/apply.mjs", import.meta.url).href;
      const [mod, iso, tpl] = await Promise.all([import(provisionModuleName), import(isolationModuleName), import(applyUrl)]);
      let standards: Record<string, string> | null;
      try { standards = readStandardFiles(new URL("../../../", import.meta.url)); } catch { standards = null; }
      return { mod, apply: tpl.apply, isolationHook: iso.isolationHook, standards };
    },
    loadSelection: async () => {
      // S5-c2-c3-c: the selection loop and the run engine its calls go through, imported at runtime like @devos/db.
      const selectorModuleName = "@devos/selector";
      const runEngineModuleName = "@devos/run-engine";
      const [selector, runEngine] = await Promise.all([import(selectorModuleName), import(runEngineModuleName)]);
      return { selector, runEngine };
    },
    loadLinearSync: async () => {
      // DEVOS-163: @devos/linear-sync's client, API and schedule, imported at runtime like @devos/teardown.
      const linearSyncModuleName = "@devos/linear-sync";
      return import(linearSyncModuleName);
    },
    loadTeardown: async () => {
      // DEVOS-244: @devos/teardown, imported at runtime like @devos/provision.
      const teardownModuleName = "@devos/teardown";
      return import(teardownModuleName);
    },
    loadRunCancel: async (db) => {
      // M3.1 AT15: Archive ends the project's runs through M1.5's store, imported at runtime like @devos/db.
      const runEngineName = "@devos/run-engine";
      const { PrismaRunStore } = (await import(runEngineName)) as { PrismaRunStore: new (db: unknown) => ProjectRunCancel };
      return new PrismaRunStore(db);
    },
    loadDb: async (url) => {
      // @devos/db is a declared dependency of @devos/api (PR14-r1); it is imported at runtime so the
      // API typechecks without the generated Prisma client (CI runs prisma generate).
      const dbModuleName = "@devos/db";
      const { createDb } = (await import(dbModuleName)) as { createDb: (u: string) => DbClient };
      return createDb(url);
    },
    loadQueue: async (redisUrl) => {
      // DEVOS-77: M1.5's RunQueue, imported at runtime like @devos/db so the API typechecks on its own.
      const queueModuleName = "@devos/run-engine";
      const { RunQueue } = (await import(queueModuleName)) as { RunQueue: new (o: { redisUrl: string; opTimeoutMs?: number }) => DeadLetterQueue };
      const q = new RunQueue({ redisUrl, opTimeoutMs: config.outboundTimeoutMs }) as DeadLetterQueue & { queue: { on(ev: "error", fn: () => void): unknown } };
      // A Redis error is logged as a fixed code at most once a minute, never its message (behaviour 4).
      let lastLog = 0;
      q.queue.on("error", () => {
        const t = Date.now();
        if (t - lastLog < 60_000) return;
        lastLog = t;
        stdoutSink({ ts: new Date(t).toISOString(), level: "warn", msg: "dead-letters-queue-error" });
      });
      return q;
    },
    // M2.2-d3b2: the run engine is loaded only with `DEVOS_ANALYST_MODEL_PASS=on` (any other value is a hard off);
    // DEVOS-176: whether a pass then runs is the `analyst.model_pass` setting, read per call (default off).
    ...(analystModelPass(process.env)
      ? {
          loadAnalystEngine: async (db, policy, apiKey) => {
            const runEngineModuleName = "@devos/run-engine";
            const m = (await import(runEngineModuleName)) as RunEngineModule;
            return buildAnalystEngine(m, db, policy, { apiKey, timeoutMs: ANALYST_MAX_SECONDS * 1000 });
          },
        }
      : {}),
  });

  const app = await createApp({
    config,
    identity: new TailscaleWhoisResolver(config.tailscaleSocket, config.outboundTimeoutMs),
    grants,
    readiness,
    kkSessions,
    setup,
    notify,
    deadLetters,
    approvals,
    requirements,
    provision,
    selection: selectionRoute,
    teardown,
    linearLinks,
    projectList,
    reviewVerdicts,
    tls,
  });
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
  // S4-a2b: the host's state document, on 127.0.0.1 only. Off until the installer has set the token and a database exists.
  // A listen failure (e.g. the port is taken) logs a fixed code and leaves the API serving: the host keeps its last
  // good state without this endpoint (S4-a2b decision 4).
  const warn = (code: string) => stdoutSink({ ts: new Date().toISOString(), level: "warn", msg: code });
  const isolationServer = isolationState && isolation
    ? await startIsolationStateServer({ ...isolationState, source: isolation, gateway: readDefaultGateway(() => readFileSync("/proc/net/route", "utf8")), onError: warn })
        .catch(() => { warn("isolation-state-listen-failed"); return null; })
    : null;
  // M2.2-d3c1: decided requirements cards are applied without waiting for the sync POST; stopped with the process.
  requirementsSync?.start();
  // DEVOS-171: analyst runs the runner could not close (DB down) are closed and settled, at start-up and every 5 min.
  analystSweep?.start();
  // CR-b2d (DEVOS-218): batched question cards, every 5 min (the daily flush from 08:00 IST).
  cardBatch?.start();
  // DEVOS-220: the runner watchdog, at start-up and every 30 minutes.
  runnerWatchdog?.start();
  // DEVOS-224: provisions approved projects, at start-up and every 60 s.
  provisionSweep?.start();
  // S5-c2-c3-c: the first selection of each project that is ready to be built, at start-up and every 60 s.
  selection?.start();
  teardownSweep?.start();
  linearSync?.start();
  process.once("SIGTERM", () => { requirementsSync?.stop(); analystSweep?.stop(); cardBatch?.stop(); runnerWatchdog?.stop(); provisionSweep?.stop(); selection?.stop(); teardownSweep?.stop(); void linearSync?.stop(); isolationServer?.close(); });
  process.once("SIGINT", () => { requirementsSync?.stop(); analystSweep?.stop(); cardBatch?.stop(); runnerWatchdog?.stop(); provisionSweep?.stop(); selection?.stop(); teardownSweep?.stop(); void linearSync?.stop(); isolationServer?.close(); });
  stdoutSink({ ts: new Date().toISOString(), level: "info", msg: "api-started", port: config.port, tls: tls !== null, policyEngine: grants !== null, vault: setup.vault !== null, notifications: notify.notifier !== null, deadLetters: deadLetters.queue !== null, approvals: approvals.approvals !== null, requirements: requirements.pipeline !== null, requirementsSync: requirementsSync !== null, analystModelPass: analystModelPass(process.env) && requirements.pipeline !== null, analystSweep: analystSweep !== null, isolationState: isolationServer !== null, cardBatch: cardBatch !== null, runnerWatchdog: runnerWatchdog !== null, provisionSweep: provisionSweep !== null, selection: selection !== null, teardownSweep: teardownSweep !== null, linearSync: linearSync !== null });
}

main().catch((e: unknown) => {
  // Print only a controlled code, never e.message or configuration values (PR14-r2).
  stdoutSink({ ts: new Date().toISOString(), level: "error", msg: "api-start-failed", code: startupErrorCode(e) });
  process.exit(1);
});
