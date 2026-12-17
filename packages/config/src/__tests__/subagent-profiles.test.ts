import { describe, expect, it } from "vitest";
import {
  resolveJsonMonoAgentConfig, sharedNativeSubagentModels, subagentProviderRoutes,
  type ModelRow, type MonoAgentConfigJson, type ProfileRow,
} from "../index.js";

const native = { name: "review", harness: "native", model: "anthropic:fictional", label: "Review" } satisfies ModelRow;
const cli = { name: "nova", harness: "antigravity-cli", model: "example-nova" } satisfies ModelRow;
const pin = { ...native, name: "pin", model: "anthropic:private", visibility: "explicit" } satisfies ModelRow;
const profile = { name: "reader", description: "Read code.", prompt: "Read." } satisfies ProfileRow;
const checked = (profiles: readonly unknown[], extra: object = {}) => ({ definitions: { version: 2, profiles }, ...extra });
const load = (subagents: unknown, extra: object = {}) => resolveJsonMonoAgentConfig({ cwd: "/repo", json: {
  runtime: { model: "openai-codex:gpt-5.5" }, context: { identityPath: "IDENTITY.md" },
  subagents: subagents as NonNullable<MonoAgentConfigJson["subagents"]>, ...extra,
} }).subagents!;
const one = (options: object) => load(checked([{ ...profile, ...options }], { models: [native, cli, pin] })).profiles[0]!.grant;

describe("subagent profiles v2", () => {
  it("keeps defaults, empty lists and singletons distinct from explicit all-mode", () => {
    expect(load(checked([]))).toEqual({ models: [], profiles: [], denyTools: [] });
    const omitted = one({});
    expect(omitted).toMatchObject({ models: [], default: { origin: "parent" }, access: "read-only" });
    expect(one({ models: [], default: "parent" })).toEqual(omitted);
    expect(one({ models: ["nova"] })).toMatchObject({ default: { origin: "parent" }, native: { mcpServers: [] } });
    expect(load(checked([{ ...profile, models: "all" }])).profiles[0]).toMatchObject({ selection: "all", grant: { models: [] } });
    expect(one({ models: ["pin"], default: "pin" }).default).toEqual({ origin: "alias", alias: "pin" });
  });

  it("expands only shared approvals in inventory order and never shares an explicit pin with helpers", () => {
    const profiles = [
      { ...profile, models: "all", default: "review" },
      { ...profile, name: "private", models: ["pin", "review"], default: "pin" },
    ];
    const original = load(checked(profiles, { models: [native, pin] }));
    const added = load(checked(profiles, { models: [cli, native, pin, { ...cli, name: "extra", model: "other", visibility: "explicit" }] }));
    expect(original.profiles[0]!.grant.models.map((row) => row.name)).toEqual(["review"]);
    expect(added.profiles[0]!.grant.models.map((row) => row.name)).toEqual(["nova", "review"]);
    expect(added.profiles[1]!.grant.models.map((row) => row.name)).toEqual(["pin", "review"]);
    expect(sharedNativeSubagentModels(added).map((row) => row.name)).toEqual(["review"]);
    expect(subagentProviderRoutes(added).map((row) => row.path)).toEqual(["subagents.models[1].model", "subagents.models[2].model"]);
  });

  it("uses presets unless an explicit list narrows the level, including an empty override", () => {
    const read = ["Read", "Glob", "Grep", "WebFetch", "WebSearch"];
    const edit = [...read, "Write", "Edit"];
    expect(one({}).native?.allowedTools).toEqual(read);
    expect(one({ access: "edit" }).native?.allowedTools).toEqual(edit);
    for (const access of ["auto", "unrestricted"]) expect(one({ access }).native?.allowedTools).toEqual([...edit, "Bash", "Exec"]);
    expect(one({ access: "unrestricted", native: { allowedTools: ["NodeRepl"] } }).native?.allowedTools).toEqual(["NodeRepl"]);
    expect(one({ access: "edit", native: { allowedTools: [] } }).native?.allowedTools).toEqual([]);
    expect(one({ models: "all", access: "auto", native: { allowedTools: read } }).native?.allowedTools).toEqual(read);
  });

  it("accumulates mandatory blocks without importing the inline ceiling or granting MCP implicitly", () => {
    const config = load(checked([{
      ...profile, native: { allowedTools: ["Read", "Glob"], disallowedTools: ["Grep"], mcpServers: ["docs"], maxTurns: 400 },
    }], { denyTools: ["Glob"], inline: { allowedTools: ["Glob"] } }), { tools: { disallowedTools: ["Read"] } });
    const grant = config.profiles[0]!.grant.native;
    expect(grant).toMatchObject({ allowedTools: ["Read", "Glob"], mcpServers: ["docs"], maxTurns: 400 });
    expect(grant?.disallowedTools).toEqual(expect.arrayContaining(["Agent", "AgentManage", "AskUser", "Glob", "Read", "Grep"]));
    expect(config.inline).toEqual({ allowedTools: ["Glob"] });
    expect(one({}).native?.mcpServers).toEqual([]);
  });

  it.each([
    [{ name: undefined }, /name must be lowercase/], [{ name: "Bad" }, /name must be lowercase/], [{ name: "review" }, /collides/],
    [{ name: "general-purpose" }, /collides/], [{ description: "  " }, /description/], [{ prompt: "" }, /prompt/],
    [{ promptPath: "" }, /exactly one/], [{ promptPath: "p" }, /exactly one/], [{ other: true }, /unknown field/],
    [{ models: ["missing"] }, /approved model/], [{ models: ["review", "review"] }, /duplicate alias/],
    [{ models: "review" }, /array of aliases/], [{ models: ["parent"] }, /approved model/], [{ models: null }, /array of aliases/],
    [{ default: "agent" }, /selected alias/], [{ default: "nova", models: [] }, /selected alias/],
    [{ default: "pin", models: "all" }, /selected alias/], [{ default: null }, /selected alias/],
    [{ access: "accept-edits" }, /access/], [{ access: null }, /access/], [{ effort: false }, /effort/], [{ effort: "" }, /effort/],
    [{ native: null }, /native/], [{ native: { key: true } }, /unknown field/], [{ native: { maxTurns: 401 } }, /maxTurns/],
    [{ native: { maxTurns: 0 } }, /maxTurns/], [{ native: { mcpServers: ["*"] } }, /MCP server/],
    [{ native: { allowedTools: ["Write"] } }, /read-only/], [{ access: "edit", native: { allowedTools: ["Exec"] } }, /edit access/],
    [{ access: "auto", native: { allowedTools: ["NodeRepl"] } }, /auto access/],
    [{ access: "unrestricted", native: { allowedTools: ["Unknown"] } }, /unrestricted access/],
    [{ access: "unrestricted", native: { allowedTools: ["AskParent"] } }, /unrestricted access/],
    [{ native: { allowedTools: ["*"] } }, /wildcard/], [{ native: { allowedTools: ["Agent"] } }, /never spawn/],
    [{ native: { allowedTools: ["AgentManage"] } }, /never spawn/], [{ native: { allowedTools: ["AgentSend"] } }, /renamed to AgentManage/],
    [{ native: { disallowedTools: ["AgentSend"] } }, /renamed to AgentManage/],
  ] as const)("rejects invalid profile %j", (options, expected) => {
    expect(() => one(options)).toThrow(expected);
  });

  it("rejects profile and envelope shape errors even with delegation disabled", () => {
    const { prompt: _prompt, ...withoutPrompt } = profile;
    expect(() => load(checked([withoutPrompt]))).toThrow(/exactly one/);
    expect(() => load(checked([profile, profile]))).toThrow(/duplicate profile/);
    expect(() => load({ definitions: { version: 2 } })).toThrow(/profiles must be an array/);
    expect(() => load({ definitions: { version: 2, profiles: [], typo: 1 } })).toThrow(/unknown field/);
    expect(() => load(checked([], { unknown: true }))).toThrow(/unknown field/);
    expect(() => load(checked([], { inline: { unknown: true } }))).toThrow(/unknown field/);
    expect(() => load(checked([], { denyTools: ["AgentSend"] }))).toThrow(/denyTools\[0\] lists AgentSend/);
  });

  it.each([
    [{}, /models must be an array/], [[null], /must be an object/], [[{ ...native, model: "invalid" }], /not a valid runtime model reference/],
    [[{ ...native, name: "Bad:name" }], /lowercase/], [[{ ...native, name: "a".repeat(41) }], /1-40/],
    [[{ ...native, typo: true }], /unknown field/], [[{ ...native, visibility: "public" }], /visibility/],
    [[{ ...native, label: "  " }], /label/], [[{ ...native, label: "a".repeat(81) }], /label/], [[{ ...native, label: "a\u0007" }], /label/],
    [[native, { ...pin, model: `pi:${native.model}` }], /duplicate model reference/],
    [[native, { ...cli, name: native.name }], /duplicate model name/], [[{ ...native, harness: "other" }], /harness/],
    [[{ ...native, efforts: {} }], /efforts/], [[{ ...cli, context1M: false }], /context1M/],
  ] as const)("rejects invalid inventory %j", (models, expected) => {
    expect(() => load(checked([], { models }))).toThrow(expected);
  });

  it("reserves aliases and bounds the combined inventory", () => {
    for (const name of ["agent", "parent", "all", "general-purpose"]) {
      expect(() => load(checked([], { models: [{ ...native, name }] }))).toThrow(/reserved/);
    }
    const models = Array.from({ length: 31 }, (_, i) => ({ ...cli, name: `choice-${i}`, model: `model-${i}` }));
    expect(load(checked([], { models: [native, ...models] })).models).toHaveLength(32);
    expect(() => load(checked([], { models: [native, pin, ...models] }))).toThrow(/at most 32/);
  });

  it("uses provider effort metadata when a native default is locally known", () => {
    const local = { ...native, model: "fictional:sample" };
    const providers = { fictional: { type: "openai_compat", baseUrl: "http://127.0.0.1:9000/v1", models: [
      { name: "sample", capabilities: { reasoning: true, reasoning_mode: "effort", reasoning_levels: ["low", "high"] } },
    ] } };
    const configured = (effort: string) => load(checked([{ ...profile, models: "all", default: local.name, effort }], { models: [local] }), { providers });
    expect(configured("high").profiles[0]!.grant.effort).toBe("high");
    expect(() => configured("max")).toThrow(/not supported by the default native model/);
  });
});
