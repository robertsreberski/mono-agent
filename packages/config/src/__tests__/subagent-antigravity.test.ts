import { describe, expect, it } from "vitest";
import { antigravityChoiceAllows, antigravityChoiceEfforts } from "@mono-agent/contracts";
import { resolveJsonMonoAgentConfig, type ModelRow, type MonoAgentConfigJson, type ProfileRow } from "../index.js";

const cli = { name: "external", harness: "antigravity-cli", model: "example-model" } satisfies ModelRow;
const native = { name: "local", harness: "native", model: "openai:fictional" } satisfies ModelRow;
const profile = { name: "reader", description: "Read code.", prompt: "Read.", models: [cli.name], default: cli.name } satisfies ProfileRow;
const low = "gemini-4-hydrogen-low";
const high = "gemini-4-hydrogen-high";
const mapped = { ...cli, model: "gemini-4-hydrogen", efforts: { low, high } } satisfies ModelRow;
function load(options: object = {}, models: unknown[] = [cli], extra: object = {}, disallowedTools: string[] = []) {
  const subagents = { models, definitions: { version: 2, profiles: [{ ...profile, ...options }] }, ...extra };
  return resolveJsonMonoAgentConfig({ cwd: "/repo", json: {
    runtime: { model: "openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" }, tools: { disallowedTools },
    subagents: subagents as NonNullable<MonoAgentConfigJson["subagents"]>,
  } }).subagents!;
}

describe("Antigravity approvals in the shared inventory", () => {
  it("needs no sharing flag and never constructs a native grant for a CLI-only profile", () => {
    const grant = load({ effort: "high" }).profiles[0]!.grant;
    expect(grant).toEqual({ models: [cli], default: { origin: "alias", alias: cli.name }, access: "read-only", effort: "high" });
    for (const native of [{}, { maxTurns: 2 }, { allowedTools: [] }, { mcpServers: ["docs"] }]) {
      expect(() => load({ native })).toThrow(/requires a native route/);
    }
    expect(() => load({ effort: "ultra" })).toThrow(/effort/);
  });

  it("distinguishes verified, unclassified and mapped IDs without granting the base of a map", () => {
    function selected(model: ModelRow, effort?: string) {
      const row = load(effort === undefined ? {} : { effort }, [model]).profiles[0]!.grant.models[0]!;
      if (row.harness !== "antigravity-cli") throw new Error("Expected CLI grant");
      return row;
    }
    expect(antigravityChoiceEfforts(selected(cli, "medium"))).toBeUndefined();
    expect(antigravityChoiceEfforts(selected({ ...cli, model: high }, "high"))).toEqual(["high"]);
    expect(() => selected({ ...cli, model: high }, "low")).toThrow(/effort/);
    const result = selected(mapped, "low");
    expect(antigravityChoiceAllows(result, mapped.model)).toBe(false);
    expect(antigravityChoiceAllows(result, high)).toBe(true);
    expect(antigravityChoiceEfforts(result)).toEqual(["low", "high"]);
    expect(() => selected(mapped, "medium")).toThrow(/effort/);
    expect(load({}, [mapped, { ...cli, name: "base", model: mapped.model }]).models).toHaveLength(2);
  });

  it("validates map keys, IDs, embedded effort and uniqueness across every exact and mapped approval", () => {
    for (const efforts of [{}, null, [], { ultra: "sample" }, { low: "--model" }, { low: "same", high: "same" }, { high: low }]) {
      expect(() => load({}, [{ ...cli, efforts }])).toThrow(/efforts/);
    }
    for (const model of ["--option", "white space", "long".repeat(40), null]) {
      expect(() => load({}, [{ ...cli, model }])).toThrow(/model/);
    }
    const duplicate = { ...cli, name: "alternate", model: high, visibility: "explicit" };
    for (const rows of [[mapped, duplicate], [duplicate, mapped], [mapped, { ...mapped, name: "another" }], [{ ...cli, model: high }, duplicate]]) {
      expect(() => load({}, rows)).toThrow(/duplicates an approved Antigravity model ID/);
    }
  });

  it("checks agent and shared blocks on every reachable CLI route, even with a native default", () => {
    const mixed = { models: "all", default: "local" };
    for (const tool of ["Write", "Edit", "Bash", "Exec", "WebFetch", "WebSearch"]) {
      expect(load(mixed, [native, cli], {}, [tool]).profiles).toHaveLength(1);
      for (const access of ["edit", "auto", "unrestricted"]) {
        expect(() => load({ ...mixed, access }, [native, cli], {}, [tool])).toThrow(/tools.disallowedTools/);
        expect(() => load({ ...mixed, access }, [native, cli], { denyTools: [tool] })).toThrow(/subagents.denyTools/);
      }
    }
    expect(() => load({}, [cli], { denyTools: ["Read"] })).toThrow(/cannot honor blocked tools Read/);
    expect(load({}, [cli], { denyTools: ["TelegramSendMessage"] }).profiles).toHaveLength(1);
    const hidden = { ...cli, visibility: "explicit" };
    expect(load(mixed, [native, hidden], { denyTools: ["Read"] }).profiles).toHaveLength(1);
    expect(load({ ...mixed, native: { disallowedTools: ["Read"] } }, [native, cli]).profiles).toHaveLength(1);
  });

  it("reads only absolute, unprobed host paths and bounded operator denies", () => {
    const deny = ["read_file(/fictional/private)", "command(git push)"];
    const antigravity = { command: "/opt/example/agy", roots: ["/work/a", "/work/a/"], deny };
    expect(load({}, [cli], { antigravity }).antigravity).toEqual({ ...antigravity, roots: ["/work/a"] });
    expect(() => load({ access: "unrestricted" }, [cli], { antigravity })).toThrow(/cannot honor subagents.antigravity.deny/);
    for (const invalid of [{ command: "agy" }, { roots: ["relative"] }, { roots: [] }, { deny: ["free text"] }, { unknown: true }]) {
      expect(() => load({}, [cli], { antigravity: invalid })).toThrow(/antigravity/);
    }
  });
});
