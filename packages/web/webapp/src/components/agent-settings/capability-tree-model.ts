import { SETTINGS_V2_FIELDS, isSettingsV2Listener, type SettingsV2Capability } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { expandedNodes, expandedTitles } from "./ExpandedSettings";
import type { FieldIdV1 } from "@mono-agent/channel-operator/agent-settings";
import { editorGroups, knownLoadedDifferent, settingLabels } from "./agent-settings-presentation";
import { type AgentSettingsEditor } from "./use-agent-settings-editor";
import { availability, capacity, ownedBySubagents, profileRows, reader, shortDuration } from "./subagents-model";
import type { AgentSummary, WebCapabilityActionsSnapshot, WebCapabilitySetupSnapshot, WebCredentialSaveRequest } from "../../types";

export type CapabilityCard = WebCapabilitySetupSnapshot["cards"][number];
export type CapabilityAction = WebCapabilityActionsSnapshot["actions"][number];
export type CapabilityState = "active" | "configured" | "checked" | "waiting" | "attention" | "pending" | "disabled" | "unreported" | "unavailable";

export const stateLabel: Record<CapabilityState, string> = {
  active: "Active now", configured: "Configured", checked: "Checks passed", waiting: "Waiting",
  attention: "Needs attention", pending: "Restart pending", disabled: "Disabled", unreported: "Not reported", unavailable: "Unavailable",
};

// Slots describe ownership independently of a reported value. In particular a
// recipe, config path, or positive doctor status is not a read of that field.
export type CapabilityField = { readonly id: string; readonly label: string } & (
  | { readonly disposition: "read-only"; readonly value?: string; readonly provenance?: string; readonly modelRef?: string }
  | { readonly disposition: "expanded"; readonly value: SettingsV2Capability }
  | { readonly disposition: "setting"; readonly fieldId: FieldIdV1; readonly value?: string }
  | { readonly disposition: "terminal"; readonly value?: string }
  | { readonly disposition: "action"; readonly value: CapabilityAction["id"] }
  | { readonly disposition: "credential"; readonly value: WebCredentialSaveRequest["card"] }
);

type ReportedField = Pick<Extract<CapabilityField, { disposition: "read-only" }>, "value" | "provenance" | "modelRef">;

type Guide = readonly [title: string, href: `/${string}/`];
export type CapabilityLink = "providers" | "new-conversations" | "console" | "browser-data" | "automations" | "subagents";
export interface CapabilityNode {
  readonly id: string;
  readonly label: string;
  readonly purpose: string;
  readonly fields: readonly CapabilityField[];
  readonly guide?: Guide;
  readonly links?: readonly CapabilityLink[];
  /** One sentence shown before the node's links. */
  readonly linksNote?: string;
  readonly card?: CapabilityCard;
  readonly checks?: CapabilityCard["evidence"];
  readonly state: CapabilityState;
  readonly next?: string;
  readonly rollup?: string;
  readonly pending?: true;
  readonly disclosure?: { readonly id: string; readonly title: string; readonly fields: readonly CapabilityField[]; readonly rollup?: string | undefined };
}

type NodeSpec = Omit<CapabilityNode, "card" | "state" | "next"> & { readonly cardId?: string; readonly evidenceId?: string };
const config: Guide = ["Configuration reference", "/config/reference/"];
const read = (id: string, label: string): CapabilityField => ({ id, label, disposition: "read-only" });
const terminal = (id: string, label: string, value?: string): CapabilityField => ({ id, label, disposition: "terminal", ...(value ? { value } : {}) });
const action = (value: CapabilityAction["id"]): CapabilityField => ({ id: value, label: "Operator controls", disposition: "action", value });
const credential = (value: WebCredentialSaveRequest["card"], label: string): CapabilityField => ({ id: value, label, disposition: "credential", value });
const node = (id: string, label: string, purpose: string, fields: readonly CapabilityField[], guide?: Guide, cardId?: string, evidenceId?: string): NodeSpec => ({
  id, label, purpose, fields, ...(guide ? { guide } : {}), ...(cardId ? { cardId } : {}), ...(evidenceId ? { evidenceId } : {}),
});

const inventory: readonly { readonly id: string; readonly label: string; readonly nodes: readonly NodeSpec[] }[] = [
  { id: "identity-models", label: "Identity & models", nodes: [
    node("identity", "Identity", "The agent’s name and role.", [read("agent-name", "Configured name"), read("display-name", "Display name"), terminal("role", "Role", "IDENTITY.md")], ["Identity and role", "/context/identity-and-soul/"]),
    { ...node("model-routes", "Model routes", "The model that answers, and what takes over if it fails.", [read("primary-model", "Primary model"), read("primary-effort", "Primary effort"), read("fallbacks", "Fallbacks")]), links: ["providers", "new-conversations"] },
    node("sessions", "Sessions", "How conversations continue and when they start fresh.", [read("mode", "Mode"), read("idle-timeout", "Idle timeout"), read("rollover", "Daily rollover"), read("rollover-notice", "Rollover notice"), terminal("model-switching", "Model switching")], ["Session settings", "/runtime/sessions-concurrency/"]),
    node("compaction", "Compaction and retries", "Context summarizing and provider retry limits.", [read("compaction", "Compaction"), read("primary-attempts", "Primary attempts"), terminal("limits", "Limits")], ["Models and fallbacks", "/runtime/fallback/"]),
  ] },
  { id: "memory-context", label: "Memory & context", nodes: [
    node("memory", "Memory", "Keeps useful information across conversations.", [read("tier", "Tier"), action("memory-lite"), read("tools", "Memory tools"), terminal("storage", "Storage location"), credential("embeddings", "Embeddings key")], ["Memory setup", "/memory/"], "memory"),
    node("embeddings", "Embeddings", "Vector search for Journal and BuJo memory.", [read("provider", "Provider"), read("model", "Model"), terminal("endpoint", "Endpoint")], ["Embeddings setup", "/memory/embeddings/"]),
    node("capture", "Capture", "What gets written to memory, and when.", [read("write-mode", "Write mode"), terminal("capture-rules", "Focus and schedule")], ["Memory capture", "/memory/capture-and-recall/"]),
    node("skills", "Skills and identity files", "Instructions and skills available to the agent.", [read("selected-skills", "Selected skills"), read("disclosure", "Skill disclosure"), terminal("paths", "Identity and skill files")], ["Skills setup", "/context/skills/"]),
  ] },
  { id: "delegation-background", label: "Delegation & background", nodes: [
    node("subagents", "Subagents", "Lets the agent delegate work to helpers.", [action("subagents-enable"), read("caps", "Delegation limits"), terminal("profiles", "Profiles and tool policy")], ["Subagent setup", "/programmatic/multi-agent/"]),
    node("persistent-subagents", "Persistent subagents", "Named subagents that keep their own conversations.", [read("limits", "Limits"), terminal("root", "Storage location")], ["Subagent setup", "/programmatic/multi-agent/"]),
    node("shell-jobs", "Background shell jobs", "Long commands that keep running between turns.", [read("limits", "Job limits"), terminal("protection", "Protection and storage")], ["Background job setup", "/tools/background-process-jobs/"]),
    node("peers", "Peers", "Other agents this one may message.", [terminal("peers", "Peer connections")], ["Multi-agent setup", "/programmatic/multi-agent/"]),
  ] },
  { id: "tools-web", label: "Tools & web", nodes: [
    node("built-in-tools", "Built-in tools", "Which tools the agent may call.", [terminal("policy", "Allow and deny lists")], ["Tool policy", "/tools/policy/"], "tools", "tools"),
    node("mcp", "MCP servers", "External tools provided by configured servers.", [terminal("servers", "MCP server configuration")], ["MCP server setup", "/tools/mcp/"], "tools", "mcp"),
    node("web-search", "Web search", "Search backends, tried in order.", [read("backends", "Backends"), credential("parallel-search", "Parallel search key"), credential("ollama-search", "Hosted Ollama search key"), terminal("endpoints", "Search endpoints")], ["Web search setup", "/tools/web-research/"]),
    node("web-fetch", "Web fetch", "How pages are downloaded and rendered.", [read("provider", "Provider"), read("rendering", "Browser rendering"), credential("parallel-fetch", "Parallel fetch key"), terminal("browser", "Browser command")], ["Web fetch setup", "/tools/web-research/"]),
    node("desktop-control", "Desktop control", "Operates a local desktop through a driver.", [terminal("driver", "Driver and permissions")], ["Desktop control setup", "/tools/computer-use/"], "tools", "computer-use"),
    node("sandbox", "Sandbox", "Confines the commands the agent runs.", [terminal("protection", "Protection, network and folders")], ["Sandbox setup", "/tools/sandbox/"], "sandbox"),
  ] },
  { id: "channels-automation", label: "Channels & automation", nodes: [
    node("telegram", "Telegram", "Chat with the agent through a Telegram bot.", [credential("telegram", "Telegram credentials and access"), read("group-replies", "Group replies"), terminal("routing", "Commands and topics")], ["Telegram setup", "/channels/telegram/"], "channel:telegram"),
    node("slack", "Slack", "Chat through a Socket Mode bot.", [credential("slack", "Slack credentials and access"), terminal("routing", "Channel and thread behavior")], ["Slack setup", "/channels/slack/"], "channel:slack"),
    node("webhook", "Webhook", "Starts runs from HTTP requests.", [terminal("endpoints", "Endpoints and authorization")], ["Webhook setup", "/channels/webhook/"], "channel:webhook"),
    node("openai-api", "OpenAI-compatible API", "Lets compatible clients call the agent as a model.", [credential("openai-api", "Client bearer"), terminal("listener", "Listener")], ["OpenAI-compatible API setup", "/channels/openai-api/"], "channel:openai-api"),
    { ...node("cron", "Scheduled jobs", "Runs prompts on a schedule.", [read("job-count", "Job count"), action("cron-controls"), terminal("schedules", "Schedules and delivery")], ["Scheduled job setup", "/channels/cron/"], "channel:cron"), links: ["automations"] },
    node("continuations", "Continuations", "Lets detached work report back later.", [terminal("routes", "Routes, listener and limits")], ["Continuation setup", "/tools/durable-continuations/"]),
    node("channel-plugins", "Channel plugins", "Channels added by installed packages, including A2A.", [credential("a2a", "A2A provider bearer"), terminal("plugins", "Installed plugins and A2A setup")], ["A2A and channel plugin setup", "/channels/a2a/"], "channel:a2a"),
  ] },
  { id: "host-storage", label: "Host & storage", nodes: [
    node("artifacts", "Artifacts and retention", "Stores run outputs and prunes old records.", [read("retention", "Retention"), terminal("folders", "Folders and limits")], ["Artifacts and retention", "/observability/artifacts-and-traces/"]),
    node("tracing", "Tracing", "Records local run evidence for diagnostics and discovery.", [terminal("registry", "Trace registry and label")], ["Local run evidence", "/observability/artifacts-and-traces/"], "tracing"),
    node("interaction", "Interaction bridge", "Connects tools to user prompts and progress updates.", [read("timeouts", "Timeouts"), terminal("listener", "Bridge listener")], config),
    node("operator", "Operator listener", "Serves the agent’s operator interface, separate from the console host.", [terminal("listener", "Host, port and access")], ["Operator listener setup", "/channels/tui/"]),
    { ...node("console-browser", "Console and browser", "Settings owned by the console or this device.", []), links: ["console", "browser-data"] },
  ] },
];

export function subagentsStatus(action: CapabilityAction) {
  if (action.active) return "ok";
  return action.reason === "subagents-denied" || action.reason === "candidate-invalid" ? "error" : "disabled";
}

const checkState: Record<CapabilityCard["status"], CapabilityState> = {
  ok: "checked", waiting: "waiting", disabled: "disabled", error: "attention",
};

export function capabilityGroups(agent: AgentSummary, snapshot: WebCapabilitySetupSnapshot | null, actions: WebCapabilityActionsSnapshot | null) {
  const cards = new Map(snapshot?.cards.map(card => [card.id, card]));
  const memory = cards.get("memory");
  const tier = memory?.variants?.find(variant => variant.id === memory.selectedVariant)?.title;
  const model = agent.defaultModel;
  const modelLabel = model ? agent.modelOptions?.[model]?.label : undefined;
  const values: Record<string, ReportedField> = {
    "identity.display-name": { value: agent.label, provenance: "Agent display label" },
    ...(model ? {
      "model-routes.primary-model": { value: modelLabel ?? model, modelRef: model, provenance: "Agent default" },
      ...(agent.defaultEffort === undefined ? {} : { "model-routes.primary-effort": { value: agent.defaultEffort, provenance: "Agent default" } }),
    } : {}),
    ...(tier ? { "memory.tier": { value: tier, provenance: snapshot?.observation === "loaded-snapshot" ? "Startup snapshot" : "Saved configuration" } } : {}),
  };
  return inventory.map(group => ({ ...group, nodes: group.nodes.map((spec): CapabilityNode => {
    const card = spec.cardId ? cards.get(spec.cardId) : undefined;
    const subagents = spec.id === "subagents" ? actions?.actions.find(item => item.id === "subagents-enable") : undefined;
    // A subcheck failure belongs to its own row; core config failure applies
    // to every row backed by this composite report.
    const checks = spec.evidenceId ? card?.evidence.filter(item => item.id === spec.evidenceId || item.id === "core") : card?.evidence;
    const status = spec.evidenceId ? (checks?.some(item => item.status === "error") ? "error" : checks?.find(item => item.id === spec.evidenceId)?.status) : card?.status;
    const state = subagents ? (subagents.active ? "active" : subagentsStatus(subagents) === "error" ? "attention" : subagents.reason === "already-configured" ? "configured" : "disabled")
      : spec.id === "model-routes" && model ? "configured"
      : status ? checkState[status] : "unreported";
    const next = state === "attention" ? "Run mono-agent validate."
      : state === "waiting" ? "Check the prerequisites under Manual setup." : undefined;
    return { ...spec, ...(card ? { card } : {}), ...(checks?.length ? { checks } : {}), state, ...(next ? { next } : {}), fields: spec.fields.map(field => {
      if (field.disposition !== "read-only") return field;
      return { ...field, ...values[`${spec.id}.${field.id}`] };
    }) };
  }) }));
}

const setting = (id: FieldIdV1): CapabilityField => ({ id, fieldId: id, label: settingLabels[id], disposition: "setting" });
export function editableCapabilityGroups(groups: ReturnType<typeof capabilityGroups>, editor: AgentSettingsEditor): ReturnType<typeof capabilityGroups> {
  const snapshot = editor.snapshot;
  if (!snapshot) return groups;
  const rollup = (fields: readonly FieldIdV1[]) => {
    const issues = editor.issues.filter(({ field }) => field !== undefined && fields.includes(field)).length;
    if (issues > 0) return `${issues} to fix`;
    const dirty = fields.filter((id) => editor.changes[id] !== undefined).length;
    return dirty > 0 ? `${dirty} unsaved` : undefined;
  };
  return groups.map((group) => group.id !== "identity-models" ? group : { ...group, nodes: editorGroups.map((layout): CapabilityNode => {
    const prior = group.nodes.find(({ id }) => id === layout.id);
    const more = "advanced" in layout ? layout.advanced : undefined;
    const ids: readonly FieldIdV1[] = [...layout.fields, ...(more?.fields ?? [])];
    const branchRollup = rollup(ids);
    const fields = (layout.fields as readonly FieldIdV1[]).filter((id) => id !== "runtime.effort" && id !== "runtime.model.context1M").map(setting);
    if (layout.id === "identity") fields.push({ disposition: "read-only", id: "display-name", label: "Display name", ...(prior?.fields.find(({ id }) => id === "display-name")?.value === undefined ? {} : { value: prior.fields.find(({ id }) => id === "display-name")!.value }), provenance: "A trace source label takes precedence over Name; set it in the owner terminal." }, terminal("role", "Role", "IDENTITY.md"));
    if (layout.id === "sessions") fields.push(terminal("session-root", "Session root"), terminal("model-switching", "Model switching"));
    // Same evidence as the field's "Running: … until restart" note: a saved field
    // whose running value the agent does not report cannot claim a pending restart.
    const pending = ids.some((id) => {
      const field = snapshot.fields.find((item) => item.id === id);
      return field !== undefined && (editor.complete?.fields.includes(id) && field.loaded.state !== "unknown" || editor.canSubmit && knownLoadedDifferent(field));
    });
    return {
      ...prior, id: layout.id, label: layout.title,
      purpose: layout.id === "runtime-limits" ? "Retries, turn limits and per-channel admission." : layout.id === "compaction" ? "Summarizes earlier context near the model’s limit." : prior?.purpose ?? "",
      fields, state: editor.flight?.changes.some(({ field }) => ids.includes(field)) ? "attention" : "configured",
      ...(pending ? { pending: true } : {}), ...(branchRollup === undefined ? {} : { rollup: branchRollup }),
      ...(more === undefined ? {} : { disclosure: { id: more.id, title: more.title, fields: more.fields.map(setting), rollup: rollup(more.fields) } }),
    };
  }) });
}

export function expandedCapabilityGroups(groups: ReturnType<typeof capabilityGroups>, editor: AgentSettingsEditor): ReturnType<typeof capabilityGroups> {
  if (!editor.groups.length && !Object.keys(editor.groupFailures).length) return groups;
  const projected = editor.groups.flatMap((group) => group.fields);
  return groups.map((group) => {
    if (group.id !== "delegation-background" && group.id !== "tools-web" && group.id !== "identity-models" && group.id !== "channels-automation") return group;
    const nodes = [...group.nodes];
    if (group.id === "identity-models" && (editor.groupFailures.providers !== undefined || projected.some(({ id }) => id === "providers"))) {
      nodes.splice(Math.max(0, nodes.findIndex(({ id }) => id === "model-routes")) + 1, 0, { id: "provider-definitions", label: "Provider definitions",
        purpose: "Endpoints, model catalogs and Pi request options.", fields: [], state: "configured", guide: ["Provider setup", "/runtime/local-providers/"] });
    }
    if (group.id === "tools-web" && (editor.groupFailures.tools !== undefined || projected.some(({ id }) => SETTINGS_V2_FIELDS[id][1] === "files-history"))) {
      nodes.splice(1, 0, { id: "files-history", label: "Files and history", purpose: "Folders the file tools may use, and access to earlier conversations.", fields: [], state: "configured" });
    }
    return { ...group, nodes: nodes.map((node): CapabilityNode => {
      // Subagents has its own page: Capabilities summarizes and links, never a second editor.
      if (group.id === "delegation-background" && (node.id === "subagents" || node.id === "persistent-subagents" || node.id === "shell-jobs")
        && editor.groups.some(({ group: name }) => name === "delegation")) return subagentsLink(node, editor);
      const capability = (Object.keys(expandedNodes) as SettingsV2Capability[]).find((key) => expandedNodes[key] === node.id);
      if (!capability) return node;
      const failedGroup = capability === "telegram" || capability === "slack" || capability === "cron" || isSettingsV2Listener(capability) ? capability : capability === "provider-definitions" ? "providers" : capability === "web-search" || capability === "web-fetch" ? "web"
        : capability === "sandbox" ? "sandbox" : group.id === "delegation-background" ? "delegation" : "tools";
      const failure = editor.groupFailures[failedGroup];
      if (failure !== undefined) {
        const description = failure === "changed" ? "This group changed during the read. Refresh settings to review it."
          : failure === "too-large" ? "This group exceeds the editor’s response limit. Use manual setup."
          : "Editing is unavailable for this group. Refresh settings or use manual setup.";
        return { ...node, state: "unavailable", next: description, fields: node.fields.filter((field) => field.disposition !== "action") };
      }
      const fields = projected.filter(({ id }) => SETTINGS_V2_FIELDS[id][1] === capability);
      if (!fields.length) return node;
      const dirty = fields.filter(({ id }) => editor.expanded[id] !== undefined).length;
      const issues = editor.expandedIssues.filter(({ field }) => field !== undefined && fields.some(({ id }) => id === field)).length;
      const projection = editor.groups.find(({ group }) => group === capability);
      const setupUnfinished = projection?.channelSetup?.activation?.target === "credential-setup" || projection?.listener?.pending !== undefined;
      const listener = isSettingsV2Listener(capability);
      const cron = capability === "cron";
      const binding = projection?.listener?.inEffect.state;
      const state = binding === "refused" ? "attention" : binding === "listening" ? "active" : binding === "unknown" ? "unreported" : binding === "not-bound"
        ? projection?.listener?.saved?.enabled ? "waiting" : "disabled" : node.state;
      const { next: _, ...withoutNext } = node;
      return { ...(capability === "telegram" || capability === "slack" || listener || cron ? withoutNext : node), ...(cron ? { linksNote: "Run now, pause and history are in Automations." } : {}),
        state: setupUnfinished ? "attention" : !cron && fields.every(({ unavailable }) => unavailable !== undefined) ? "unavailable" : node.state === "unreported" && (failedGroup === "web" || failedGroup === "providers") ? "configured" : state,
        ...((dirty || issues) ? { rollup: issues ? `${issues} to fix` : `${dirty} unsaved` } : {}),
        fields: [{ id: `${node.id}-expanded`, label: expandedTitles[capability], disposition: "expanded", value: capability },
          ...node.fields.filter((field) => field.disposition === "credential" && capability !== "telegram" && capability !== "slack" && !listener),
          ...(capability === "subagent-instances" ? node.fields.filter((field) => field.id === "root") : []),
          // Run now and pause keeps its existing guided action; it is never a second toggle.
          ...(cron ? node.fields.filter((field) => field.disposition === "action").map((field) => ({ ...field, label: "Run now and pause" })) : []),
          ...(capability === "computer-use" ? [{ disposition: "terminal" as const, id: "permissions", label: "System permissions" }] : [])] };
    }) };
  });
}

function subagentsLink(node: CapabilityNode, editor: AgentSettingsEditor): CapabilityNode {
  const r = reader({ groups: editor.groups, expanded: editor.expanded });
  const background = editor.groups.find(({ group }) => group === "helpers")?.background;
  const available = availability(r, background, "The agent");
  const cap = capacity(r, background, available);
  const profiles = profileRows(r, editor.expanded).rows.length;
  const dirty = Object.keys(editor.expanded).filter((field) => field !== "peers" && ownedBySubagents(field as Parameters<typeof ownedBySubagents>[0])
    && (node.id === "shell-jobs" ? field.startsWith("processJobs.") : node.id === "persistent-subagents" ? field.startsWith("subagents.instances.") : !field.startsWith("processJobs.") && !field.startsWith("subagents.instances."))).length;
  const count = `${profiles} ${profiles === 1 ? "profile" : "profiles"}`;
  const purpose = node.id === "subagents" ? !available.delegation ? `Off · ${count}`
      : cap.mode === "off" ? `On · ${count} · none can start: Agent isn’t allowed` : cap.mode === "unknown" ? `On · ${count} · tool policy not read`
      : `On · ${profiles} ${profiles === 1 ? "profile" : "profiles"} · up to ${cap.atOnce} ${cap.mode === "background" ? "in the background" : "per reply"} · ${shortDuration(cap.run.ms)} per run`
    : node.id === "persistent-subagents" ? cap.kept.enabled ? `On · up to ${cap.kept.perConversation} per conversation`
      : available.persistent === "blocked" ? "Set, but can’t run: needs Agent and AgentManage" : available.persistent === "unknown" ? "Tool policy not read" : "Off"
    : available.background === "on" ? `Background work on · ${String(r.value("processJobs.maxConcurrent") ?? background?.defaults.maxConcurrent ?? 8)} across the agent`
    : available.background === "off" ? "Background work off" : available.background === "blocked" ? "Background work blocked: job storage unusable" : node.purpose;
  const { next: _next, disclosure: _disclosure, ...rest } = node;
  return { ...rest, purpose, state: node.id === "subagents" ? available.delegation ? "configured" : "disabled" : node.state,
    fields: node.id === "shell-jobs" ? node.fields.filter((field) => field.disposition !== "expanded") : [],
    links: ["subagents"], linksNote: node.id === "shell-jobs" ? "Shared background limits are set in Subagents → Background and limits." : "Profiles, limits and background work are set in Subagents.",
    ...(dirty ? { rollup: `${dirty} unsaved` } : {}) };
}
