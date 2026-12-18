import { isDeepStrictEqual as equal } from "node:util";
import type { SettingsV2BackgroundProjection } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import type { SettingsJson } from "@mono-agent/contracts";
import { configuredProcessJobsRoutesOnlyPiNative } from "../composition/runtime-routes.js";
import { PROCESS_JOBS_CAPS, PROCESS_JOBS_DEFAULTS } from "../process-jobs/process-jobs-config.js";
import type { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { lookup } from "./agent-settings-registry.js";

/** What the running agent loaded for ProcessJobs; `unknown` unless proven. */
export type LoadedBackground = SettingsV2BackgroundProjection["loaded"];

/** Do not let an unnegotiated editor change or activate profiles it cannot see. */
export function subagentEditRefused(active: SettingsJson, next: SettingsJson, negotiated: boolean): boolean {
  if (negotiated || (!active.subagents && !next.subagents)) return false;
  if (!equal(active.subagents, next.subagents)) return true;
  // Disabled delegation exposes neither a configured role nor a general-purpose or inline helper.
  const enabled = lookup(active, "subagents.enabled");
  if (enabled === false || enabled === undefined) return false;
  return ["tools.allowedTools", "tools.disallowedTools", "tools.mcpConfigPath", "tools.filesystem", "tools.computerUse",
    "sandbox", "providers.local", "runtime.workspace", "runtime.model", "runtime.fallbacks"].some((key) => !equal(lookup(active, key), lookup(next, key)));
}

export function helpersInverseRefused(active: SettingsJson, prior: SettingsJson, helpers: boolean, subagents = false): boolean {
  for (const key of ["processJobs.unsafeAllowUnprotectedState", "subagents.antigravity", "subagents.denyTools"]) {
    if (!equal(lookup(active, key), lookup(prior, key))) return true;
  }
  return subagentEditRefused(active, prior, subagents) || !helpers && !equal(active.processJobs, prior.processJobs);
}

/** Saved ProcessJobs facts plus the running agent's own; no probing, no registration. */
export async function helpersBackgroundProjection(input: {
  readonly json: SettingsJson;
  readonly cwd: string;
  readonly configPath: string;
  readonly env: Record<string, string | undefined>;
  readonly platform: NodeJS.Platform;
  readonly inspect: typeof inspectEffectiveSandboxBoundary;
  readonly loaded: LoadedBackground | undefined;
}): Promise<SettingsV2BackgroundProjection> {
  const base = {
    defaults: { maxActivePerConversation: PROCESS_JOBS_DEFAULTS.maxActivePerConversation, maxConcurrent: PROCESS_JOBS_DEFAULTS.maxConcurrent },
    caps: { maxActivePerConversation: PROCESS_JOBS_CAPS.maxActivePerConversation, maxConcurrent: PROCESS_JOBS_CAPS.maxConcurrent },
    loaded: input.loaded ?? { state: "unknown" as const },
  };
  let saved;
  try {
    const config = resolveJsonMonoAgentConfig({ cwd: input.cwd, json: input.json });
    const boundary = await input.inspect(config, { cwd: input.cwd, configPath: input.configPath, env: input.env });
    const jobs = boundary.jobs;
    if (jobs === undefined) throw new Error("ProcessJobs inspection unavailable.");
    saved = {
      support: input.platform === "win32" ? "platform-unsupported" as const
        : configuredProcessJobsRoutesOnlyPiNative(config) ? "supported" as const : "routes-not-pi-native" as const,
      saved: {
        enabled: jobs.enabled, maxActivePerConversation: jobs.maxActivePerConversation, maxConcurrent: jobs.maxConcurrent,
        unprotectedState: jobs.unprotectedState, maxQueued: jobs.maxQueued, maxQueueAgeMs: jobs.maxQueueAgeMs, maxChainDepth: jobs.maxChainDepth,
        ...(jobs.maxRuntimeMs === undefined ? {} : { maxRuntimeMs: jobs.maxRuntimeMs }),
      },
      protection: { required: boundary.processJobsRequired || boundary.blocked, retainedRoots: Math.min(64, boundary.retainedRootCount), ...(boundary.blocked ? { blocked: true as const } : {}) },
    };
  } catch {
    return { support: "invalid", ...base };
  }
  return { ...saved, ...base };
}
