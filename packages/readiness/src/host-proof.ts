// S6-c2-b-3a (docs/modules/S6.md, decision 19): what must hold on this host before an app's image is built. Both are read
// from the kernel at that moment, never from a file that says what was once set. Anything unexpected is "not proved".
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./source-scan.js";

/** Docker's default bridge, on which a build's `RUN` steps run, and its gateway (S4-b2e, decision 6). */
const NET = "172.17.0.0/16", GATEWAY = "172.17.0.1";
const FWD = "DEVOS-ISO-FWD", IN = "DEVOS-ISO-IN";
const dns = (chain: string, to: string, then: string): string[] => ["udp", "tcp"].map((p) => `-A ${chain} -s ${NET}${to} -p ${p} -m ${p} --dport 53 -j ${then}`);
const replies = (chain: string): string => `-A ${chain} -s ${NET} -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN`;
const drops = (nets: readonly string[]): string[] => nets.map((n) => `-A ${FWD} -s ${NET} -d ${n} -j DROP`);
/** S4-b2e's rules (DEVOS-130) as `iptables -S` prints them. They come first in their chains, so no other rule decides before them. */
const FIRST: Readonly<Record<string, readonly string[]>> = {
  FORWARD: [`-A FORWARD -j ${FWD}`],
  INPUT: [`-A INPUT -j ${IN}`],
  [FWD]: [
    replies(FWD), `-A ${FWD} -s ${NET} -d ${NET} -j RETURN`,
    ...drops(["100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "0.0.0.0/8", "224.0.0.0/4", "240.0.0.0/4"]),
    ...dns(FWD, "", "RETURN"), ...drops(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]),
  ],
  [IN]: [replies(IN), ...dns(IN, ` -d ${GATEWAY}/32`, "ACCEPT"), `-A ${IN} -s ${NET} -j DROP`],
};
const READ_MS = 10_000;

/** Whether the guard of the build's network holds now: Docker's bridge is the one that the rules name, and they decide first. */
export async function bridgeGuarded({ docker = "docker", iptables = ["iptables"] }: { docker?: string; iptables?: readonly string[] } = {}): Promise<boolean> {
  const net = await run(docker, ["network", "inspect", "--format", "{{json .IPAM.Config}} {{.Driver}} {{.EnableIPv6}}", "bridge"], { timeoutMs: READ_MS, env: dockerEnv() });
  const said = /^(\[.*\]) bridge false$/.exec(net.out.toString("utf8").trim());
  if (net.code !== 0 || said === null) return false;
  const pools = JSON.parse(said[1]!) as { Subnet?: unknown; Gateway?: unknown }[];
  const [pool] = pools;
  if (pools.length !== 1 || pool?.Subnet !== NET || pool.Gateway !== GATEWAY) return false;
  // The whole table in one read, so the jumps and the chains are of one moment.
  const [cmd, ...args] = iptables as [string, ...string[]];
  const table = await run(cmd, [...args, "-w", "5", "-S"], { timeoutMs: READ_MS });
  if (table.code !== 0) return false;
  const rules = table.out.toString("utf8").split("\n");
  return Object.entries(FIRST).every(([chain, first]) => {
    const has = rules.filter((r) => r.startsWith(`-A ${chain} `));
    return first.every((r, i) => has[i] === r);
  });
}

/** The control group of every build. Without a dash, because a dash in a slice's name puts it inside another one. */
export const SLICE = "devosscan.slice";
/** The most that a build may use: 4 GiB without swap, two processors, 2,048 processes and threads. */
const MOST = { memory: 4 * 1024 ** 3, cpus: 2, pids: 2_048 };

/** Whether the build's control group is there and holds its limits now. Docker would make a missing one, without any limit. */
export async function groupLimited({ docker = "docker", cgroups = "/sys/fs/cgroup" }: { docker?: string; cgroups?: string } = {}): Promise<boolean> {
  // Under another driver or the older kernel interface the slice's name means something else, or nothing.
  const how = await run(docker, ["info", "--format", "{{.CgroupDriver}} {{.CgroupVersion}}"], { timeoutMs: READ_MS, env: dockerEnv() });
  if (how.code !== 0 || how.out.toString("utf8").trim() !== "systemd 2") return false;
  const numbers = async (file: string): Promise<number[]> => (await readFile(join(cgroups, SLICE, file), "utf8")).trim().split(/\s+/).map((n) => (/^\d+$/.test(n) ? Number(n) : Infinity));
  const [memory, swap, cpu, pids] = [await numbers("memory.max"), await numbers("memory.swap.max"), await numbers("cpu.max"), await numbers("pids.max")];
  return memory[0]! <= MOST.memory && swap[0] === 0 && cpu[0]! / cpu[1]! <= MOST.cpus && pids[0]! <= MOST.pids;
}

/** Where Docker answers; nothing else of the service's environment reaches a program. */
export const dockerEnv = (): Record<string, string> => (process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST });
