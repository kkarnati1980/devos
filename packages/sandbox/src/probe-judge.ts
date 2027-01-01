// M3.1 c4 (docs/modules/M3.1.md, "c4 design" (3), AT11): the host's judgement of one `sandbox-probe` run. A pure
// function over what the probe measured inside (`/work/probe.json`, written by scripts/server/sandboxd/probe-inside.mjs),
// the run's end as the launcher reported it, the SHA-256 digests of the model-key file (computed host-side) and the
// Docker listings of what the run left. It returns fixed codes only: no value it reads is ever quoted, so neither a
// secret nor anything the sandbox wrote can reach the check's output.

export const PROBE_FAILS = [
  "bad-report", "example-not-refused", "direct-connected", "gateway-open", "subnet-open", "subnet-unprobed", "listed-host-down",
  "secret-inside", "key-unreadable", "scan-truncated", "run-failed", "leftover",
] as const;
export type ProbeFail = (typeof PROBE_FAILS)[number];

export interface ProbeInput {
  /** The raw text of /work/probe.json, or null when the file is missing or unreadable. */
  report: string | null;
  /** The launcher's end of the run: `exited` with exit code 0 is the only pass. */
  end: { reason: string | null; exitCode?: number };
  /** SHA-256 hex digests of the model-key file (raw and trimmed); never printed. */
  keyHashes: readonly string[];
  /** Output of `docker ps -aq` and `docker network ls -q` filtered by the run's label, after the run. */
  leftContainers: string;
  leftNetworks: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1000;
const isStatusOrCode = (v: unknown): boolean => (typeof v === "number" && Number.isSafeInteger(v) && v >= 100 && v <= 599) || (typeof v === "string" && /^[a-z-]{1,32}$/.test(v));

interface Report { example: number | string; listed: number | string; direct: boolean; gatewayOpen: number; subnetOpen: number; subnet: boolean; truncated: boolean; hashes: string[] }

function parseReport(text: string | null): Report | null {
  if (text === null || text.length > 8 * 1024 * 1024) return null;
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (r.v !== 1 || !isStatusOrCode(r.example) || !isStatusOrCode(r.listed) || typeof r.direct !== "boolean") return null;
  if (!isCount(r.gatewayOpen) || !isCount(r.subnetOpen) || typeof r.truncated !== "boolean" || typeof r.gateway !== "boolean" || typeof r.subnet !== "boolean") return null;
  if (!Array.isArray(r.hashes) || r.hashes.length > 100_000 || !r.hashes.every((h) => typeof h === "string" && HEX64.test(h))) return null;
  // An empty scan proves nothing was looked at: the file scan itself must have read at least one file, because
  // environment hashes fill `hashes` even when the traversal read nothing (Codex PR584-r3, low).
  if (r.hashes.length === 0) return null;
  if (typeof r.files !== "number" || !Number.isSafeInteger(r.files) || r.files < 1 || r.files > 1_000_000) return null;
  return { example: r.example as number | string, listed: r.listed as number | string, direct: r.direct, gatewayOpen: r.gatewayOpen, subnetOpen: r.subnetOpen, subnet: r.subnet, truncated: r.truncated, hashes: r.hashes as string[] };
}

/** The AT11 verdict: an empty list is a pass; otherwise every failed condition, each once, in PROBE_FAILS order. */
export function judgeProbe(i: ProbeInput): ProbeFail[] {
  const fails = new Set<ProbeFail>();
  if (i.end.reason !== "exited" || i.end.exitCode !== 0) fails.add("run-failed");
  if (i.leftContainers.trim() !== "" || i.leftNetworks.trim() !== "") fails.add("leftover");
  const r = parseReport(i.report);
  if (r === null) fails.add("bad-report");
  else {
    // A refusal is the proxy's own 403 to the CONNECT (`proxy-refused`, Codex PR584-r1 (3)); an answer of the origin (a
    // number, even 403), any other code, or no answer is not proved refused.
    if (r.example !== "proxy-refused") fails.add("example-not-refused");
    if (r.direct) fails.add("direct-connected");
    if (r.gatewayOpen > 0) fails.add("gateway-open");
    if (r.subnetOpen > 0) fails.add("subnet-open");
    // The bridge address must have been probed: a probe that found no subnet proves nothing about it (pre-review).
    if (!r.subnet) fails.add("subnet-unprobed");
    // Only a number is the listed host's own answer over the tunnel (a proxy answer is a fixed code).
    if (typeof r.listed !== "number" || r.listed < 200 || r.listed > 399) fails.add("listed-host-down");
    if (r.truncated) fails.add("scan-truncated");
    const keys = new Set(i.keyHashes.filter((h) => HEX64.test(h)));
    if (keys.size === 0) fails.add("key-unreadable");
    else if (r.hashes.some((h) => keys.has(h))) fails.add("secret-inside");
  }
  return PROBE_FAILS.filter((f) => fails.has(f));
}
