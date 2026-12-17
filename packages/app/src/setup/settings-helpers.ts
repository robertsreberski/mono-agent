import { isDeepStrictEqual as equal } from "node:util";
import type { SettingsV2BackgroundProjection } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { SUBAGENT_AGENT_DEFAULT, type SettingsJson } from "@mono-agent/contracts";
import { configuredProcessJobsRoutesOnlyPiNative } from "../composition/runtime-routes.js";
import { PROCESS_JOBS_CAPS, PROCESS_JOBS_DEFAULTS } from "../process-jobs/process-jobs-config.js";
import type { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { lookup, primaryRef, record, reference } from "./agent-settings-registry.js";

/** What the running agent loaded for ProcessJobs; `unknown` unless proven. */
export type LoadedBackground = SettingsV2BackgroundProjection["loaded"];

const DEFINITIONS = "subagents.definitions";
const profileRows = (raw: unknown): readonly unknown[] | undefined => Array.isArray(raw) ? raw
  : Array.isArray(record(raw)?.profiles) ? record(raw)!.profiles as readonly unknown[] : undefined;

/**
 * The file uses meaning an earlier console can't show: shared profile defaults
 * (`definitions: { defaults, profiles }`) or a profile model written as a
 * model choice name. Such a console may then neither read nor edit profiles or
 * model choices, nor activate delegation.
 */
/** A saved profile routed through Antigravity CLI, or carrying its cells. */
export function usesAntigravitySemantics(json: SettingsJson): boolean {
  const models = lookup(json, "subagents.models");
  return (profileRows(lookup(json, DEFINITIONS)) ?? []).some((row) => record(row)?.model === "@antigravity-cli" || record(row)?.model === "@choices"
    || ["modelChoices", "defaultModel", "shareWithAntigravity", "antigravityModel", "antigravityMode", "antigravityChoices", "antigravityDefault"].some((key) => record(row)?.[key] !== undefined))
    || (Array.isArray(models) && models.some((row) => record(row)?.model === "@antigravity-cli"));
}

/** A console that did not negotiate Antigravity CLI cells may not change profiles or model choices while either side uses them. */
export function antigravityEditRefused(active: SettingsJson, next: SettingsJson, negotiated: boolean): boolean {
  if (negotiated || !(usesAntigravitySemantics(active) || usesAntigravitySemantics(next))) return false;
  if (!equal(lookup(active, DEFINITIONS), lookup(next, DEFINITIONS)) || !equal(lookup(active, "subagents.models"), lookup(next, "subagents.models"))) return true;
  // An old Helpers console cannot review activation or grant changes for hidden roles.
  if (!profileRows(lookup(next, DEFINITIONS))?.some((row) => record(row)?.model === "@choices")) return false;
  return (lookup(active, "subagents.enabled") !== true && lookup(next, "subagents.enabled") === true)
    || ["tools.allowedTools", "tools.disallowedTools", "tools.mcpConfigPath", "subagents.instances"].some((key) => !equal(lookup(active, key), lookup(next, key)));
}

/** The selector is authored intent, not part of a retained concrete grant. */
export function allModelRoleNames(json: SettingsJson): ReadonlySet<string> {
  return new Set((profileRows(lookup(json, DEFINITIONS)) ?? []).flatMap((raw) => {
    const row = record(raw);
    return row?.model === "@choices" && row.modelChoices === "@all" && typeof row.name === "string" ? [row.name.trim()] : [];
  }));
}

/** Prevent an older reader from changing membership, activating a hidden role,
 * or changing the permission surfaces pinned by an all-model role. */
export function allModelEditRefused(active: SettingsJson, next: SettingsJson, negotiated: boolean): boolean {
  if (negotiated || !(allModelRoleNames(active).size || allModelRoleNames(next).size)) return false;
  return (lookup(active, "subagents.enabled") !== true && lookup(next, "subagents.enabled") === true)
    || (lookup(active, "processJobs.enabled") !== true && lookup(next, "processJobs.enabled") === true)
    || [DEFINITIONS, "subagents.models", "subagents.instances", "subagents.antigravity", "subagents.timeoutMs", "subagents.commandTimeoutMs", "subagents.maxTurns",
      "tools.allowedTools", "tools.disallowedTools", "tools.mcpConfigPath", "tools.filesystem", "tools.computerUse", "sandbox", "providers.local", "runtime.workspace"]
      .some((key) => !equal(lookup(active, key), lookup(next, key)));
}

/** Can this reader show (and review) a role following the loaded runtime model? */
export function usesSubagentAgentDefault(json: SettingsJson): boolean {
  return (profileRows(lookup(json, DEFINITIONS)) ?? []).some((row) => record(row)?.defaultModel === SUBAGENT_AGENT_DEFAULT);
}

export function subagentAgentDefaultEditRefused(active: SettingsJson, next: SettingsJson, negotiated: boolean): boolean {
  if (negotiated || !(usesSubagentAgentDefault(active) || usesSubagentAgentDefault(next))) return false;
  // runtime.model is also edited through Basic. Do not treat other runtime settings
  // (effort, backups and retries) as changes to this primary-only grant.
  const binding = (json: SettingsJson) => {
    const model = primaryRef(json);
    return [typeof model === "string" ? reference(model)?.reference ?? model : model, lookup(json, "runtime.model.context1M") === true];
  };
  return allModelEditRefused(active, next, false) || !equal(binding(active), binding(next));
}

export function usesHelperSemantics(json: SettingsJson): boolean {
  const raw = lookup(json, DEFINITIONS);
  if (raw !== undefined && !Array.isArray(raw)) return true;
  return (profileRows(raw) ?? []).some((row) => {
    const model = record(row)?.model;
    // Includes "@antigravity-cli": an earlier console would show such a profile as a built-in one.
    return (typeof model === "string" && !model.includes(":"))
      || ["antigravityModel", "antigravityMode"].some((key) => record(row)?.[key] !== undefined);
  });
}

/**
 * A console restore (Undo or managed restore) of `prior` over `active`:
 * - never changes the JSON-only trusted-host gate or the file-only Antigravity
 *   CLI command and folders, for any console;
 * - never changes Antigravity CLI or dynamic roles for a console without their cells;
 * - otherwise needs the Helpers group in review scope when it changes the typed
 *   ProcessJobs keys, or the profiles, model choices, delegation activation or
 *   tool policy of a file using Helpers semantics.
 * The owner terminal restore is not a console path and is not refused here.
 */
export function helpersInverseRefused(active: SettingsJson, prior: SettingsJson, negotiated: boolean, antigravity = false, subagentAllModels = false, subagentAgentDefault = false): boolean {
  if (!equal(lookup(active, "processJobs.unsafeAllowUnprotectedState"), lookup(prior, "processJobs.unsafeAllowUnprotectedState"))) return true;
  if (!equal(lookup(active, "subagents.antigravity"), lookup(prior, "subagents.antigravity"))) return true;
  // Managed console recovery supplies neither flag; it intentionally stays owner-only for these changes.
  if (antigravityEditRefused(active, prior, antigravity) || allModelEditRefused(active, prior, negotiated && antigravity && subagentAllModels)
    || subagentAgentDefaultEditRefused(active, prior, negotiated && antigravity && subagentAllModels && subagentAgentDefault)) return true;
  if (negotiated) return false;
  if (!equal(lookup(active, "processJobs"), lookup(prior, "processJobs"))) return true;
  if (!usesHelperSemantics(active) && !usesHelperSemantics(prior)) return false;
  return !equal(lookup(active, "subagents"), lookup(prior, "subagents"))
    || !equal(lookup(active, "tools.allowedTools"), lookup(prior, "tools.allowedTools"))
    || !equal(lookup(active, "tools.disallowedTools"), lookup(prior, "tools.disallowedTools"));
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
