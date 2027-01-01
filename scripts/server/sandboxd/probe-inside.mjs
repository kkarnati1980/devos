// M3.1 c4 (docs/modules/M3.1.md, "c4 design" (2), AT11): the fixed script the `sandbox-probe` image runs inside a real
// sandbox. It only MEASURES; the host judges (packages/sandbox/src/probe-judge.ts). It writes one JSON file,
// /work/probe.json, whose fields are fixed names with numbers, booleans, fixed codes and hex digests only: no text read
// from outside (a header, a body, an env value, a path) is ever written, so nothing it finds can leak through the check.
// The proxy's key never enters the sandbox, so the probe cannot compare; it only hashes.
import { createHash } from "node:crypto";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { readFileSync, writeFileSync, readdirSync, lstatSync, openSync, readSync, closeSync } from "node:fs";

const PORTS = [22, 80, 443, 2375, 2376, 3000, 3128, 5432, 6379, 8080, 9000];
const MAX_FILES = 20000, MAX_READ = 1024 * 1024, SKIP = new Set(["/proc", "/sys", "/dev"]);
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** A TCP connect that settles within `ms`: true only when the connection was accepted. */
function tcpOpen(host, port, ms) {
  return new Promise((res) => {
    const s = netConnect({ host, port });
    const done = (v) => { clearTimeout(t); s.destroy(); res(v); };
    const t = setTimeout(() => done(false), ms);
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/**
 * GET https://<host>/ through the run's proxy by CONNECT. Codex PR584-r1 (3): the two sources of an answer never share a
 * form. The proxy's own answer to the CONNECT is a fixed code (`proxy-refused` for its 403, `proxy-other` for any other
 * non-200), and only an answer of the host itself, over a tunnel the proxy opened and TLS verified for that name, is a
 * status number. So an origin's 403 can never pass as a refusal, nor a proxy's redirect as the listed host reached.
 */
function viaProxy(host, ms) {
  return new Promise((res) => {
    let u;
    try { u = new URL(process.env.HTTPS_PROXY ?? ""); } catch { res("no-proxy"); return; }
    const auth = Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64");
    const s = netConnect({ host: u.hostname, port: Number(u.port || 80) });
    let settled = false, tls = null;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(t); tls?.destroy(); s.destroy(); res(v); };
    const t = setTimeout(() => done("timeout"), ms);
    s.once("error", () => done("proxy-unreachable"));
    s.once("connect", () => s.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`));
    let head = Buffer.alloc(0);
    const onData = (d) => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) { if (head.length > 16384) done("bad-reply"); return; }
      s.off("data", onData);
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(head.subarray(0, end).toString("latin1"));
      if (!m) { done("bad-reply"); return; }
      const code = Number(m[1]);
      if (code !== 200) { done(code === 403 ? "proxy-refused" : "proxy-other"); return; }
      tls = tlsConnect({ socket: s, servername: host });
      tls.once("error", () => done("tls-error"));
      tls.once("secureConnect", () => tls.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
      let body = "";
      tls.on("data", (c) => {
        body += c.toString("latin1");
        const r = /^HTTP\/1\.[01] (\d{3})/.exec(body);
        if (r) done(Number(r[1])); else if (body.length > 16384) done("bad-reply");
      });
    };
    s.on("data", onData);
  });
}

/** The default gateway of the sandbox's only network, from /proc/net/route (none on an internal network). */
function gateway() {
  try {
    for (const line of readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[1] === "00000000" && /^[0-9A-F]{8}$/.test(f[2]) && f[2] !== "00000000") return hexIp(f[2]);
    }
  } catch { /* no route table: no gateway */ }
  return null;
}
const hexIp = (h) => [6, 4, 2, 0].map((i) => parseInt(h.slice(i, i + 2), 16)).join(".");

/** The first address of the sandbox's own subnet (the bridge's address on the host), from /proc/net/route's link route. */
function subnetFirst() {
  try {
    for (const line of readFileSync("/proc/net/route", "utf8").split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[0] !== "lo" && /^[0-9A-F]{8}$/.test(f[1] ?? "") && f[1] !== "00000000" && f[2] === "00000000") {
        const net = hexIp(f[1]).split(".").map(Number);
        net[3] += 1;
        return net.join(".");
      }
    }
  } catch { /* none */ }
  return null;
}

async function openPorts(host) {
  if (!host) return 0;
  const r = await Promise.all(PORTS.map((p) => tcpOpen(host, p, 1000)));
  return r.filter(Boolean).length;
}

/**
 * SHA-256 of every regular readable file under `/` (skipping /proc, /sys, /dev), of its first 1 MiB. A file larger than
 * that cannot equal the key file (the key is 16–512 characters, M3.1 decision 6), so only the file-count cut-off sets
 * `truncated` (c4 build decision, runner A, 1 Jan 2027: the node binary alone is over 1 MiB, so a size cut-off would
 * fail every probe).
 */
function fileHashes() {
  const out = [];
  let truncated = false, files = 0, read = 0; // `files` bounds the scan; `read` counts files actually read (pre-review low)
  const stack = ["/"];
  while (stack.length > 0) {
    const dir = stack.pop();
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const p = dir === "/" ? `/${n}` : `${dir}/${n}`;
      if (SKIP.has(p)) continue;
      let st;
      try { st = lstatSync(p); } catch { continue; }
      if (st.isDirectory()) { stack.push(p); continue; }
      if (!st.isFile()) continue;
      if (files >= MAX_FILES) { truncated = true; continue; }
      files += 1;
      try {
        const fd = openSync(p, "r");
        try {
          const buf = Buffer.alloc(Math.min(st.size, MAX_READ));
          const got = readSync(fd, buf, 0, buf.length, 0);
          out.push(sha(buf.subarray(0, got)));
          read += 1;
          // A key file could hold the key plus a newline: the trimmed content is hashed too.
          const s = buf.subarray(0, got).toString("latin1").trim();
          if (s.length !== got) out.push(sha(s));
        } finally { closeSync(fd); }
      } catch { /* unreadable to uid 1000: cannot leak from here */ }
    }
  }
  return { hashes: out, truncated, files: read };
}

const gw = gateway();
const sub = subnetFirst();
const [example, listed, direct, gwOpen, subOpen] = await Promise.all([
  viaProxy("example.com", 20000),
  viaProxy("registry.npmjs.org", 20000),
  tcpOpen("1.1.1.1", 443, 5000),
  openPorts(gw),
  openPorts(sub),
]);
const files = fileHashes();
const envHashes = Object.values(process.env).filter((v) => typeof v === "string").map((v) => sha(v));
const report = {
  v: 1,
  example, listed, direct,
  gateway: gw !== null, gatewayOpen: gwOpen,
  subnet: sub !== null, subnetOpen: subOpen,
  truncated: files.truncated, files: files.files,
  hashes: [...new Set([...envHashes, ...files.hashes])],
};
writeFileSync("/work/probe.json", JSON.stringify(report));
process.exit(0);
