import { describe, expect, it } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2BackgroundProjection, type SettingsV2Edit, type SettingsV2Field, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Value } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { capacity, changeCell, choiceUsage, humanDuration, planSetup, profileRows, profileView, reader, rowsEdit, sharedDefaults } from "./subagents-model";

const process = { pid: 41, startedAt: "2030-01-02T12:00:00.000Z" };
function group(name: SettingsV2Group, saved: Partial<Record<SettingsV2Field, SettingsV2Value>>, extra: Partial<SettingsV2Snapshot> = {}): SettingsV2Snapshot {
  return { version: 2, process, revision: "a".repeat(64), group: name, undo: "missing", knownTools: ["Read", "Grep", "Bash", "Agent", "AgentManage"], callableTools: [], toolEvidence: "policy", peers: [], mcpServers: [],
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === name).map((id) => ({ id, saved: saved[id] ?? { state: "unset" } })), ...extra };
}
const v = (value: unknown) => ({ state: "value", value }) as SettingsV2Value;
const background = (saved: Partial<NonNullable<SettingsV2BackgroundProjection["saved"]>> = {}): SettingsV2BackgroundProjection => ({
  support: "supported", saved: { enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4, ...saved },
  protection: { required: false, retainedRoots: 0 }, defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 }, loaded: { state: "unknown" } });
function sources(delegation: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}, tools: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}, jobs = background(), expanded: Partial<Record<SettingsV2Field, SettingsV2Edit>> = {}, helpers: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}) {
  const groups = [group("delegation", delegation), group("tools", tools), group("helpers", helpers, { background: jobs })];
  return { r: reader({ groups, expanded }), background: jobs, expanded };
}
const context = { label: "Atlas", helpers: true, profiles: [] };

describe("capacity", () => {
  it("names the binding limit, defaults without background", () => {
    const { r, background: jobs } = sources({ "subagents.enabled": v(true) });
    const cap = capacity(r, jobs);
    expect(cap).toMatchObject({ delegation: true, background: false, atOnce: 5, run: { ms: 14_400_000, turns: 100, limitedBy: "time-per-run" } });
    expect(cap.binding.map(({ id }) => id)).toEqual(["per-reply"]);
  });
  it("takes the smallest of per reply, starts per reply, background per conversation, kept and agent-wide", () => {
    const { r, background: jobs } = sources({ "subagents.enabled": v(true), "subagents.maxConcurrent": v(8), "subagents.maxPerTurn": v(2) }, {}, background({ enabled: true, maxActivePerConversation: 8 }), {}, { "processJobs.enabled": v(true), "processJobs.maxActivePerConversation": v(8) });
    const cap = capacity(r, jobs);
    expect(cap.atOnce).toBe(2);
    expect(cap.binding.map(({ id }) => id)).toEqual(["per-turn"]);
    expect(cap.limits.map(({ id }) => id)).toEqual(["per-reply", "per-turn", "jobs-per-conversation", "kept", "jobs-agent-wide"]);
    expect(cap.queue).toEqual({ max: 8, ageMs: 300_000 });
  });
  it("uses the draft, not the saved value, and an explicit job runtime cap shortens each run", () => {
    const { r, background: jobs } = sources({ "subagents.enabled": v(true) }, {}, background({ enabled: false, maxRuntimeMs: 1_800_000 }),
      { "processJobs.enabled": { kind: "set", field: "processJobs.enabled", value: true } });
    const cap = capacity(r, jobs);
    expect(cap.background).toBe(true);
    expect(cap.atOnce).toBe(4);
    expect(cap.run).toMatchObject({ ms: 1_785_000, limitedBy: "job-runtime-cap" });
  });
});

describe("planSetup", () => {
  it("drafts only what a fresh agent needs for 8 at once, 4 hours each", () => {
    const { r, background: jobs } = sources();
    const plan = planSetup(r, jobs, { atOnce: 8, runMs: 14_400_000 }, context);
    expect(plan.blockers).toEqual([]);
    expect(plan.edits).toEqual([
      { kind: "set", field: "subagents.enabled", value: true },
      { kind: "set", field: "subagents.maxConcurrent", value: 8 },
      { kind: "set", field: "processJobs.enabled", value: true },
      { kind: "set", field: "processJobs.maxActivePerConversation", value: 8 },
    ]);
  });
  it("appends the delegation tools to a restrictive list, keeps low budgets and opt-outs, and names what still limits", () => {
    const { r, background: jobs } = sources({ "subagents.maxPerTurn": v(2), "subagents.instances.enabled": v(false), "subagents.timeoutMs": v(3_600_000) },
      { "tools.allowedTools": v(["Read", "Grep"]), "tools.disallowedTools": v(["Bash"]) }, background({ maxRuntimeMs: 1_800_000 }));
    const plan = planSetup(r, jobs, { atOnce: 8, runMs: 14_400_000 }, { ...context, profiles: [] });
    expect(plan.edits).toContainEqual({ kind: "set", field: "tools.allowedTools", value: ["Read", "Grep", "Agent", "AgentManage"] });
    expect(plan.edits).toContainEqual({ kind: "unset", field: "subagents.timeoutMs" });
    expect(plan.edits.map(({ field }) => field)).not.toContain("subagents.maxPerTurn");
    expect(plan.edits.map(({ field }) => field)).not.toContain("subagents.instances.enabled");
    expect(plan.edits.map(({ field }) => field)).not.toContain("tools.disallowedTools");
    expect(plan.notes.join(" ")).toMatch(/Starts per reply is 2/u);
    expect(plan.notes.join(" ")).toMatch(/Kept helpers are off, as you set/u);
    expect(plan.notes.join(" ")).toMatch(/processJobs\.maxRuntimeMs is 30 minutes/u);
  });
  it("never removes a deny: a blocked Agent tool stops setup with guidance", () => {
    const { r, background: jobs } = sources({}, { "tools.allowedTools": v(["*"]), "tools.disallowedTools": v(["AgentManage"]) });
    const plan = planSetup(r, jobs, { atOnce: 4, runMs: 3_600_000 }, context);
    expect(plan.edits).toEqual([]);
    expect(plan.blockers[0]).toMatch(/AgentManage is always blocked for Atlas/u);
  });
  it("is read-only without the background settings group", () => {
    const { r, background: jobs } = sources();
    expect(planSetup(r, jobs, { atOnce: 8, runMs: 14_400_000 }, { ...context, helpers: false })).toMatchObject({ edits: [], blockers: [expect.stringMatching(/Update the agent/u)] });
  });
  it("names profile overrides it leaves alone", () => {
    const rows = v([{ handle: "1".repeat(64), cells: { name: "researcher", description: "Finds sources.", timeoutMs: 1_800_000 } }]);
    const { r, background: jobs, expanded } = sources({ "subagents.definitions": rows });
    const profiles = profileRows(r, expanded).rows.map((row, i) => profileView(row, i, profileRows(r, expanded).stored, sharedDefaults(r), []));
    expect(planSetup(r, jobs, { atOnce: 8, runMs: 14_400_000 }, { ...context, profiles }).notes).toContain("researcher keeps its own 30 minutes per run.");
  });
});

describe("profiles", () => {
  const stored = [{ handle: "1".repeat(64), cells: { name: "reviewer", description: "Checks drafts.", prompt: { bytes: 1240, digest: "d".repeat(12) }, model: "fable", disallowedTools: ["WebFetch"] } }];
  it("resolves own, shared and default sources; blocks add up with the agent's", () => {
    const { r } = sources({ "subagents.definitions": v(stored) }, { "tools.disallowedTools": v(["Bash"]) }, background(), {},
      { "subagents.definitions.defaults.allowedTools": v(["Read", "WebFetch"]), "subagents.definitions.defaults.disallowedTools": v(["Grep"]) });
    const shared = sharedDefaults(r);
    const view = profileView({ handle: stored[0]!.handle, cells: {} }, 0, stored, shared, ["Bash"]);
    expect(view).toMatchObject({ name: "reviewer", instructions: { kind: "inline-saved", bytes: 1240 }, model: { value: "fable", source: "own", choice: "fable" },
      tools: { value: ["Read", "WebFetch"], source: "shared" } });
    expect(view.blocked).toEqual([{ name: "Grep", source: "shared" }, { name: "WebFetch", source: "own" }, { name: "Bash", source: "agent" }]);
    expect(profileView({ cells: { name: "scout", allowedTools: [] } }, 1, stored, shared, []).tools).toEqual({ value: ["Read", "Glob", "Grep", "WebFetch", "WebSearch"], source: "read-only" });
    expect(choiceUsage([view], shared).get("fable")).toEqual(["reviewer"]);
  });
  it("never deletes saved instructions when the box is cleared, and switching to a file clears them explicitly", () => {
    const row = { handle: stored[0]!.handle, cells: {} };
    expect(changeCell(changeCell(row, stored, "prompt", "New text."), stored, "prompt", null)).toEqual(row);
    expect(changeCell(row, stored, "promptPath", "prompts/reviewer.md")).toEqual({ handle: row.handle, cells: { promptPath: "prompts/reviewer.md", prompt: null } });
    expect(changeCell(row, stored, "model", "fable")).toEqual(row);
    expect(rowsEdit([row], stored)).toBeUndefined();
    expect(rowsEdit([], stored)).toEqual({ kind: "rows", field: "subagents.definitions", rows: [] });
  });
  it("writes human durations", () => {
    expect([humanDuration(14_400_000), humanDuration(1_800_000), humanDuration(5_400_000)]).toEqual(["4 hours", "30 minutes", "1 hour 30 minutes"]);
  });
});
