import { resolveJsonMonoAgentConfig, type MonoAgentConfigJson } from "@mono-agent/config";
import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";

import { configuredProcessJobsRoutesOnlyPiNative } from "../composition/runtime-routes.js";
import { PROCESS_JOBS_UNSAFE_HOST_WARNING } from "../process-jobs/process-jobs-protection.js";
import { isAllowAllTools } from "../tools/known-tools.js";

export interface BackgroundWorkChoices {
  readonly shellJobs: boolean;
  readonly subagents: "off" | "stateless" | "persistent";
  readonly unsafeWithoutSrt?: true;
}

export const NO_BACKGROUND_WORK: BackgroundWorkChoices = { shellJobs: false, subagents: "off" };
export const BACKGROUND_WORK_ROUTE_REQUIREMENT = "Background work requires every configured model route (including fallbacks) to resolve to Pi-native without duplicate fallbacks.";
export const BACKGROUND_WORK_UNSAFE_WARNING = `${PROCESS_JOBS_UNSAFE_HOST_WARNING} Without SRT, commands run directly on the host. Use only on a trusted host.`;

export function needsProcessJobs(choices: BackgroundWorkChoices): boolean {
  return choices.shellJobs || choices.subagents === "persistent";
}

/** The existing managed installer is macOS-only; elsewhere use the native PATH engine. */
export function backgroundWorkSrtSource(): "managed" | "external" {
  return process.platform === "darwin" ? "managed" : "external";
}

/** A pre-check for the menu, before the full composed config is available. */
export function processJobsSetupProblem(models: readonly string[]): string | undefined {
  if (process.platform === "win32") return "Background work requires POSIX process groups and is not supported on Windows.";
  try {
    models.forEach(parseMonoRuntimeModelReference);
  } catch {
    return BACKGROUND_WORK_ROUTE_REQUIREMENT;
  }
  return undefined;
}

export function withRequiredSetupTools(allowed: readonly string[], required: readonly string[]): readonly string[] {
  if (isAllowAllTools(allowed)) return allowed;
  const missing = required.filter((tool) => !allowed.includes(tool));
  return missing.length === 0 ? allowed : [...allowed, ...missing];
}

export function backgroundWorkToolNames(choices: BackgroundWorkChoices): readonly string[] {
  return [
    ...(choices.shellJobs ? ["Bash", "Exec"] : []),
    ...(choices.subagents !== "off" ? ["Agent"] : []),
    ...(choices.subagents === "persistent" ? ["AgentManage"] : []),
  ];
}

export function backgroundWorkFragment(choices: BackgroundWorkChoices): Record<string, unknown> {
  const jobs = needsProcessJobs(choices);
  if (!jobs && choices.unsafeWithoutSrt) {
    throw new Error("Unsafe background work without SRT requires background process jobs or background subagents.");
  }
  return {
    ...(jobs ? { processJobs: { enabled: true, ...(choices.unsafeWithoutSrt ? { unsafeAllowUnprotectedState: true } : {}) } } : {}),
    ...(choices.unsafeWithoutSrt ? { sandbox: { mode: "off" } } : {}),
    ...(choices.subagents === "off" ? {} : { subagents: { enabled: true, definitions: { version: 2, profiles: [] }, instances: { enabled: choices.subagents === "persistent" } } }),
  };
}

/** Use the same resolved route boundary as ProcessJobs, including child and memory routes. */
export function checkBackgroundWorkRoutes(config: MonoAgentConfigJson, models: readonly string[]): void {
  const problem = processJobsSetupProblem(models);
  if (problem !== undefined) throw new Error(problem);
  const resolved = resolveJsonMonoAgentConfig({ json: config, cwd: process.cwd() });
  if (!configuredProcessJobsRoutesOnlyPiNative(resolved)) throw new Error(BACKGROUND_WORK_ROUTE_REQUIREMENT);
}

export function backgroundWorkSummary(choices: BackgroundWorkChoices, allowed: readonly string[]): string {
  const jobs = needsProcessJobs(choices);
  const shellJobs = jobs && (isAllowAllTools(allowed) || allowed.includes("Bash") || allowed.includes("Exec"));
  const subagents = choices.subagents === "off" ? "off" : choices.subagents === "persistent" ? "background/persistent" : "one-off only";
  return `Shell jobs: ${shellJobs ? "on" : "off"}; subagents: ${subagents}${jobs ? `; ProcessJobs: ${choices.unsafeWithoutSrt ? "UNSAFE (no SRT)" : `${backgroundWorkSrtSource()} SRT`}` : ""}`;
}
