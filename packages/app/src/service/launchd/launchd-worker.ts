import { accountHomeDirectory } from "../../host/account-home.js";
import { decodeLaunchdWebWorker } from "../web/web-service-definition.js";
import {
  launchdRelaunchesOnFailure, parseLaunchdManagedWorkerDefinition, readLaunchdArguments, readLaunchdField,
  serviceTarget, WEB_LAUNCHD_LABEL, type LaunchctlResult, type LaunchctlRunner, type LaunchdServiceInfo, type LaunchdManagedWorkerDefinition,
} from "./launchd.js";
import { probeLaunchdLauncher, type LaunchdLauncherProcesses, type LaunchdProcessIdentity, type ProbeLaunchdLauncher } from "./launcher-process.js";

export interface LaunchdWorkerOptions {
  readonly home?: string;
  readonly probe?: ProbeLaunchdLauncher;
  /** Explicit CLI only: report a control-only fallback for a historical job. */
  readonly onUnrecognized?: () => void;
  readonly isProcessLive?: (identity: LaunchdProcessIdentity) => Promise<boolean>;
}

export interface LaunchdWorkerServiceInfo extends LaunchdServiceInfo {
  /** Separate from the launchctl service PID. Missing is not readiness or idle evidence. */
  readonly workerPid?: number;
  readonly definition?: LaunchdManagedWorkerDefinition;
  readonly relaunchOnFailure?: boolean;
  readonly processes?: LaunchdLauncherProcesses;
  /** Exact grammar of the cached job, independently of whether it is running. */
  readonly form?: "legacy" | "bundled";
  readonly cleanDormant?: boolean;
}

/** Inspect the cached definition, and never infer the worker PID from trace data. */
export async function launchdWorkerInfo(runner: LaunchctlRunner, label: string, uid: number,
  options: LaunchdWorkerOptions = {}, observed?: LaunchctlResult): Promise<LaunchdWorkerServiceInfo> {
  const home = options.home ?? accountHomeDirectory();
  const target = serviceTarget(label, uid);
  const result = observed ?? await runner(["print", target]);
  if (result.code !== 0) {
    if (result.code !== 113 && (result.code !== 1 || !/^(?:not loaded|could not find service[^\n]*)?$/iu.test(result.stderr.trim()))) throw new Error(`Could not read the launchd worker state (exit ${result.code}).`);
    return { loaded: false };
  }
  const pid = cachedWorkerServicePid(result.stdout);
  const definition = parseWorker(result.stdout, label, home);
  const info: LaunchdWorkerServiceInfo = {
    loaded: true, ...(pid === undefined ? {} : { pid }),
    ...(definition !== undefined && "configPath" in definition ? { definition } : {}),
    ...(definition === undefined ? {} : { relaunchOnFailure: launchdRelaunchesOnFailure(result.stdout) }),
  };
  if (definition === undefined) return info;
  const form = definition.launcherPath === undefined ? "legacy" : "bundled";
  if (pid === undefined) return { ...info, form,
    cleanDormant: info.relaunchOnFailure === true && readLaunchdField(result.stdout, "state") === "not running"
      && readLaunchdField(result.stdout, "last exit code") === "0" };
  if (definition.launcherPath === undefined) return { ...info, form, workerPid: pid };
  const processes = await (options.probe ?? probeLaunchdLauncher)({ pid, uid,
    launcherPath: definition.launcherPath, nodePath: definition.nodePath });
  if (processes === undefined || processes.service.pid !== pid || processes.worker.pid === pid) return { ...info, form: "bundled" };
  const current = await runner(["print", target]);
  if (current.code !== 0 || cachedWorkerServicePid(current.stdout) !== pid
    || JSON.stringify(readLaunchdArguments(current.stdout)) !== JSON.stringify(readLaunchdArguments(result.stdout))
    || readLaunchdField(current.stdout, "program") !== definition.launcherPath
    || JSON.stringify(parseWorker(current.stdout, label, home)) !== JSON.stringify(definition)
    || launchdRelaunchesOnFailure(current.stdout) !== launchdRelaunchesOnFailure(result.stdout)) {
    return { loaded: true, pid, form: "bundled" };
  }
  return { ...info, form: "bundled", workerPid: processes.worker.pid, processes };
}

function cachedWorkerServicePid(output: string): number | undefined {
  const field = readLaunchdField(output, "pid");
  if (field === undefined || !/^[1-9]\d*$/u.test(field)) return undefined;
  const pid = Number(field);
  return Number.isSafeInteger(pid) ? pid : undefined;
}

function parseWorker(output: string, label: string, home: string) {
  if (label !== WEB_LAUNCHD_LABEL) {
    const definition = parseLaunchdManagedWorkerDefinition(output, { label, home });
    return definition?.configPath !== undefined ? definition : undefined;
  }
  const argv = readLaunchdArguments(output);
  if (argv === undefined || readLaunchdField(output, "program") !== argv[0]) return undefined;
  return decodeLaunchdWebWorker(argv, home);
}

/** Retain the writers we actually observed while a replacement was starting. */
export class LaunchdWriterHistory {
  readonly #seen = new Map<string, LaunchdWorkerServiceInfo>();
  readonly #unverified = new Map<number, LaunchdWorkerServiceInfo>();
  #overflow = false;

  observe(info: LaunchdWorkerServiceInfo): void {
    if (info.pid === undefined) return;
    if (this.#seen.size + this.#unverified.size >= 128) { this.#overflow = true; return; }
    if (info.form === "legacy" || info.processes !== undefined) {
      this.#unverified.delete(info.pid);
      // A repeated service PID is not necessarily the same incarnation.
      this.#seen.set(info.processes === undefined ? String(info.pid) : JSON.stringify(info.processes), info);
    } else {
      this.#unverified.set(info.pid, info);
    }
  }

  get readings(): readonly LaunchdWorkerServiceInfo[] { return [...this.#seen.values(), ...this.#unverified.values()]; }
  get incomplete(): boolean { return this.#overflow; }
}
