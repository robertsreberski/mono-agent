import { expect, it } from "vitest";
import { SUBAGENT_NATIVE_TOOLS, type SettingsJsonValue } from "@mono-agent/contracts";
import { migrateSubagents, resolveJsonMonoAgentConfig, sharedNativeSubagentModels } from "../index.js";

const cwd = "/repo";
const root = { runtime: { model: "openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" }, unrelated: { keep: true } };
const profile = { name: "reviewer", description: "Review.", promptPath: "prompts/review.md" };
const native = { name: "core", model: "anthropic:fictional" };
const cli = { name: "example", model: "@antigravity-cli", antigravityModel: "example-model-1" };
const hydrogen = { ...cli, name: "hydrogen", antigravityModel: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen",
  antigravityEfforts: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high" } };
const external = { ...profile, model: "@antigravity-cli" };
const choices = { ...profile, model: "@choices", modelChoices: ["core", "example"], defaultModel: "core", shareWithAntigravity: true };
const migrate = (subagents: SettingsJsonValue) => migrateSubagents({ ...root, subagents }, cwd);
const resolve = (subagents: SettingsJsonValue) => resolveJsonMonoAgentConfig({ cwd, json: migrate(subagents).json }).subagents!;

it("returns no change for absent and already-v2 blocks, preserves unrelated data and authored paths", () => {
  expect(migrateSubagents(root, cwd)).toMatchObject({ needed: false, json: root });
  const first = migrate({ definitions: [profile] });
  expect(first.json).toMatchObject({ ...root, subagents: { definitions: { version: 2, profiles: [{ ...profile, default: "parent", models: [] }] } } });
  expect(migrateSubagents(first.json, cwd)).toMatchObject({ needed: false, json: first.json });
});

it.each([{}, { definitions: [], models: [] }, { definitions: { profiles: [] } }])("wraps empty blocks without touching operator switches: %j", (block) => {
  const retained = { enabled: false, maxPerTurn: 7, instances: { root: "./state" }, inline: { enabled: true } };
  expect(migrate({ ...block, ...retained }).json.subagents).toMatchObject({ ...retained, definitions: { version: 2, profiles: [] } });
});

it("merges shared defaults for native routes only; empty v1 lists mean READ and denies stay shared", () => {
  const defaults = { model: "core", allowedTools: ["Edit"], disallowedTools: ["AskParent"], mcpServers: ["docs"], effort: "low" };
  const config = resolve({ models: [native, cli], definitions: { defaults, profiles: [
    { ...profile, allowedTools: [], disallowedTools: ["Glob"], mcpServers: [], maxTurns: 8 },
    { ...choices, name: "mixed" }, { ...external, name: "only" },
  ] } });
  expect(config.denyTools).toEqual(["AskParent"]);
  expect(config.profiles[0]!.grant).toMatchObject({ effort: "low", default: { alias: "core" },
    native: { allowedTools: SUBAGENT_NATIVE_TOOLS["read-only"].preset, disallowedTools: expect.arrayContaining(["AskParent", "Glob"]), mcpServers: [], maxTurns: 8 } });
  expect(config.profiles[1]!.grant).toMatchObject({ access: "auto", native: { allowedTools: ["Edit"], mcpServers: ["docs"] } });
  expect(config.profiles.slice(1).every(({ grant }) => grant.effort === undefined)).toBe(true);
  expect(config.profiles[2]!.grant.native).toBeUndefined();
});

it("retains unnamed native references in shared pools but freezes @all to the old named set and pins privately", () => {
  const config = resolve({ models: ["anthropic:unnamed", { model: "anthropic:other" }, native], definitions: [
    { ...profile, model: { model: "openai-codex:gpt-6.1-sol", context1M: true } },
    { ...profile, name: "second", model: "anthropic:fictional" },
    { ...profile, name: "third", model: "@choices", modelChoices: "@all", defaultModel: "core" },
  ] });
  expect(sharedNativeSubagentModels(config)).toHaveLength(3);
  expect(config.profiles[0]!.grant.models).toHaveLength(4);
  expect(config.profiles[0]!.grant.models.at(-1)).toMatchObject({ visibility: "explicit", context1M: true });
  expect(config.profiles[1]!.grant.models).toHaveLength(3);
  expect(config.profiles[1]!.grant.default).toEqual({ origin: "alias", alias: "core" });
  expect(config.profiles[2]).toMatchObject({ selection: "list", grant: { models: [{ name: "core" }] } });
});

it("reuses exact direct IDs, otherwise creates private singleton pins without authorizing a mapped base", () => {
  const config = resolve({ models: [cli, hydrogen], definitions: [
    { ...external, antigravityModel: cli.antigravityModel }, { ...external, name: "pin", antigravityModel: hydrogen.antigravityModel },
  ] });
  expect(config.models).toHaveLength(3);
  expect(config.profiles[0]!.grant.default).toEqual({ origin: "alias", alias: "example" });
  expect(config.profiles[1]!.grant.models).toEqual([expect.objectContaining({ visibility: "explicit", model: hydrogen.antigravityModel })]);
});

it("freezes the documented two-profile direct CLI fixture, including the implicit inventory and explicit default", () => {
  const antigravity = { command: "/example/agy", roots: ["/example/worktrees"] };
  const converted = migrate({ enabled: true, antigravity, models: [hydrogen, cli], definitions: [
    { ...external, name: "builder", antigravityMode: "accept-edits", antigravityDefault: "hydrogen", effort: "high" },
    { ...external, name: "reader", antigravityMode: "read-only", antigravityChoices: ["hydrogen"], effort: "low" },
  ] });
  const block = converted.json.subagents;
  expect(block).toMatchObject({ antigravity, models: [{ name: "hydrogen", label: hydrogen.label, efforts: hydrogen.antigravityEfforts }, { name: "example" }],
    definitions: { profiles: [
      { models: ["hydrogen", "example"], default: "hydrogen", effort: "high", access: "edit" },
      { models: ["hydrogen"], default: "hydrogen", effort: "low", access: "read-only" },
    ] } });
  const config = resolveJsonMonoAgentConfig({ json: converted.json, cwd }).subagents!;
  const extra = { harness: "antigravity-cli", name: "other", model: "other-id" };
  const authored = block as { models: readonly SettingsJsonValue[] };
  const added = resolve({ ...authored, models: [...authored.models, extra] });
  expect(added.profiles).toEqual(config.profiles);
});

it("maps mixed @choices against final auto, keeps exact all-mode and infers only list singletons", () => {
  const config = resolve({ models: [native, cli], definitions: [choices,
    { ...profile, name: "all-mode", model: "@choices", modelChoices: "@all", defaultModel: "example" },
    { ...profile, name: "one", model: "@choices", modelChoices: ["core"] },
  ] });
  expect(config.profiles[0]!.grant).toMatchObject({ access: "auto", native: { allowedTools: SUBAGENT_NATIVE_TOOLS["read-only"].preset } });
  expect(config.profiles[1]!.selection).toBe("all");
  expect(config.profiles[2]!.grant.default).toEqual({ origin: "alias", alias: "core" });
});

it("reserves later aliases and profile names before allocating generated names and rewriting defaults", () => {
  const result = migrate({ models: [{ ...native, name: "parent" }, { name: "parent-2", model: "anthropic:second" }],
    definitions: [{ ...profile, name: "parent-3", model: "parent" }] });
  expect(result.aliases).toEqual([{ path: "subagents.models[0]", alias: "parent-4" }]);
  expect(result.json.subagents).toMatchObject({ definitions: { profiles: [{ models: ["parent-4", "parent-2"], default: "parent-4" }] } });
});

const refusal: readonly [string, SettingsJsonValue, string][] = [
  ["invalid v2", { definitions: { version: 2, profiles: [{}] } }, "name"],
  ["mixed", { definitions: [profile], models: [{ ...native, harness: "native" }] }, "harness"],
  ["unknown", { definitions: [{ ...profile, unsupported: true }] }, "unsupported"],
  ["inventory default", { models: [{ ...cli, default: true }] }, "default"],
  ["rates", { models: [{ ...cli, antigravityRates: {} }] }, "antigravityRates"],
  ["plan", { definitions: [{ ...external, antigravityMode: "plan" }], models: [cli] }, "antigravityMode"],
  ["default", { definitions: [{ ...external, antigravityMode: "default" }], models: [cli] }, "antigravityMode"],
  ["conflicting effort", { definitions: [{ ...external, antigravityModel: "gemini-4-hydrogen-high", effort: "low" }] }, "effort"],
  ["ID overlap", { models: [hydrogen], definitions: [{ ...external, antigravityModel: "gemini-4-hydrogen-low" }] }, "overlaps"],
  ["vendor default", { definitions: [external] }, "pin the intended"],
  ["ambiguous default", { models: [cli, hydrogen], definitions: [external] }, "antigravityDefault"],
  ["no consent", { models: [native, cli], definitions: [{ ...choices, shareWithAntigravity: false }] }, "shareWithAntigravity"],
  ["no legacy agent", { models: [native], definitions: [{ ...choices, modelChoices: "@all", defaultModel: "@agent-default" }] }, "parent's current model"],
  ["no approvals", { definitions: [{ ...choices, modelChoices: "@all", defaultModel: "@agent-default" }] }, "parent's current model"],
  ["mixed mismatch", { models: [native, cli], definitions: [{ ...choices, allowedTools: ["Exec"], antigravityMode: "read-only" }] }, "allowedTools"],
  ["unknown tool", { definitions: [{ ...profile, allowedTools: ["Novel"] }] }, "allowedTools"],
  ["context conflict", { models: [{ ...native, context1M: true }], definitions: [{ ...profile, model: { model: native.model, context1M: false } }] }, "context1M"],
  ["capacity", { models: Array.from({ length: 32 }, (_, i) => `anthropic:x${i}`), definitions: [{ ...profile, model: "anthropic:private" }] }, "32 approvals"],
];
it.each(refusal)("refuses %s", (_, value, reason) => expect(() => migrate(value)).toThrow(reason));
