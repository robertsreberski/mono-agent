import { expect, it } from "vitest";
import {
  parseSettingsV2AntigravityModels, parseSettingsV2Edit, parseSettingsV2Preview, parseSettingsV2PreviewInput, parseSettingsV2Snapshot, parseSettingsV2SubagentEfforts,
  SETTINGS_V2_FIELDS, SETTINGS_V2_FIELD_IDS, SETTINGS_V2_SUBAGENTS_HEADER, SETTINGS_V2_SUBAGENTS_HEADER_VALUE,
  settingsV2SubagentEffortCells, settingsV2SubagentsNegotiated,
  type SettingsV2SubagentModelCells, type SettingsV2SubagentProfileCells,
} from "../client.js";

const common = { version: 2, process: { pid: 42, startedAt: "2030-01-02T12:00:00.000Z" }, revision: "a".repeat(64) };
const profile = {
  name: "reviewer", description: "Check the change.", promptPath: "prompts/review.md", models: "all", default: "parent", access: "read-only",
} satisfies SettingsV2SubagentProfileCells;
const model = { name: "nova", harness: "antigravity-cli", model: "example-nova" } satisfies SettingsV2SubagentModelCells;
const edit = (field: string, cells: object) => ({ kind: "rows", field, rows: [{ cells }] });
const preview = (...edits: unknown[]) => ({ ...common, intent: { kind: "edit", basic: [], edits } });
const scope = { subagents: true };

it("uses only the exact header, never a request flag or a legacy selector", () => {
  expect(SETTINGS_V2_SUBAGENTS_HEADER).toBe("X-Mono-Agent-Settings-Subagents");
  expect(SETTINGS_V2_SUBAGENTS_HEADER_VALUE).toBe("2");
  expect(settingsV2SubagentsNegotiated(SETTINGS_V2_SUBAGENTS_HEADER_VALUE)).toBe(true);
  for (const bad of [undefined, "1", "2, 2", "2 ", "true"]) expect(settingsV2SubagentsNegotiated(bad)).toBe(false);
  for (const request of [
    preview(edit("subagents.profiles", profile), edit("subagents.models", model)),
    preview({ kind: "unset", field: "subagents.models" }), preview({ kind: "set", field: "subagents.enabled", value: true }),
    { ...common, intent: { kind: "subagents-enable" } },
  ]) {
    expect(() => parseSettingsV2PreviewInput(request)).toThrow();
    expect(() => parseSettingsV2PreviewInput({ ...request, subagents: 2 })).toThrow();
    expect(parseSettingsV2PreviewInput(request, scope)).toEqual(request);
  }
  for (const field of ["subagents.definitions", "subagents.definitions.defaults.allowedTools", "subagents.denyTools", "subagents.antigravity.command"]) {
    expect(() => parseSettingsV2PreviewInput(preview({ kind: "unset", field }), scope)).toThrow();
  }
});

it("keeps empty lists, all, parent, explicit aliases, overrides and partial row edits distinct", () => {
  for (const models of ["all", [], ["local", "backup"], Array.from({ length: 32 }, (_, i) => `choice-${i}`)]) {
    const request = preview(edit("subagents.profiles", { ...profile, models, "native.allowedTools": [] }));
    expect(parseSettingsV2PreviewInput(request, scope)).toEqual(request);
  }
  const patch = preview({ kind: "rows", field: "subagents.profiles", rows: [
    { handle: common.revision, cells: { default: "local", "native.maxTurns": null } },
  ] });
  expect(parseSettingsV2PreviewInput(patch, scope)).toEqual(patch);
  for (const models of [["all"], ["parent"], "@all", "all ", true, ["local", "local"], Array.from({ length: 33 }, (_, i) => `choice-${i}`)]) {
    expect(() => parseSettingsV2Edit(edit("subagents.profiles", { ...profile, models }))).toThrow();
  }
  for (const bad of [
    { default: "agent" }, { default: "@agent-default" }, { default: "all" }, { model: "@choices" }, { access: "accept-edits" },
    { shareWithAntigravity: true }, { allowedTools: ["Read"] }, { native: { maxTurns: 42 } }, { prompt: "Also inline." },
  ]) expect(() => parseSettingsV2Edit(edit("subagents.profiles", { ...profile, ...bad }))).toThrow();
});

it("bounds exact IDs and validates distinct mapped effort cells without granting a base ID", () => {
  const row = (efforts: unknown) => edit("subagents.models", { ...model, efforts });
  const pairs = ["low=example-nova-low", "high=example-nova-high"];
  expect(parseSettingsV2Edit(row(pairs))).toEqual(row(pairs));
  expect(settingsV2SubagentEffortCells(parseSettingsV2SubagentEfforts(pairs))).toEqual(pairs);
  for (const bad of [
    [], ["low"], ["=example"], ["low="], ["ultra=example"], ["low=example nova"], ["low=example=x"], ["low=gemini-4-hydrogen-high"],
    ["low=example", "low=example-high"], ["low=example", "high=example"], "low=example", [7],
  ]) expect(() => parseSettingsV2Edit(row(bad))).toThrow();
  for (const bad of [
    { name: "parent" }, { default: true }, { harness: "unknown" }, { harness: "native", efforts: pairs }, { context1M: true },
    { harness: "native", model: "@antigravity-cli" }, { label: "a".repeat(81) }, { visibility: "all" }, { antigravityModel: "old" }, { model: "--option" },
  ]) expect(() => parseSettingsV2Edit(edit("subagents.models", { ...model, ...bad }))).toThrow();
});

it("requires a positive Delegation echo for saved values and masks instructions in snapshots and reviews", () => {
  const field = "subagents.profiles";
  const saved = (prompt: unknown) => ({ state: "value", value: [{ handle: common.revision, cells: { name: "sample", description: "Review.", prompt } }] });
  const fields = (prompt: unknown) => SETTINGS_V2_FIELD_IDS.filter((id) => SETTINGS_V2_FIELDS[id][0] === "delegation")
    .map((id) => ({ id, saved: id === field ? saved(prompt) : { state: "unset" } }));
  const mask = { bytes: 42, digest: "abcdef123456" };
  const delegation = { ...common, group: "delegation", fields: fields(mask), undo: "missing", knownTools: [], callableTools: [], peers: [], mcpServers: [], toolEvidence: "policy" };
  const snapshot = { ...delegation, subagents: 2 };
  expect(parseSettingsV2Snapshot(snapshot)).toEqual(snapshot);
  expect(() => parseSettingsV2Snapshot(delegation)).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, subagents: true })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, subagentAllModels: true })).toThrow();
  expect(() => parseSettingsV2Snapshot({ ...snapshot, fields: fields("unmasked") })).toThrow();
  const review = { ...common, kind: "ready", intent: "edit", receipt: common.revision, expiresAt: common.process.startedAt,
    changes: [{ field, before: { state: "unset" }, after: saved(mask) }],
    basicChanges: [], warnings: [], basicIssues: [], issues: [], effects: [{ code: "subagent-all-models" }] };
  expect(parseSettingsV2Preview(review)).toEqual(review);
  expect(() => parseSettingsV2Preview({ ...review, changes: [{ field, before: saved(mask), after: saved("unmasked") }] })).toThrow();
});

it("can report missing sign-in without returning suggestions or implying approval", () => {
  const result = {
    version: 2, process: common.process, status: "unavailable", reason: "not-signed-in", models: [], checkedAt: common.process.startedAt,
  };
  expect(parseSettingsV2AntigravityModels(result)).toEqual(result);
  expect(() => parseSettingsV2AntigravityModels({ ...result, models: [{ id: "example" }] })).toThrow();
});
