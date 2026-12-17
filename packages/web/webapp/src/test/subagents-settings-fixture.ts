import { vi } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2AntigravityModels, type SettingsV2BackgroundProjection, type SettingsV2Field, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Value } from "../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../api";
import { fixtureSettings } from "./agent-settings-fixture";
import { capabilityActions, capabilitySnapshot } from "./capability-fixtures";

// Simulated state "atlas-fictional": a fictional agent named Atlas that speaks the v2 subagent grammar, with one
// approved-models inventory (two native models from the fixture catalog, two Antigravity models) and six fictional
// profiles covering all models, a ticked subset, an Antigravity default, native overrides and Unrestricted access.
// Background work is saved off, the tool policy is fresh and there is no sandbox block. No real data.
export const baseline = fixtureSettings();
export const v = (value: unknown) => ({ state: "value", value }) as SettingsV2Value;
export const handle = (n: number) => n.toString(16).padStart(64, "0");
export const models = [
  { handle: handle(90), cells: { name: "standard", harness: "native", model: "morgan:standard" } },
  { handle: handle(91), cells: { name: "deep", harness: "native", model: "harbor:deep", context1M: true } },
  { handle: handle(92), cells: { name: "hydrogen", harness: "antigravity-cli", model: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen",
    efforts: ["low=gemini-4-hydrogen-low", "medium=gemini-4-hydrogen-medium", "high=gemini-4-hydrogen-high", "xhigh=gemini-4-hydrogen-xhigh"] } },
  { handle: handle(93), cells: { name: "carbon", harness: "antigravity-cli", model: "gemini-4-carbon", label: "Gemini 4 Carbon" } },
] as const;
const prompt = (bytes: number) => ({ prompt: { bytes, digest: "d".repeat(12) } });
export const profiles = [
  { handle: handle(1), cells: { name: "reviewer", description: "Checks a finished draft for mistakes before it is sent.", ...prompt(600), models: "all", access: "read-only" } },
  { handle: handle(2), cells: { name: "researcher", description: "Finds and cites reliable sources for a question.", promptPath: "prompts/researcher.md", models: "all", timeoutMs: 1_800_000 } },
  { handle: handle(3), cells: { name: "builder", description: "Makes a scoped code change and runs its tests.", ...prompt(1011), models: ["standard", "hydrogen", "carbon"], default: "hydrogen",
    effort: "high", access: "auto", timeoutMs: 2_700_000, "native.allowedTools": ["Read", "Grep", "Glob", "Edit", "Bash"], "native.disallowedTools": ["WebFetch"], "native.mcpServers": ["harbor-docs"] } },
  { handle: handle(4), cells: { name: "planner", description: "Breaks a large request into ordered steps.", ...prompt(874), models: "all", default: "deep", access: "edit" } },
  { handle: handle(5), cells: { name: "migrator", description: "Moves files in bulk inside a disposable checkout.", promptPath: "prompts/migrator.md", models: ["carbon"], default: "carbon", access: "unrestricted" } },
  { handle: handle(6), cells: { name: "editor", description: "Tightens wording and fixes tone.", ...prompt(420), models: [] } },
] as const;
export const background = (patch: Partial<SettingsV2BackgroundProjection> = {}): SettingsV2BackgroundProjection => ({ support: "supported",
  saved: { enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 },
  protection: { required: false, retainedRoots: 0 }, defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 },
  loaded: { state: "off", enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false }, ...patch });
const saved: Partial<Record<SettingsV2Field, SettingsV2Value>> = {
  "subagents.enabled": v(true), "subagents.profiles": v(profiles), "subagents.models": v(models), "tools.allowedTools": v(["*"]),
};
/**
 * `negotiated: false` models an agent that predates the v2 subagent grammar: no Delegation echo, so (as the snapshot
 * parser admits) no subagent value is projected.
 */
export function fixture(group: SettingsV2Group, jobs = background(), extra: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}, negotiated = true): SettingsV2Snapshot {
  return { version: 2, process: baseline.process, revision: baseline.revision, group, undo: "requires-v2-review",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: !negotiated && id.startsWith("subagents.") ? { state: "unset" } : extra[id] ?? saved[id] ?? { state: "unset" } })),
    knownTools: ["Read", "Grep", "Glob", "Write", "Edit", "Bash", "Exec", "WebFetch", "WebSearch", "Agent", "AgentManage"], callableTools: ["Read"], toolEvidence: "policy", peers: [],
    mcpServers: [{ name: "harbor-docs", transport: "stdio" }],
    ...(group === "helpers" ? { background: jobs } : {}), ...(group === "delegation" && negotiated ? { subagents: 2 as const } : {}),
    ...(group === "sandbox" ? { sandbox: { configured: "omitted" as const, effective: "off" as const, network: "all" as const, fallback: "fail-closed" as const, retainedJobs: 0 } } : {}) };
}
export const groups: SettingsV2Group[] = ["delegation", "tools", "sandbox", "helpers"];
/** What the agent's Antigravity listing answers: three fictional models, two already approved. */
export const listed = (): SettingsV2AntigravityModels => ({ version: 2, process: baseline.process, status: "ok", checkedAt: "2030-01-02T12:00:00.000Z", models: [
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" }, { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (medium)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (high)" }, { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (xhigh)" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon" }, { id: "gemini-4-neon", label: "Gemini 4 Neon" },
] });
export const notSignedIn = (): SettingsV2AntigravityModels => ({ version: 2, process: baseline.process, status: "unavailable", reason: "not-signed-in", models: [], checkedAt: "2030-01-02T12:00:00.000Z" });
export function mock(read: (group: SettingsV2Group) => Promise<SettingsV2Snapshot> = async (group) => fixture(group)) {
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  return vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => read(group));
}
