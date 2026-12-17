import { describe, expect, it } from "vitest";
import { SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, type SettingsV2BackgroundProjection, type SettingsV2Edit, type SettingsV2Field, type SettingsV2Group, type SettingsV2Snapshot, type SettingsV2Value } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { AGENT_DEFAULT, agentDefaultCells, effectiveDefault, fallbackCells, isAgentDefault, allModelsMode, allModelsOff, allModelsOn, choiceFollowers, choicePool, poolTransition, type RoleChoice, asideKey, asideOf, modelFormOf, profileActivity, selectionChange, settledAside, sourceTransition, type ProfileAside, availability, capacity, carryAsides, changeCell, choiceUsage, humanDuration, planSetup, profileRows, profileView, reader, rowsEdit, settleMs, sharedDefaults } from "./subagents-model";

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
    expect(available).toMatchObject({ persistentSet: false, persistent: "off", inline: "on", backgroundSubagents: false });
    expect(available.reasons).toContain("Persistent subagents are off. Background subagents are persistent.");
    const cap = capacity(r, jobs, available);
    expect(cap).toMatchObject({ mode: "reply", atOnce: 5 });
    expect(cap.limits.map(({ id }) => id)).toEqual(["per-reply", "per-turn"]);
  });
  it("starts nothing without Agent, runs only one-off subagents without AgentManage, and claims nothing it can't read", () => {
    const noAgent = sources(on, { "tools.allowedTools": v(["Read", "AgentManage"]) }, jobsOn);
    expect(noAgent.available).toMatchObject({ agentTool: "missing", starts: "blocked", inline: "blocked", persistent: "blocked", backgroundSubagents: false });
    expect(noAgent.available.reasons[0]).toBe("Atlas’s tool list doesn’t allow Agent, so no subagent can start.");
    expect(capacity(noAgent.r, noAgent.background, noAgent.available)).toMatchObject({ mode: "off", atOnce: 0, binding: [] });
    const agentDenied = sources(on, { "tools.disallowedTools": v(["Agent"]) }, jobsOn);
    expect(agentDenied.available).toMatchObject({ agentTool: "denied", starts: "blocked", inline: "blocked" });
    expect(capacity(agentDenied.r, agentDenied.background, agentDenied.available).mode).toBe("off");
    const noManage = sources(on, { "tools.allowedTools": v(["Read", "Agent"]) }, jobsOn);
    expect(noManage.available).toMatchObject({ agentTool: "allowed", manageTool: "missing", starts: "on", inline: "on", persistent: "blocked", backgroundSubagents: false });
    expect(noManage.available.reasons[0]).toMatch(/doesn’t allow AgentManage, so only one-off subagents run/u);
    expect(capacity(noManage.r, noManage.background, noManage.available)).toMatchObject({ mode: "reply", atOnce: 5 });
    // An oversized or opaque block list is not an empty one: nothing is claimed.
    const opaqueDeny = sources(on, { "tools.disallowedTools": { state: "oversized", count: 300 } }, jobsOn);
    expect(opaqueDeny.available).toMatchObject({ deniedKnown: false, agentTool: "unknown", starts: "unknown", tools: "unknown", backgroundSubagents: false });
    expect(capacity(opaqueDeny.r, opaqueDeny.background, opaqueDeny.available)).toMatchObject({ mode: "unknown", atOnce: 0 });
    const invalidAllow = sources(on, { "tools.allowedTools": { state: "invalid" } }, jobsOn);
    expect(invalidAllow.available).toMatchObject({ agentTool: "unknown", manageTool: "unknown", starts: "unknown" });
    // A readable deny is still definite when the allow list isn't.
    expect(sources(on, { "tools.allowedTools": { state: "invalid" }, "tools.disallowedTools": v(["Agent"]) }, jobsOn).available).toMatchObject({ agentTool: "denied", starts: "blocked" });
  });
  it("never offers background capacity when job storage is unusable", () => {
    const blocked = { ...background({ enabled: true }), protection: { required: true, retainedRoots: 1, blocked: true as const } };
    const { r, available } = sources(on, {}, blocked);
    expect(available).toMatchObject({ background: "blocked", backgroundSubagents: false });
    expect(available.reasons.join(" ")).toMatch(/job storage can’t be used/u);
    expect(capacity(r, blocked, available).mode).toBe("reply");
    expect(planSetup(r, blocked, { atOnce: 8, runMs: 14_400_000 }, context)).toMatchObject({ edits: [], blockers: [{ text: expect.stringMatching(/job storage can’t be used/u) }] });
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
    expect(plan.reach.limits.join(" ")).toMatch(/Starts per reply is 2/u);
    expect(plan.reach.limits.join(" ")).toMatch(/processJobs\.maxRuntimeMs is 30 minutes/u);
    expect(plan.reach).toMatchObject({ atOnce: 2, runMs: 1_785_000 });
  });
  it("reports what saved settings reach, not success, when a setting setup leaves alone still limits", () => {
    const ready = { ...on, "subagents.maxConcurrent": v(8) };
    const helpersOn = { "processJobs.enabled": v(true), "processJobs.maxActivePerConversation": v(8) };
    const jobs8 = background({ enabled: true, maxActivePerConversation: 8 });
    const full = sources(ready, {}, jobs8, {}, helpersOn);
    expect(planSetup(full.r, full.background, { atOnce: 8, runMs: 14_400_000 }, context)).toMatchObject({ lines: [], reach: { atOnce: 8, runMs: 14_400_000, limits: [] }, source: "saved" });
    const lowStarts = sources({ ...ready, "subagents.maxPerTurn": v(2) }, {}, jobs8, {}, helpersOn);
    expect(planSetup(lowStarts.r, lowStarts.background, { atOnce: 8, runMs: 14_400_000 }, context)).toMatchObject({ lines: [], reach: { atOnce: 2, runMs: 14_400_000 }, source: "saved" });
    const shortCap = sources(ready, {}, background({ enabled: true, maxActivePerConversation: 8, maxRuntimeMs: 1_800_000 }), {}, helpersOn);
    expect(planSetup(shortCap.r, shortCap.background, { atOnce: 8, runMs: 14_400_000 }, context)).toMatchObject({ lines: [], reach: { atOnce: 8, runMs: 1_785_000 } });
    // Values that only the unsaved draft supplies are named as the draft's.
    const drafted = sources(on, {}, background(), { "subagents.maxConcurrent": { kind: "set", field: "subagents.maxConcurrent", value: 8 },
      "processJobs.enabled": { kind: "set", field: "processJobs.enabled", value: true }, "processJobs.maxActivePerConversation": { kind: "set", field: "processJobs.maxActivePerConversation", value: 8 } });
    expect(planSetup(drafted.r, drafted.background, { atOnce: 8, runMs: 14_400_000 }, context)).toMatchObject({ lines: [], source: "draft", reach: { atOnce: 8 } });
  });
  it("only raises counts: a higher limit is left alone", () => {
    const high = sources({ ...on, "subagents.maxConcurrent": v(10) }, {}, background({ enabled: true, maxActivePerConversation: 8, maxConcurrent: 32 }), {},
      { "processJobs.enabled": v(true), "processJobs.maxActivePerConversation": v(8), "processJobs.maxConcurrent": v(32) });
    expect(planSetup(high.r, high.background, { atOnce: 4, runMs: 14_400_000 }, context)).toMatchObject({ edits: [], lines: [], reach: { atOnce: 4 } });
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
    const empty = profileView({ cells: { name: "scout" } }, 0, [], { allowedTools: [] }, [], "off");
    expect(empty.tools).toMatchObject({ value: ["Read", "Glob", "Grep", "WebFetch", "WebSearch"], source: "read-only", usable: 5 });
    expect(empty.tools.entries.some(({ name }) => name === "AskParent")).toBe(false);
    const listed = profileView({ cells: { name: "courier", allowedTools: ["Read", "AskUser", "telegram_send_message", "TelegramSendFile"] } }, 0, [], {}, ["read_skill"]);
    expect(listed.tools.entries.filter(({ usable }) => !usable)).toEqual([
      { name: "AskUser", usable: false, reason: "never" }, { name: "TelegramSendMessage", usable: false, reason: "never" }, { name: "TelegramSendFile", usable: false, reason: "never" }]);
    expect(listed.blocked).toContainEqual({ name: "ReadSkill", source: "agent" });
    expect(listed.tools.usable).toBe(1);
    // Configured for persistent subagents, which can't run: AskParent is shown, not usable.
    const unavailable = profileView({ cells: { name: "scout" } }, 0, [], {}, [], "blocked");
    expect(unavailable.tools.entries).toContainEqual({ name: "AskParent", usable: false, reason: "persistent-unavailable" });
    expect(unavailable.tools.usable).toBe(5);
  });
  it("reads a role with several model choices as exactly the choices it lists, never as a native choice named @choices", () => {
    const cells = { name: "mixed", model: "@choices", modelChoices: ["local", "external"], defaultModel: "local", shareWithAntigravity: true, antigravityMode: "read-only" };
    const view = profileView({ handle: "h", cells: {} }, 0, [{ handle: "h", cells }], {}, []);
    expect(view.role).toEqual({ choices: ["local", "external"], all: false, default: "local", shared: true, mode: "read-only" });
    expect(view.model.choice).toBeUndefined();
    expect(view.antigravity).toBeUndefined();
    const usage = choiceUsage([view], {}, [{ name: "local", model: "morgan:fast" }, { name: "external", model: "@antigravity-cli", antigravityModel: "example-model-1" },
      { name: "later", model: "@antigravity-cli", antigravityModel: "example-model-2" }]);
    expect([...usage.entries()]).toEqual([["local", ["mixed"]], ["external", ["mixed"]]]);
    const consentless = profileView({ cells: { name: "new", model: "@choices", modelChoices: ["local"] } }, 1, [], {}, []);
    expect(consentless.role).toEqual({ choices: ["local"], all: false, shared: false, mode: "auto" });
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
  it("keeps each profile's set-aside settings with its own row of the draft, never another's", () => {
    const saved = { handle: "h".repeat(64), cells: { model: "@choices" } };
    const a = { cells: { name: "alpha", model: "@choices" } }, b = { cells: { name: "beta", model: "@choices" } };
    const rows = [saved, a, b];
    expect([0, 1, 2].map((i) => asideKey(rows, i))).toEqual(["h".repeat(64), "new#0", "new#1"]);
    const pin = { cli: { antigravityModel: "example-model-1" } }, tools = { native: { allowedTools: ["Read"] } };
    let asides = carryAsides(undefined, rows, rows, { edited: 1, aside: pin });
    asides = carryAsides(asides, rows, rows, { edited: 2, aside: tools });
    asides = carryAsides(asides, rows, rows, { edited: 0, aside: { mode: { antigravityMode: "read-only" } } });
    expect(asideOf(asides, rows, 1)).toEqual(pin);
    expect(asideOf(asides, rows, 2)).toEqual(tools);
    // Removing alpha: beta keeps its own, and nothing of alpha's reaches beta at its new place.
    const after = [saved, b];
    const kept = carryAsides(asides, rows, after, { removed: 1 });
    expect(asideOf(kept, after, 1)).toEqual(tools);
    expect(asideOf(kept, after, 0)).toEqual({ mode: { antigravityMode: "read-only" } });
    // A restored saved row inserted before the new ones doesn't move them.
    const restored = [saved, { handle: "g".repeat(64), cells: {} }, a, b];
    expect(asideOf(carryAsides(asides, rows, restored), restored, 2)).toEqual(pin);
    // An edit or removal made elsewhere (not through this editor) leaves a new row's entry unrecognized, never misapplied.
    const elsewhere = [saved, b];
    expect(asideOf(asides, elsewhere, 1)).toBeUndefined();
    expect(asideOf(asides, [saved, { cells: { ...a.cells, description: "changed elsewhere" } }, b], 1)).toBeUndefined();
    // Removing a saved row drops its entry; an empty set-aside is no entry.
    expect(asideOf(carryAsides(asides, rows, [a, b], { removed: 0 }), [saved, a, b], 0)).toBeUndefined();
    expect(carryAsides(asides, rows, rows, { edited: 1, aside: {} })["new#0"]).toBeUndefined();
    // A copy: changing what was read never changes the draft's notes.
    const read = asideOf(asides, rows, 1)!; read.cli!.antigravityModel = "other";
    expect(asideOf(asides, rows, 1)).toEqual(pin);
  });
  describe("source transitions", () => {
    const sources: Record<string, "native" | "agy"> = { sprint: "native", fable: "native", hydrogen: "agy", example: "agy" };
    const sourceOf = (name: string) => sources[name];
    type Row = Record<string, unknown>;
    /** Apply changes one after another like the sheet does: merge the resulting cells (null removes) and carry the set-aside. */
    const run = (start: Row, changes: readonly Record<string, unknown>[], aside: ProfileAside = {}) => {
      let cells: Row = { ...start }, kept = aside;
      for (const change of changes) {
        const result = sourceTransition(cells, kept, change as never, sourceOf);
        kept = result.aside;
        cells = { ...cells };
        for (const [key, value] of Object.entries(result.cells)) { if (value === null) delete cells[key]; else cells[key] = value; }
      }
      return { cells, aside: kept };
    };
    const cli = { model: "@antigravity-cli" }, role = (list: string[], extra: Row = {}) => ({ model: "@choices", modelChoices: list, ...extra });
    const tick = (list: string[]) => ({ modelChoices: list });

    it.each([
      ["a pinned Read only profile through a native-only role and back", { ...cli, antigravityModel: "example-model-1", antigravityMode: "read-only" },
        [role([]), tick(["sprint"]), cli], { ...cli, antigravityModel: "example-model-1", antigravityMode: "read-only" }],
      ["Auto chosen last, not the earlier Read only", { ...cli, antigravityModel: "example-model-1" },
        [role(["sprint"]), cli], { ...cli, antigravityModel: "example-model-1" }],
      ["Skip replaced by Read only never comes back", { ...cli, antigravityModel: "example-model-1", antigravityMode: "read-only" },
        [{ model: null }, role(["sprint"]), tick(["sprint", "hydrogen"])], role(["sprint", "hydrogen"], { antigravityMode: "read-only" })],
      ["native tools come back once and are used up", { allowedTools: ["Bash"], maxTurns: 7 },
        [cli, { model: null }], { allowedTools: ["Bash"], maxTurns: 7 }],
      ["a mixed role's mode returns with an external model, consent never", role(["sprint", "hydrogen"], { antigravityMode: "read-only", shareWithAntigravity: true, allowedTools: ["Read"] }),
        [tick(["sprint"]), tick(["sprint", "example"])], role(["sprint", "example"], { antigravityMode: "read-only", allowedTools: ["Read"] })],
      ["an external-only role's native settings come back with a native model", role(["sprint", "hydrogen"], { allowedTools: ["Read"], mcpServers: ["harbor-docs"], disallowedTools: ["Bash"], maxTurns: 12 }),
        [tick(["hydrogen"]), cli, role(["hydrogen", "sprint"])], role(["hydrogen", "sprint"], { allowedTools: ["Read"], mcpServers: ["harbor-docs"], disallowedTools: ["Bash"], maxTurns: 12 })],
      ["a role's list and default come back after a native detour", role(["sprint", "hydrogen"], { defaultModel: "sprint", shareWithAntigravity: true }),
        [{ model: "sprint" }, { model: "@choices" }], { model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint" }],
      ["a native-only effort waits out an Antigravity-only profile", { effort: "minimal" }, [cli, { model: null }], { effort: "minimal" }],
      ["an effort chosen in an Antigravity-only profile is the latest word", { effort: "minimal" }, [cli, { effort: "high" }, { model: null }], { effort: "high" }],
    ] as const)("%s", (_name, start, changes, end) => {
      const { cells, aside } = run(start, changes);
      expect(cells).toEqual(end);
      // What is in use is never also set aside.
      expect(settledAside(aside, profileActivity(cells, sourceOf))).toEqual(aside);
    });

    it("never restores a reset over a later return: explicit shared and Auto are the latest word", () => {
      // Native own Bash → Antigravity-only → native (consumed) → reset to shared → a role, then a native model again.
      let state = run({ allowedTools: ["Bash"], maxTurns: 7 }, [cli, { model: null }]);
      expect(state.aside.native).toBeUndefined();
      state = run({ ...state.cells, allowedTools: undefined, maxTurns: undefined }, [role([]), tick(["sprint"])], state.aside);
      expect(state.cells).toEqual(role(["sprint"]));
      // Read only, then Auto chosen, then away and back: Auto.
      state = run({ ...cli, antigravityMode: "read-only" }, [{ antigravityMode: null }, role(["sprint"]), cli]);
      expect(state.cells).toEqual(cli);
    });

    it("clears sharing consent whenever external turns stop or start, and sets aside nothing while sources are unknown", () => {
      const shared = role(["sprint", "hydrogen"], { shareWithAntigravity: true });
      expect(sourceTransition(shared, {}, { modelChoices: ["sprint"] }, sourceOf).cells.shareWithAntigravity).toBeNull();
      expect(sourceTransition(shared, {}, { modelChoices: ["sprint", "hydrogen", "example"] }, sourceOf).cells.shareWithAntigravity).toBeUndefined();
      expect(sourceTransition(shared, {}, { modelChoices: ["sprint"] }, sourceOf, true)).toEqual({ cells: { modelChoices: ["sprint"] }, aside: {} });
      // A stale set-aside of a source in use is dropped, not kept for later.
      expect(sourceTransition({ allowedTools: ["Read"] }, { native: { allowedTools: ["Bash"] } }, { model: "sprint" }, sourceOf).aside).toEqual({});
    });

    it("grants Google handling only for a deliberate tick that leaves external turns, never while sources are unknown", () => {
      const native = { model: "sprint" };
      // Ticking an external model in: granted, and the role's external turns start with it.
      expect(sourceTransition(native, {}, role(["sprint", "hydrogen"]), sourceOf, false, true).cells.shareWithAntigravity).toBe(true);
      // The same change without the deliberate tick (a restore, an unrelated edit) grants nothing.
      expect(sourceTransition(native, {}, role(["sprint", "hydrogen"]), sourceOf).cells.shareWithAntigravity).toBeUndefined();
      // No external turn left: the grant is cleared, whatever the caller says.
      expect(sourceTransition(role(["sprint", "hydrogen"], { shareWithAntigravity: true }), {}, tick(["sprint"]), sourceOf, false, true).cells.shareWithAntigravity).toBeNull();
      // Sources unknown: nothing is granted blindly.
      expect(sourceTransition(native, {}, role(["sprint", "hydrogen"]), sourceOf, true, true).cells.shareWithAntigravity).toBeUndefined();
    });

    describe("ticking a profile's model list", () => {
      const change = (cells: Row, next: string[], options: { tickedAgy?: boolean; previousDefault?: string; limits?: boolean } = {}) =>
        selectionChange({ cells, next, sourceOf, tickedAgy: options.tickedAgy ?? false, previousDefault: options.previousDefault, limits: options.limits ?? true });
      it("reads the form a profile is saved in", () => {
        expect([undefined, "fable", "morgan:fast", "@antigravity-cli", "@choices"].map(modelFormOf)).toEqual(["inherit", "choice", "direct", "legacy", "role"]);
      });
      it("saves a deliberately ticked native model as exactly that model where the agent can limit it, never as an overridable default", () => {
        expect(change({}, ["sprint"])).toEqual({ kind: "shift", cells: { model: "@choices", modelChoices: ["sprint"], defaultModel: null }, grant: false });
        // Ticking the model a plain default already names limits it to that model.
        expect(change({ model: "sprint" }, ["sprint"], { previousDefault: "sprint" })).toEqual({ kind: "shift", cells: { model: "@choices", modelChoices: ["sprint"], defaultModel: null }, grant: false });
        // A role reduced to one native model in the draft stays limited to it.
        expect(change(role(["sprint", "fable"]), ["sprint"])).toEqual({ kind: "shift", cells: { model: "@choices", modelChoices: ["sprint"], defaultModel: null }, grant: false });
        // An agent from before roles: one default, in the plain form it reads; several aren't offered there.
        expect(change({}, ["sprint"], { limits: false })).toEqual({ kind: "shift", cells: { model: "sprint", modelChoices: null, defaultModel: null }, grant: false });
        expect(change({ model: "sprint" }, ["sprint", "fable"], { limits: false })).toBeUndefined();
      });
      it("lists exactly the ticked models, keeps the model it ran as the default and grants only a deliberate external tick", () => {
        expect(change({ model: "sprint" }, ["sprint", "hydrogen"], { tickedAgy: true, previousDefault: "sprint" }))
          .toEqual({ kind: "shift", cells: { model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint" }, grant: true });
        // A native model ticked next to a listed external one isn't a grant.
        expect(change(role(["hydrogen"]), ["hydrogen", "sprint"], { previousDefault: "hydrogen" })).toEqual({ kind: "shift", cells: { model: "@choices", modelChoices: ["hydrogen", "sprint"], defaultModel: "hydrogen" }, grant: false });
        // A named default stays while listed and goes with its model.
        expect(change(role(["sprint", "fable", "hydrogen"], { defaultModel: "fable" }), ["sprint", "hydrogen"], { previousDefault: "fable" })!.cells.defaultModel).toBeNull();
        expect(change(role(["sprint", "fable"], { defaultModel: "fable" }), ["fable"], { previousDefault: "fable" })!.cells.defaultModel).toBe("fable");
        expect(change({}, [])).toBeUndefined();
      });
      it("keeps an earlier Antigravity-only profile in its format while it lists only Antigravity models, and never grants a conversion by itself", () => {
        const legacy = { ...cli, antigravityModel: "example-model-1" };
        expect(change(legacy, ["hydrogen"], { tickedAgy: true })).toEqual({ kind: "cells", cells: { antigravityModel: null, antigravityChoices: ["hydrogen"], antigravityDefault: null }, grant: false });
        expect(change({ ...cli, antigravityChoices: ["hydrogen"] }, ["hydrogen", "example"], { tickedAgy: true, previousDefault: "hydrogen" })!.cells).toEqual({ antigravityModel: null, antigravityChoices: ["hydrogen", "example"], antigravityDefault: "hydrogen" });
        expect(change({ ...cli, antigravityDefault: "example" }, ["hydrogen"])!.cells.antigravityDefault).toBeNull();
        // A native model makes it a role, but handoffs between native and Antigravity turns are new: confirmed separately.
        expect(change({ ...cli, antigravityChoices: ["hydrogen"] }, ["hydrogen", "sprint"], { previousDefault: "hydrogen" }))
          .toEqual({ kind: "shift", cells: { model: "@choices", modelChoices: ["hydrogen", "sprint"], defaultModel: "hydrogen" }, grant: false });
        // Only native left: limited to it, nothing granted.
        expect(change(legacy, ["sprint"])).toEqual({ kind: "shift", cells: { model: "@choices", modelChoices: ["sprint"], defaultModel: null }, grant: false });
      });
    });
  });
});

describe("allow all approved models", () => {
  // Fictional approved models in the list's order: two native, two Antigravity.
  const choices: readonly RoleChoice[] = [{ name: "fable", source: "native", id: "morgan:fast" }, { name: "hydrogen", source: "agy", id: "gemini-4-hydrogen" },
    { name: "sprint", source: "native", id: "harbor:deep" }, { name: "example", source: "agy", id: "example-model-1" }];
  const nativeOnly = choices.filter(({ source }) => source === "native"), agyOnly = choices.filter(({ source }) => source === "agy");
  const sourceOf = (name: string) => choices.find((choice) => choice.name === name)?.source;
  const pool = choicePool(choices);
  const all = (extra: Record<string, unknown> = {}) => ({ model: "@choices", modelChoices: "@all", ...extra });
  type Row = Record<string, unknown>;
  const merge = (cells: Row, patch: Record<string, unknown>) => {
    const out = { ...cells };
    for (const [key, value] of Object.entries(patch)) { if (value === null) delete out[key]; else out[key] = value; }
    return out;
  };
  /** One switch or change through the shared rule, like the sheet: the merged cells and the kept set-aside. */
  const step = (cells: Row, aside: ProfileAside, change: Record<string, unknown>, grant = false, list = choices) => {
    const result = sourceTransition(cells, aside, change as never, (name) => list.find((choice) => choice.name === name)?.source, false, grant, choicePool(list));
    return { cells: merge(cells, result.cells), aside: result.aside };
  };

  it("reads on only for every-model roles while models are approved: earlier forms limited to one source are off, even with nothing of the other source", () => {
    const mode = (cells: Row, list = choices) => allModelsMode(cells, choicePool(list));
    expect(mode(all())).toBe("on");
    expect(mode(all(), [])).toBe("on");
    expect(mode(all(), nativeOnly)).toBe("on");
    // The shared, agent's or a specific model, and a plain default: custom whatever the approved models' sources.
    for (const list of [choices, nativeOnly, agyOnly]) expect([{}, { model: "morgan:mini" }, { model: "sprint" }].map((cells) => mode(cells, list))).toEqual(["off", "off", "off"]);
    // An earlier Antigravity-only profile with every approved Antigravity model: custom too, even with no native one approved.
    for (const list of [choices, nativeOnly, agyOnly]) expect(mode({ model: "@antigravity-cli" }, list)).toBe("off");
    // Nothing approved yet: the shared, agent's or a specific model leaves nothing out.
    expect([{}, { model: "morgan:mini" }, { model: "sprint" }, { model: "@antigravity-cli" }].map((cells) => mode(cells, []))).toEqual(["on", "on", "off", "off"]);
    expect([{ model: "hydrogen" }, { model: "gone" }, { model: "@choices", modelChoices: ["fable", "hydrogen", "sprint", "example"] }, { model: "@choices" },
      { model: "@antigravity-cli", antigravityModel: "example-model-1" }, { model: "@antigravity-cli", antigravityChoices: ["hydrogen"] }].map((cells) => mode(cells))).toEqual(["off", "off", "off", "off", "off", "off"]);
  });

  it("counts each source of an every-model role whenever one of its models is approved, with no sharing flag", () => {
    expect(profileActivity(all(), sourceOf, false, pool)).toMatchObject({ native: true, mode: true, consent: true });
    expect(profileActivity(all(), sourceOf, false, choicePool(nativeOnly))).toMatchObject({ native: true, mode: false, consent: false });
    expect(profileActivity(all(), sourceOf, false, choicePool(agyOnly))).toMatchObject({ native: false, mode: true });
    expect(profileActivity(all(), sourceOf, true, choicePool([]))).toMatchObject({ native: true, mode: true });
  });

  it("turns on as every approved model with the default it runs now when that is approved, else asking; never an earlier form or the list order", () => {
    const on = (cells: Row, sharedModel?: string, aside: ProfileAside = {}, saved?: Row, list = choices) => allModelsOn(cells, aside, { choices: list, sharedModel, saved });
    const role = (list: string[], extra: Row = {}) => ({ model: "@choices", modelChoices: list, ...extra });
    const unified = (defaultModel: string | null) => ({ model: "@choices", modelChoices: "@all", defaultModel, shareWithAntigravity: null, antigravityModel: null, antigravityChoices: null, antigravityDefault: null });
    expect(on(role(["sprint", "hydrogen"], { defaultModel: "hydrogen", shareWithAntigravity: true }))).toEqual(unified("hydrogen"));
    // A list without its own default asks: the shared model isn't what it runs.
    expect(on(role(["hydrogen", "example"]), "fable")).toEqual(unified(null));
    // A single listed model is its default, kept explicitly; never the first in the list otherwise.
    expect(on(role(["example"]))).toEqual(unified("example"));
    // A plain default, alone of its source too, is converted with it; the shared model only for a profile that inherits it.
    expect(on({ model: "sprint" }, "fable", {}, undefined, [choices[2]!])).toEqual(unified("sprint"));
    expect(on({ model: "sprint" })).toEqual(unified("sprint"));
    expect(on({}, "fable")).toEqual(unified("fable"));
    expect(on({}, "morgan:mini")).toEqual(unified(null));
    expect(on({ model: "morgan:mini" }, "fable")).toEqual(unified(null));
    // An earlier Antigravity-only profile: its own default, its pin's model, else its only allowed model; never the shared one.
    expect(on({ model: "@antigravity-cli", antigravityModel: "example-model-1", antigravityMode: "read-only" })).toEqual(unified("example"));
    expect(on({ model: "@antigravity-cli", antigravityModel: "unlisted-id" }, "fable")).toEqual(unified(null));
    expect(on({ model: "@antigravity-cli" }, "fable", {}, undefined, [choices[0]!, choices[1]!])).toEqual(unified("hydrogen"));
    expect(on({ model: "@antigravity-cli" }, "fable")).toEqual(unified(null));
    expect(on({ model: "@antigravity-cli", antigravityChoices: ["example"] }, "fable")).toEqual(unified("example"));
    expect(on({ model: "@antigravity-cli", antigravityDefault: "hydrogen" }, "fable")).toEqual(unified("hydrogen"));
    // The every-model form it had in this draft, or as saved, comes back; an earlier form never does, and no sharing flag.
    expect(on(role(["sprint"]), undefined, { all: all({ defaultModel: "example" }) as never })).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "example", shareWithAntigravity: null });
    expect(on(role(["sprint"]), undefined, { all: { model: "morgan:mini", modelChoices: null, defaultModel: null } }, undefined, nativeOnly)).toEqual(unified("sprint"));
    expect(on(role(["sprint"]), undefined, {}, { model: "sprint" }, nativeOnly)).toEqual(unified("sprint"));
    expect(on(role(["sprint"]), undefined, {}, all({ defaultModel: "fable" }))).toMatchObject({ modelChoices: "@all", defaultModel: "fable", shareWithAntigravity: null });
    // Nothing approved: the shared or agent's model; an earlier Antigravity-only profile then has nothing to allow.
    expect(on(role(["gone"]), undefined, {}, undefined, [])).toEqual({ model: null, modelChoices: null, defaultModel: null, shareWithAntigravity: null });
    expect(on({ model: "@antigravity-cli", antigravityModel: "unlisted-id" }, undefined, {}, undefined, [])).toBeUndefined();
  });

  it("turns off to a limited form that still holds, else exactly the approved models now in list order, its default kept", () => {
    const off = (cells: Row, sharedModel?: string, aside: ProfileAside = {}, saved?: Row, list = choices) => allModelsOff(cells, aside, { choices: list, sharedModel, saved });
    const listed = (modelChoices: string[], defaultModel: string | null) => ({ model: "@choices", modelChoices, defaultModel, antigravityModel: null, antigravityChoices: null, antigravityDefault: null });
    expect(off(all({ defaultModel: "hydrogen" }))).toEqual(listed(["fable", "hydrogen", "sprint", "example"], "hydrogen"));
    expect(off(all())).toEqual(listed(["fable", "hydrogen", "sprint", "example"], null));
    expect(off(all(), undefined, { subset: { model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint" } })).toEqual({ model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint" });
    expect(off(all(), undefined, {}, { model: "@choices", modelChoices: ["sprint"], defaultModel: "sprint" })).toMatchObject({ modelChoices: ["sprint"] });
    // An earlier form it was narrowed from (or is saved with) is limited: it comes back as it is, and reads off.
    const plain = { model: "sprint", modelChoices: null, defaultModel: null, antigravityModel: null, antigravityChoices: null, antigravityDefault: null };
    expect(off(all({ defaultModel: "sprint" }), undefined, { subset: plain }, undefined, nativeOnly)).toEqual(plain);
    expect(allModelsMode(off(all({ defaultModel: "sprint" }), undefined, { subset: plain }, undefined, nativeOnly)!, choicePool(nativeOnly))).toBe("off");
    expect(off(all({ defaultModel: "sprint" }), undefined, {}, { model: "sprint" }, nativeOnly)).toEqual(plain);
    // After approved models changed: names no longer approved leave the kept list and its default; nothing left, the next form.
    expect(off(all({ defaultModel: "sprint" }), undefined, { subset: { model: "@choices", modelChoices: ["hydrogen", "sprint"], defaultModel: "hydrogen" } }, undefined, nativeOnly))
      .toEqual({ model: "@choices", modelChoices: ["sprint"], defaultModel: null });
    expect(off(all({ defaultModel: "sprint" }), undefined, { subset: { model: "@choices", modelChoices: ["hydrogen"], defaultModel: "hydrogen" } }, undefined, nativeOnly))
      .toEqual(listed(["fable", "sprint"], "sprint"));
    expect(off(all({ defaultModel: "fable" }), undefined, { subset: { ...plain, model: "gone" } }, undefined, nativeOnly)).toEqual(listed(["fable", "sprint"], "fable"));
    expect(off(all({ defaultModel: "example" }), undefined, { subset: { model: "@antigravity-cli", antigravityChoices: ["hydrogen", "example"], antigravityDefault: "hydrogen" } }, undefined, [choices[0]!, choices[3]!]))
      .toEqual({ model: "@antigravity-cli", antigravityChoices: ["example"], antigravityDefault: null });
    expect(allModelsOff({}, {}, { choices: [] })).toBeUndefined();
  });

  it("clears any sharing flag on the way to every approved model and keeps its authorization when narrowed to a list", () => {
    const start = { model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint", shareWithAntigravity: true, antigravityMode: "read-only", allowedTools: ["Read"] };
    let state = step(start, {}, allModelsOn(start, {}, { choices })!);
    // Every approved model: its Antigravity models are authorized by it, mode and native tools stay in use.
    expect(state.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "sprint", antigravityMode: "read-only", allowedTools: ["Read"] });
    expect(state.aside.subset).toEqual({ model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint", antigravityModel: null, antigravityChoices: null, antigravityDefault: null });
    // Narrowed again to the same few: the authorization it had stays with the list, never by itself a wider one.
    state = step(state.cells, state.aside, allModelsOff(state.cells, state.aside, { choices })!);
    expect(state.cells).toEqual(start);
    // Narrowed to a list without the removed Antigravity model: no sharing left behind.
    const shrunk = step(all({ defaultModel: "sprint" }), {}, allModelsOff(all({ defaultModel: "sprint" }), { subset: { model: "@choices", modelChoices: ["sprint", "hydrogen"], defaultModel: "sprint" } }, { choices: nativeOnly })!, false, nativeOnly);
    expect(shrunk.cells).toEqual({ model: "@choices", modelChoices: ["sprint"], defaultModel: "sprint" });
    // Narrowed to native models only: no sharing, and the mode steps aside.
    const native = step(all({ defaultModel: "sprint", antigravityMode: "read-only" }), {}, { modelChoices: ["sprint"] });
    expect(native.cells).toEqual({ model: "@choices", modelChoices: ["sprint"], defaultModel: "sprint" });
    expect(native.aside.mode).toEqual({ antigravityMode: "read-only" });
    // A fixed list still needs a deliberate tick to authorize Antigravity: a restore alone grants nothing.
    expect(step({ model: "@choices", modelChoices: ["sprint"] }, {}, { modelChoices: ["sprint", "hydrogen"] }).cells.shareWithAntigravity).toBeUndefined();
    expect(step({ model: "@choices", modelChoices: ["sprint"] }, {}, { modelChoices: ["sprint", "hydrogen"] }, true).cells.shareWithAntigravity).toBe(true);
  });

  it("depends on an every-model role's default and on the last model of a source while it has settings only that source uses", () => {
    const view = (cells: Row, name: string) => profileView({ handle: name, cells: {} }, 0, [{ handle: name, cells: { name, ...cells } }], {}, []);
    const profiles = [view(all({ defaultModel: "sprint" }), "broad"), view(all({ defaultModel: "hydrogen", antigravityMode: "read-only", maxTurns: 4 }), "careful"),
      view({ model: "@choices", modelChoices: ["sprint"] }, "narrow")];
    expect(profiles[0]!.role).toEqual({ choices: [], all: true, default: "sprint", shared: false, mode: "auto" });
    const rows = (list: readonly RoleChoice[]) => list.map(({ name, source, id }) => source === "agy" ? { name, model: "@antigravity-cli", antigravityModel: id } : { name, model: id });
    expect(Object.fromEntries(choiceUsage(profiles, {}, rows(choices)))).toEqual({ sprint: ["broad", "narrow"], hydrogen: ["careful"] });
    // The last native model while careful has its own turn limit; the last Antigravity one while it has its own mode.
    expect(Object.fromEntries(choiceUsage(profiles, {}, rows(choices.filter(({ name }) => name !== "fable"))))).toMatchObject({ sprint: ["broad", "careful’s native settings", "narrow"] });
    expect(Object.fromEntries(choiceUsage([view(all({ defaultModel: "sprint", antigravityMode: "read-only" }), "moded")], {}, rows(choices.filter(({ name }) => name !== "hydrogen")))))
      .toEqual({ sprint: ["moded"], example: ["moded’s Antigravity mode"] });
    // Without a mode or default there, the last Antigravity model is an ordinary member.
    expect(Object.fromEntries(choiceUsage([view(all({ defaultModel: "sprint" }), "plain-all")], {}, rows(choices.filter(({ name }) => name !== "hydrogen"))))).toEqual({ sprint: ["plain-all"] });
    expect(Object.fromEntries(choiceFollowers(profiles, choices))).toEqual({ fable: ["broad", "careful"], hydrogen: ["broad", "careful"], sprint: ["broad", "careful"], example: ["broad", "careful"] });
  });
});

describe("model-pool transitions", () => {
  const agyOnly: readonly RoleChoice[] = [{ name: "hydrogen", source: "agy", id: "gemini-4-hydrogen" }];
  const withNative: readonly RoleChoice[] = [...agyOnly, { name: "mini", source: "native", id: "morgan:mini" }];
  const view = (list: readonly RoleChoice[]) => ({ sourceOf: (name: string) => list.find((choice) => choice.name === name)?.source, pool: choicePool(list) });
  const role = { model: "@choices", modelChoices: "@all", defaultModel: "hydrogen" };
  const own = { allowedTools: ["Read"], disallowedTools: ["WebFetch"], mcpServers: ["harbor-docs"], maxTurns: 9 };

  it("gives back exactly what a profile set aside when its first native choice is saved, and sets it aside again when the last one goes", () => {
    const back = poolTransition(role, { native: own, mode: { antigravityMode: "read-only" } }, view(agyOnly), view(withNative))!;
    expect(back.cells).toEqual(own);
    // Only the native slot is used up; sharing is never part of it.
    expect(back.aside).toEqual({ mode: { antigravityMode: "read-only" } });
    expect(back.cells.shareWithAntigravity).toBeUndefined();
    const away = poolTransition({ ...role, ...own }, {}, view(withNative), view(agyOnly))!;
    expect(away.cells).toEqual({ allowedTools: null, disallowedTools: null, mcpServers: null, maxTurns: null });
    expect(away.aside.native).toEqual(own);
  });

  it("keeps an explicit reset as the latest word, touches profiles with nothing to change, and leaves fixed lists alone", () => {
    // Reset to inherited before the native choice went: nothing comes back but the reset.
    const reset = poolTransition(role, { native: { allowedTools: null, disallowedTools: null, mcpServers: null, maxTurns: null } }, view(agyOnly), view(withNative))!;
    expect(reset.cells).toEqual({ allowedTools: null, disallowedTools: null, mcpServers: null, maxTurns: null });
    // A profile with no set-aside gets nothing of another's.
    expect(poolTransition(role, {}, view(agyOnly), view(withNative))!.cells).toEqual({});
    // Not following every choice: the pool doesn't change what it may use.
    expect(poolTransition({ model: "@choices", modelChoices: ["hydrogen"], shareWithAntigravity: true }, { native: own }, view(agyOnly), view(withNative))).toBeUndefined();
    expect(poolTransition({}, { native: own }, view(agyOnly), view(withNative))).toBeUndefined();
  });

  it("starts an every-model role's Antigravity turns with the first approved Antigravity model, with no sharing flag or stale mode", () => {
    const native = [{ name: "mini", source: "native" as const, id: "morgan:mini" }];
    // Nothing set aside: Auto, and nothing written.
    expect(poolTransition(role, {}, view(native), view(withNative))!.cells).toEqual({});
    // Its last Antigravity model leaves: an own mode is set aside, not left dormant.
    const away = poolTransition({ ...role, defaultModel: "mini", antigravityMode: "read-only" }, {}, view(withNative), view(native))!;
    expect(away.cells).toEqual({ antigravityMode: null });
    expect(away.aside.mode).toEqual({ antigravityMode: "read-only" });
  });

  it("keeps the last native choice while an every-model role has its own native settings", () => {
    const rows = [{ name: "hydrogen", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen" }, { name: "mini", model: "morgan:mini" }];
    const profile = (cells: Record<string, unknown>) => profileView({ handle: "s", cells: {} }, 0, [{ handle: "s", cells: { name: "split", ...cells } }], {}, []);
    expect(Object.fromEntries(choiceUsage([profile({ ...role, maxTurns: 7 })], {}, rows))).toEqual({ hydrogen: ["split"], mini: ["split’s native settings"] });
    // Inheriting them, or a second native choice, lets it go.
    expect(Object.fromEntries(choiceUsage([profile(role)], {}, rows))).toEqual({ hydrogen: ["split"] });
    expect(Object.fromEntries(choiceUsage([profile({ ...role, maxTurns: 7 })], {}, [...rows, { name: "quill", model: "harbor:deep" }]))).toEqual({ hydrogen: ["split"] });
  });
});

describe("the agent's default model", () => {
  // Fictional approved models: one native, two Antigravity, and two aliases of the same native model.
  const choices: readonly RoleChoice[] = [{ name: "fable", source: "native", id: "morgan:fast" }, { name: "hydrogen", source: "agy", id: "gemini-4-hydrogen" },
    { name: "example", source: "agy", id: "example-model-1" }];
  const agyOnly = choices.filter(({ source }) => source === "agy");
  const twins: readonly RoleChoice[] = [{ name: "quick", source: "native", id: "morgan:fast" }, { name: "brisk", source: "native", id: "morgan:fast" }];
  const own = { allowedTools: ["Read"], disallowedTools: ["WebFetch"], mcpServers: ["harbor-docs"], maxTurns: 9 };
  const marker = { model: "@choices", modelChoices: "@all", defaultModel: AGENT_DEFAULT };
  type Row = Record<string, unknown>;
  const merge = (cells: Row, patch: Record<string, unknown>) => {
    const out = { ...cells };
    for (const [key, value] of Object.entries(patch)) { if (value === null) delete out[key]; else out[key] = value; }
    return out;
  };
  const step = (cells: Row, aside: ProfileAside, change: Record<string, unknown>, list: readonly RoleChoice[] = choices) => {
    const result = sourceTransition(cells, aside, change as never, (name) => list.find((choice) => choice.name === name)?.source, false, false, choicePool(list));
    return { cells: merge(cells, result.cells), aside: result.aside };
  };
  const view = (list: readonly RoleChoice[]) => ({ sourceOf: (name: string) => list.find((choice) => choice.name === name)?.source, pool: choicePool(list) });

  it("is only a default of every approved model, and runs natively whatever is approved", () => {
    expect(AGENT_DEFAULT).toBe("@agent-default");
    expect(isAgentDefault(marker)).toBe(true);
    for (const cells of [{ ...marker, modelChoices: ["fable"] }, { ...marker, model: "fable" }, { model: "@choices", modelChoices: "@all", defaultModel: "fable" }]) expect(isAgentDefault(cells)).toBe(false);
    const sourceOf = (name: string) => choices.find((choice) => choice.name === name)?.source;
    expect(profileActivity(marker, sourceOf, false, choicePool(agyOnly))).toMatchObject({ native: true, mode: true, consent: true });
    expect(profileActivity(marker, sourceOf, false, choicePool([]))).toMatchObject({ native: true, mode: false, consent: false });
    expect(profileActivity({ ...marker, defaultModel: "hydrogen" }, sourceOf, false, choicePool(agyOnly))).toMatchObject({ native: false, mode: true });
    expect(allModelsMode(marker, choicePool([]))).toBe("on");
    // Not an approved model: never a guessed name, also when two aliases share the agent's model.
    expect(effectiveDefault(marker, { choices })).toBeUndefined();
    expect(effectiveDefault(marker, { choices: twins })).toBeUndefined();
  });

  it("shows a human label in the profile view and is never a dependency or a listed name", () => {
    const profile = (cells: Row, name = "broad") => profileView({ handle: name, cells: {} }, 0, [{ handle: name, cells: { name, ...cells } }], {}, []);
    expect(profile(marker).role).toEqual({ choices: [], all: true, agentDefault: true, shared: false, mode: "auto" });
    const rows = [{ name: "fable", model: "morgan:fast" }, { name: "hydrogen", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen" }];
    // Its own native settings don't hold the last native model: the agent's default model keeps them valid.
    expect(Object.fromEntries(choiceUsage([profile({ ...marker, ...own })], {}, rows))).toEqual({});
    // Its own Antigravity mode still holds the last Antigravity model.
    expect(Object.fromEntries(choiceUsage([profile({ ...marker, antigravityMode: "read-only" })], {}, rows))).toEqual({ hydrogen: ["broad’s Antigravity mode"] });
    expect(choiceUsage([profile(marker)], {}, rows).has(AGENT_DEFAULT)).toBe(false);
  });

  it("brings native settings back when chosen with only Antigravity models approved, sets them aside again when an Antigravity default is chosen, and never grants sharing", () => {
    let state = step({ model: "@choices", modelChoices: "@all", defaultModel: "hydrogen", antigravityMode: "read-only" }, { native: own }, agentDefaultCells(), agyOnly);
    expect(state.cells).toEqual({ ...marker, antigravityMode: "read-only", ...own });
    expect(state.aside.native).toBeUndefined();
    state = step(state.cells, state.aside, { defaultModel: "hydrogen" }, agyOnly);
    expect(state.cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "hydrogen", antigravityMode: "read-only" });
    expect(state.aside.native).toEqual(own);
    // With a native model approved, the native settings simply stay.
    expect(step({ ...marker, ...own }, {}, { defaultModel: "fable" }).cells).toEqual({ model: "@choices", modelChoices: "@all", defaultModel: "fable", ...own });
    for (const result of [state, step({ ...marker }, {}, { defaultModel: "example" }, agyOnly)]) expect(result.cells.shareWithAntigravity).toBeUndefined();
  });

  it("never stays on a fixed list or an earlier form, and turning off restores a subset or the exact list with a named default asked for", () => {
    expect(step(marker, {}, { modelChoices: ["fable"] }).cells).toEqual({ model: "@choices", modelChoices: ["fable"] });
    expect(step(marker, {}, { model: "fable" }).cells.defaultModel).toBeUndefined();
    const listed = { model: "@choices", modelChoices: ["fable", "hydrogen", "example"], defaultModel: null, antigravityModel: null, antigravityChoices: null, antigravityDefault: null };
    expect(allModelsOff(marker, {}, { choices })).toEqual(listed);
    expect(allModelsOff(marker, { subset: { model: "@choices", modelChoices: ["hydrogen"], defaultModel: "hydrogen" } }, { choices })).toEqual({ model: "@choices", modelChoices: ["hydrogen"], defaultModel: "hydrogen" });
    // Nothing approved: there's no subset yet, so it stays on.
    expect(allModelsOff(marker, {}, { choices: [] })).toBeUndefined();
    // Off and back on again: the agent's default model comes back from this draft or as saved, never by itself otherwise.
    let state = step(marker, {}, allModelsOff(marker, {}, { choices })!);
    expect(state.aside.all).toMatchObject({ defaultModel: AGENT_DEFAULT });
    expect(allModelsOn(state.cells, state.aside, { choices })).toMatchObject({ modelChoices: "@all", defaultModel: AGENT_DEFAULT });
    expect(allModelsOn({ model: "@choices", modelChoices: ["fable"] }, {}, { choices, saved: marker })).toMatchObject({ defaultModel: AGENT_DEFAULT });
    expect(allModelsOn({ model: "@choices", modelChoices: ["fable"] }, {}, { choices })).toMatchObject({ defaultModel: "fable" });
    expect(allModelsOn({}, {}, { choices, sharedModel: "fable" })!.defaultModel).toBe("fable");
    state = step(state.cells, state.aside, allModelsOn(state.cells, state.aside, { choices })!);
    expect(state.cells).toEqual(marker);
  });

  it("goes back to the fallback it ran before with nothing approved: a saved specific model, else the shared or agent's model", () => {
    const back = { modelChoices: null, defaultModel: null, shareWithAntigravity: null, antigravityModel: null, antigravityChoices: null, antigravityDefault: null };
    expect(fallbackCells(undefined)).toEqual({ model: null, ...back });
    expect(fallbackCells({ model: "morgan:mini" })).toEqual({ model: "morgan:mini", ...back });
    expect(fallbackCells(marker)).toEqual({ model: null, ...back });
    const chosen = step({ model: "morgan:mini", ...own }, {}, agentDefaultCells(), []);
    expect(chosen.cells).toEqual({ ...marker, ...own });
    expect(step(chosen.cells, chosen.aside, fallbackCells({ model: "morgan:mini" }), []).cells).toEqual({ model: "morgan:mini", ...own });
  });

  it("keeps its native settings and gains or loses only Antigravity's mode across first and last approved models", () => {
    const moded = { ...marker, ...own, antigravityMode: "accept-edits" };
    expect(poolTransition({ ...marker, ...own }, { mode: { antigravityMode: "read-only" } }, view([]), view(agyOnly))!.cells).toEqual({ antigravityMode: "read-only" });
    const away = poolTransition(moded, {}, view(choices), view([choices[0]!]))!;
    expect(away.cells).toEqual({ antigravityMode: null });
    expect(away.aside).toEqual({ mode: { antigravityMode: "accept-edits" } });
    // The last native model leaving changes nothing native.
    expect(poolTransition({ ...marker, ...own }, {}, view(choices), view(agyOnly))).toBeUndefined();
    expect(poolTransition({ ...marker, ...own }, {}, view([choices[0]!]), view([]))).toBeUndefined();
  });
});
