import { resolveSubagentChoice, SUBAGENT_AGENT_DEFAULT } from "@mono-agent/contracts";
import { describe, expect, it } from "vitest";

import { parseMonoRuntimeModelReference } from "@mono-agent/turn/host/config";

import { resolveJsonMonoAgentConfig } from "../config.js";
import { ANTIGRAVITY_CLI_ROUTE } from "../enums.js";

const load = (subagents: unknown, extra: Record<string, unknown> = {}) => resolveJsonMonoAgentConfig({ cwd: "/repo", json: {
  runtime: { model: "openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" }, subagents: subagents as never, ...extra,
} as never });
const profile = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `${name} work.`, prompt: "Do it.", ...extra });
const cli = (extra: Record<string, unknown> = {}) => profile("builder", { model: ANTIGRAVITY_CLI_ROUTE, ...extra });

describe("Antigravity CLI profiles", () => {
  it("resolves the route, mode, model and effort without a runtime model, and refuses the removed manual rates", () => {
    const definitions = load({ models: [{ name: "fable", model: "google:gemini-2.5-pro" }], definitions: [cli({
      antigravityModel: "example-model-1", antigravityMode: "accept-edits", effort: "high", timeoutMs: 60_000,
    })] }).subagents?.definitions;
    expect(definitions?.[0]).toEqual({ name: "builder", description: "builder work.", prompt: "Do it.", effort: "high", timeoutMs: 60_000,
      antigravity: { model: "example-model-1", mode: "accept-edits" } });
    expect(() => load({ definitions: [cli({ antigravityModel: "example-model-1", antigravityRates: "google:gemini-2.5-pro" })] })).toThrow(/antigravityRates is no longer supported: .*priced automatically/u);
    expect(() => load({ models: [{ name: "x", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1", antigravityRates: "google:gemini-2.5-pro" }] })).toThrow(/antigravityRates is no longer supported/u);
  });

  it("defaults the mode and ignores shared built-in settings", () => {
    const definitions = load({ definitions: { defaults: { model: "openai-codex:gpt-5.5", effort: "xhigh", allowedTools: ["Read"], mcpServers: ["docs"] },
      profiles: [cli(), profile("plain")] } }).subagents?.definitions;
    expect(definitions?.[0]).toEqual({ name: "builder", description: "builder work.", prompt: "Do it.", antigravity: { mode: "auto" } });
    expect(definitions?.[1]).toMatchObject({ effort: "xhigh", allowedTools: ["Read"] });
  });

  it("is a value no model reference or choice name can take, so earlier readers refuse it", () => {
    expect(() => parseMonoRuntimeModelReference(ANTIGRAVITY_CLI_ROUTE)).toThrow();
    expect(ANTIGRAVITY_CLI_ROUTE).not.toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/u);
    // A model choice named like the earlier draft literal stays a valid alias.
    const definitions = load({ models: [{ name: "antigravity-cli", model: "google:gemini-2.5-pro" }],
      definitions: [profile("aliased", { model: "antigravity-cli" })] }).subagents?.definitions;
    expect(definitions?.[0]).toMatchObject({ model: { reference: "google:gemini-2.5-pro" } });
    expect(definitions?.[0]).not.toHaveProperty("antigravity");
  });

  it("refuses settings that cannot apply to Antigravity's own loop", () => {
    for (const key of ["allowedTools", "disallowedTools", "mcpServers"]) {
      expect(() => load({ definitions: [cli({ [key]: ["Read"] })] })).toThrow(/Antigravity CLI.*remove/u);
    }
    expect(() => load({ definitions: [cli({ maxTurns: 3 })] })).toThrow(/remove maxTurns/u);
    expect(() => load({ definitions: [cli({ effort: "ultra" })] })).toThrow(/effort for Antigravity CLI/u);
    // The earlier draft's modes are not silently upgraded.
    for (const mode of ["plan", "default", "turbo"]) expect(() => load({ definitions: [cli({ antigravityMode: mode })] })).toThrow(/antigravityMode/u);
    expect(() => load({ definitions: [cli({ antigravityModel: "--dangerously-skip-permissions" })] })).toThrow(/antigravityModel/u);
    expect(() => load({ definitions: [profile("plain", { antigravityMode: "plan" })] })).toThrow(/without model/u);
    expect(() => load({ definitions: { defaults: { model: ANTIGRAVITY_CLI_ROUTE }, profiles: [profile("plain")] } })).toThrow(/per profile/u);
    expect(() => load({ models: [{ name: ANTIGRAVITY_CLI_ROUTE, model: "google:gemini-2.5-pro" }] })).toThrow();
  });

  it("refuses blocks Antigravity cannot honor, from the agent or shared defaults", () => {
    expect(() => load({ definitions: [cli()] }, { tools: { disallowedTools: ["Bash"] } })).toThrow(/cannot honor blocked tools Bash \(tools.disallowedTools\)/u);
    expect(() => load({ definitions: { defaults: { disallowedTools: ["Exec"] }, profiles: [cli()] } })).toThrow(/definitions.defaults.disallowedTools/u);
    // Blocks of tools Antigravity cannot use anyway do not conflict.
    expect(load({ definitions: [cli()] }, { tools: { disallowedTools: ["TelegramSendMessage"] } }).subagents?.definitions).toHaveLength(1);
  });

  it("honors blocked writes, commands and web access only in read-only mode", () => {
    for (const tool of ["Write", "Edit", "Bash", "Exec", "WebFetch", "WebSearch"]) {
      expect(load({ definitions: [cli({ antigravityMode: "read-only" })] }, { tools: { disallowedTools: [tool] } }).subagents?.definitions).toHaveLength(1);
      expect(() => load({ definitions: [cli({ antigravityMode: "accept-edits" })] }, { tools: { disallowedTools: [tool] } })).toThrow(/cannot honor/u);
    }
    expect(() => load({ definitions: [cli({ antigravityMode: "read-only" })] }, { tools: { disallowedTools: ["Read"] } })).toThrow(/cannot honor blocked tools Read/u);
    expect(load({ definitions: [cli({ antigravityMode: "skip-permissions" })] }).subagents?.definitions?.[0]?.antigravity).toEqual({ mode: "skip-permissions" });
  });

  it("defines Antigravity model choices once and lets each profile inherit, restrict or pick its default", () => {
    const models = [{ name: "fable", model: "google:gemini-2.5-pro" },
      { name: "hydrogen-low", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" },
      { name: "hydrogen-medium", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "gemini-4-hydrogen-medium" },
      { name: "example", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1" }];
    const config = load({ models, definitions: [cli({ antigravityDefault: "hydrogen-low" }), profile("narrow", { model: ANTIGRAVITY_CLI_ROUTE, antigravityChoices: ["hydrogen-medium", "example"], antigravityDefault: "example", effort: "high" }),
      profile("plain", { model: "fable" })] }).subagents!;
    // CLI choices never become built-in aliases.
    expect(config.models).toEqual([{ name: "fable", model: expect.objectContaining({ reference: "google:gemini-2.5-pro" }) }]);
    expect(config.antigravityChoices?.map((choice) => choice.name)).toEqual(["hydrogen-low", "hydrogen-medium", "example"]);
    expect(config.definitions?.[0]?.antigravity).toEqual({ mode: "auto", model: "gemini-4-hydrogen-low", choices: [
      { name: "hydrogen-low", model: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" }, { name: "hydrogen-medium", model: "gemini-4-hydrogen-medium" },
      { name: "example", model: "example-model-1" }] });
    expect(config.definitions?.[1]?.antigravity).toMatchObject({ model: "example-model-1", choices: [{ name: "hydrogen-medium" }, { name: "example" }] });
    // No crossover, no ambiguity, no in-use removal, no conflicting effort.
    expect(() => load({ models, definitions: [profile("plain", { model: "hydrogen-low" })] })).toThrow(/is an Antigravity CLI model choice/u);
    expect(() => load({ models, definitions: [cli({ antigravityChoices: ["missing"] })] })).toThrow(/not an Antigravity model choice/u);
    expect(() => load({ models, definitions: [cli({ antigravityChoices: ["fable"] })] })).toThrow(/not an Antigravity model choice/u);
    expect(() => load({ models, definitions: [cli({ antigravityDefault: "example", antigravityChoices: ["hydrogen-low"] })] })).toThrow(/antigravityDefault/u);
    expect(() => load({ models, definitions: [cli({ antigravityModel: "example-model-1", antigravityChoices: ["example"] })] })).toThrow(/pins antigravityModel/u);
    expect(() => load({ models, definitions: [cli({ antigravityDefault: "hydrogen-low", effort: "high" })] })).toThrow(/conflicts with its default Antigravity model gemini-4-hydrogen-low/u);
    // Each profile picks its own default: never the list order, and no shared mark exists.
    expect(() => load({ models, definitions: [cli()] })).toThrow(/can use 3 Antigravity CLI models \(hydrogen-low, hydrogen-medium, example\); set antigravityDefault/u);
    expect(() => load({ models: [{ ...models[1], default: true }], definitions: [cli()] })).toThrow(/default is not supported on an Antigravity CLI model choice: each profile picks its own default model/u);
    expect(() => load({ models: [{ ...models[1], default: false }] })).toThrow(/default is not supported/u);
    // A profile restricted to one model runs it without naming a default.
    expect(load({ models, definitions: [cli({ antigravityChoices: ["example"] })] }).subagents?.definitions?.[0]?.antigravity?.model).toBe("example-model-1");
    expect(() => load({ models: [...models, { name: "again", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1" }] })).toThrow(/duplicate Antigravity model ID/u);
    expect(() => load({ models: [{ name: "bad", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "x", label: "evil\u0007" }] })).toThrow(/label/u);
    expect(() => load({ models: [{ model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1" }] })).toThrow(/needs one/u);
    // At most 32 Antigravity CLI choices, so an inheriting profile never holds more than a persistent instance keeps.
    const many = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `cli-${i}`, model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: `example-model-${i}` }));
    expect(load({ models: many(32), definitions: [cli({ antigravityDefault: "cli-0" })] }).subagents?.definitions?.[0]?.antigravity?.choices).toHaveLength(32);
    expect(() => load({ models: many(33), definitions: [cli()] })).toThrow(/more than 32 Antigravity CLI choices/u);
    // The single pin keeps working alongside shared choices.
    expect(load({ models, definitions: [cli({ antigravityModel: "other-model" })] }).subagents?.definitions?.[0]?.antigravity)
      .toEqual({ mode: "auto", model: "other-model" });
  });

  it("approves a model listed at several efforts once, keeps each effort's exact ID, and lets each profile own its default effort", () => {
    const efforts = { medium: "gemini-4-hydrogen-medium", low: "gemini-4-hydrogen-low", high: "gemini-4-hydrogen-high" };
    const hydrogen = { name: "hydrogen", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "gemini-4-hydrogen", antigravityEfforts: efforts, label: "Gemini 4 Hydrogen" };
    const exact = { name: "example", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1" };
    const config = load({ models: [hydrogen, exact], definitions: [cli({ antigravityDefault: "hydrogen" }), profile("quick", { model: ANTIGRAVITY_CLI_ROUTE, antigravityDefault: "hydrogen", effort: "low" }),
      profile("deep", { model: ANTIGRAVITY_CLI_ROUTE, antigravityDefault: "hydrogen", effort: "high" }), profile("narrow", { model: ANTIGRAVITY_CLI_ROUTE, antigravityChoices: ["example"] })] }).subagents!;
    // Efforts keep their order; nothing else about effort lives on the shared choice.
    expect(config.antigravityChoices?.[0]).toEqual({ name: "hydrogen", model: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen",
      efforts: { low: "gemini-4-hydrogen-low", medium: "gemini-4-hydrogen-medium", high: "gemini-4-hydrogen-high" } });
    // Two profiles share the one saved model at different default efforts; without one, its lowest.
    expect(config.definitions?.[0]?.antigravity?.model).toBe("gemini-4-hydrogen-low");
    expect(config.definitions?.[1]).toMatchObject({ effort: "low", antigravity: { model: "gemini-4-hydrogen-low" } });
    expect(config.definitions?.[2]).toMatchObject({ effort: "high", antigravity: { model: "gemini-4-hydrogen-high" } });
    expect(config.definitions?.[3]?.antigravity).toEqual({ mode: "auto", model: "example-model-1", choices: [{ name: "example", model: "example-model-1" }] });
    // A model listed by agy beyond the verified family, with its exact IDs as listed.
    const nova = { name: "nova", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-nova", antigravityEfforts: { low: "example-nova-low", high: "example-nova-high" } };
    expect(load({ models: [nova], definitions: [cli({ effort: "high" })] }).subagents?.definitions?.[0]?.antigravity?.model).toBe("example-nova-high");
    // An unsupported profile effort, bad efforts or IDs, a verified ID under another effort, or the removed default effort are refused.
    expect(() => load({ models: [hydrogen], definitions: [cli({ effort: "xhigh" })] })).toThrow(/effort "xhigh" isn't supported by its default Antigravity model hydrogen \(low, medium, high\)/u);
    for (const bad of [{}, ["low"], { ultra: "x-model" }, { low: "--model" }, { low: "same-id", high: "same-id" }]) {
      expect(() => load({ models: [{ ...hydrogen, antigravityEfforts: bad }] })).toThrow(/antigravityEfforts must map efforts/u);
    }
    expect(() => load({ models: [{ ...hydrogen, antigravityEfforts: { low: "gemini-4-hydrogen-high" } }] })).toThrow(/maps "low" to gemini-4-hydrogen-high, which runs at "high"/u);
    expect(() => load({ models: [{ ...hydrogen, antigravityEffort: "low" }] })).toThrow(/unknown field "antigravityEffort"/u);
    // An earlier exact variant row still approves just itself, and one ID is never approved twice.
    const earlier = { name: "hydrogen-xhigh", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "gemini-4-hydrogen-xhigh" };
    expect(load({ models: [hydrogen, earlier] }).subagents?.antigravityChoices?.[1]).toEqual({ name: "hydrogen-xhigh", model: "gemini-4-hydrogen-xhigh" });
    expect(() => load({ models: [hydrogen, { ...earlier, antigravityModel: "gemini-4-hydrogen-low" }] })).toThrow(/duplicate Antigravity model ID "gemini-4-hydrogen-low"/u);
    // A family's own name without efforts is an exact ID, never a grant of its efforts.
    expect(load({ models: [{ name: "base", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "gemini-4-hydrogen" }] }).subagents?.antigravityChoices?.[0]).toEqual({ name: "base", model: "gemini-4-hydrogen" });
  });

  it("reads only absolute, unprobed agent-wide settings", () => {
    expect(load({ antigravity: { deny: ["read_file(/fictional/secrets)", "command(git push)"] } }).subagents?.antigravity).toEqual({ deny: ["read_file(/fictional/secrets)", "command(git push)"] });
    expect(() => load({ antigravity: { deny: ["rm -rf"] } })).toThrow(/deny rules/u);
    expect(load({ antigravity: { command: "/opt/example/agy", roots: ["/work/a", "/work/a/"] } }).subagents?.antigravity)
      .toEqual({ command: "/opt/example/agy", roots: ["/work/a"] });
    expect(() => load({ antigravity: { command: "agy" } })).toThrow(/absolute/u);
    expect(() => load({ antigravity: { roots: [] } })).toThrow(/non-empty/u);
    expect(() => load({ antigravity: { args: ["-x"] } })).toThrow(/unknown field "args"/u);
  });
});

describe("explicit role choices", () => {
  const models = [{ name: "local", model: "openai-codex:gpt-6.1-sol", context1M: true },
    { name: "outside", model: "@antigravity-cli", antigravityModel: "gemini-4-hydrogen", antigravityEfforts: { low: "gemini-4-hydrogen-low", high: "gemini-4-hydrogen-high" } },
    { name: "other", model: "google:gemini-2.5-flash" }];
  const role = profile("reviewer", { model: "@choices", modelChoices: ["local", "outside"], defaultModel: "local", shareWithAntigravity: true });
  it("resolves only the named aliases, independently of inherited routing and later catalog additions", () => {
    expect(() => parseMonoRuntimeModelReference("@choices")).toThrow();
    expect("@choices").not.toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/u);
    const config = load({ models, definitions: { defaults: { model: "other", effort: "low", allowedTools: ["Read"], disallowedTools: ["Write"] },
      profiles: [{ ...role, antigravityMode: "read-only", disallowedTools: ["Exec"] }, profile("legacy")] } });
    const [mixed, legacy] = config.subagents!.definitions!;
    expect(mixed).toMatchObject({ allowedTools: ["Read"], disallowedTools: ["Write", "Exec"], choicePolicy: { defaultModel: "local", shareWithAntigravity: true,
      antigravityMode: "read-only", choices: [{ name: "local", source: "native", context1M: true, model: { reference: models[0]!.model } },
        { name: "outside", source: "antigravity-cli", efforts: { low: "gemini-4-hydrogen-low" } }] } });
    for (const key of ["antigravity", "model", "effort"]) expect(mixed).not.toHaveProperty(key);
    expect(legacy).toMatchObject({ effort: "low", model: { provider: "google" } });
    expect(legacy).not.toHaveProperty("choicePolicy");
    const one = load({ models, definitions: [profile("explicit", { model: "@choices", modelChoices: ["local"] })] });
    expect(one.subagents?.definitions?.[0]?.choicePolicy?.defaultModel).toBe("local");
  });
  it("rejects unconsented, incompatible and unnamed grants even when native is the default", () => {
    for (const patch of [{ defaultModel: undefined }, { defaultModel: "other" }, { shareWithAntigravity: false }, { shareWithAntigravity: undefined },
      { antigravityMode: null }, { modelChoices: ["local"] }, { modelChoices: ["local", "local"] }, { modelChoices: [] }, { modelChoices: ["*"] },
      { modelChoices: ["google:gemini-2.5-flash"] }, { modelChoices: ["outside"], defaultModel: "outside", allowedTools: [] },
      { defaultModel: "outside", effort: "ultra" }, { antigravityModel: "example" }, { antigravityChoices: ["outside"] }, { unknown: true }, { model: "local" }]) {
      expect(() => load({ models, definitions: [{ ...role, ...patch }] }), JSON.stringify(patch)).toThrow();
    }
    expect(() => load({ models, definitions: [role] }, { tools: { disallowedTools: ["Read"] } })).toThrow(/blocked tools/u);
    expect(() => load({ models, definitions: { profiles: [role], defaults: { disallowedTools: ["Bash"] } } })).toThrow(/blocked tools/u);
  });
});

describe("all saved role choices", () => {
  const local = { name: "local", model: "google:gemini-2.5-flash" };
  const outside = { name: "outside", model: "@antigravity-cli", antigravityModel: "example-flash", antigravityEfforts: { low: "example-low", high: "example-high" } };
  const all = profile("reviewer", { model: "@choices", modelChoices: "@all", defaultModel: "local", effort: "high" });
  const policy = (models: unknown[], row: Record<string, unknown> = all) => load({ models, definitions: [row] }).subagents!.definitions![0]!.choicePolicy!;

  it("follows all named approvals, including the first external alias, without widening legacy or exact lists", () => {
    const later = { name: "later", model: "google:gemini-2.5-pro" };
    const models = [outside, local, "anthropic:claude-sonnet-4-6", later];
    const original = policy([local]);
    expect(original).toMatchObject({ defaultModel: "local", effort: "high", choices: [{ name: "local", source: "native" }] });
    expect(original).not.toHaveProperty("shareWithAntigravity");
    expect(original).not.toHaveProperty("antigravityMode");
    expect(policy([local, outside])).toMatchObject({ defaultModel: "local", effort: "high", shareWithAntigravity: true, antigravityMode: "auto" });
    expect(policy(models).choices.map(({ name }) => name)).toEqual(["outside", "local", "later"]);
    expect(policy(models, { ...all, modelChoices: ["local"] })).toEqual(original);
    expect(() => policy(models, { ...all, modelChoices: ["local", "outside"] })).toThrow(/require explicit shareWithAntigravity/u);
    const plain = load({ models, definitions: [profile("native", { model: local.name })] }).subagents!;
    expect(plain.models).toHaveLength(3);
    expect(plain.definitions?.[0]).not.toHaveProperty("choicePolicy");
  });

  it("binds the configured default without consuming or granting a named alias", () => {
    const role = { ...all, defaultModel: SUBAGENT_AGENT_DEFAULT };
    const config = load({ definitions: { defaults: { model: local.model, effort: "low", allowedTools: ["Read"] }, profiles: [role] } });
    const grant = config.subagents!.definitions![0]!.choicePolicy!;
    const active = resolveSubagentChoice(grant);
    expect(active).toEqual({ alias: SUBAGENT_AGENT_DEFAULT, source: "native", target: config.runtime.model.reference, effort: "high" });
    expect(config.subagents?.models).toBeUndefined();
    expect(config.subagents?.definitions?.[0]).toMatchObject({ allowedTools: ["Read"] });
    expect(resolveSubagentChoice(grant, { effort: "low" })).toMatchObject({ effort: "low" });
    for (const model of [SUBAGENT_AGENT_DEFAULT, config.runtime.model.reference]) expect(() => resolveSubagentChoice(grant, { model })).toThrow();
    const same = { name: "agent-default", model: config.runtime.model.reference };
    const many = [same, ...Array.from({ length: 30 }, (_, i) => ({ name: `choice-${i}`, model: `google:fixture-${i}` })), outside];
    expect(policy(many, role).choices).toHaveLength(33);
    const mixed = policy([same, outside], { ...role, allowedTools: ["Read"] });
    expect(resolveSubagentChoice(mixed, { model: same.name })).toMatchObject({ alias: same.name, target: active.target });
    expect(resolveSubagentChoice(mixed, { model: "outside" })).toMatchObject({ target: "example-high", source: "antigravity-cli" });
    expect(policy([outside], { ...role, allowedTools: ["Read"], maxTurns: 3 }).choices).toHaveLength(2);
    expect(() => policy([...many, local], role)).toThrow(/found 33/u);
    expect(() => policy([local], { ...role, modelChoices: [local.name] })).toThrow(/requires modelChoices/u);
    expect(() => policy([{ ...local, name: SUBAGENT_AGENT_DEFAULT }], role)).toThrow(/kebab-case/u);
    expect(() => policy([local], { ...role, defaultModel: config.runtime.model.reference })).toThrow(/explicit defaultModel/u);
    const changed = load({ models: [same, outside], definitions: [role] }, { runtime: { model: local.model } });
    const current = changed.subagents!.definitions![0]!.choicePolicy!;
    expect(() => resolveSubagentChoice(mixed, { active, current })).toThrow(/grant or role defaults changed/u);
    expect(() => resolveSubagentChoice(mixed, { active, current, model: "outside" })).toThrow(/grant or role defaults changed/u);
    const named = resolveSubagentChoice(mixed, { model: same.name });
    expect(resolveSubagentChoice(mixed, { active: named, current })).toEqual(named);
    expect(resolveSubagentChoice(current).target).toBe(local.model);
  });

  it("requires a stable default and refuses empty, over-cap or dormant modes and redundant share flags", () => {
    expect(() => policy([local], { ...all, defaultModel: undefined })).toThrow(/explicit defaultModel/u);
    expect(() => policy(["google:gemini-2.5-flash"])).toThrow(/1–32 named approved/u);
    expect(() => policy([outside])).toThrow(/explicit defaultModel/u); // cannot remove the profile default
    for (const choices of [[local], [local, outside]]) for (const shareWithAntigravity of [true, false]) {
      expect(() => policy(choices, { ...all, shareWithAntigravity })).toThrow(/cannot set shareWithAntigravity/u);
    }
    expect(() => policy([local], { ...all, antigravityMode: "read-only" })).toThrow(/Antigravity settings require/u);
    expect(() => policy([local, outside], { ...all, antigravityMode: "invalid" })).toThrow(/Invalid antigravityMode/u);
    expect(() => policy([local, outside], { ...all, defaultModel: "outside", effort: "medium" })).toThrow(/effort is unsupported/u);
    expect(() => policy([outside], { ...all, defaultModel: "outside", allowedTools: ["Read"] })).toThrow(/Only roles with native choices/u);
    expect(policy([outside], { ...all, defaultModel: "outside", antigravityMode: "read-only" })).toMatchObject({ defaultModel: "outside", effort: "high",
      shareWithAntigravity: true, antigravityMode: "read-only", choices: [{ name: "outside", source: "antigravity-cli" }] });
    expect(() => load({ models: [local, outside], definitions: [all] }, { tools: { disallowedTools: ["Read"] } })).toThrow(/blocked tools/u);
    const native = [local, ...Array.from({ length: 31 }, (_, i) => ({ name: `choice-${i}`, model: `google:fixture-${i}` }))];
    expect(policy([...native.slice(1), outside], { ...all, defaultModel: "outside" }).choices).toHaveLength(32);
    expect(() => policy([...native, outside])).toThrow(/found 33/u);
    expect(() => policy([local], { ...all, model: "local" })).toThrow(/require model "@choices"/u);
  });
});
