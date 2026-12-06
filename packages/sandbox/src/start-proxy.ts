// M3.1-b2-ii (docs/modules/M3.1.md, design note "The entry point is what the tests start", Codex PR374-r1): everything
// the proxy container's entry point does, as one function. `proxy-main.ts` is a single call to it with the container's
// constants (KEY_FILE, PROXY_PORT, MODEL_PORT), so the acceptance tests start the same code the image runs.
import { readFileSync } from "node:fs";
import type http from "node:http";
import type net from "node:net";
import { connectServer, defaultDial, proxyConfig, type ProxyLog } from "./proxy.js";
import { modelServer, type ModelRequestOpener, type ModelServer } from "./model-route.js";

/** The per-run key file, bind-mounted read-only by the plan (decision 5). */
export const KEY_FILE = "/run/devos/model-key";

export interface StartProxyOptions {
  /** The container's environment (DEVOS_RUN_ID, DEVOS_PROXY_TOKEN, DEVOS_EGRESS_HOSTS). The token is removed from it once read. */
  env: Record<string, string | undefined>;
  /** Path of the model key file. */
  keyFile: string;
  /** Port of the CONNECT listener. */
  proxyPort: number;
  /** Port of the model route listener. */
  modelPort: number;
  /** Listen address (default 0.0.0.0, the container's network). */
  host?: string;
  /** One decision line per call (default: JSON on stdout). */
  log?: (entry: ProxyLog) => void;
  /** One operational line, already JSON (default: stderr). */
  report?: (line: string) => void;
  /** Tests only: passed through to both listeners. */
  lookup?: (host: string) => Promise<string[]>;
  /** Tests only: passed through to the CONNECT listener. */
  dial?: (address: string, port: number) => net.Socket;
  /** Tests only: passed through to the model route. */
  modelRequest?: ModelRequestOpener;
}

export interface StartedProxy {
  proxy: http.Server;
  model: ModelServer;
  /**
   * Closes both listeners and ends every connection they accepted, so it never waits on a client. It resolves only once
   * the work those connections started has ended too: every tracked socket has emitted `close` and the model route holds
   * no slot (`whenIdle`, design note "Closed means released").
   */
  close(): Promise<void>;
}

const errCode = (err: NodeJS.ErrnoException): string =>
  typeof err.code === "string" && /^E[A-Z]{1,20}$/.test(err.code) ? err.code : "unknown";

/**
 * Reads the settings and the key file, then starts the CONNECT listener on `proxyPort` and the model route on
 * `modelPort`. It resolves once both are listening, or with the start-failed reason, in which case nothing is left
 * listening: a bad setting or an unreadable key file starts nothing, and a port that cannot be bound closes the other
 * listener. After start, an accept failure (EMFILE, ENFILE) reports one `egress-proxy-accept-failed` line and keeps serving.
 */
export async function startProxy(o: StartProxyOptions): Promise<StartedProxy | { error: string }> {
  const cfg = proxyConfig(o.env, () => readFileSync(o.keyFile, "utf8"));
  if ("error" in cfg) return { error: cfg.error };
  // The token is only needed by the listeners; it is removed from the environment it was read from.
  delete o.env.DEVOS_PROXY_TOKEN;
  const report = o.report ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const log = o.log ?? ((entry: ProxyLog) => { process.stdout.write(`${JSON.stringify(entry)}\n`); });
  // Codex PR375-r2: the upstream side is the proxy's too. Every socket the CONNECT listener dials is tracked, so close()
  // ends it even where an attempt keeps it open after its client has gone (a draining attempt still writing a queued upload).
  const dialled = new Set<net.Socket>();
  const baseDial = o.dial ?? defaultDial;
  const dial = (address: string, port: number): net.Socket => {
    const up = baseDial(address, port);
    dialled.add(up);
    up.once("close", () => dialled.delete(up));
    return up;
  };
  const opts = { ...cfg, log, lookup: o.lookup, dial, modelRequest: o.modelRequest };
  const proxy = connectServer(opts);
  const model = modelServer(opts);
  const host = o.host ?? "0.0.0.0";
  // Design note "Closing ends every connection" (Codex PR375-r1): every socket either listener accepts is tracked, so
  // close() and the start rollback end them instead of waiting for clients (a slow upload, an open tunnel) to go away.
  const accepted = new Set<net.Socket>();
  for (const s of [proxy, model]) {
    s.on("connection", (sock: net.Socket) => {
      accepted.add(sock);
      sock.once("close", () => accepted.delete(sock));
    });
  }
  const listen = (server: http.Server, port: number): Promise<string | null> =>
    new Promise((resolve) => {
      let listening = false;
      server.on("error", (err: NodeJS.ErrnoException) => {
        if (listening) {
          report(JSON.stringify({ event: "egress-proxy-accept-failed", reason: errCode(err) }));
          return;
        }
        resolve(`port ${port} ${errCode(err)}`);
      });
      server.once("listening", () => { listening = true; resolve(null); });
      // A synchronous throw (a bad port value) is a start failure like any other, so the other listener is still closed.
      try {
        server.listen(port, host);
      } catch (err) {
        resolve(`port ${String(port)} ${err instanceof Error && "code" in err ? errCode(err as NodeJS.ErrnoException) : "unknown"}`);
      }
    });
  const [a, b] = await Promise.all([listen(proxy, o.proxyPort), listen(model, o.modelPort)]);
  const closeOnce = async (): Promise<void> => {
    // Stop accepting first, then end what was accepted; the close callbacks run once the last socket is gone.
    const closed = Promise.all([proxy, model].map((s) => new Promise<void>((r) => { if (s.listening) s.close(() => r()); else r(); })));
    // Pre-review (r3): close() resolves only once every socket has emitted `close`, so the routes' own client-close
    // handling (which releases a model upstream request, or a dial an attempt started meanwhile) has run; anything
    // dialled in that window is ended too.
    // A socket is gone when its `close` event has run, which is also what removes it from its set; `closed` alone is set
    // before that event, so a loop that trusted it could spin on microtasks without the event ever running.
    const gone = (sock: net.Socket): Promise<void> =>
      new Promise((r) => { if (accepted.has(sock) || dialled.has(sock)) sock.once("close", () => r()); else r(); });
    // Design note "Closed means released" (Codex PR375-r3): each round waits for the work's own end events (every
    // socket's `close`, then the model route's slot release, which follows its upstream request's `close`), never for a
    // turn of the event loop; anything dialled meanwhile is ended in the next round.
    do {
      const all = [...accepted, ...dialled];
      for (const sock of all) sock.destroy();
      await Promise.all(all.map(gone));
      await model.whenIdle();
    } while (accepted.size > 0 || dialled.size > 0);
    await closed;
  };
  // Pre-review (b2-ii-b, low): one close for every caller, so a second close() waits for the same end (the listeners'
  // close callbacks included) instead of seeing listeners that no longer report `listening` and returning early.
  let closing: Promise<void> | null = null;
  const closeAll = (): Promise<void> => (closing ??= closeOnce());
  if (a !== null || b !== null) {
    await closeAll();
    return { error: (a ?? b) as string };
  }
  return { proxy, model, close: closeAll };
}
