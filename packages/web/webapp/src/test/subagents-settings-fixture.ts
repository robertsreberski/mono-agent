import { vi } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2BackgroundProjection, type SettingsV2Field, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Value } from "../../../../channel-operator/src/agent-settings-v2.js";
import { api } from "../api";
import { fixtureSettings } from "./agent-settings-fixture";
import { capabilityActions, capabilitySnapshot } from "./capability-fixtures";

// Simulated state "atlas-fictional": a fictional agent named Atlas with twelve
// fictional profiles, two model choices, shared profile settings, background
// work saved off, a fresh tool policy and no sandbox block. No real data.
export const baseline = fixtureSettings();
export const v = (value: unknown) => ({ state: "value", value }) as SettingsV2Value;
export const handle = (n: number) => n.toString(16).padStart(64, "0");
const names: readonly [string, string, string?][] = [
  ["reviewer", "Checks a finished draft for mistakes before it is sent.", "fable"],
  ["researcher", "Finds and cites reliable sources for a question."],
  ["planner", "Breaks a large request into ordered steps.", "sprint"],
  ["editor", "Tightens wording and fixes tone."],
  ["translator", "Translates replies, keeping names and units.", "morgan:mini"],
  ["summarizer", "Summarizes long threads into a short brief."],
  ["scheduler", "Proposes meeting times from a calendar export."],
  ["archivist", "Files finished work into the right folder."],
  ["tester", "Runs the test suite and reports failures."],
  ["designer", "Sketches layout options for a page."],
  ["analyst", "Reads spreadsheets and explains the numbers."],
  ["courier", "Prepares a handoff note for another agent."],
];
const profiles = names.map(([name, description, model], i) => ({ handle: handle(i + 1), cells: {
  name, description, ...(i % 3 === 1 ? { promptPath: `prompts/${name}.md` } : { prompt: { bytes: 600 + i * 137, digest: "d".repeat(12) } }),
  ...(model ? { model } : {}), ...(i === 1 ? { allowedTools: ["Read", "Grep", "WebFetch"], timeoutMs: 1_800_000 } : {}), ...(i === 3 ? { disallowedTools: ["WebFetch"] } : {}),
} }));
export const background = (patch: Partial<SettingsV2BackgroundProjection> = {}): SettingsV2BackgroundProjection => ({ support: "supported",
  saved: { enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4 },
  protection: { required: false, retainedRoots: 0 }, defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 },
  loaded: { state: "off", enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false }, ...patch });
const saved: Partial<Record<SettingsV2Field, SettingsV2Value>> = {
  "subagents.enabled": v(true),
  "subagents.definitions": v(profiles),
  "subagents.models": v([{ handle: handle(90), cells: { name: "fable", model: "morgan:fast" } }, { handle: handle(91), cells: { name: "sprint", model: "harbor:deep" } }]),
  "subagents.definitions.defaults.model": v("fable"),
  "subagents.definitions.defaults.allowedTools": v(["Read", "Grep", "Glob", "WebFetch", "WebSearch", "Bash"]),
  "subagents.definitions.defaults.disallowedTools": v(["Exec"]),
  "tools.allowedTools": v(["*"]),
};
export function fixture(group: SettingsV2Group, jobs = background(), extra: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}): SettingsV2Snapshot {
  return { version: 2, process: baseline.process, revision: baseline.revision, group, undo: "requires-v2-review",
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === group).map((id) => ({ id, saved: extra[id] ?? saved[id] ?? { state: "unset" } })),
    knownTools: ["Read", "Grep", "Glob", "Bash", "Exec", "WebFetch", "WebSearch", "Agent", "AgentManage"], callableTools: ["Read"], toolEvidence: "policy", peers: [], mcpServers: [{ name: "harbor-docs", transport: "stdio" }],
    ...(group === "helpers" ? { background: jobs } : {}),
    // This fixture agent offers Antigravity CLI profiles; strip the marker to model an earlier agent.
    ...(group === "delegation" ? { antigravity: true as const } : {}),
    ...(group === "sandbox" ? { sandbox: { configured: "omitted" as const, effective: "off" as const, network: "all" as const, fallback: "fail-closed" as const, retainedJobs: 0 } } : {}) };
}
export const groups: SettingsV2Group[] = ["delegation", "tools", "sandbox", "helpers"];
export function mock(read: (group: SettingsV2Group) => Promise<SettingsV2Snapshot> = async (group) => fixture(group)) {
  vi.spyOn(api, "agentSettings").mockResolvedValue(baseline);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
  return vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => read(group));
}
