import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import process from "node:process";
import { promisify } from "node:util";

import {
  isProcessIncarnationLive,
  processIncarnationsEqual,
  readProcessIncarnation,
  type ProcessIncarnation,
} from "@mono-agent/conversation/process-incarnation";

export interface LaunchdProcessIdentity {
  readonly pid: number;
  readonly incarnation: ProcessIncarnation;
}

export interface LaunchdLauncherProcesses {
  readonly service: LaunchdProcessIdentity;
  readonly worker: LaunchdProcessIdentity;
}

export type ProbeLaunchdLauncher = (input: {
  readonly pid: number;
  readonly uid: number;
  readonly launcherPath: string;
  readonly nodePath: string;
}) => Promise<LaunchdLauncherProcesses | undefined>;

const exec = promisify(execFile);

async function run(command: string, args: readonly string[]): Promise<string> {
  return (await exec(command, args, {
    // lsof escapes non-ASCII path bytes in the C locale (including the
    // en dash in an agent's bundle name). Use a fixed UTF-8 locale for paths.
    env: { PATH: "/usr/bin:/bin", LC_ALL: command === "/usr/sbin/lsof" ? "en_US.UTF-8" : "C" }, maxBuffer: 2 * 1024 * 1024, timeout: 2_000,
  })).stdout;
}

export const probeLaunchdLauncher: ProbeLaunchdLauncher = async (input) => {
  if (process.platform !== "darwin") return undefined;
  try {
    const serviceBefore = await readProcessIncarnation(input.pid);
    if (serviceBefore === undefined) return undefined;
    const child = await singleChild(input.pid, input.uid);
    if (child === undefined) return undefined;
    const workerBefore = await readProcessIncarnation(child);
    if (workerBefore === undefined) return undefined;
    const [launcherMatches, nodeMatches] = await Promise.all([
      executableMatches(input.pid, input.launcherPath),
      executableMatches(child, input.nodePath),
    ]);
    if (!launcherMatches || !nodeMatches || child !== await singleChild(input.pid, input.uid)) return undefined;
    const [serviceAfter, workerAfter] = await Promise.all([
      readProcessIncarnation(input.pid), readProcessIncarnation(child),
    ]);
    if (serviceAfter === undefined || workerAfter === undefined
      || !processIncarnationsEqual(serviceBefore, serviceAfter)
      || !processIncarnationsEqual(workerBefore, workerAfter)) return undefined;
    return {
      service: { pid: input.pid, incarnation: serviceAfter },
      worker: { pid: child, incarnation: workerAfter },
    };
  } catch {
    return undefined;
  }
};

export async function launchdProcessStillLive(identity: LaunchdProcessIdentity): Promise<boolean> {
  return await isProcessIncarnationLive(identity.pid, identity.incarnation);
}

async function singleChild(pid: number, uid: number): Promise<number | undefined> {
  const rows = (await run("/bin/ps", ["-ax", "-o", "pid=,ppid=,uid="])).trim().split("\n");
  const processes = new Map<number, { parent: number; uid: number }>();
  for (const row of rows) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(row);
    if (match === null) return undefined;
    const processId = Number(match[1]);
    if (processes.has(processId)) return undefined;
    processes.set(processId, { parent: Number(match[2]), uid: Number(match[3]) });
  }
  if (processes.get(pid)?.uid !== uid) return undefined;
  const candidates = [...processes].filter(([, value]) => value.parent === pid);
  return candidates.length === 1 && candidates[0]?.[1].uid === uid ? candidates[0][0] : undefined;
}

async function executableMatches(pid: number, path: string): Promise<boolean> {
  const canonical = await realpath(path);
  const initial = await stat(canonical, { bigint: true });
  if (!initial.isFile()) return false;
  const lines = (await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-FfDin"])).trimEnd().split("\n");
  if (lines[0] !== `p${pid}` || (lines.length - 1) % 4 !== 0) return false;
  let matches = 0;
  for (let i = 1; i < lines.length; i += 4) {
    const [, device = "", inode = "", name] = lines.slice(i, i + 4);
    if (lines[i] !== "ftxt" || !/^D0x[0-9a-f]+$/u.test(device) || !/^i\d+$/u.test(inode)
      || name === undefined || !name.startsWith("n")) return false;
    if (name.slice(1) === canonical && BigInt(device.slice(1)) === initial.dev && BigInt(inode.slice(1)) === initial.ino) matches++;
  }
  const final = await stat(path, { bigint: true });
  return matches === 1 && initial.dev === final.dev && initial.ino === final.ino
    && initial.ctimeNs === final.ctimeNs && initial.size === final.size;
}

export type ProbeLaunchdProcessGroup = (servicePid: number, members: readonly number[], uid: number) => Promise<boolean>;

/** A control-only check for trace writers when the cached job grammar is unknown. */
export const probeLaunchdProcessGroup: ProbeLaunchdProcessGroup = async (servicePid, members, uid) => {
  const pids = [...new Set([servicePid, ...members])];
  if (process.platform !== "darwin" || pids.length > 128 || pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) return false;
  try {
    const output = await run("/bin/ps", ["-p", pids.join(","), "-o", "pid=,pgid=,uid="]);
    const expected = new Set(pids);
    for (const line of output.trim().split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/u.exec(line);
      if (match === null || !expected.delete(Number(match[1])) || Number(match[2]) !== servicePid || Number(match[3]) !== uid) return false;
    }
    return expected.size === 0;
  } catch {
    return false;
  }
};
