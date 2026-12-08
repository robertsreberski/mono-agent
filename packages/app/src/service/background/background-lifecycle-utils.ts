import {
  bootout,
  launchdServiceInfo,
} from "../launchd/launchd.js";
import type { LaunchctlResult, LaunchctlRunner } from "../launchd/launchd.js";

import { launchdWorkerInfo, type LaunchdWorkerOptions, type LaunchdWorkerServiceInfo, type LaunchdWriterHistory } from "../launchd/launchd-worker.js";
import { launchdProcessStillLive, type LaunchdProcessIdentity } from "../launchd/launcher-process.js";

export interface PollOptions {
  readonly timeoutMs: number;
  readonly intervalMs: number;
}

interface LifecyclePollDeps {
  readonly runner: LaunchctlRunner;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly isAlive: (pid: number) => boolean;
}

type UnloadLaunchdServiceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: LaunchctlResult };

export async function unloadLaunchdService(
  label: string,
  service: LaunchdWorkerServiceInfo,
  ownedPids: readonly number[],
  deps: LifecyclePollDeps,
  uid: number,
  poll: PollOptions,
  beforeLoadedBootout?: () => Promise<void>,
  worker?: LaunchdWorkerOptions,
  history?: LaunchdWriterHistory,
): Promise<UnloadLaunchdServiceResult> {
  const observedPids = new Set(uniquePids([service.pid, ...ownedPids]));
  const incarnations = new Map<string, LaunchdProcessIdentity>();
  const unverified = new Set<number>();
  let reportedUnrecognized = false;
  const observe = (info: LaunchdWorkerServiceInfo): boolean => {
    if (info.processes !== undefined) {
      unverified.delete(info.processes.service.pid);
      for (const identity of [info.processes.service, info.processes.worker]) {
        observedPids.delete(identity.pid);
        incarnations.set(`${identity.pid}:${JSON.stringify(identity.incarnation)}`, identity);
      }
    } else if (info.pid !== undefined && ![...incarnations.values()].some((identity) => identity.pid === info.pid)) {
      observedPids.add(info.pid);
    }
    if (worker !== undefined && info.loaded && info.form === undefined) {
      if (worker.onUnrecognized === undefined) return false;
      if (!reportedUnrecognized) worker.onUnrecognized();
      reportedUnrecognized = true;
      return true;
    }
    // launchd owns the entire job process group (we do not abandon it or
    // detach Node). A loaded job with no PID is between incarnations, not
    // a live unverified launcher. Retain all previously observed writers.
    return worker === undefined || !info.loaded || info.pid === undefined || info.form === "legacy"
      || info.processes !== undefined;
  };
  const read = async (): Promise<LaunchdWorkerServiceInfo> => worker === undefined
    ? await launchdServiceInfo(deps.runner, label, uid)
    : await launchdWorkerInfo(deps.runner, label, uid, worker);
  for (const prior of history?.readings ?? []) {
    if (!observe(prior) && prior.pid !== undefined) unverified.add(prior.pid);
  }
  if (!observe(service)) return unprovenWriter();
  try {
    await beforeLoadedBootout?.();
  } catch (error) {
    return {
      ok: false,
      failure: { code: 1, stdout: "", stderr: maintenanceErrorMessage(error) },
    };
  }
  let current = await read();
  if (!observe(current)) return unprovenWriter();
  const capturedServicePid = current.pid;
  const removed = current.loaded
    ? await bootout(deps.runner, label, uid)
    : { code: 0, stdout: "", stderr: "" };
  let lostWriter = history?.incomplete === true;
  const stopped = await pollUntil(deps, poll, async () => {
    current = await read();
    // launchctl may continue to report the stopping job after its children
    // exit. If a new PID appears we still need evidence for that incarnation.
    if (!observe(current) && current.pid !== undefined && current.pid !== capturedServicePid) {
      lostWriter = true;
    }
    if (!current.loaded) {
      for (const pid of unverified) if (!deps.isAlive(pid)) unverified.delete(pid);
    }
    return !lostWriter && unverified.size === 0 && !current.loaded && [...observedPids].every((pid) => !deps.isAlive(pid))
      && (await Promise.all([...incarnations.values()].map((identity) => (worker?.isProcessLive ?? launchdProcessStillLive)(identity)))).every((alive) => !alive);
  });
  if (!stopped) {
    const livePids = [...observedPids].filter((pid) => deps.isAlive(pid));
    for (const identity of incarnations.values()) {
      if (await (worker?.isProcessLive ?? launchdProcessStillLive)(identity)) livePids.push(identity.pid);
    }
    const detail = lostWriter || unverified.size > 0 ? "A replacement writer appeared without verifiable worker ownership"
      : current.loaded ? `launchd still reports ${label} loaded after bootout`
        : `${label} pid(s) ${uniquePids(livePids).join(", ")} remained alive after bootout`;
    return { ok: false, failure: lifecycleFailure(removed, detail) };
  }
  return { ok: true };
}

function unprovenWriter(): UnloadLaunchdServiceResult {
  return { ok: false, failure: { code: 1, stdout: "", stderr: "Could not verify the launchd worker and its writer PID before bootout; definitions were preserved." } };
}

export async function pollUntil(
  deps: Pick<LifecyclePollDeps, "now" | "sleep">,
  options: PollOptions,
  condition: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = deps.now() + options.timeoutMs;
  for (;;) {
    if (await condition()) return true;
    if (deps.now() >= deadline) return false;
    await deps.sleep(options.intervalMs);
  }
}

export function lifecycleFailure(result: LaunchctlResult, detail: string): LaunchctlResult {
  return {
    code: result.code === 0 ? 1 : result.code,
    stdout: result.stdout,
    stderr: [result.stderr.trim(), detail].filter((value) => value.length > 0).join("\n"),
  };
}

export function uniquePids(values: readonly (number | undefined)[]): number[] {
  return [...new Set(values.filter((value): value is number => value !== undefined && value > 0))];
}

export function maintenanceErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const result = error as { readonly code?: unknown; readonly stdout?: unknown; readonly stderr?: unknown };
    const detail = [result.stderr, result.stdout]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)
      ?.trim();
    if (detail !== undefined) return detail;
    if (typeof result.code === "number") return `launchctl exited ${result.code}`;
  }
  return String(error);
}

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}
