import { isReadSkillDenied } from "../skills/skill-registry.js";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { AGENT_SETTINGS_FIELD_IDS, SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2Effect, type SettingsV2EffectCode, type SettingsV2Issue, type SettingsV2Sandbox } from "@mono-agent/channel-operator";
import { resolveJsonMonoAgentConfig, type MonoAgentConfig } from "@mono-agent/config";
import { findDuplicateJsonKeyPaths, SUBAGENT_AGENT_DEFAULT, type SettingsJson } from "@mono-agent/contracts";
import { parseToolPolicyDocument } from "@mono-agent/conversation";
import type { SandboxEffectiveState } from "@mono-agent/turn/host/types";
import { COMPUTER_USE_SERVER_NAME, cuaDriverCandidates } from "../host/computer-use.js";
import { DEFAULT_BROWSER_COMMAND } from "../request-tools/browser-command.js";
import { bundledAgentBrowserOutcome, type BundledAgentBrowser } from "../request-tools/bundled-agent-browser.js";
import { DEFAULT_HELPER_RETRY_BUDGET_MS } from "../composition/configured-runtime-options.js";
import { effectiveProfileTools, inlineSubagentCeiling } from "../composition/configured-subagents.js";
import { inspectEffectiveSandboxBoundary } from "../service/sandbox/effective-sandbox.js";
import { persistentSubagentsEnabled } from "../subagents/subagent-instances.js";
import { ADAPTER_SEND_TOOL_NAMES, APP_TOOL_NAMES, BUILTIN_TOOL_NAMES, CHILD_ONLY_TOOL_NAMES, canonicalToolName, isAgentToolAllowed } from "../tools/known-tools.js";
import { projectSettingsMcpInventory, type SettingsMcpIdentity } from "../tools/settings-mcp-inventory.js";
import { withConfigCandidate } from "./config-candidate-validation.js";
import { lookup, record } from "./agent-settings-registry.js";
import { allModelRoleNames, subagentAgentDefaultEditRefused } from "./settings-helpers.js";
import { npmBrowserSecondLink } from "./browser-executable-layout.js";
import { settingsPathTrust, UnsafeSettingsPath, type SettingsPathIdentity } from "./settings-path-trust.js";

import { retainedProviderMetadata } from "./settings-provider-rows.js";
import { channelSettingsPolicy } from "./settings-channel-policy.js";
import type { SettingsDurableEnvironment } from "./settings-durable-environment.js";
import type { SettingsV2CredentialChannel } from "@mono-agent/channel-operator";
import { listenerSettingsPolicy } from "./settings-listener-policy.js";
import { cronSettingsPolicy, type CronControlInspector } from "./settings-cron-policy.js";
import { endpointSettingsPolicy } from "./settings-endpoint-policy.js";
import { webProviderPolicy } from "./settings-web-provider-policy.js";

export interface SettingsPolicyInput {
  readonly loadedSettings?: MonoAgentConfig;
  readonly cwd: string;
  readonly configPath: string;
  readonly env: Record<string, string | undefined>;
  readonly durableEnvironment?: SettingsDurableEnvironment | null;
  readonly channelPending?: (channel: SettingsV2CredentialChannel) => "setup-unfinished" | "save-not-confirmed" | "credential-fence-unreadable" | undefined;
  readonly getuid?: () => number;
  readonly account?: SettingsPathIdentity;
  readonly desktopHome?: string;
  readonly loadedMcp?: (configPath: string) => readonly SettingsMcpIdentity[] | undefined;
  readonly sandboxBoundary?: typeof inspectEffectiveSandboxBoundary;
  /** Read-only Automations state. Defaults to the agent folder's Cron control store. */
  readonly inspectCronControl?: CronControlInspector;
  /**
   * Locates the agent's own agent-browser copy, used for an omitted browser
   * command only when the complete service PATH search finds no entry. Only the
   * agent's own process supplies it: a console or CLI restore runs another
   * installation, so without it an omitted command still needs agent-browser
   * on the service PATH. Never runs anything.
   */
  readonly bundledAgentBrowser?: (options: { readonly account: SettingsPathIdentity }) => Promise<BundledAgentBrowser>;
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
const expanded = new Set<string>([...basic, ...SETTINGS_V2_FIELD_IDS.filter((id) => id !== "providers"), "sandbox.unsafeAllowHostProcess", "tools.web.search.endpoint"]);
export const legacyUndoCompatible = (from: SettingsJson, to: SettingsJson) => explains(from, to, basic) && !subagentAgentDefaultEditRefused(from, to, false);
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

/** Parse already-attested bytes. A malformed newly selected file gets the
 * same refusal as a missing or untrusted path, never a parse diagnostic. */
function settingsMcpIdentities(bytes: Buffer): SettingsMcpIdentity[] {
  try {
    if (!bytes.toString("utf8").trim()) throw new Error("Empty tool policy.");
    const doc = parseSettingsDocument(bytes);
    return projectSettingsMcpInventory(parseToolPolicyDocument(doc).mcpServers ?? {});
  } catch { throw new UnsafeSettingsPath(); }
}

/** Attest before candidate validation is allowed to open a newly selected file. */
export async function attestChangedSettingsPaths(before: MonoAgentConfig, after: MonoAgentConfig, old: SettingsJson, next: SettingsJson, input: SettingsPolicyInput) {
  const account: SettingsPathIdentity = { uid: input.getuid?.(), ...input.account };
  const trust = settingsPathTrust(account);
  const evidence: string[] = [];
  const files = new Map<string, { readonly evidence: string; readonly bytes?: Buffer }>();
  const file = async (path: string) => {
    if (files.has(path)) return;
    const { evidence: fingerprint, bytes } = await trust.attest(path, "file", true);
    files.set(path, { evidence: fingerprint, bytes: bytes! }); evidence.push(fingerprint);
  };
  const mcpBindingChanged = before.tools.mcpConfigPath !== after.tools.mcpConfigPath;
  const mcpPath = after.tools.mcpConfigPath;
  let servers: readonly SettingsMcpIdentity[] | undefined;
  if (mcpPath === undefined) servers = [];
  else if (mcpBindingChanged) {
    const { bytes, evidence: fingerprint } = await trust.attest(mcpPath, "file", true);
    evidence.push(fingerprint);
    files.set(mcpPath, { evidence: fingerprint, bytes: bytes! });
    servers = settingsMcpIdentities(bytes!);
  } else servers = input.loadedMcp?.(mcpPath);

  const binding = (config: MonoAgentConfig) => new Map((config.subagents?.definitions ?? []).flatMap((profile) =>
    profile.promptPath === undefined ? [] : [[profile.name, profile.promptPath] as const]));
  const priorPrompts = binding(before), nextPrompts = binding(after);
  // A first approved Antigravity model can enable sharing without any change to an all-model profile row.
  const shared = new Set((before.subagents?.definitions ?? []).filter((p) => p.antigravity || p.choicePolicy?.shareWithAntigravity).map((p) => p.name));
  const priorAll = allModelRoleNames(old), nextAll = allModelRoleNames(next);
  const newlyShared = new Set((after.subagents?.definitions ?? []).filter((p) => (p.antigravity || p.choicePolicy?.shareWithAntigravity)
    && (!shared.has(p.name) || nextAll.has(p.name) && !priorAll.has(p.name))).map((p) => p.name));
  const retainedPrompts = new Set<string>(), changedPrompts = new Set<string>();
  for (const [name, path] of nextPrompts) {
    if (priorPrompts.get(name) === path && !newlyShared.has(name)) retainedPrompts.add(path);
    else changedPrompts.add(path);
  }
  for (const path of changedPrompts) { retainedPrompts.delete(path); await file(path); }
  const retained = {
    ...(!mcpBindingChanged && mcpPath !== undefined ? { mcp: { path: mcpPath } } : {}),
    prompts: retainedPrompts,
  };
  const promptBindingChanged = !equal(priorPrompts, nextPrompts);
  // Preserve the implicit choice (including runtime fallbacks) when unset.
  const desktopChanged = !equal(before.tools.computerUse, after.tools.computerUse)
    || (after.tools.computerUse !== undefined && before.runtime.workspace !== after.runtime.workspace);
  if (desktopChanged && after.tools.computerUse !== undefined) {
    const command = lookup(next, "tools.computerUse.command");
    if (command !== undefined && (typeof command !== "string" || (!isAbsolute(command) && !trust.isBareName(command)))) throw new UnsafeSettingsPath();
    evidence.push(await trust.candidates(cuaDriverCandidates(command, { cwd: after.runtime.workspace, env: input.env,
      ...(input.account?.platform === undefined ? {} : { platform: input.account.platform }),
      ...(input.desktopHome === undefined ? {} : { home: input.desktopHome }),
    })));
  }
  const prevFetch = before.tools.web?.fetch, nextFetch = after.tools.web?.fetch;
  const browserActive = nextFetch?.render === "auto";
  const browserBindingChanged = browserActive && (prevFetch?.render !== "auto" || prevFetch.browserCommand !== nextFetch.browserCommand
    || before.runtime.workspace !== after.runtime.workspace);
  const authoredCommand = lookup(next, "tools.web.fetch.browserCommand");
  if (browserBindingChanged || (authoredCommand !== undefined && authoredCommand !== lookup(old, "tools.web.fetch.browserCommand"))) {
    if (input.account?.platform === "win32" || (!input.account?.platform && process.platform === "win32") || nextFetch === undefined) throw new UnsafeSettingsPath();
    // Validate exactly what browser resolution will select: the first present
    // PATH entry, with only the proven npm twin as an extra link. Never run it.
    // Only an omitted command whose complete service PATH search finds no
    // entry selects the agent's own copy, and only where this process is the
    // agent and can locate it; a configured name, even agent-browser, never does.
    const locate = nextFetch.browserCommand === undefined && authoredCommand === undefined ? input.bundledAgentBrowser : undefined;
    evidence.push(await trust.firstPresentLinkedExecutable(typeof authoredCommand === "string" ? authoredCommand : nextFetch.browserCommand ?? DEFAULT_BROWSER_COMMAND,
      input.env.PATH, (canonical) => npmBrowserSecondLink(canonical), locate === undefined ? undefined : async () => {
        const located = await locate({ account });
        if (bundledAgentBrowserOutcome(located) !== "valid" || located.kind !== "valid") throw new UnsafeSettingsPath();
        // Bound to who was trusted and to every link, manifest and byte proven.
        return JSON.stringify(["bundled", [account.uid ?? process.getuid?.() ?? null, account.gid ?? process.getgid?.() ?? null,
          [...(account.groups ?? process.getgroups?.() ?? [])].sort((a, b) => a - b), account.platform ?? process.platform], located.evidence]);
      }));
  }
  for (const id of SETTINGS_V2_FIELD_IDS) {
    // Deny entries are absolute or workspace-relative patterns (including
    // future files). The registry and config parser validate syntax; no filesystem lookup.
    if (id === "sandbox.denyWrite" || SETTINGS_V2_FIELDS[id][2] !== "folders") continue;
    const relativeToWorkspace = id.startsWith("sandbox.");
    const base = relativeToWorkspace ? after.runtime.workspace : input.cwd;
    const oldBase = relativeToWorkspace ? before.runtime.workspace : input.cwd;
    const existing = new Set(stringList(lookup(old, id)));
    for (const raw of stringList(lookup(next, id))) {
      if (oldBase === base && existing.has(raw)) continue;
      evidence.push((await trust.attest(resolve(base, raw.trim()), "directory")).evidence);
    }
  }
  return { evidence, files, retained, mcpBindingChanged, promptBindingChanged, servers, desktopChanged, browserBindingChanged };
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
  const sandboxChanged = candidatePolicyChanged || before.runtime.workspace !== after.runtime.workspace || !equal(before.sandbox, after.sandbox);
  // An unrelated group can still be saved when this host cannot inspect the
  // sandbox. A change to protection itself always requires both projections.
  const inspectOrUnavailable = async (config: MonoAgentConfig, policyInput: SettingsPolicyInput) => {
    try { return await inspect(config, policyInput); }
    catch (error) { if (sandboxChanged) throw error; return undefined; }
  };
  const [oldFlow, flow] = await Promise.all([inspectOrUnavailable(before, input), candidatePolicyChanged
    ? withConfigCandidate(JSON.stringify(next), (configPath) => inspectOrUnavailable(after, { ...input, configPath })) : inspectOrUnavailable(after, input)]);
  const sandbox = flow === undefined || oldFlow === undefined ? undefined : sandboxProjection(after, flow, equal(oldFlow.policy, flow.policy) ? options.loadedSandbox : undefined);
  const webProviders = webProviderPolicy(before, after, old, next, input.loadedSettings);
  const durable = input.durableEnvironment;
  const channelReview = channelSettingsPolicy(old, next, durable === null ? null : durable?.env ?? input.env, input.env, input.channelPending);
  const listenerReview = listenerSettingsPolicy(old, next, durable?.env ?? null, input.env, input.channelPending);
  const cronReview = await cronSettingsPolicy(old, next, { cwd: input.cwd, env: durable === null ? null : durable?.env ?? input.env, live: input.env,
    ...(input.inspectCronControl === undefined ? {} : { inspect: input.inspectCronControl }), ...(options.undo ? { undo: true } : {}) });
  const endpointReview = await endpointSettingsPolicy(old, next, { cwd: input.cwd, env: durable === null ? null : durable?.env ?? input.env, live: input.env,
    ...(options.undo ? { undo: true } : {}) });
  const issues: SettingsV2Issue[] = [...webProviders.issues, ...channelReview.issues, ...listenerReview.issues, ...cronReview.issues, ...endpointReview.issues];
  // Ordinary edits must prove newly selected servers, activation of profile
  // servers, or a new desktop reservation. An exact inverse of unchanged MCP
  // bindings never reopens them or requires a running inventory (offline
  // recovery has none); a changed MCP file is still validated in either direction.
  const mcpAdded = (old: readonly string[] | undefined, next: readonly string[] | undefined) =>
    (next ?? []).filter((name) => trust.mcpBindingChanged || (!options.undo && !old?.includes(name)));
  const priorDefinitions = new Map((before.subagents?.definitions ?? []).map((p) => [p.name, p.mcpServers]));
  const active = (c: MonoAgentConfig) => c.subagents?.enabled === true && isAgentToolAllowed(c.tools.allowedTools, c.tools.disallowedTools);
  const activatesProfiles = active(after) && !active(before);
  const selectors = [
    ["tools.mcpRequestContextServers", mcpAdded(before.tools.mcpRequestContextServers, after.tools.mcpRequestContextServers), (row: SettingsMcpIdentity) => row.transport === "stdio"],
    ["tools.continuationServers", mcpAdded(before.tools.continuationServers, after.tools.continuationServers), (row: SettingsMcpIdentity) => row.continuation],
    ["subagents.definitions", (after.subagents?.definitions ?? []).flatMap((p) => mcpAdded(activatesProfiles ? undefined : priorDefinitions.get(p.name), p.mcpServers)), () => true],
  ] as const;
  for (const [field, names, matches] of selectors) {
    if (names.some((name) => !trust.servers?.some((row) => row.name === name && matches(row)))) issues.push({ code: "mcp-unavailable", field });
  }
  if (after.tools.computerUse !== undefined && (trust.mcpBindingChanged || (!options.undo && before.tools.computerUse === undefined))
    && (trust.servers === undefined || trust.servers.some(({ name }) => name === COMPUTER_USE_SERVER_NAME))) {
    issues.push({ code: "mcp-unavailable", field: "tools.computerUse.backend" });
  }
  const current = oldFlow === undefined ? undefined : sandboxProjection(before, oldFlow, options.loadedSandbox);
  const effects = new Map<SettingsV2EffectCode, SettingsV2Effect>();
  const emit = (code: SettingsV2EffectCode, count?: number) => effects.set(code, { code, ...(count === undefined ? {} : { count }) });
  const oldAllow = toolSet(before), allow = toolSet(after), oldDeny = denies(before), deny = denies(after);
  const oldAgent = before.subagents?.enabled === true && isAgentToolAllowed(before.tools.allowedTools, before.tools.disallowedTools);
  const agent = after.subagents?.enabled === true && isAgentToolAllowed(after.tools.allowedTools, after.tools.disallowedTools);
  const children = persistentSubagentsEnabled(after), oldChildren = persistentSubagentsEnabled(before);
  const oldSubs = before.subagents, subs = after.subagents;
  const oldProfiles = new Map((oldSubs?.definitions ?? []).map((row) => [row.name, row]));
  // The skill index and ReadSkill reach a profile outside its allow-list, so a
  // removed deny (either spelling, global or profile, or shared) is an expansion.
  const skillAccess = (config: MonoAgentConfig, profile: { readonly disallowedTools?: readonly string[] | undefined }) => config.context.skillsRoot !== undefined
    && config.context.skillDisclosure === "index" && !isReadSkillDenied(config.tools.disallowedTools) && !isReadSkillDenied(profile.disallowedTools ?? []);
  const inlineTools = (config: MonoAgentConfig) => config.subagents?.inline?.enabled === false
    ? [] : inlineSubagentCeiling(config).map(canonicalToolName);
  if (agent && (!oldAgent || add(inlineTools(before), inlineTools(after))
      || (oldSubs?.inline?.enabled === false && subs?.inline?.enabled !== false)
      || (subs?.maxConcurrent ?? 5) > (oldSubs?.maxConcurrent ?? 5) || (subs?.maxPerTurn ?? 20) > (oldSubs?.maxPerTurn ?? 20)
      || (subs?.definitions ?? []).some((p) => {
        const prior = oldProfiles.get(p.name);
        return prior === undefined || add(effectiveProfileTools(before, prior), effectiveProfileTools(after, p))
          || (skillAccess(after, p) && !skillAccess(before, prior));
      }))) emit("delegation-expanded");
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
    || (agent && (subs?.definitions ?? []).some((p) => add(oldAgent ? oldProfiles.get(p.name)?.mcpServers ?? [] : [], p.mcpServers ?? [])))) emit("mcp-exposure");
  if (add(before.tools.mcpRequestContextServers ?? [], after.tools.mcpRequestContextServers ?? []) || add(before.tools.continuationServers ?? [], after.tools.continuationServers ?? [])) emit("mcp-context");
  if ((after.tools.conversationRead?.enabled && !before.tools.conversationRead?.enabled) || (after.tools.conversationSearch?.datedSnippets && !before.tools.conversationSearch?.datedSnippets)) emit("history-access");
  if (widerRoots(before.tools.filesystem?.readableRoots ?? [], after.tools.filesystem?.readableRoots ?? []) || widerRoots(before.tools.filesystem?.writableRoots ?? [], after.tools.filesystem?.writableRoots ?? [])) emit("file-access-expanded");
  if (flow && oldFlow && sandbox && current) {
    if (current.configured === "omitted" && sandbox.configured === "native") emit("sandbox-defaults");
    if (flow.retainedRootCount > 0 && current.configured !== sandbox.configured && sandbox.configured === "off") emit("retained-job-protection", flow.retainedRootCount);
    if ((oldFlow.policy?.mode === "native" && flow.policy?.mode !== "native") || (sandbox.fallback === "unsafe-host-process" && current.fallback !== sandbox.fallback)
      || (oldFlow.policy?.mode === "native" && flow.policy?.mode === "native" && (widerRoots(oldFlow.policy?.readableRoots ?? [], flow.policy.readableRoots ?? [])
        || widerRoots(oldFlow.policy?.writableRoots ?? [], flow.policy.writableRoots ?? []) || add(flow.policy.denyWrite, oldFlow.policy.denyWrite)))) emit("sandbox-weakened");
    if (widerNetwork(current.network, sandbox.network, oldFlow.policy?.network.allowlist ?? [], flow.policy?.network.allowlist ?? [])) emit("network-expanded");
  }
  if (flow && oldFlow) {
    // ProcessJobs is shared by helpers, background commands and peer calls, so
    // every effect names the Helpers scope; earlier readers never receive them.
    const helpers = (code: SettingsV2EffectCode) => effects.set(code, { code, channel: "helpers" });
    const jobs = flow.jobs, oldJobs = oldFlow.jobs;
    if (jobs?.enabled && !oldJobs?.enabled) helpers("background-enabled");
    if (oldJobs?.enabled && !jobs?.enabled) helpers("background-disabled");
    if (jobs?.enabled && oldJobs?.enabled && (jobs.maxActivePerConversation > oldJobs.maxActivePerConversation || jobs.maxConcurrent > oldJobs.maxConcurrent)) helpers("background-capacity-expanded");
    // Before/after protection, including roots retained from earlier generations.
    if (flow.processJobsRequired && !oldFlow.processJobsRequired) helpers("background-protection-required");
    if (oldFlow.processJobsRequired && !flow.processJobsRequired && (flow.retainedRootCount > 0 || jobs?.enabled)) helpers("background-protection-removed");
    // Restate the trusted-host posture whenever it is in force after a change to
    // whether jobs run, including disabling them with storage still retained.
    if (jobs?.unprotectedState && (jobs.enabled || flow.retainedRootCount > 0)
      && (!(oldJobs?.unprotectedState && (oldJobs.enabled || oldFlow.retainedRootCount > 0)) || oldJobs.enabled !== jobs.enabled)) helpers("background-unprotected-state");
  }
  const oldPeers = Object.entries(before.peers ?? {}), peers = Object.entries(after.peers ?? {});
  if (peers.some(([alias, row]) => before.peers?.[alias]?.sourceId !== row.sourceId)) emit("peer-audience");
  if (oldPeers.some(([alias, row]) => after.peers?.[alias]?.sourceId !== row.sourceId)) emit("peer-alias-retained");
  if (agent && (!equal(oldSubs?.models, subs?.models) || (subs?.definitions ?? []).some((p) => (p.model !== undefined || oldProfiles.get(p.name)?.model !== undefined || p.effort !== undefined || oldProfiles.get(p.name)?.effort !== undefined)
    && (!equal(oldProfiles.get(p.name)?.model, p.model) || oldProfiles.get(p.name)?.effort !== p.effort)) || (subs?.providerRetryBudgetMs ?? DEFAULT_HELPER_RETRY_BUDGET_MS) > (oldSubs?.providerRetryBudgetMs ?? DEFAULT_HELPER_RETRY_BUDGET_MS))) emit("delegation-model-changed");
  // Compare effective maps, not just aliases: a saved row edit can retarget an unchanged role.
  const defaultContext = (config: MonoAgentConfig) => config.runtime.context1MModels?.[`${config.runtime.model.provider}:${config.runtime.model.model}`] === true;
  const choiceChanged = (subs?.definitions ?? []).filter((p) => !equal(oldProfiles.get(p.name)?.choicePolicy, p.choicePolicy)
    || p.choicePolicy?.defaultModel === SUBAGENT_AGENT_DEFAULT && defaultContext(before) !== defaultContext(after));
  const priorAll = allModelRoleNames(old), nextAll = allModelRoleNames(next);
  if (choiceChanged.length || !equal(priorAll, nextAll) || [...oldProfiles.values()].some((p) => p.choicePolicy && !subs?.definitions?.some((q) => q.name === p.name))) emit("delegation-model-changed");
  const allModelChanged = (subs?.definitions ?? []).filter((p) => nextAll.has(p.name)
    && (!priorAll.has(p.name) || agent && !oldAgent || choiceChanged.includes(p)));
  if (allModelChanged.length) emit("subagent-all-models");
  for (const p of subs?.definitions ?? []) {
    if (!p.choicePolicy?.shareWithAntigravity) continue;
    const prior = oldProfiles.get(p.name);
    if ((agent && !oldAgent) || choiceChanged.includes(p) || allModelChanged.includes(p) || p.prompt !== prior?.prompt || p.promptPath !== prior?.promptPath) {
      emit("antigravity-cli");
      if (p.choicePolicy.antigravityMode === "skip-permissions") emit("antigravity-skip-permissions");
    }
  }
  // Routing a profile through Antigravity CLI, or widening its mode, hands work to Google's agent and its own permission rules.
  const modeRank = { "read-only": 0, "accept-edits": 1, auto: 2, "skip-permissions": 3 } as const;
  if (agent && (subs?.definitions ?? []).some((p) => {
    if (p.antigravity === undefined) return false;
    const prior = oldAgent ? oldProfiles.get(p.name)?.antigravity : undefined;
    return prior === undefined || modeRank[p.antigravity.mode] > modeRank[prior.mode];
  })) emit("antigravity-cli");
  // Skipped permissions is its own, high-risk disclosure whenever a profile newly gets it.
  if (agent && (subs?.definitions ?? []).some((p) => p.antigravity?.mode === "skip-permissions"
    && !(oldAgent && oldProfiles.get(p.name)?.antigravity?.mode === "skip-permissions"))) emit("antigravity-skip-permissions");
  // A changed default, pin, approved list or approved efforts changes which models a profile runs.
  if (agent && ((subs?.definitions ?? []).some((p) => p.antigravity !== undefined && oldProfiles.get(p.name)?.antigravity !== undefined
    && (oldProfiles.get(p.name)!.antigravity!.model !== p.antigravity.model
      || !equal(oldProfiles.get(p.name)!.antigravity!.choices, p.antigravity.choices))) || !equal(oldSubs?.antigravityChoices, subs?.antigravityChoices))) emit("delegation-model-changed");
  if (options.undo && (!equal(before.runtime.model, after.runtime.model) || !equal(before.runtime.fallbacks, after.runtime.fallbacks))) emit("model-route-restored");
  if (options.undo) {
    const { providers: oldProviders, ...oldRest } = old, { providers: nextProviders, ...nextRest } = next;
    const pi = (providers: unknown) => ({ providers: { piNative: record(providers)?.piNative } }) as SettingsJson;
    if (!equal(retainedProviderMetadata(oldProviders), retainedProviderMetadata(nextProviders)) || !explains(pi(oldProviders), pi(nextProviders), expanded)
        || !explains(oldRest, nextRest, expanded)) emit("other-config-restored");
  }
  const folderProofs = [cronReview, endpointReview].flatMap((review) => "folderProof" in review && review.folderProof !== undefined ? [review.folderProof] : []);
  const assertTriggerFoldersCurrent = () => { for (const proof of folderProofs) proof.assertCurrent(); };
  const dependencies = createHash("sha256").update(JSON.stringify([trust.evidence, flow, oldFlow, sandbox, issues, durable === null ? "env-unknown" : durable?.fingerprint, cronReview.evidence, folderProofs.map(({ evidence }) => evidence)])).digest("hex");
  return { before, after, issues, assertTriggerFoldersCurrent, effects: [...effects.values(), ...webProviders.effects, ...channelReview.effects, ...listenerReview.effects, ...cronReview.effects, ...endpointReview.effects], listenerStartupProofRequired: listenerReview.startupProofRequired, retainedListenerEnvironment: listenerReview.retainedListenerEnvironment, dependencies,
    ...("control" in cronReview ? { cronControl: cronReview.control } : {}), ...(sandbox === undefined ? {} : { sandbox }), ...trust };
}

/** One evaluator for every restore owner. Legacy callers can decide compatibility
 * before inspection; negotiated and CLI callers bind effects plus dependencies. */
export async function evaluateSettingsInverse(old: SettingsJson, prior: SettingsJson, input: SettingsPolicyInput, options: { readonly legacy?: boolean; readonly loadedSandbox?: SandboxEffectiveState } = {}) {
  const requiresV2 = !legacyUndoCompatible(old, prior);
  if (options.legacy) return requiresV2 ? { kind: "requires-v2-review" as const } : { kind: "legacy" as const };
  return { kind: "reviewed" as const, ...(await evaluateSettingsPolicy(old, prior, input, { ...options, undo: true })) };
}

export function toolInventory(config: MonoAgentConfig, runtimeTools?: readonly string[]) {
  const knownTools = [...new Set([...BUILTIN_TOOL_NAMES, ...APP_TOOL_NAMES, ...ADAPTER_SEND_TOOL_NAMES, ...(runtimeTools ?? [])])].slice(0, 128);
  const allow = toolSet(config), deny = denies(config);
  const callableTools = runtimeTools ?? BUILTIN_TOOL_NAMES.filter((tool) => !CHILD_ONLY_TOOL_NAMES.includes(tool)
    && (tool !== "Agent" || config.subagents?.enabled === true) && (tool !== "AgentManage" || persistentSubagentsEnabled(config))
    && can(allow, deny, tool));
  return { knownTools, callableTools: [...new Set(callableTools)].slice(0, 128), toolEvidence: runtimeTools === undefined ? "policy" as const : "last-turn" as const };
}
