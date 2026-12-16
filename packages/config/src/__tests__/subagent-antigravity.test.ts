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
  it("resolves the route, mode, model, rates and effort without a runtime model", () => {
    const definitions = load({ models: [{ name: "fable", model: "google:gemini-2.5-pro" }], definitions: [cli({
      antigravityModel: "example-model-1", antigravityMode: "accept-edits", antigravityRates: "fable", effort: "high", timeoutMs: 60_000,
    })] }).subagents?.definitions;
    expect(definitions?.[0]).toEqual({ name: "builder", description: "builder work.", prompt: "Do it.", effort: "high", timeoutMs: 60_000,
      antigravity: { model: "example-model-1", mode: "accept-edits", rates: expect.objectContaining({ reference: "google:gemini-2.5-pro" }) } });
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
      { name: "hydrogen-low", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)", default: true },
      { name: "hydrogen-medium", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "gemini-4-hydrogen-medium" },
      { name: "example", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1", antigravityRates: "fable" }];
    const config = load({ models, definitions: [cli(), profile("narrow", { model: ANTIGRAVITY_CLI_ROUTE, antigravityChoices: ["hydrogen-medium", "example"], antigravityDefault: "example", effort: "high" }),
      profile("plain", { model: "fable" })] }).subagents!;
    // CLI choices never become built-in aliases.
    expect(config.models).toEqual([{ name: "fable", model: expect.objectContaining({ reference: "google:gemini-2.5-pro" }) }]);
    expect(config.antigravityChoices?.map((choice) => choice.name)).toEqual(["hydrogen-low", "hydrogen-medium", "example"]);
    expect(config.definitions?.[0]?.antigravity).toEqual({ mode: "auto", model: "gemini-4-hydrogen-low", choices: [
      { name: "hydrogen-low", model: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (low)" }, { name: "hydrogen-medium", model: "gemini-4-hydrogen-medium" },
      { name: "example", model: "example-model-1", rates: expect.objectContaining({ reference: "google:gemini-2.5-pro" }) }] });
    expect(config.definitions?.[1]?.antigravity).toMatchObject({ model: "example-model-1", choices: [{ name: "hydrogen-medium" }, { name: "example" }] });
    // No crossover, no ambiguity, no in-use removal, no conflicting effort.
    expect(() => load({ models, definitions: [profile("plain", { model: "hydrogen-low" })] })).toThrow(/is an Antigravity CLI model choice/u);
    expect(() => load({ models, definitions: [cli({ antigravityChoices: ["missing"] })] })).toThrow(/not an Antigravity model choice/u);
    expect(() => load({ models, definitions: [cli({ antigravityChoices: ["fable"] })] })).toThrow(/not an Antigravity model choice/u);
    expect(() => load({ models, definitions: [cli({ antigravityDefault: "example", antigravityChoices: ["hydrogen-low"] })] })).toThrow(/antigravityDefault/u);
    expect(() => load({ models, definitions: [cli({ antigravityModel: "example-model-1", antigravityChoices: ["example"] })] })).toThrow(/pins antigravityModel/u);
    expect(() => load({ models, definitions: [cli({ antigravityRates: "fable" })] })).toThrow(/on each Antigravity model choice/u);
    expect(() => load({ models, definitions: [cli({ effort: "high" })] })).toThrow(/conflicts with its default Antigravity model gemini-4-hydrogen-low/u);
    expect(() => load({ models: models.map(({ default: _default, ...choice }: Record<string, unknown>) => choice), definitions: [cli()] })).toThrow(/none is its default/u);
    expect(() => load({ models: [...models, { name: "again", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1" }] })).toThrow(/duplicate Antigravity model ID/u);
    expect(() => load({ models: [{ name: "bad", model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "x", label: "evil\u0007" }] })).toThrow(/label/u);
    expect(() => load({ models: [{ model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: "example-model-1" }] })).toThrow(/needs one/u);
    // At most 32 Antigravity CLI choices, so an inheriting profile never holds more than a persistent instance keeps.
    const many = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `cli-${i}`, model: ANTIGRAVITY_CLI_ROUTE, antigravityModel: `example-model-${i}`, ...(i === 0 ? { default: true } : {}) }));
    expect(load({ models: many(32), definitions: [cli()] }).subagents?.definitions?.[0]?.antigravity?.choices).toHaveLength(32);
    expect(() => load({ models: many(33), definitions: [cli()] })).toThrow(/more than 32 Antigravity CLI choices/u);
    // The single pin keeps working alongside shared choices.
    expect(load({ models, definitions: [cli({ antigravityModel: "other-model", antigravityRates: "fable" })] }).subagents?.definitions?.[0]?.antigravity)
      .toEqual({ mode: "auto", model: "other-model", rates: expect.objectContaining({ reference: "google:gemini-2.5-pro" }) });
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
