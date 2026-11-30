// M3.1-a (docs/modules/M3.1.md, decision 3): the egress proxy's per-connection decision. HTTPS only (CONNECT host:443),
// an exact host name from the run's allow-list, and no resolved address in F2's internal ranges. The proxy connects to
// an address it checked, so a second lookup cannot rebind it (part b).
import net from "node:net";

// ---- F2 internal-address block. Same rules as apps/api/src/analyst-adapter.ts `isBlockedAddress` and the golden-path
// template's safeFetch (DevOS's own code, copied so this package does not depend on the API app). ----
const V4_BLOCKED: ReadonlyArray<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
];
const v4int = (ip: string): number => ip.split(".").reduce((a, o) => a * 256 + Number(o), 0);
const inV4 = (ip: string, [base, bits]: [string, number]): boolean =>
  bits === 0 || Math.floor(v4int(ip) / 2 ** (32 - bits)) === Math.floor(v4int(base) / 2 ** (32 - bits));
function v6words(ip: string): number[] {
  let s = ip.toLowerCase().split("%")[0] ?? "";
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) { const v = v4int(m[2] ?? ""); s = `${m[1] ?? ""}${(v >>> 16).toString(16)}:${(v & 0xffff).toString(16)}`; }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const fill = tail !== undefined ? Array(Math.max(0, 8 - h.length - t.length)).fill("0") : [];
  return [...h, ...fill, ...t].map((w) => parseInt(w || "0", 16));
}
/** True when the proxy must never connect to the address (private, loopback, link-local, tailnet, reserved, …). */
export function isBlockedAddress(ip: string): boolean {
  const fam = net.isIP(ip);
  if (fam === 4) return V4_BLOCKED.some((r) => inV4(ip, r));
  if (fam !== 6) return true;
  const words = v6words(ip);
  const w = (i: number): number => words[i] ?? 0;
  if (words.length !== 8 || words.some((x) => Number.isNaN(x))) return true;
  const embedded = (): string => `${w(6) >> 8}.${w(6) & 255}.${w(7) >> 8}.${w(7) & 255}`;
  if (words.slice(0, 7).every((x) => x === 0) && (w(7) === 0 || w(7) === 1)) return true;
  if (words.slice(0, 5).every((x) => x === 0) && w(5) === 0xffff) return isBlockedAddress(embedded());
  if (words.slice(0, 6).every((x) => x === 0)) return isBlockedAddress(embedded());
  if (w(0) === 0x64 && w(1) === 0xff9b) return isBlockedAddress(embedded());
  if (words.slice(0, 4).every((x) => x === 0) && w(4) === 0xffff && w(5) === 0) return isBlockedAddress(embedded());
  if (w(0) === 0x2002) return isBlockedAddress(`${w(1) >> 8}.${w(1) & 255}.${w(2) >> 8}.${w(2) & 255}`);
  if (w(0) === 0x0100 && words.slice(1, 4).every((x) => x === 0)) return true;
  if ((w(0) & 0xffc0) === 0xfec0) return true;
  if ((w(0) & 0xfe00) === 0xfc00) return true;
  if ((w(0) & 0xffc0) === 0xfe80) return true;
  if ((w(0) & 0xff00) === 0xff00) return true;
  if (w(0) === 0x2001 && w(1) === 0x0db8) return true;
  return false;
}

export type EgressRefusal = "not-listed" | "port" | "ip-literal" | "internal-address" | "no-address";
export type EgressDecision = { allow: true } | { allow: false; reason: EgressRefusal };

/** The name the proxy matches and dials: ASCII only, lower case, one trailing dot removed; null when not a plain name. */
export function canonicalHost(host: unknown): string | null {
  if (typeof host !== "string" || !/^[A-Za-z0-9.-]{1,254}$/.test(host)) return null;
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === "" ? null : h;
}

/** One CONNECT target: `host` as the client sent it, `resolved` the addresses the proxy looked up for it. */
export function egressDecision(host: string, port: number, allow: readonly string[], resolved: readonly string[]): EgressDecision {
  // Pre-review: only ASCII letters, digits, dots and hyphens before lower-casing, so no non-ASCII letter can fold into
  // a listed name (e.g. U+212A KELVIN SIGN → "k"). The proxy dials the canonical name `canonicalHost` returns.
  if (typeof host === "string" && (host.startsWith("[") || net.isIP(host) !== 0)) return { allow: false, reason: "ip-literal" };
  const h = canonicalHost(host);
  if (h === null) return { allow: false, reason: "not-listed" };
  if (net.isIP(h) !== 0) return { allow: false, reason: "ip-literal" };
  if (port !== 443) return { allow: false, reason: "port" };
  if (!allow.includes(h)) return { allow: false, reason: "not-listed" };
  if (!Array.isArray(resolved) || resolved.length === 0) return { allow: false, reason: "no-address" };
  // Every address must be public: one internal answer refuses the name (a mixed answer is a rebinding attempt).
  if (resolved.some((a) => isBlockedAddress(a))) return { allow: false, reason: "internal-address" };
  return { allow: true };
}
