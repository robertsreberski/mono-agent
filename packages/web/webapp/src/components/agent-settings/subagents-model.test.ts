import { describe, expect, it } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2BackgroundProjection, type SettingsV2Edit, type SettingsV2Field, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Value } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { availability, capacity, changeCell, choiceUsage, humanDuration, planSetup, profileRows, profileView, reader, rowsEdit, settleMs, sharedDefaults } from "./subagents-model";

const process = { pid: 41, startedAt: "2030-01-02T12:00:00.000Z" };
function group(name: SettingsV2Group, saved: Partial<Record<SettingsV2Field, SettingsV2Value>>, extra: Partial<SettingsV2Snapshot> = {}): SettingsV2Snapshot {
  return { version: 2, process, revision: "a".repeat(64), group: name, undo: "missing", knownTools: ["Read", "Grep", "Bash", "Agent", "AgentManage"], callableTools: [], toolEvidence: "policy", peers: [], mcpServers: [],
    fields: SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === name).map((id) => ({ id, saved: saved[id] ?? { state: "unset" } })), ...extra };
}
const v = (value: unknown) => ({ state: "value", value }) as SettingsV2Value;
const background = (saved: Partial<NonNullable<SettingsV2BackgroundProjection["saved"]>> = {}): SettingsV2BackgroundProjection => ({
  support: "supported", saved: { enabled: false, maxActivePerConversation: 4, maxConcurrent: 8, unprotectedState: false, maxQueued: 8, maxQueueAgeMs: 300_000, maxChainDepth: 4, ...saved },
  protection: { required: false, retainedRoots: 0 }, defaults: { maxActivePerConversation: 4, maxConcurrent: 8 }, caps: { maxActivePerConversation: 8, maxConcurrent: 32 }, loaded: { state: "unknown" } });
function sources(delegation: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}, tools: Partial<Record<SettingsV2Field, SettingsV2Value>> | null = {}, jobs = background(),
  expanded: Partial<Record<SettingsV2Field, SettingsV2Edit>> = {}, helpers: Partial<Record<SettingsV2Field, SettingsV2Value>> = {}) {
  const groups = [group("delegation", delegation), ...(tools === null ? [] : [group("tools", tools)]), group("helpers", helpers, { background: jobs })];
  const r = reader({ groups, expanded });
  return { r, background: jobs, expanded, available: availability(r, jobs, "Atlas") };
}
const context = { label: "Atlas", helpers: true, profiles: [] };
const on = { "subagents.enabled": v(true) };
const jobsOn = background({ enabled: true });

describe("availability and capacity", () => {
  it("says nothing about capacity while delegation is off, even with background work on", () => {
    const { r, background: jobs, available } = sources({}, {}, jobsOn);
    expect(available).toMatchObject({ delegation: false, background: "on", backgroundSubagents: false });
    expect(capacity(r, jobs, available)).toMatchObject({ mode: "off", atOnce: 0, binding: [] });
  });
  it("keeps per-reply caps, not background capacity, when persistent subagents are explicitly off", () => {
    const { r, background: jobs, available } = sources({ ...on, "subagents.instances.enabled": v(false) }, {}, jobsOn);
    expect(available).toMatchObject({ persistent: false, backgroundSubagents: false });
    expect(available.reasons).toContain("Persistent subagents are off. Background subagents are persistent.");
    const cap = capacity(r, jobs, available);
    expect(cap).toMatchObject({ mode: "reply", atOnce: 5 });
    expect(cap.limits.map(({ id }) => id)).toEqual(["per-reply", "per-turn"]);
  });
  it("needs Agent and AgentManage on the agent's own list, and a readable policy", () => {
    expect(sources(on, { "tools.allowedTools": v(["Read", "Agent"]) }, jobsOn).available).toMatchObject({ tools: "needs-tools", missingTools: ["AgentManage"], backgroundSubagents: false });
    expect(sources(on, { "tools.disallowedTools": v(["AgentManage"]) }, jobsOn).available).toMatchObject({ tools: "denied", backgroundSubagents: false });
    expect(sources(on, null, jobsOn).available).toMatchObject({ tools: "unknown", backgroundSubagents: false });
    expect(availability(sources(on, {}, jobsOn).r, undefined, "Atlas")).toMatchObject({ background: "unknown", backgroundSubagents: false });
  });
  it("takes the smallest of per reply, starts per reply, background per conversation, persistent and agent-wide", () => {
    const { r, background: jobs, available } = sources({ ...on, "subagents.maxConcurrent": v(8), "subagents.maxPerTurn": v(2) }, {}, background({ enabled: true, maxActivePerConversation: 8 }), {}, { "processJobs.enabled": v(true), "processJobs.maxActivePerConversation": v(8) });
    const cap = capacity(r, jobs, available);
    expect(cap).toMatchObject({ mode: "background", atOnce: 2 });
    expect(cap.binding.map(({ id }) => id)).toEqual(["per-turn"]);
    expect(cap.limits.map(({ id }) => id)).toEqual(["per-reply", "per-turn", "jobs-per-conversation", "kept", "jobs-agent-wide"]);
    expect(cap.queue).toEqual({ max: 8, ageMs: 300_000 });
  });
  it("estimates each run under a job runtime cap with the runtime's settlement margin", () => {
    expect([settleMs(10_000), settleMs(60_000), settleMs(1_800_000)]).toEqual([1_000, 6_000, 15_000]);
    const short = sources(on, {}, background({ enabled: true, maxRuntimeMs: 10_000 }));
    expect(capacity(short.r, short.background, short.available).run).toMatchObject({ ms: 9_000, limitedBy: "job-runtime-cap" });
    const drafted = sources(on, {}, background({ enabled: false, maxRuntimeMs: 1_800_000 }), { "processJobs.enabled": { kind: "set", field: "processJobs.enabled", value: true } });
    expect(capacity(drafted.r, drafted.background, drafted.available)).toMatchObject({ mode: "background", atOnce: 4, run: { ms: 1_785_000 } });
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
  it("appends the delegation tools to a restrictive list, keeps low budgets, and names what still limits", () => {
    const { r, background: jobs } = sources({ "subagents.maxPerTurn": v(2), "subagents.timeoutMs": v(3_600_000) },
      { "tools.allowedTools": v(["Read", "Grep"]), "tools.disallowedTools": v(["Bash"]) }, background({ maxRuntimeMs: 1_800_000 }));
    const plan = planSetup(r, jobs, { atOnce: 8, runMs: 14_400_000 }, context);
    expect(plan.blockers).toEqual([]);
    expect(plan.edits).toContainEqual({ kind: "set", field: "tools.allowedTools", value: ["Read", "Grep", "Agent", "AgentManage"] });
    expect(plan.edits).toContainEqual({ kind: "unset", field: "subagents.timeoutMs" });
    expect(plan.edits.map(({ field }) => field)).not.toContain("subagents.maxPerTurn");
    expect(plan.edits.map(({ field }) => field)).not.toContain("tools.disallowedTools");
    expect(plan.notes.join(" ")).toMatch(/Starts per reply is 2/u);
    expect(plan.notes.join(" ")).toMatch(/processJobs\.maxRuntimeMs is 30 minutes/u);
  });
  it("never overrides persistent subagents turned off: it blocks and offers a separate, deliberate fix", () => {
    const { r, background: jobs } = sources({ ...on, "subagents.instances.enabled": v(false) });
    const plan = planSetup(r, jobs, { atOnce: 8, runMs: 14_400_000 }, context);
    expect(plan.edits).toEqual([]);
    expect(plan.blockers).toEqual([{ text: expect.stringMatching(/Persistent subagents are off, as set/u),
      action: { label: "Turn on persistent subagents", edits: [{ kind: "set", field: "subagents.instances.enabled", value: true }] } }]);
    const fixed = sources({ ...on, "subagents.instances.enabled": v(false) }, {}, background(), { "subagents.instances.enabled": { kind: "set", field: "subagents.instances.enabled", value: true } });
    expect(planSetup(fixed.r, fixed.background, { atOnce: 8, runMs: 14_400_000 }, context).blockers).toEqual([]);
  });
  it("never removes a deny, and never drafts against an unreadable tool policy or blind profiles", () => {
    const denied = sources({}, { "tools.allowedTools": v(["*"]), "tools.disallowedTools": v(["agentmanage", "AgentManage"]) });
    expect(planSetup(denied.r, denied.background, { atOnce: 4, runMs: 3_600_000 }, context)).toMatchObject({ edits: [], blockers: [{ text: expect.stringMatching(/AgentManage is always blocked for Atlas/u) }] });
    const unknown = sources({}, null);
    expect(planSetup(unknown.r, unknown.background, { atOnce: 4, runMs: 3_600_000 }, context)).toMatchObject({ edits: [], blockers: [{ text: expect.stringMatching(/tool policy couldn’t be read/u) }] });
    const blind = sources();
    expect(planSetup(blind.r, blind.background, { atOnce: 4, runMs: 3_600_000 }, { ...context, blind: "Profiles can’t be read." })).toMatchObject({ edits: [], blockers: [{ text: "Profiles can’t be read." }] });
  });
  it("is read-only without the background settings group or its read", () => {
    const { r, background: jobs } = sources();
    expect(planSetup(r, jobs, { atOnce: 8, runMs: 14_400_000 }, { ...context, helpers: false })).toMatchObject({ edits: [], blockers: [{ text: expect.stringMatching(/Update the agent/u) }] });
    expect(planSetup(r, undefined, { atOnce: 8, runMs: 14_400_000 }, context)).toMatchObject({ edits: [], blockers: [{ text: expect.stringMatching(/couldn’t be read/u) }] });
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
      { "subagents.definitions.defaults.allowedTools": v(["Read", "WebFetch", "Bash"]), "subagents.definitions.defaults.disallowedTools": v(["Grep"]) });
    const shared = sharedDefaults(r);
    const view = profileView({ handle: stored[0]!.handle, cells: {} }, 0, stored, shared, ["Bash"]);
    expect(view).toMatchObject({ name: "reviewer", instructions: { kind: "inline-saved", bytes: 1240 }, model: { value: "fable", source: "own", choice: "fable" },
      tools: { value: ["Read", "WebFetch", "Bash"], source: "shared", usable: 1 } });
    expect(view.tools.entries).toEqual([{ name: "Read", usable: true }, { name: "WebFetch", usable: false, reason: "own" }, { name: "Bash", usable: false, reason: "agent" },
      { name: "AskParent", usable: true, reason: "persistent" }]);
    expect(choiceUsage([view], shared).get("fable")).toEqual(["reviewer"]);
  });
  it("treats an empty shared or own list as the read-only set, and never shows a hard-denied tool as usable, in either spelling", () => {
    const empty = profileView({ cells: { name: "scout" } }, 0, [], { allowedTools: [] }, [], false);
    expect(empty.tools).toMatchObject({ value: ["Read", "Glob", "Grep", "WebFetch", "WebSearch"], source: "read-only", usable: 5 });
    expect(empty.tools.entries.some(({ name }) => name === "AskParent")).toBe(false);
    const listed = profileView({ cells: { name: "courier", allowedTools: ["Read", "AskUser", "telegram_send_message", "TelegramSendFile"] } }, 0, [], {}, ["read_skill"]);
    expect(listed.tools.entries.filter(({ usable }) => !usable)).toEqual([
      { name: "AskUser", usable: false, reason: "never" }, { name: "TelegramSendMessage", usable: false, reason: "never" }, { name: "TelegramSendFile", usable: false, reason: "never" }]);
    expect(listed.blocked).toContainEqual({ name: "ReadSkill", source: "agent" });
    expect(listed.tools.usable).toBe(1);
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
