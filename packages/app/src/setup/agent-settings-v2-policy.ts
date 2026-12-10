import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { AGENT_SETTINGS_FIELD_IDS, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2Effect, type SettingsV2EffectCode, type SettingsV2Inventory, type SettingsV2Sandbox } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig, type MonoAgentConfig } from "@mono-agent/config";
import { findDuplicateJsonKeyPaths, type SettingsJson } from "@mono-agent/contracts";
import { classifyContinuationMcpServerTransport, createToolPolicy, isStdioMcpServerSpec } from "@mono-agent/conversation";
import { isValidMcpServerName } from "@mono-agent/turn/host/config";
import type { SandboxEffectiveState } from "@mono-agent/turn/host/types";
import { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { persistentSubagentsEnabled } from "../subagents/subagent-instances.js";
import { APP_TOOL_NAMES, BUILTIN_TOOL_NAMES, CHILD_ONLY_TOOL_NAMES, canonicalToolName, isAgentToolAllowed } from "../tools/known-tools.js";
import { withConfigCandidate } from "./config-candidate-validation.js";
import { lookup, record } from "./agent-settings-registry.js";
import { settingsPathTrust, UnsafeSettingsPath } from "./settings-path-trust.js";

export interface SettingsPolicyInput {
  readonly cwd: string;
  readonly configPath: string;
  readonly env: Record<string, string | undefined>;
  readonly getuid?: () => number;
  readonly sandboxBoundary?: typeof inspectEffectiveSandboxBoundary;
}
export function parseSettingsDocument(bytes: Buffer): SettingsJson {
  const text = bytes.toString("utf8");
  const json = text.trim() || "{}";
  const parsed = record(JSON.parse(json));
  if (!parsed || !Buffer.from(text).equals(bytes) || findDuplicateJsonKeyPaths(json).length) throw new Error("Invalid settings document.");
  return parsed;
}

// Compare differences, not canonicalized output. Only changes explained by owned
// leaves (including the two spellings of runtime.model) qualify for legacy Undo.
function explains(from: unknown, to: unknown, fields: ReadonlySet<string>, path = ""): boolean {
  if (equal(from, to)) return true;
  if (fields.has(path)) {
    if (path !== "runtime.model") return true;
    const opaque = (raw: unknown) => Object.fromEntries(Object.entries(record(raw) ?? {}).filter(([key]) => key !== "model" && key !== "context1M"));
    const validSpelling = (raw: unknown) => raw === undefined || typeof raw === "string" || typeof record(raw)?.model === "string";
    return validSpelling(from) && validSpelling(to) && equal(opaque(from), opaque(to));
  }
  const a = record(from), b = record(to);
  if ((a === undefined && from !== undefined) || (b === undefined && to !== undefined) || (!a && !b)) return false;
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  return keys.size > 0 && [...keys].every((key) => key.includes(".") ? equal(a?.[key], b?.[key]) : explains(a?.[key], b?.[key], fields, path ? `${path}.${key}` : key));
}
const basic = new Set<string>(AGENT_SETTINGS_FIELD_IDS);
const expanded = new Set<string>([...basic, ...SETTINGS_V2_FIELD_IDS, "sandbox.unsafeAllowHostProcess"]);
export const legacyUndoCompatible = (from: SettingsJson, to: SettingsJson) => explains(from, to, basic);
const stringList = (raw: unknown): readonly string[] => Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
const add = <T>(old: readonly T[], next: readonly T[]) => next.some((entry) => !old.includes(entry));
const widerRoots = (old: readonly string[], next: readonly string[]) => next.some((entry) => !old.some((parent) => {
  const child = relative(parent, entry);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}));
const toolSet = (config: MonoAgentConfig) => new Set(config.tools.allowedTools.map(canonicalToolName));
const denies = (config: MonoAgentConfig) => new Set(config.tools.disallowedTools.map(canonicalToolName));
const can = (allow: ReadonlySet<string>, deny: ReadonlySet<string>, tool: string) => !deny.has(tool) && (allow.has("*") || allow.has(tool));

export function sandboxProjection(config: MonoAgentConfig, flow: Awaited<ReturnType<typeof inspectEffectiveSandboxBoundary>>, state?: SandboxEffectiveState): SettingsV2Sandbox {
  const configured = config.sandbox?.mode ?? "omitted";
  const native = flow.policy?.mode === "native";
  const effective = flow.blocked ? "blocked" : !native ? "off" : state?.engineAvailable === true ? "native"
    : state?.engineAvailable === false ? (flow.policy?.fallback === "unsafe-host-process" ? "unsafe-host-process" : "blocked") : "unprobed";
  return { configured, effective, network: flow.policy?.mode === "native" ? flow.policy.network.mode : "all",
    fallback: flow.policy?.fallback ?? "fail-closed", retainedJobs: flow.retainedRootCount };
}

export type SettingsMcpIdentity = SettingsV2Inventory["mcpServers"][number] & { readonly continuation: boolean };
/** Parse already-attested bytes. Outbound identities are a deliberately separate projection. */
export function settingsMcpIdentities(bytes: Buffer): SettingsMcpIdentity[] {
  const doc = parseSettingsDocument(bytes);
  const servers = createToolPolicy({ ...(doc.mcpServers === undefined ? {} : { mcpServers: doc.mcpServers as Record<string, unknown> }) }).mcpServers ?? {};
  return Object.entries(servers).filter(([name]) => isValidMcpServerName(name) && name.length <= 128).map(([name, spec]) => ({
    name, transport: isStdioMcpServerSpec(spec) ? "stdio" : classifyContinuationMcpServerTransport(spec) === "http" ? "loopback-http" : "remote", continuation: classifyContinuationMcpServerTransport(spec) !== "unsupported",
  }));
}
export async function inspectSettingsMcp(config: MonoAgentConfig, options: SettingsPolicyInput): Promise<SettingsMcpIdentity[]> {
  const path = config.tools.mcpConfigPath;
  if (path === undefined) return [];
  const { bytes } = await settingsPathTrust(options.getuid?.()).attest(path, "file", true);
  return settingsMcpIdentities(bytes!);
}

/** Attest before candidate validation is allowed to open a newly selected file. */
export async function attestChangedSettingsPaths(before: MonoAgentConfig, after: MonoAgentConfig, old: SettingsJson, next: SettingsJson, input: SettingsPolicyInput) {
  const trust = settingsPathTrust(input.getuid?.());
  const evidence: string[] = [];
  const files = new Map<string, { readonly evidence: string; readonly bytes?: Buffer }>();
  const file = async (path: string) => {
    const { evidence: fingerprint } = await trust.attest(path, "file");
    files.set(path, { evidence: fingerprint }); evidence.push(fingerprint);
  };
  const promptBindingChanged = !equal((before.subagents?.definitions ?? []).flatMap((p) => p.promptPath === undefined ? [] : [[p.name, p.promptPath]]),
    (after.subagents?.definitions ?? []).flatMap((p) => p.promptPath === undefined ? [] : [[p.name, p.promptPath]]));
  const mcpBindingChanged = before.tools.mcpConfigPath !== after.tools.mcpConfigPath || !equal(lookup(old, "tools.mcpConfigPath"), lookup(next, "tools.mcpConfigPath"));
  const profilesChanged = !equal(lookup(old, "subagents.definitions"), lookup(next, "subagents.definitions"));
  const mcpPolicyChanged = profilesChanged || !equal(before.tools.mcpRequestContextServers, after.tools.mcpRequestContextServers)
    || !equal(before.tools.continuationServers, after.tools.continuationServers);
  let servers: SettingsMcpIdentity[] | undefined;
  if ((mcpBindingChanged || mcpPolicyChanged) && after.tools.mcpConfigPath !== undefined) {
    const { bytes, evidence: fingerprint } = await trust.attest(after.tools.mcpConfigPath, "file", true);
    evidence.push(fingerprint);
    files.set(after.tools.mcpConfigPath, { evidence: fingerprint, bytes: bytes! });
    servers = settingsMcpIdentities(bytes!);
  }
  const oldProfiles = new Map((before.subagents?.definitions ?? []).map((p) => [p.name, p]));
  const rawBefore = new Map((Array.isArray(old.subagents && record(old.subagents)?.definitions) ? record(old.subagents)!.definitions as unknown[] : []).map((p) => [record(p)?.name, record(p)?.promptPath]));
  const rawAfter = new Map((Array.isArray(next.subagents && record(next.subagents)?.definitions) ? record(next.subagents)!.definitions as unknown[] : []).map((p) => [record(p)?.name, record(p)?.promptPath]));
  for (const profile of after.subagents?.definitions ?? []) {
    if (profile.promptPath !== undefined && (oldProfiles.get(profile.name)?.promptPath !== profile.promptPath || rawBefore.get(profile.name) !== rawAfter.get(profile.name)
      || (before.subagents?.enabled !== true && after.subagents?.enabled === true))) await file(profile.promptPath);
  }
  // Enabling without an explicit command still selects exactly the durable PATH name.
  const desktopChanged = !equal(before.tools.computerUse, after.tools.computerUse) || !equal(lookup(old, "tools.computerUse"), lookup(next, "tools.computerUse"));
  if (desktopChanged && after.tools.computerUse !== undefined) {
    const command = lookup(next, "tools.computerUse.command");
    if (command !== undefined && typeof command !== "string") throw new UnsafeSettingsPath();
    evidence.push(await trust.executable(command ?? "cua-driver", after.runtime.workspace, input.env.PATH ?? input.env.Path));
  }
  if (before.tools.web?.fetch.browserCommand !== after.tools.web?.fetch.browserCommand && after.tools.web?.fetch.browserCommand !== undefined) {
    evidence.push(await trust.executable(after.tools.web?.fetch.browserCommand, after.runtime.workspace, input.env.PATH));
  }
  for (const id of SETTINGS_V2_FIELD_IDS) {
    if (SETTINGS_V2_FIELDS[id][2] !== "folders") continue;
    const relativeToWorkspace = id.startsWith("sandbox.");
    const base = relativeToWorkspace ? after.runtime.workspace : input.cwd;
    const oldBase = relativeToWorkspace ? before.runtime.workspace : input.cwd;
    const existing = new Set(stringList(lookup(old, id)));
    for (const raw of stringList(lookup(next, id))) {
      if (oldBase === base && existing.has(raw)) continue;
      evidence.push((await trust.attest(resolve(base, raw.trim()), id === "sandbox.denyWrite" ? "deny" : "directory")).evidence);
    }
  }
  return { evidence, files, mcpBindingChanged, promptBindingChanged, servers, desktopChanged };
}

function widerNetwork(old: SettingsV2Sandbox["network"], next: SettingsV2Sandbox["network"], prior: readonly string[], proposed: readonly string[]) {
  if (next === "none" || old === "all") return false;
  if (next === "all" || old === "none") return true;
  if (next === "localhost") return old !== "localhost";
  if (old === "localhost") return proposed.some((host) => host !== "localhost" && !/^127\.\d+\.\d+\.\d+$/u.test(host));
  return proposed.some((host) => !prior.some((pattern) => host === pattern || pattern.startsWith("*.") && host.endsWith(pattern.slice(1))));
}
export async function evaluateSettingsPolicy(old: SettingsJson, next: SettingsJson, input: SettingsPolicyInput, options: { readonly undo?: boolean; readonly loadedSandbox?: SandboxEffectiveState } = {}) {
  const resolveConfig = (json: SettingsJson) => resolveJsonMonoAgentConfig({ cwd: input.cwd, json });
  const after = resolveConfig(next);
  let before: MonoAgentConfig;
  try { before = resolveConfig(old); }
  catch (error) {
    // A hand-edited half of the fallback pair must be repairable. Preserve
    // every other setting and assume fail-closed for this comparison only.
    const oldSandbox = record(old.sandbox);
    if (!oldSandbox || (oldSandbox.fallback === "unsafe-host-process") === (oldSandbox.unsafeAllowHostProcess === true)
      || equal(old.sandbox, next.sandbox)) throw error;
    before = resolveConfig({ ...old, sandbox: { ...oldSandbox, fallback: "fail-closed", unsafeAllowHostProcess: false } });
  }
  const trust = await attestChangedSettingsPaths(before, after, old, next, input);
  const inspect = input.sandboxBoundary ?? inspectEffectiveSandboxBoundary;
  const candidatePolicyChanged = !equal(lookup(old, "tools.processJobs"), lookup(next, "tools.processJobs")) || !equal(old.processJobs, next.processJobs);
  const [oldFlow, flow] = await Promise.all([inspect(before, input), candidatePolicyChanged
    ? withConfigCandidate(JSON.stringify(next), (configPath) => inspect(after, { ...input, configPath })) : inspect(after, input)]);
  const sandbox = sandboxProjection(after, flow, equal(oldFlow.policy, flow.policy) ? options.loadedSandbox : undefined);
  const current = sandboxProjection(before, oldFlow, options.loadedSandbox);
  const effects = new Map<SettingsV2EffectCode, SettingsV2Effect>();
  const emit = (code: SettingsV2EffectCode, count?: number) => effects.set(code, { code, ...(count === undefined ? {} : { count }) });
  const oldAllow = toolSet(before), allow = toolSet(after), oldDeny = denies(before), deny = denies(after);
  const oldAgent = before.subagents?.enabled === true && isAgentToolAllowed(before.tools.allowedTools, before.tools.disallowedTools);
  const agent = after.subagents?.enabled === true && isAgentToolAllowed(after.tools.allowedTools, after.tools.disallowedTools);
  const children = persistentSubagentsEnabled(after), oldChildren = persistentSubagentsEnabled(before);
  const oldSubs = before.subagents, subs = after.subagents;
  const oldProfiles = new Map((oldSubs?.definitions ?? []).map((row) => [row.name, row]));
  const childTools = (p: { allowedTools?: readonly string[]; disallowedTools?: readonly string[] } | undefined, parentAllow: Set<string>, parentDeny: Set<string>) =>
    (p?.allowedTools ?? ["Read", "Glob", "Grep", "WebFetch", "WebSearch"]).map(canonicalToolName)
      .filter((name) => can(parentAllow, parentDeny, name) && !p?.disallowedTools?.map(canonicalToolName).includes(name));
  if (agent && (!oldAgent || (!oldSubs?.inline?.enabled && subs?.inline?.enabled === true)
      || (subs?.maxConcurrent ?? 5) > (oldSubs?.maxConcurrent ?? 5) || (subs?.maxPerTurn ?? 20) > (oldSubs?.maxPerTurn ?? 20)
      || (subs?.definitions ?? []).some((p) => !oldProfiles.has(p.name) || add(childTools(oldProfiles.get(p.name), oldAllow, oldDeny), childTools(p, allow, deny))))) emit("delegation-expanded");
  if (agent && ((subs?.timeoutMs ?? 14_400_000) > (oldSubs?.timeoutMs ?? 14_400_000) || (subs?.maxTurns ?? 100) > (oldSubs?.maxTurns ?? 100)
    || (subs?.commandTimeoutMs ?? 1_800_000) > (oldSubs?.commandTimeoutMs ?? 1_800_000)
    || (subs?.definitions ?? []).some((p) => {
      const prior = oldProfiles.get(p.name);
      return prior && ((p.timeoutMs ?? subs?.timeoutMs ?? 14_400_000) > (prior.timeoutMs ?? oldSubs?.timeoutMs ?? 14_400_000)
        || (p.maxTurns ?? subs?.maxTurns ?? 100) > (prior.maxTurns ?? oldSubs?.maxTurns ?? 100));
    }))) emit("delegation-expanded");
  if (children && (!oldChildren || (subs?.instances?.maxPerConversation ?? 8) > (oldSubs?.instances?.maxPerConversation ?? 8)
    || (subs?.instances?.maxTurns ?? 60) > (oldSubs?.instances?.maxTurns ?? 60))) emit("child-lifetime-expanded");
  if ((children || oldChildren) && (subs?.instances?.idleTtlMs ?? 86_400_000) !== (oldSubs?.instances?.idleTtlMs ?? 86_400_000)) emit("child-expiry-changed");
  if ((allow.has("*") && !oldAllow.has("*")) || [...new Set([...allow, ...oldDeny])].some((tool) => can(allow, deny, tool) && !can(oldAllow, oldDeny, tool))) emit("tools-expanded");
  if (trust.desktopChanged && after.tools.computerUse !== undefined) emit("desktop-enabled");
  if ((trust.mcpBindingChanged && after.tools.mcpConfigPath !== undefined)
    || (agent && (subs?.definitions ?? []).some((p) => add(oldProfiles.get(p.name)?.mcpServers ?? [], p.mcpServers ?? [])))) emit("mcp-exposure");
  if (add(before.tools.mcpRequestContextServers ?? [], after.tools.mcpRequestContextServers ?? []) || add(before.tools.continuationServers ?? [], after.tools.continuationServers ?? [])) emit("mcp-context");
  if ((after.tools.conversationRead?.enabled && !before.tools.conversationRead?.enabled) || (after.tools.conversationSearch?.datedSnippets && !before.tools.conversationSearch?.datedSnippets)) emit("history-access");
  if (widerRoots(before.tools.filesystem?.readableRoots ?? [], after.tools.filesystem?.readableRoots ?? []) || widerRoots(before.tools.filesystem?.writableRoots ?? [], after.tools.filesystem?.writableRoots ?? [])) emit("file-access-expanded");
  if (current.configured === "omitted" && sandbox.configured === "native") emit("sandbox-defaults");
  if (flow.retainedRootCount > 0 && current.configured !== sandbox.configured && sandbox.configured === "off") emit("retained-job-protection", flow.retainedRootCount);
  if ((oldFlow.policy?.mode === "native" && flow.policy?.mode !== "native") || (sandbox.fallback === "unsafe-host-process" && current.fallback !== sandbox.fallback)
    || (oldFlow.policy?.mode === "native" && flow.policy?.mode === "native" && (widerRoots(oldFlow.policy?.readableRoots ?? [], flow.policy.readableRoots ?? [])
      || widerRoots(oldFlow.policy?.writableRoots ?? [], flow.policy.writableRoots ?? []) || widerRoots(flow.policy.denyWrite ?? [], oldFlow.policy?.denyWrite ?? [])))) emit("sandbox-weakened");
  if (widerNetwork(current.network, sandbox.network, oldFlow.policy?.network.allowlist ?? [], flow.policy?.network.allowlist ?? [])) emit("network-expanded");
  const oldPeers = Object.entries(before.peers ?? {}), peers = Object.entries(after.peers ?? {});
  if (peers.some(([alias, row]) => before.peers?.[alias]?.sourceId !== row.sourceId)) emit("peer-audience");
  if (oldPeers.some(([alias, row]) => after.peers?.[alias]?.sourceId !== row.sourceId)) emit("peer-alias-retained");
  if (agent && (!equal(oldSubs?.models, subs?.models) || (subs?.definitions ?? []).some((p) => (p.model !== undefined || oldProfiles.get(p.name)?.model !== undefined || p.effort !== undefined)
    && (!equal(oldProfiles.get(p.name)?.model, p.model) || oldProfiles.get(p.name)?.effort !== p.effort)) || (subs?.providerRetryBudgetMs ?? 180_000) > (oldSubs?.providerRetryBudgetMs ?? 180_000))) emit("delegation-model-changed");
  if (options.undo && (!equal(before.runtime.model, after.runtime.model) || !equal(before.runtime.fallbacks, after.runtime.fallbacks))) emit("model-route-restored");
  if (options.undo && !explains(old, next, expanded)) emit("other-config-restored");
  const dependencies = createHash("sha256").update(JSON.stringify([trust.evidence, flow, oldFlow, sandbox])).digest("hex");
  return { before, after, effects: [...effects.values()], dependencies, sandbox, ...trust };
}

/** One evaluator for every restore owner. Legacy callers can decide compatibility
 * before inspection; negotiated and CLI callers bind effects plus dependencies. */
export async function evaluateSettingsInverse(old: SettingsJson, prior: SettingsJson, input: SettingsPolicyInput, options: { readonly legacy?: boolean; readonly loadedSandbox?: SandboxEffectiveState } = {}) {
  const requiresV2 = !legacyUndoCompatible(old, prior);
  if (options.legacy) return requiresV2 ? { kind: "requires-v2-review" as const } : { kind: "legacy" as const };
  return { kind: "reviewed" as const, ...(await evaluateSettingsPolicy(old, prior, input, { ...options, undo: true })) };
}

export function toolInventory(config: MonoAgentConfig, runtimeTools?: readonly string[]) {
  const knownTools = [...new Set([...BUILTIN_TOOL_NAMES, ...APP_TOOL_NAMES, ...(runtimeTools ?? [])])].slice(0, 128);
  const allow = toolSet(config), deny = denies(config);
  const callableTools = runtimeTools ?? BUILTIN_TOOL_NAMES.filter((tool) => !CHILD_ONLY_TOOL_NAMES.includes(tool)
    && (tool !== "Agent" || config.subagents?.enabled === true) && (tool !== "AgentManage" || persistentSubagentsEnabled(config))
    && can(allow, deny, tool));
  return { knownTools, callableTools: [...new Set(callableTools)].slice(0, 128), toolEvidence: runtimeTools === undefined ? "policy" as const : "last-turn" as const };
}
