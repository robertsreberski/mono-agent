import { createHash } from "node:crypto";
import {
  antigravityChoiceEfforts, externalAccess, resolveSubagentRoute, SUBAGENT_CAPABILITIES, SUBAGENT_HARD_DENY, SUBAGENT_NATIVE_TOOLS,
  type SubagentGrant, type SubagentChoiceAdmission,
} from "@mono-agent/contracts";
import type {
  RuntimeChildAccess, RuntimeModelRef, RuntimeSubagentDefinition, RuntimeSubagentInstance, RuntimeSubagentRecoveryRequest,
  RuntimeSubagentRunRequest, RuntimeSubagentsOptions,
} from "../../contracts/runtime.js";

export const GENERAL_PURPOSE_SUBAGENT = "general-purpose";
export const INLINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/u;
export const DEFAULT_SUBAGENT_TOOLS = SUBAGENT_NATIVE_TOOLS["read-only"].preset;
export type AgentContext = Partial<Pick<RuntimeSubagentRunRequest,
  "webFetchConfig" | "webSearchConfig" | "webRequestCoordinator" | "webBrowserCommandResolver" | "cwd"
  | "sandboxEngine" | "sandboxPolicy" | "skills" | "skillsRoot" | "parentRunId" | "toolEnvironment">> & {
  recoveryAccess?: RuntimeChildAccess;
  instancesEnabled?: boolean;
  persistentExposure?: boolean;
  model?: RuntimeModelRef;
  context1M?: boolean;
  effort?: string;
  onEvent?: (event: unknown) => void;
  persistArtifact?: (artifact: { filename: string; buffer: Buffer; toolName: string; toolUseId: string | null }) => string | null;
};
export interface Continuation {
  record: RuntimeSubagentInstance;
  choiceRequest: Pick<SubagentChoiceAdmission, "requestedModel" | "requestedEffort" | "handoff">;
  close?: boolean;
  acknowledgement?: RuntimeSubagentRecoveryRequest;
}
export interface AgentParameters {
  prompt: string; name?: string; description?: string; systemPrompt?: string; tools?: readonly string[]; effort?: string; model?: string;
  persist?: boolean; id?: string; background?: boolean; workdir?: string; verification?: { workdir: string; reportPath?: string };
}

export function canSwitchSources(grant: SubagentGrant): boolean {
  return !!grant.native && externalAccess(grant);
}
export function roleNote(grant: SubagentGrant): string {
  const choices = grant.models.map((row) => {
    const levels = row.harness === "antigravity-cli" && antigravityChoiceEfforts(row);
    return `${row.name} [${row.harness}]${levels ? ` (efforts ${levels.join("/")})` : ""}`;
  }).join(", ") || "no named overrides";
  return ` (model: ${choices}; default ${grant.default.alias ?? "parent"}${grant.effort ? `/${grant.effort}` : ""}`
    + (externalAccess(grant) ? `; CLI access ${grant.access}, separate permissions, no steering; AskParent only on persistent non-read-only turns when policy permits and saved CLI settings have no MCP deny. Workdir must satisfy both policies.` : "")
    + " Authorized same-source models may access the prior transcript and tool context."
    + (canSwitchSources(grant) ? " Switching sources requires an explicit model and fresh handoff.)" : ")");
}
export function aliases(options: RuntimeSubagentsOptions): string[] {
  const profiled = options.definitions?.flatMap(({ grant }) => grant.models.map(({ name }) => name)) ?? [];
  return [...new Set([...(options.models ?? []).map(({ name }) => name), ...profiled])].sort();
}
function helper(options: RuntimeSubagentsOptions, kind: "inline" | "general-purpose", input: {
  name: string; description: string; systemPrompt: string; allowedTools: readonly string[];
}): RuntimeSubagentDefinition {
  const { allowedTools, ...profile } = input;
  return { ...profile, helper: kind, grant: {
    models: (options.models ?? []).map(({ name, model, context1M }) => ({ harness: "native", name, model, context1M: context1M === true })),
    default: { origin: "parent" }, access: kind === "inline" ? "unrestricted" : "read-only",
    native: { allowedTools, disallowedTools: SUBAGENT_HARD_DENY, mcpServers: [] },
  } };
}

export function inlineCeiling(inline: { enabled?: boolean; allowedTools?: ReadonlyArray<string>; } | undefined) {
  if (inline?.enabled === false) return null;
  if (inline === undefined || inline === null) return null;
  const configured = Array.isArray(inline.allowedTools) && inline.allowedTools.length > 0
    ? inline.allowedTools
    : DEFAULT_SUBAGENT_TOOLS;
  return configured.filter((tool: string) => !SUBAGENT_HARD_DENY.includes(tool));
}

/**
 * Build a one-off profile from what the model authored at call time.
 *
 * The ceiling is the escalation guard: a child's `allowedTools` become its
 * actual tool set, so without an intersection the model could grant a helper a
 * tool its own policy denies it.
 */
function buildInlineProfile(options: RuntimeSubagentsOptions, params: AgentParameters,
  ceiling: readonly string[], configuredNames: readonly string[]) {
  const name = typeof params.name === "string" ? params.name.trim() : "";
  if (!INLINE_NAME_RE.test(name)) {
    throw new Error("Error: a subagent you build needs a `name` — lowercase kebab-case, e.g. \"css-refactorer\". It labels the run in the activity log.");
  }
  if (configuredNames.includes(name) || name === GENERAL_PURPOSE_SUBAGENT) {
    throw new Error(`Error: "${name}" is already a configured subagent. Drop \`systemPrompt\` to use it, or pick a different name.`);
  }
  const requested = Array.isArray(params.tools) ? params.tools.map((tool: string) => String(tool).trim()) : undefined;
  const readOnly = DEFAULT_SUBAGENT_TOOLS.filter((tool) => ceiling.includes(tool));
  const droppedTools = requested === undefined ? [] : requested.filter((tool) => !ceiling.includes(tool));
  const granted = requested === undefined ? readOnly : requested.filter((tool) => ceiling.includes(tool));
  const effective = granted.length > 0 ? granted : readOnly;
  if (effective.length === 0) {
    throw new Error(`Error: no tools available to a subagent you build (this agent allows ${ceiling.join(", ") || "none"}).`
        + " Use a configured profile, or do this yourself.");
  }
  return {
    profile: helper(options, "inline", {
      name,
      description: params.description ?? name,
      systemPrompt: String(params.systemPrompt),
      allowedTools: effective,
    }),
    droppedTools,
  };
}

/**
 * @param ceiling Tool ceiling for the runtime-owned general-purpose profile.
 */
function resolveProfile(options: RuntimeSubagentsOptions, definitions: readonly RuntimeSubagentDefinition[], name: string | undefined, ceiling: readonly string[] | null) {
  if (name === undefined || name === null || name === GENERAL_PURPOSE_SUBAGENT) {
    const allowedTools = ceiling === null
      ? DEFAULT_SUBAGENT_TOOLS
      : DEFAULT_SUBAGENT_TOOLS.filter((tool) => ceiling.includes(tool));
    if (allowedTools.length === 0) {
      throw new Error(`Error: no read-only tools available to ${GENERAL_PURPOSE_SUBAGENT} within this agent's subagent ceiling (${ceiling?.join(", ") || "none"}).`
        + " Use a configured profile, or do this yourself.");
    }
    return helper(options, "general-purpose", {
      name: GENERAL_PURPOSE_SUBAGENT,
      description: "Read-only researcher inheriting the main model.",
      systemPrompt: "You are a focused research subagent. Work only from the task you were given — you cannot see the parent conversation."
        + " If AskParent is available, use it when you need direction from your parent. Investigate with the tools you have,"
        + " then finish with a written answer in exactly the shape the task requested. Cite file:line where relevant. Never modify files.",
      allowedTools,
    });
  }
  const found = definitions.find((definition) => definition.name === name);
  return found ?? null;
}

export function currentGrant(options: RuntimeSubagentsOptions, profile: RuntimeSubagentDefinition): SubagentGrant | undefined {
  const configured = options.definitions?.find((definition) => definition.name === profile.name);
  if (!profile.helper) return configured?.grant;
  if (configured || !profile.grant.native) return undefined;
  const ceiling = inlineCeiling(options.inline);
  if (profile.helper === "inline" && !ceiling) return undefined;
  const allowedTools = profile.grant.native.allowedTools;
  if (allowedTools.some((name) => !(ceiling ?? DEFAULT_SUBAGENT_TOOLS).includes(name))) return undefined;
  return helper(options, profile.helper, { ...profile, allowedTools }).grant;
}

export async function admit(options: RuntimeSubagentsOptions, context: AgentContext, params: AgentParameters, continuation?: Continuation) {
  const ceiling = inlineCeiling(options.inline);
  const definitions = options.definitions ?? [];
  const names = definitions.map(({ name }) => name);
  const authored = ceiling && params.systemPrompt?.trim();
  if (!authored && params.tools !== undefined) throw new Error("Error: `tools` only applies when you supply `systemPrompt`.");
  const previous = continuation?.record;
  const { profile, droppedTools } = previous ? { profile: previous.definition, droppedTools: [] }
    : authored ? buildInlineProfile(options, params, ceiling!, names)
    : { profile: resolveProfile(options, definitions, params.name, ceiling), droppedTools: [] };
  if (!profile) throw new Error(`Error: unknown subagent "${params.name}". Available: ${[...names, GENERAL_PURPOSE_SUBAGENT].join(", ")}.`);
  const policy = profile.grant;
  const current = currentGrant(options, profile);
  const external = externalAccess(policy);
  if (!current || previous && (!previous.incarnation || !previous.choicePin || !previous.choiceRoute)) {
    throw new Error("The subagent role is no longer available. Close the instance and start another.");
  }
  if (params.workdir !== undefined && (typeof params.workdir !== "string" || !external || previous)) {
    throw new Error("A workdir is only available on a new Antigravity-capable profile.");
  }
  const request = continuation?.choiceRequest ?? {
    ...(params.model === undefined ? {} : { requestedModel: params.model }),
    ...(params.effort === undefined ? {} : { requestedEffort: params.effort }),
  };
  const selected = resolveSubagentRoute(policy, {
    current, active: previous?.choiceRoute, model: request.requestedModel, effort: request.requestedEffort,
    ...(context.model ? { parent: { model: context.model, context1M: context.context1M === true, effort: context.effort } } : {}),
  });
  const crossing = previous && previous.choiceRoute!.harness !== selected.harness;
  if (!!crossing !== !!request.handoff || crossing && (continuation.acknowledgement || request.requestedModel !== selected.alias)) throw new Error("Error: invalid source change.");
  const promptSnapshot = params.prompt;
  if (request.handoff && createHash("sha256").update(promptSnapshot).digest("hex") !== request.handoff.digest) {
    throw new Error("Error: the handoff does not match the admitted task.");
  }
  const persistent = previous || params.persist;
  if ((persistent || external) && !options.pinChoice || persistent && (!options.instances?.armChoice || !options.instances.noteChoice)) {
    throw new Error("This subagent requires an app host with admission and continuity support.");
  }
  const access = context.recoveryAccess;
  const pin = await options.pinChoice?.({ definition: profile, selected,
    ...(access ? { access } : {}), ...(previous?.choicePin ? { prior: previous.choicePin } : {}),
    ...(context.cwd === undefined ? {} : { cwd: context.cwd }), ...(params.workdir === undefined ? {} : { workdir: params.workdir }),
  });
  const choice: SubagentChoiceAdmission | undefined = pin && { pin, selected, ...request,
    ...(previous ? { expected: { sessionId: previous.sessionId, turns: previous.turns, incarnation: previous.incarnation! } } : {}),
  };
  const capabilities = SUBAGENT_CAPABILITIES[selected.harness];
  const model = selected.harness === "native" ? selected.model.reference : selected.model;
  const launch = { model, ...(selected.effort ? { effort: selected.effort } : {}) };
  const requested: { model?: string; effort?: string } = selected.alias ? launch : request.requestedEffort || policy.effort ? { effort: selected.effort! } : {};
  const routeLabel = [selected.alias && (capabilities.remoteBinding ? "Antigravity CLI" : "Native"), selected.alias, requested.model,
    requested.effort, ...(continuation && selected.alias ? [request.handoff ? "fresh session" : "same source"] : [])].filter(Boolean).join("/");
  const native = policy.native;
  const safeProfile = !native ? profile : { ...profile, grant: { ...policy, native: { ...native,
    allowedTools: native.allowedTools.filter((tool) => !SUBAGENT_HARD_DENY.includes(tool)),
    disallowedTools: [...new Set([...native.disallowedTools, ...SUBAGENT_HARD_DENY])],
  } } };
  return { profile: safeProfile, promptSnapshot, choice, selected, capabilities, droppedTools, requested, launch, routeLabel,
    boundary: external && access?.currentSandbox ? access : context, selectedFolder: external ? params.workdir ?? context.cwd ?? access?.workspace : undefined };
}
