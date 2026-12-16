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
    expect(definitions?.[0]).toEqual({ name: "builder", description: "builder work.", prompt: "Do it.", antigravity: { mode: "default" } });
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
    expect(() => load({ definitions: [cli({ antigravityMode: "auto" })] })).toThrow(/antigravityMode/u);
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

  it("reads only absolute, unprobed agent-wide settings", () => {
    expect(load({ antigravity: { command: "/opt/example/agy", roots: ["/work/a", "/work/a/"] } }).subagents?.antigravity)
      .toEqual({ command: "/opt/example/agy", roots: ["/work/a"] });
    expect(() => load({ antigravity: { command: "agy" } })).toThrow(/absolute/u);
    expect(() => load({ antigravity: { roots: [] } })).toThrow(/non-empty/u);
    expect(() => load({ antigravity: { args: ["-x"] } })).toThrow(/unknown field "args"/u);
  });
});
