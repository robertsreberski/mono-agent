import { describe, expect, it } from "vitest";

import { resolveJsonMonoAgentConfig } from "../config.js";

const load = (subagents: unknown, extra: Record<string, unknown> = {}) => resolveJsonMonoAgentConfig({ cwd: "/repo", json: {
  runtime: { model: "openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" }, subagents: subagents as never, ...extra,
} as never });

const models = [{ name: "fable", model: "anthropic:claude-fable-5-1" }, { name: "astra", model: "openai-codex:gpt-6-astra" }];
const profile = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `${name} work.`, prompt: "Do it.", ...extra });

describe("subagents.definitions { defaults, profiles }", () => {
  it("keeps the array form unchanged", () => {
    const array = load({ definitions: [profile("reviewer", { allowedTools: ["Read"] })] }).subagents;
    expect(array?.definitions).toEqual([{ name: "reviewer", description: "reviewer work.", prompt: "Do it.", allowedTools: ["Read"] }]);
    expect(array).not.toHaveProperty("definitionDefaults");
  });

  it("resolves the object form to the same runtime array", () => {
    const asArray = load({ models, definitions: [profile("reviewer", { model: "anthropic:claude-fable-5-1", effort: "high", allowedTools: ["Read", "Bash"] })] }).subagents;
    const asObject = load({ models, definitions: { defaults: { model: "fable", effort: "high", allowedTools: ["Read", "Bash"] }, profiles: [profile("reviewer")] } }).subagents;
    expect(asObject?.definitions).toEqual(asArray?.definitions);
    expect(asObject?.definitionDefaults).toEqual({ model: expect.objectContaining({ reference: "anthropic:claude-fable-5-1" }), effort: "high", allowedTools: ["Read", "Bash"] });
  });

  it("lets own grants, model and servers replace defaults while blocked tools add up", () => {
    const resolved = load({ models, definitions: {
      defaults: { model: "fable", effort: "high", allowedTools: ["Read", "Bash"], disallowedTools: ["Bash"], mcpServers: ["docs"] },
      profiles: [
        profile("researcher", { model: "astra", allowedTools: ["Read", "WebFetch"], disallowedTools: ["WebSearch", "Bash"], mcpServers: [] }),
        profile("reader", { allowedTools: [] }),
        profile("plain"),
      ],
    } }).subagents?.definitions;
    expect(resolved?.[0]).toMatchObject({ model: { reference: "openai-codex:gpt-6-astra" }, effort: "high", allowedTools: ["Read", "WebFetch"], disallowedTools: ["Bash", "WebSearch"], mcpServers: [] });
    // An explicit empty list keeps meaning the read-only default set.
    expect(resolved?.[1]?.allowedTools).toEqual([]);
    expect(resolved?.[1]?.disallowedTools).toEqual(["Bash"]);
    expect(resolved?.[2]).toMatchObject({ allowedTools: ["Read", "Bash"], disallowedTools: ["Bash"], mcpServers: ["docs"] });
  });

  it("never applies saved-profile defaults to inline helpers", () => {
    const resolved = load({ definitions: { defaults: { allowedTools: ["Read", "Bash"] }, profiles: [] }, inline: { enabled: true } }).subagents;
    expect(resolved?.inline).toEqual({ enabled: true });
    expect(resolved?.definitions).toEqual([]);
  });

  it("accepts model choice names in the array form and keeps full and object pins", () => {
    const resolved = load({ models, definitions: [
      profile("a", { model: "fable" }),
      profile("b", { model: "anthropic:claude-fable-5-1" }),
      profile("c", { model: { model: "openai-codex:gpt-5.5" } }),
    ] }).subagents?.definitions;
    expect(resolved?.map((row) => row.model?.reference)).toEqual(["anthropic:claude-fable-5-1", "anthropic:claude-fable-5-1", "openai-codex:gpt-5.5"]);
  });

  it("keeps context1M declarations on object pins in the object form", () => {
    const config = load({ definitions: { profiles: [profile("a", { model: { model: "openai-codex:gpt-6.1-sol", context1M: true } })] } });
    expect(config.runtime.context1MModels).toEqual({ "openai-codex:gpt-6.1-sol": true });
  });

  it.each([
    ["a non-array, non-object definitions value", "nope", /definitions must be an array of profiles or an object/u],
    ["object form without profiles", { defaults: {} }, /definitions\.profiles must be an array/u],
    ["an unknown container key", { profiles: [], extra: true }, /definitions contains unknown field "extra"/u],
    ["an unknown defaults key", { defaults: { prompt: "x" }, profiles: [] }, /definitions\.defaults contains unknown field "prompt"/u],
    ["a defaults wildcard", { defaults: { allowedTools: ["*"] }, profiles: [] }, /definitions\.defaults cannot use the \* wildcard/u],
    ["a defaults Agent grant", { defaults: { allowedTools: ["AgentManage"] }, profiles: [] }, /cannot allow Agent or AgentManage/u],
    ["a defaults object model", { defaults: { model: { model: "anthropic:x" } }, profiles: [] }, /model choice name or a model reference string/u],
    ["an unknown model choice name", { defaults: { model: "missing" }, profiles: [] }, /model `missing` is not a valid runtime model reference or a subagents\.models choice name/u],
    ["an alias in an object pin", { profiles: [profile("a", { model: { model: "fable" } })] }, /model `fable` is not a valid runtime model reference:/u],
    ["a defaults AgentSend grant", { defaults: { allowedTools: ["AgentSend"] }, profiles: [] }, /definitions\.defaults\.allowedTools\[0\] lists AgentSend/u],
    ["a profile AgentSend grant in the object form", { profiles: [profile("a", { allowedTools: ["AgentSend"] })] }, /definitions\.profiles\[0\]\.allowedTools\[0\] lists AgentSend/u],
  ])("rejects %s", (_label, definitions, expected) => {
    expect(() => load({ models, definitions })).toThrow(expected);
  });

  it("rejects an alias in the array form when no model choice has that name", () => {
    expect(() => load({ definitions: [profile("a", { model: "fable" })] })).toThrow(/not a valid runtime model reference or a subagents\.models choice name/u);
  });
});
