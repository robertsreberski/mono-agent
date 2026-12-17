import { describe, expect, it } from "vitest";
import { agent } from "../test/fixtures";
import type { AgentSummary } from "../types";
import {
  effortFullName,
  effortSignalFor,
  knownEffortLevels,
  effortToken,
  flattenCatalogModels,
  resolveSubagentRoute,
  resolveThreadRoute,
  shortModelName,
} from "./route-label";

const SONNET = "anthropic:claude-sonnet-4.5";
const CODEX_SOL = "openai-codex:gpt-5.6-sol";

const richAgent = (): AgentSummary => agent("alpha", {
  label: "Alpha",
  models: [SONNET, CODEX_SOL],
  defaultModel: SONNET,
  defaultEffort: "high",
  modelOptions: {
    [SONNET]: { label: "Claude Sonnet 4.5", reasoning: true, effortLevels: ["medium", "high"] },
    [CODEX_SOL]: { label: "GPT-5.6 Sol", reasoning: true, effortLevels: ["low", "high"] },
  },
});

describe("effortToken", () => {
  it("uses plain-language effort without a badge legend", () => {
    expect(effortToken("low")).toBe("low");
    expect(effortToken("medium")).toBe("medium");
    expect(effortToken("high")).toBe("high");
    expect(effortToken("xhigh")).toBe("xhigh");
    expect(effortToken("max")).toBe("max");
    expect(effortToken("none")).toBe("off");
    expect(effortToken("minimal")).toBe("minimal");
    expect(effortToken("ultra")).toBe("ultra");
  });

  it("keeps unknown efforts readable instead of blanking them", () => {
    expect(effortToken("turbo")).toBe("turbo");
    expect(effortToken("super-turbo-plus")).toBe("super-turbo-plus");
    expect(effortFullName("turbo")).toBe("turbo");
  });
});

describe("model-specific effort signals", () => {
  it("uses only available grades, ordered by effort rather than advertisement order", () => {
    expect(effortSignalFor("high", ["max", "medium", "high"])).toEqual({ levels: ["medium", "high", "max"], filled: 2 });
    expect(effortSignalFor("high", ["low", "medium", "high", "xhigh"])).toEqual({ levels: ["low", "medium", "high", "xhigh"], filled: 3 });
    expect(effortSignalFor("max", ["medium", "high", "max", "max"])?.filled).toBe(3);
  });

  it("uses empty bars for off and one bar for a toggle, not an imaginary graded scale", () => {
    expect(effortSignalFor("none", ["high", "none"])).toEqual({ levels: ["high"], filled: 0 });
    expect(effortSignalFor("high", ["high", "none"])).toEqual({ levels: ["high"], filled: 1 });
    expect(effortSignalFor("none", ["none", "low", "medium", "high"])?.filled).toBe(0);
  });

  it("falls back to exact text when levels or their ordering are unknown", () => {
    expect(effortSignalFor("high", undefined)).toBeUndefined();
    expect(effortSignalFor("high", [])).toBeUndefined();
    expect(effortSignalFor("max", ["low", "high"])).toBeUndefined();
    expect(effortSignalFor("turbo", ["high", "turbo"])).toBeUndefined();
    expect(effortSignalFor("", ["low", "high"])).toBeUndefined();
  });

  it("never fills missing capabilities with the global admission ladder", () => {
    expect(knownEffortLevels("local:unknown", null)).toBeUndefined();
    expect(knownEffortLevels("local:unknown", richAgent())).toBeUndefined();
    expect(knownEffortLevels(SONNET, richAgent())).toEqual(["medium", "high"]);
    expect(knownEffortLevels("local:plain", agent("a", { modelOptions: { "local:plain": { reasoning: false } } }))).toEqual([]);
  });
});

describe("shortModelName", () => {
  it.each([
    ["anthropic:claude-fable-5-2", "Claude Fable 5.2", "Fable 5.2"],
    ["anthropic:claude-haiku-5-5", "Claude Haiku 5.5", "Haiku 5.5"],
    ["openai-codex:gpt-6.1-terra", "GPT-6.1 Terra", "Terra 6.1"],
    ["opencode:muse-ember-1.0", "Muse Ember 1.0", "Muse Ember 1.0"],
    ["opencode:muse-wonder-1.0", "Muse Wonder", "Muse Wonder"],
    ["opencode-go:kimi-k3.1-pro", "Kimi K3.1 Pro", "Kimi K3.1 Pro"],
    ["opencode-go:hy4", "Hy4", "Hy4"],
    ["opencode-go:minimax-m3.1-flash", "MiniMax M3.1 Flash", "MiniMax M3.1 Flash"],
    ["google:gemini-4-neon", "Gemini 4 Neon", "Gemini 4 Neon"],
    ["github-copilot:gemini-4-neon", undefined, "Gemini 4 Neon"],
    ["opencode-go:gemini-4-argon", "Gemini 4 Argon", "Gemini 4 Argon"],
  ])("labels Pi 1.5 %s without confusing model families", (ref, name, expected) => {
    expect(shortModelName(ref, name)).toBe(expected);
    // Without catalog metadata, unknown families retain their exact identity.
    expect(shortModelName(ref)).not.toBe("");
  });
  it("preserves family and version in compact names", () => {
    expect(shortModelName(CODEX_SOL, "GPT-5.6 Sol")).toBe("Sol 5.6");
    expect(shortModelName("openai-codex:gpt-6-astra", "GPT-6 Astra")).toBe("Astra 6");
    expect(shortModelName(SONNET, "Claude Sonnet 4.5")).toBe("Sonnet 4.5");
    expect(shortModelName("anthropic:claude-fable-5", "Claude Fable 5")).toBe("Fable 5");
  });

  it("distinguishes family versions and Codex variants without matching custom names", () => {
    expect(shortModelName("anthropic:claude-sonnet-5")).toBe("Sonnet 5");
    expect(shortModelName("anthropic:claude-sonnet-4-5-20250929")).toBe("Sonnet 4.5");
    expect(shortModelName("openai:gpt-5.1-codex-mini")).toBe("Codex 5.1 mini");
    expect(shortModelName("openai:gpt-5.1-codex-max")).toBe("Codex 5.1 max");
    expect(shortModelName("local:my-sonnet-finetune")).toBe("my-sonnet-finetune");
    expect(shortModelName("ollama:qwen3:8b")).toBe("qwen3:8b");
    expect(shortModelName("openrouter:anthropic/claude-sonnet-4.5")).toBe("Sonnet 4.5");
  });

  it("keeps materially distinct Muse versions apart in the short word", () => {
    expect(shortModelName("pi:muse-spark-1.3", "Muse Spark 1.3")).toBe("Muse 1.3");
    expect(shortModelName("pi:muse-spark-2.0", "Muse Spark 2.0")).toBe("Muse 2.0");
  });

  it("reads the id leaf when no display name is known", () => {
    expect(shortModelName("anthropic:claude-opus-4.1")).toBe("Opus 4.1");
    expect(shortModelName("some-provider:my-custom-model-7")).toBe("my-custom-model-7");
  });

  it("leaves truncation to CSS without discarding unknown identity", () => {
    const long = "provider:a-very-long-custom-model-name-with-version-9";
    const route = resolveThreadRoute(
      { runModel: long, runEffort: "high", sourceId: "alpha" },
      richAgent(),
    );
    expect(route.modelShort).toBe("a-very-long-custom-model-name-with-version-9");
    expect(route.label).toContain(long);
    expect(route.title).toContain(long);
  });
});

describe("resolveThreadRoute", () => {
  it("resolves null overrides to the agent's config defaults", () => {
    const route = resolveThreadRoute(
      { runModel: null, runEffort: null, sourceId: "alpha" },
      richAgent(),
    );
    expect(route.model).toBe(SONNET);
    expect(route.effort).toBe("high");
    expect(route.modelShort).toBe("Sonnet 4.5");
    expect(route.effortShort).toBe("high");
    expect(route.modelProvenance).toBe("inherited");
    expect(route.effortProvenance).toBe("inherited");
    expect(route.label).toContain("Claude Sonnet 4.5 (anthropic:claude-sonnet-4.5)");
    expect(route.label).toContain("High");
    expect(route.label).toContain("inherited agent defaults");
  });

  it("ignores web-new-thread draft defaults: null inherits config, not runSettings.effective", () => {
    const drafty = agent("alpha", {
      models: [SONNET],
      defaultModel: SONNET,
      defaultEffort: "high",
      modelOptions: {
        [SONNET]: { label: "Claude Sonnet 4.5", reasoning: true, effortLevels: ["medium", "high"] },
      },
      // What a fresh composer draft would offer; an existing conversation with
      // no overrides must not follow it.
      runSettings: {
        config: { model: SONNET, effort: "high" },
        override: null,
        effective: { model: CODEX_SOL, modelSource: "config", effort: "low", effortSource: "config" },
      },
    });
    const route = resolveThreadRoute(
      { runModel: null, runEffort: null, sourceId: "alpha" },
      drafty,
    );
    expect(route.model).toBe(SONNET);
    expect(route.effort).toBe("high");
  });

  it("applies per-field overrides independently", () => {
    const agentSummary = richAgent();
    const modelOnly = resolveThreadRoute(
      { runModel: CODEX_SOL, runEffort: null, sourceId: "alpha" },
      agentSummary,
    );
    // The effort is inherited FOR the override model, not the old default's.
    expect(modelOnly.model).toBe(CODEX_SOL);
    expect(modelOnly.modelProvenance).toBe("override");
    expect(modelOnly.effort).toBe("high");
    expect(modelOnly.effortProvenance).toBe("inherited");
    expect(modelOnly.label).toContain("conversation override");

    const effortOnly = resolveThreadRoute(
      { runModel: null, runEffort: "medium", sourceId: "alpha" },
      agentSummary,
    );
    expect(effortOnly.model).toBe(SONNET);
    expect(effortOnly.modelProvenance).toBe("inherited");
    expect(effortOnly.effort).toBe("medium");
    expect(effortOnly.effortProvenance).toBe("override");
  });

  it("uses each thread's own agent, never a fleet-wide selected one", () => {
    const beta = agent("beta", {
      label: "Beta",
      models: ["beta:model-one"],
      defaultModel: "beta:model-one",
      defaultEffort: "low",
    });
    const route = resolveThreadRoute(
      { runModel: null, runEffort: null, sourceId: "beta" },
      beta,
    );
    expect(route.model).toBe("beta:model-one");
    expect(route.effort).toBe("low");
  });

  it("admits an unknown effort honestly instead of inventing one", () => {
    // The shared rule keeps the primary's effort unconditionally, so the
    // no-grade path needs a non-primary route: an override to a model whose
    // advertisement takes no grade inherits no effort.
    const noGrades = agent("alpha", {
      models: [SONNET, "local:plain"],
      defaultModel: SONNET,
      defaultEffort: "high",
      modelOptions: {
        [SONNET]: { label: "Claude Sonnet 4.5", reasoning: true, effortLevels: ["medium", "high"] },
        "local:plain": { reasoning: false },
      },
    });
    const route = resolveThreadRoute(
      { runModel: "local:plain", runEffort: null, sourceId: "alpha" },
      noGrades,
    );
    expect(route.model).toBe("local:plain");
    expect(route.effort).toBe("");
    expect(route.effortShort).toBe("—");
    expect(route.label).toContain("effort not reported");
  });

  it("says the agent is unavailable rather than dropping the override", () => {
    const route = resolveThreadRoute(
      { runModel: CODEX_SOL, runEffort: "high", sourceId: "gone" },
      null,
    );
    expect(route.model).toBe(CODEX_SOL);
    expect(route.effort).toBe("high");
    expect(route.agentMissing).toBe(true);
    expect(route.label).toContain("agent unavailable");
  });

  it("reports nothing made up when there is no agent and no override", () => {
    const route = resolveThreadRoute(
      { runModel: null, runEffort: null, sourceId: "gone" },
      null,
    );
    expect(route.model).toBe("");
    expect(route.effort).toBe("");
    expect(route.modelShort).toBe("—");
    expect(route.effortShort).toBe("—");
    expect(route.label).toContain("no route reported");
  });

  it("reads display names and effort admission from the loaded catalog", () => {
    const bare = agent("alpha", {
      models: [SONNET],
      defaultModel: SONNET,
      defaultEffort: "high",
    });
    const catalogModels = {
      anthropic: [{
        id: "claude-fable-5",
        name: "Claude Fable 5",
        provider: "anthropic",
        providerLabel: "Anthropic",
        reasoning: true as const,
        effortLevels: ["low", "high"] as const,
      }],
    };
    const route = resolveThreadRoute(
      { runModel: "anthropic:claude-fable-5", runEffort: null, sourceId: "alpha" },
      bare,
      catalogModels,
    );
    expect(route.modelShort).toBe("Fable 5");
    expect(route.effort).toBe("high");
    expect(route.label).toContain("Claude Fable 5 (anthropic:claude-fable-5)");
  });
});

describe("flattenCatalogModels", () => {
  it("projects provider states to what the effort helpers read", () => {
    expect(flattenCatalogModels(undefined)).toBeUndefined();
    expect(flattenCatalogModels({ anthropic: { models: [] } }))
      .toEqual({ anthropic: [] });
  });
});

describe("resolveSubagentRoute", () => {
  const completed = (attribution: Parameters<typeof resolveSubagentRoute>[0]) =>
    resolveSubagentRoute(attribution, "complete");

  it("prefers executed, then attempted, then requested", () => {
    expect(completed({
      requested: { model: "primary", effort: "low" },
      attempted: { model: "middle", effort: "medium" },
      executed: { model: CODEX_SOL, effort: "high" },
      disposition: "requested",
      transitions: [],
      retries: [],
    })).toMatchObject({ kind: "executed", modelShort: "Sol 5.6", effortShort: "high" });

    expect(completed({
      requested: { model: "primary", effort: "low" },
      attempted: { model: SONNET, effort: "medium" },
      disposition: "requested",
      transitions: [],
      retries: [],
    })).toMatchObject({ kind: "attempted", modelShort: "Sonnet 4.5", effortShort: "medium" });

    const requestedOnly = completed({
      requested: { model: SONNET, effort: "medium" },
      disposition: "requested",
      transitions: [],
      retries: [],
    });
    expect(requestedOnly).toMatchObject({ kind: "requested", modelShort: "Sonnet 4.5" });
    expect(requestedOnly?.isRequestedOnly).toBe(true);
    expect(requestedOnly?.label).not.toContain("Ran with");
    expect(requestedOnly?.label).toContain("requested, not a confirmed run");
  });

  it("shows the effective effort while keeping the requested one in the detail", () => {
    const route = completed({
      requested: { model: "primary", effort: "high" },
      executed: { model: "fallback", effort: "xhigh", effectiveEffort: "max" },
      disposition: "fallback",
      transitions: [{ from: "primary", to: "fallback", reason: "overloaded" }],
      retries: [],
    });
    expect(route).toMatchObject({ kind: "executed", effortShort: "max", isFallback: true });
    expect(route?.label).toContain("Fallback");
    expect(route?.label).toContain("requested High");
    expect(route?.label).toContain("effective Max");
  });

  it("names running work as running, never as already ran", () => {
    const route = resolveSubagentRoute({
      requested: { model: SONNET, effort: "high" },
      disposition: "requested",
      transitions: [],
      retries: [],
    }, "running");
    expect(route?.label).toContain("Requested");
    expect(route?.label).not.toMatch(/Running with|Ran with/u);
  });

  it("renders no badge for attribution-free records", () => {
    expect(completed(undefined)).toBeUndefined();
  });

  describe("an Antigravity turn", () => {
    const external = (model: string, effort?: string, status: "complete" | "running" = "complete") => resolveSubagentRoute({
      requested: { model, ...(effort === undefined ? {} : { effort }) }, disposition: "unknown", transitions: [], retries: [],
    }, status, agent("atlas", { efforts: ["minimal", "low", "medium", "high"] }), undefined, "antigravity-cli");

    it("reads a verified family's readable name and its own effort scale, with or without the provider prefix or a variant ID", () => {
      for (const [model, effort] of [["gemini-4-hydrogen", "low"], ["antigravity-cli:gemini-4-hydrogen", "low"], ["gemini-4-hydrogen-low", undefined], ["antigravity-cli:gemini-4-hydrogen-low", "low"]] as const) {
        const route = external(model, effort)!;
        expect(route).toMatchObject({ modelShort: "Gemini 4 Hydrogen", effortShort: "low", isRequestedOnly: true });
        // Hydrogen's verified efforts, lowest first: one of four bars, not the parent's native ladder.
        expect(route.effortSignal).toEqual({ levels: ["low", "medium", "high", "xhigh"], filled: 1 });
        expect(route.label).toBe("Subagent route: Requested Gemini 4 Hydrogen (gemini-4-hydrogen" + (model.endsWith("-low") ? "-low" : "") + ") · Low — requested, not a confirmed run");
      }
      expect(external("gemini-4-hydrogen", "xhigh")!.effortSignal).toEqual({ levels: ["low", "medium", "high", "xhigh"], filled: 4 });
    });

    it("keeps any other model's exact ID and never invents a scale, a name or an unreported effort", () => {
      const route = external("example-model-1", "high")!;
      expect(route).toMatchObject({ modelShort: "example-model-1", effortShort: "high" });
      expect(route.effortSignal).toBeUndefined();
      const bare = external("antigravity-cli:example-model-1")!;
      expect(bare).toMatchObject({ modelShort: "example-model-1", effortShort: "—" });
      expect(bare.effortSignal).toBeUndefined();
      // An effort the family doesn't support stays text, not a guessed bar.
      expect(external("gemini-4-hydrogen", "max")!.effortSignal).toBeUndefined();
    });

    it("leaves native routes on the agent's own scale", () => {
      const native = resolveSubagentRoute({ requested: { model: "gemini-4-hydrogen", effort: "low" }, disposition: "unknown", transitions: [], retries: [] },
        "complete", agent("atlas", { efforts: ["minimal", "low", "medium", "high"] }));
      expect(native!.effortSignal).toEqual({ levels: ["minimal", "low", "medium", "high"], filled: 2 });
    });
  });

  it("stays honest when the runtime reported almost nothing", () => {
    const route = completed({
      requested: {},
      disposition: "unknown",
      transitions: [],
      retries: [],
    });
    expect(route).toMatchObject({ kind: "none", modelShort: "—", effortShort: "—" });
  });
});
