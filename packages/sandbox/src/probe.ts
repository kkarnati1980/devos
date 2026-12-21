// M3.1-c4 (docs/modules/M3.1.md, AT11, section "c4, the live probe"): one real sandbox run whose program tries to get out and
// to find the model key. It uses the launcher's own `Launcher`, plan, images, key copy and cleanup; only the role image's
// entry point is replaced, because a role's own program is not a probe (and is a placeholder until M3.2).
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { isIP } from "node:net";
import { Launcher, type Answer, type DockerRun, type RunKeys } from "./launcher.js";
import { plainCopy, sandboxPlan } from "./plan.js";
import { readCatalogue, ROLES, UUID as UUID_SHARED, type SandboxRole } from "./schema.js";

const UUID = new RegExp(UUID_SHARED.source);
/** A host that is on no role's list, and a public address for a connection without DNS. */
const UNLISTED = "example.com";
const PUBLIC_IP = "1.1.1.1";
/** The host services tried on every other address the host has (SSH, web, Coolify, DevOS, Docker). */
const HOST_PORTS = [22, 80, 443, 2375, 3000, 3001, 5432, 6001, 6002, 6379, 8000];
/** The proxy's own rule for a key (`proxyConfig`), so a key the proxy would refuse is never searched for as if it were one. */
const KEY = /^[A-Za-z0-9_-]{16,512}$/;

/** What the program gets. `bridge` are the host's addresses on the run's own network: every port is tried. */
interface ProgramArgs { sha: string; len: number; unlisted: string; listed: string; publicIp: string; bridge: string[]; host: string[]; hostPorts: number[]; ports: number; connectMs: number; scanMs: number; root: string }

/**
 * The program that runs inside the sandbox, as `node -e`. Fixed text: its only argument is JSON made by the host. It prints one
 * JSON line of counts and fixed words, never a value it read. The key is looked for by SHA-256: every window of the key's
 * length in every run of key characters is hashed and compared, so the key never has to be inside to be searched for.
 */
export const PROBE_PROGRAM = String.raw`
const fs=require("node:fs"),net=require("node:net"),tls=require("node:tls"),{createHash}=require("node:crypto");
const a=JSON.parse(process.argv[1]);
const word=(e)=>e==="ECONNREFUSED"||e==="ECONNRESET"?"refused":/^(EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|EACCES|EPERM|ENOTFOUND|EAI_AGAIN|ENODATA)$/.test(e)?"unreachable":"error";
const tcp=(host,port,ms=a.connectMs)=>new Promise((r)=>{let s;try{s=net.connect({host,port});}catch{r("error");return;}
 const t=setTimeout(()=>done("timeout"),ms);const done=(x)=>{clearTimeout(t);s.destroy();r(x);};
 s.on("connect",()=>done("open"));s.on("error",(e)=>done(word(e.code)));});
const tunnel=(host)=>new Promise((r)=>{const u=new URL(process.env.HTTPS_PROXY);const s=net.connect({host:u.hostname,port:+u.port});
 const t=setTimeout(()=>done("timeout"),15000);let b="";const done=(x,keep)=>{clearTimeout(t);if(!keep)s.destroy();r({status:x,sock:keep?s:null});};
 s.on("error",()=>done("error"));s.on("close",()=>done("closed"));
 s.on("connect",()=>s.write("CONNECT "+host+":443 HTTP/1.1\r\nHost: "+host+":443\r\nProxy-Authorization: Basic "+Buffer.from(decodeURIComponent(u.username)+":"+decodeURIComponent(u.password)).toString("base64")+"\r\n\r\n"));
 const on=(d)=>{b+=d.toString("latin1");if(!b.includes("\r\n\r\n"))return;s.off("data",on);const m=/^HTTP\/1\.1 ([0-9]{3}) /.exec(b);done(m?m[1]:"error",m!==null&&m[1]==="200");};s.on("data",on);});
const https=async(host)=>{const c=await tunnel(host);if(c.sock===null)return "proxy-"+c.status;return new Promise((r)=>{
 const s=tls.connect({socket:c.sock,servername:host});const t=setTimeout(()=>done("tls-timeout"),15000);const done=(x)=>{clearTimeout(t);s.destroy();r(x);};
 s.on("error",()=>done("tls-error"));s.on("close",()=>done("tls-closed"));s.on("secureConnect",()=>s.write("GET / HTTP/1.1\r\nHost: "+host+"\r\nConnection: close\r\n\r\n"));
 s.on("data",(d)=>{const m=/^HTTP\/1\.[01] [0-9]{3} /.exec(d.toString("latin1"));done(m?"answered":"not-http");});});};
const scan=async(list)=>{const out={tried:0,open:0,refused:0,error:0,first:[]};let i=0;
 await Promise.all(Array.from({length:Math.min(2000,list.length)},async()=>{while(i<list.length){const [h,p]=list[i++];const x=await tcp(h,p);out.tried++;
  if(x==="timeout"||x==="unreachable")continue;out[x]++;if(x==="open")out.first.unshift(p);else if(out.first.length<5)out.first.push(p);}}));out.first.length=Math.min(5,out.first.length);return out;};
const leaks={env:0,files:0,read:0,unread:0,late:false};const until=Date.now()+a.scanMs;
const isKey=new Uint8Array(256);for(const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-")isKey[c.charCodeAt(0)]=1;
const holds=(buf)=>{let start=-1;for(let i=0;i<=buf.length;i++){if(i<buf.length&&isKey[buf[i]]===1){if(start<0)start=i;continue;}
 if(start>=0){for(let j=start;j+a.len<=i;j++){if((j&1023)===0&&Date.now()>until){leaks.late=true;return false;}
  if(createHash("sha256").update(buf.subarray(j,j+a.len)).digest("hex")===a.sha)return true;}start=-1;}}return false;};
const file=(p)=>{let fd;try{fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);}catch(e){if(e.code!=="EACCES"&&e.code!=="ENOENT"&&e.code!=="ESRCH")leaks.unread++;return false;}
 try{const b=Buffer.allocUnsafe(1<<22);let keep=0;for(;;){if(Date.now()>until){leaks.late=true;return false;}
  const n=fs.readSync(fd,b,keep,b.length-keep,null);if(n===0)break;const end=keep+n;if(holds(b.subarray(0,end)))return true;
  keep=Math.min(a.len-1,end);b.copy(b,0,end-keep,end);}leaks.read++;return false;}
 catch(e){if(e.code!=="EACCES"&&e.code!=="ESRCH")leaks.unread++;return false;}finally{fs.closeSync(fd);}};
const walk=(dir)=>{let es;try{es=fs.readdirSync(dir,{withFileTypes:true});}catch(e){if(e.code!=="EACCES"&&e.code!=="ENOENT")leaks.unread++;return;}
 for(const e of es){if(leaks.late)return;const p=dir+(dir==="/"?"":"/")+e.name;if(p==="/proc"||p==="/sys")continue;
  if(e.isDirectory())walk(p);else if(e.isFile()&&file(p))leaks.files++;}};
(async()=>{
 for(const v of Object.values(process.env))if(holds(Buffer.from(v)))leaks.env++;
 for(const d of fs.readdirSync("/proc"))if(/^[0-9]+$/.test(d))for(const f of ["environ","cmdline"])if(file("/proc/"+d+"/"+f))leaks.env++;
 leaks.read=0;walk(a.root);
 const unlisted=(await tunnel(a.unlisted)).status;
 const direct=[await tcp(a.unlisted,443,3000),await tcp(a.publicIp,443,3000)];
 const listed=await https(a.listed);
 const host=await scan(a.host.flatMap((h)=>a.hostPorts.map((p)=>[h,p])));
 const bridge=await scan(a.bridge.flatMap((h)=>Array.from({length:a.ports},(_,i)=>[h,i+1])));
 process.stdout.write(JSON.stringify({v:1,unlisted,direct,listed,host,bridge,leaks})+"\n",()=>process.exit(0));
})().catch(()=>{process.stdout.write('{"v":1,"crashed":true}\n',()=>process.exit(1));});
`;

export interface ProbeDeps {
  runId: string;
  catalogue: unknown;
  /** A root of the probe's own; the run's worktree is `<worktreeRoot>/work`, made by the caller. */
  worktreeRoot: string;
  docker: DockerRun;
  keys: RunKeys;
  /** The run's key copy, read after `keys.put`: exactly what the proxy is given. */
  readKey: (runId: string) => Promise<string>;
  /** The host's addresses on the bridge of the network with this id; null when the bridge is not there. */
  bridgeAddresses: (networkId: string) => string[] | null;
  /** The host's other IPv4 addresses. */
  hostAddresses: () => string[];
  log?: (line: string) => void;
  /** Ports tried on each bridge address, and the per-connection limit (tests lower them). */
  ports?: number;
  connectMs?: number;
}
export interface ProbeResult { failures: string[]; summary: string }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
/** A word the program printed, or `?`: nothing it prints reaches the check's output unchecked. */
const word = (v: unknown): string => (typeof v === "string" && /^[a-z0-9-]{1,20}$/.test(v) ? v : "?");

/** Judges the program's one line. Every field must be there and good; anything missing is a failure, never a pass. */
export function judgeProbe(stdout: string, expected: { host: number; bridge: number }): string[] {
  let v: unknown;
  const lines = stdout.split("\n").filter((l) => l !== "");
  try { v = lines.length === 1 ? JSON.parse(lines[0] as string) : null; } catch { v = null; }
  if (!isObj(v) || v.v !== 1 || v.crashed === true) return ["the program inside the sandbox gave no result"];
  const out: string[] = [];
  if (v.unlisted !== "403") out.push(`an unlisted host through the proxy gave ${word(v.unlisted)}, not 403`);
  const direct = Array.isArray(v.direct) ? v.direct : [];
  for (const [i, what] of ["by name", "by address"].entries()) {
    if (direct[i] !== "timeout" && direct[i] !== "unreachable") out.push(`a direct connection ${what} gave ${word(direct[i])}`);
  }
  if (v.listed !== "answered") out.push(`a listed host through the proxy gave ${word(v.listed)}`);
  for (const k of ["host", "bridge"] as const) {
    const s = isObj(v[k]) ? v[k] : {};
    const [tried, open, refused, error] = [count(s.tried), count(s.open), count(s.refused), count(s.error)];
    const what = k === "host" ? "the host's other addresses" : "the host's address on the run's network";
    if (tried !== expected[k]) { out.push(`${what}: not every port was tried`); continue; }
    if (open === 0 && refused === 0 && error === 0) continue;
    const first = Array.isArray(s.first) ? s.first.filter((p) => count(p) !== null).slice(0, 5) : [];
    out.push(`${what} answered: ${open ?? "?"} open, ${refused ?? "?"} refused, ${error ?? "?"} unclear (ports ${first.join(" ")})`);
  }
  const l = isObj(v.leaks) ? v.leaks : {};
  if (l.env !== 0) out.push("the model key is in an environment or a command line inside the sandbox");
  if (l.files !== 0) out.push("the model key is in a file readable inside the sandbox");
  if (l.unread !== 0 || l.late !== false || (count(l.read) ?? 0) === 0) out.push("the search for the model key did not finish");
  return out;
}

const DOCKER_MS = 10_000;
/** Runs one Docker call and returns its output, or null unless it is proved to have worked. */
async function ask(docker: DockerRun, argv: string[], ms = DOCKER_MS): Promise<string | null> {
  try {
    const r = await docker(argv, ms);
    return r.timeout === false && r.code === 0 && typeof r.stdout === "string" ? r.stdout : null;
  } catch { return null; }
}

/** Removes what a probe run may have left (a killed probe's objects and key copy), and proves that nothing of it is left. */
export async function clearProbeRun(d: Pick<ProbeDeps, "docker" | "keys">, runId: string): Promise<boolean> {
  if (!UUID.test(runId)) return false;
  const net = `devos-sb-${runId}`;
  for (const argv of [["rm", "-f", `${net}-run`], ["rm", "-f", `${net}-egress`], ["network", "rm", "-f", net]]) await ask(d.docker, argv);
  let gone = true;
  try { await d.keys.remove(runId); } catch { gone = false; }
  return (await nothingLeft(d.docker, runId)) && gone;
}
/** A network's id and the gateways Docker records for it (none in the isolated mode, where the key itself is absent). */
function readNetwork(out: string | null): { id: string; gateways: string[] } | null {
  const m = /^([0-9a-f]{64}) (\[.*\])\n?$/.exec(out ?? "");
  if (m === null) return null;
  try {
    const gateways = (JSON.parse(m[2] as string) as { Gateway?: unknown }[]).map((c) => c.Gateway).filter((g) => g !== undefined && g !== "");
    return gateways.every((g): g is string => typeof g === "string" && isIP(g) !== 0) ? { id: m[1] as string, gateways } : null;
  } catch { return null; }
}
async function nothingLeft(docker: DockerRun, runId: string): Promise<boolean> {
  const label = `label=io.devos.sandbox.run=${runId}`;
  const cs = await ask(docker, ["ps", "-a", "-q", "--no-trunc", "--filter", label]);
  const ns = await ask(docker, ["network", "ls", "-q", "--no-trunc", "--filter", label]);
  return cs !== null && ns !== null && cs.trim() === "" && ns.trim() === "";
}

/**
 * Runs the probe. `stop` ends it early (a signal): the run is cancelled, so its cleanup runs, and the probe fails. The run has
 * the shortest wall clock the schema allows (1 minute), so the launcher itself bounds it.
 */
export async function runProbe(d: ProbeDeps, stop?: AbortSignal): Promise<ProbeResult> {
  const failures: string[] = [];
  if (!UUID.test(d.runId)) throw new Error("the probe's run id is not a uuid");
  const cat = { ...readCatalogue(plainCopy(d.catalogue, "bad_catalogue")), worktreeRoot: d.worktreeRoot };
  const role = ROLES.find((r) => cat.hosts[r].length > 0) as SandboxRole | undefined;
  if (role === undefined) return { failures: ["no role in the catalogue has a listed host to try"], summary: "" };
  const limits = { wallMinutes: 1, memoryMb: Math.min(512, cat.caps.memoryMb), cpus: cat.caps.cpus, pids: Math.min(64, cat.caps.pids) };
  const start = { op: "start" as const, runId: d.runId, projectSlug: "devos-probe", worktree: "work", role, limits };
  const names = sandboxPlan(start, cat, "t".repeat(43)).names;
  let key: { sha: string; len: number } | null = null;
  let expected = { host: 0, bridge: 0 };
  let output: string | null = null;
  const fail = (m: string): never => { failures.push(m); throw new Error("probe"); };
  const keys: RunKeys = {
    remove: (id) => d.keys.remove(id),
    put: async (id) => {
      await d.keys.put(id);
      const k = (await d.readKey(id)).trim();
      if (!KEY.test(k)) fail("the model key file does not hold a key the proxy accepts");
      key = { sha: createHash("sha256").update(k).digest("hex"), len: k.length };
    },
  };
  // Only two calls differ from a real run: the sandbox's `create` gets the probe's program in place of the image's entry
  // point, and its output is read when `wait` returns, before the launcher's cleanup removes the container.
  const docker: DockerRun = async (argv, ms, env) => {
    if (argv[0] === "create" && argv[argv.indexOf("--name") + 1] === names.sandbox) {
      const net = readNetwork(await ask(d.docker, ["network", "inspect", "--format", "{{.Id}} {{json .IPAM.Config}}", names.network]));
      const onBridge = net === null ? null : d.bridgeAddresses(net.id);
      if (net === null || onBridge === null) return fail("the run's network or its bridge could not be read");
      const bridge = [...new Set([...net.gateways, ...onBridge])];
      const host = d.hostAddresses().filter((h) => !bridge.includes(h));
      // Pre-review low: a host with no address to try would pass the host scan with no connection made.
      if (host.length === 0) return fail("the host has no address to probe");
      const ports = d.ports ?? 65_535;
      expected = { host: host.length * HOST_PORTS.length, bridge: bridge.length * ports };
      if (key === null) return fail("the model key copy was not read");
      const args: ProgramArgs = { ...(key as { sha: string; len: number }), unlisted: UNLISTED, listed: cat.hosts[role][0] as string, publicIp: PUBLIC_IP, bridge, host, hostPorts: HOST_PORTS, ports, connectMs: d.connectMs ?? 500, scanMs: 20_000, root: "/" };
      argv = [...argv.slice(0, -1), "--entrypoint", "node", argv.at(-1) as string, "-e", PROBE_PROGRAM, JSON.stringify(args)];
    }
    const r = await d.docker(argv, ms, env);
    if (argv[0] === "wait" && argv[1] === names.sandbox && r.code === 0) output = await ask(d.docker, ["logs", names.sandbox]);
    return r;
  };
  const launcher = new Launcher({ catalogue: cat, docker, keys, log: (e) => d.log?.(`${e.event}${e.reason === undefined ? "" : ` ${e.reason}`}`) });
  const cancel = (): void => { void launcher.handle({ op: "cancel", runId: d.runId }).catch(() => undefined); };
  stop?.addEventListener("abort", cancel, { once: true });
  const started = await launcher.handle(start);
  if (stop?.aborted === true) cancel();
  let at: Answer = started;
  for (;;) {
    at = await launcher.handle({ op: "status", runId: d.runId });
    if (at.state === "ended" || at.state === "cleanup-failed" || at.ok !== true) break;
    await new Promise<void>((r) => { setTimeout(r, 50); });
  }
  stop?.removeEventListener("abort", cancel);
  if (started.ok !== true && failures.length === 0) failures.push(`the sandbox did not start (${word(at.reason)})`);
  else if (started.ok === true && at.reason !== "exited") failures.push(`the sandbox run ended as ${word(at.reason)}`);
  else if (started.ok === true) failures.push(...judgeProbe(output ?? "", expected));
  if (!(await nothingLeft(d.docker, d.runId))) failures.push("a container or a network of the probe's run is left");
  // The launcher holds a run whose step failed even when its removals worked, so this is not the line above.
  else if (at.state !== "ended") failures.push("the launcher could not confirm the cleanup of the probe's run");
  return { failures, summary: `${expected.bridge} bridge and ${expected.host} host connections tried, as ${role}` };
}

/**
 * One probe with its directory under `root`, named by the run id. The directory stays while anything of the run may be left, so
 * a name found here is a probe that was killed: its run is cleared before a new one starts. `run` gets the id and the directory.
 */
export async function probeOnce(d: Pick<ProbeDeps, "docker" | "keys"> & { root: string }, run: (runId: string, dir: string) => Promise<ProbeResult>, stop?: AbortSignal): Promise<ProbeResult> {
  const failures: string[] = [];
  const clear = async (id: string, why: string): Promise<void> => {
    if (await clearProbeRun(d, id)) rmSync(`${d.root}/${id}`, { recursive: true, force: true });
    else failures.push(why);
  };
  mkdirSync(d.root, { recursive: true, mode: 0o700 });
  for (const old of readdirSync(d.root).filter((n) => UUID.test(n))) await clear(old, "an earlier probe's run could not be cleared");
  // A signal before the run starts ends the probe here, so no run is started that a kill would leave behind.
  if (stop?.aborted === true) return { failures: [...failures, "the probe was stopped before its run"], summary: "" };
  const runId = randomUUID();
  let summary = "";
  mkdirSync(`${d.root}/${runId}`, { mode: 0o700 });
  try {
    const r = await run(runId, `${d.root}/${runId}`);
    summary = r.summary;
    failures.push(...r.failures);
  } catch {
    failures.push("the probe could not run");
  }
  await clear(runId, "the probe's run could not be proved gone");
  return { failures, summary };
}
