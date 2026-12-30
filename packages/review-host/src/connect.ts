// M3.4-c3-b-2a (docs/modules/M3.4.md, design note "A paid call starts when its request is written"): both providers' calls
// go out through here.
import type { ClientRequest } from "node:http";

/** A provider that has not answered the handshake by then is unreachable. */
export const CONNECT_MS = 30_000;

/**
 * Writes `req` once its connection stands, its TLS handshake included, and not a byte before: opening one can take long,
 * and what was true when it was asked for need not be true any more. `begin` is asked at that moment, with no await between
 * its answer and the write; when it says false, or the connection takes longer than `connectMs`, nothing is sent and the
 * request is closed. So a call may have cost something exactly from the moment `begin` returned true.
 * The request must open a fresh socket (`agent: false`): an already-connected one never fires the event this waits for.
 */
export function writeOnceOpen(req: ClientRequest, body: Buffer, begin: () => boolean, connectMs = CONNECT_MS, now: () => number = () => performance.now()): void {
  const started = now();
  const timer = setTimeout(() => req.destroy(), connectMs);
  req.once("close", () => clearTimeout(timer));
  req.once("socket", (s) => s.once("encrypted" in s ? "secureConnect" : "connect", () => {
    clearTimeout(timer);
    if (req.destroyed) return;
    // Codex PR558-r2 (medium): a connection that stood only after the limit is too late, even when a busy event loop
    // runs this before the overdue timer. The limit is measured on the monotonic clock, never only by the timer.
    if (now() - started >= connectMs) { req.destroy(); return; }
    if (!begin()) { req.destroy(); return; }
    s.setKeepAlive(true, 30_000);
    req.end(body);
  }));
}
