import { describe, expect, it } from "vitest";

import { resolveJsonMonoAgentConfig } from "../config.js";
import { redactMonoAgentConfig } from "../redact.js";
import { buildMonoAgentConfigView } from "../config-view.js";
import type { ConfigViewSection } from "../view/types.js";
import type { MonoAgentConfigJson } from "../json-types.js";

function buildView(json: MonoAgentConfigJson): readonly ConfigViewSection[] {
  const complete: MonoAgentConfigJson = {
    ...json,
    runtime: { model: "pi:ollama:qwen3:8b", ...json.runtime },
    context: { identityPath: "/repo/IDENTITY.md", ...json.context },
  };
  const config = resolveJsonMonoAgentConfig({ cwd: "/repo", json: complete });
  return buildMonoAgentConfigView({ redacted: redactMonoAgentConfig(config), json: complete });
}

function field(sections: readonly ConfigViewSection[], id: string) {
  const found = sections.flatMap((section) => section.fields).find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`field ${id} not found`);
  return found;
}

describe("buildMonoAgentConfigView", () => {
  it("emits every core section", () => {
    expect(buildView({}).map((section) => section.id)).toEqual([
      "agent", "runtime", "concurrency", "context", "memory", "tools",
      "sandbox", "artifacts", "traceability", "providers",
    ]);
  });

  it("reports only JSON and default provenance for core fields", () => {
    const sections = buildView({ runtime: { maxTurns: 7 } });
    expect(field(sections, "runtime.maxTurns")).toMatchObject({ value: "7", source: "json" });
    expect(field(sections, "runtime.effort")).toMatchObject({ source: "default" });
    expect(new Set(sections.flatMap((section) => section.fields).map((entry) => entry.source)))
      .toEqual(new Set(["json", "default"]));
  });

  it("shows the requested trigger default without inventing a model-specific summary target", () => {
    const trigger = "runtime.compaction.triggerRatio";
    const summary = "runtime.compaction.summaryMaxTokens";
    expect(field(buildView({}), trigger)).toMatchObject({ value: "0.95", source: "default" });
    expect(field(buildView({}), summary)).toMatchObject({ value: "adaptive by model", source: "default" });
    const explicit = buildView({ runtime: { compaction: { triggerRatio: 0.9, summaryMaxTokens: 7000 } } });
    expect(field(explicit, trigger)).toMatchObject({ value: "0.9", source: "json" });
    expect(field(explicit, summary)).toMatchObject({ value: "7000", source: "json" });
  });

  it("shows the absolute compaction ceiling default, override and opt-out", () => {
    expect(field(buildView({}), "runtime.compaction.maxInputTokens")).toMatchObject({ value: "400000", source: "default" });
    expect(field(buildView({ runtime: { compaction: { maxInputTokens: 300_000 } } }), "runtime.compaction.maxInputTokens"))
      .toMatchObject({ value: "300000", source: "json" });
    expect(field(buildView({ runtime: { compaction: { maxInputTokens: 0 } } }), "runtime.compaction.maxInputTokens"))
      .toMatchObject({ value: "disabled", source: "json" });
    expect(field(buildView({ runtime: { compaction: { maxInputTokens: 400_000 } } }), "runtime.compaction.maxInputTokens"))
      .toMatchObject({ source: "json", restatesDefault: true });
  });

  it("shows the numeric conversation outage budget and JSON provenance even when retries are disabled", () => {
    const id = "providers.piNative.requestRetryBudgetMs";
    expect(field(buildView({}), id)).toEqual({ id, label: "Pi request outage budget (ms)", value: "120000", source: "default" });
    expect(field(buildView({ providers: { piNative: { piMaxRetries: 0 } } }), id))
      .toMatchObject({ value: "120000", source: "default" });
    for (const requestRetryBudgetMs of [0, 120_000, 180_000]) {
      expect(field(buildView({ providers: { piNative: { piMaxRetries: 0, requestRetryBudgetMs } } }), id))
        .toEqual({ id, label: "Pi request outage budget (ms)", value: String(requestRetryBudgetMs), source: "json" });
    }
  });

  it("marks JSON values that restate a default", () => {
    expect(field(buildView({ traceability: { heartbeatMs: 10_000 } }), "traceability.heartbeatMs"))
      .toMatchObject({ source: "json", restatesDefault: true });
  });

  it("shows an explicit agent-browser command as authored, not as the unset default", () => {
    const id = "tools.web.fetch.browserCommand";
    const label = "Web browser command";
    expect(field(buildView({}), id)).toEqual({ id, label, value: "agent-browser", source: "default" });
    expect(field(buildView({ tools: { web: { fetch: { browserCommand: "agent-browser" } } } }), id))
      .toEqual({ id, label, value: "agent-browser", source: "json" });
    expect(field(buildView({ tools: { web: { fetch: { browserCommand: "" } } } }), id))
      .toEqual({ id, label, value: "agent-browser", source: "json" });
  });

  it("shows an explicitly selected classifier model without inventing an unset default", () => {
    const memory = { mode: "bujo" as const, path: "/repo/memory", writeMode: "capture" as const,
      embeddings: { provider: "ollama" as const, model: "nomic-embed-text" },
      llm: { provider: "agent-host" as const, model: "openai-codex:gpt-5.5" } };
    expect(buildView({ memory }).flatMap((section) => section.fields).some((entry) => entry.id === "memory.capture.reconcileModel"))
      .toBe(false);
    expect(field(buildView({ memory: { ...memory, capture: { cron: false } } }),
      "memory.capture.cron")).toMatchObject({ value: "false", source: "json" });
    expect(field(buildView({ memory: { ...memory, capture: { webhook: false } } }),
      "memory.capture.webhook")).toMatchObject({ value: "false", source: "json" });
    expect(field(buildView({ memory: { ...memory, capture: { reconcileModel: "openai-codex:gpt-5.6-terra" } } }),
      "memory.capture.reconcileModel")).toMatchObject({ value: "openai-codex:gpt-5.6-terra", source: "json" });
  });

  it("shows the configured recall model and the provenance of its limits", () => {
    const memory = { mode: "bujo" as const, path: "/repo/memory",
      embeddings: { provider: "ollama" as const, model: "nomic-embed-text" },
      llm: { provider: "ollama" as const, model: "gemma4:4b" } };
    expect(buildView({ memory }).flatMap((section) => section.fields).some(({ id }) => id.startsWith("memory.recall.filter.")))
      .toBe(false);
    const model = "openai-codex:gpt-5.6-terra";
    const sections = buildView({ memory: { ...memory, recall: { filter: { model, effort: "low" } } } });
    expect(field(sections, "memory.recall.filter.model")).toMatchObject({ value: model, source: "json" });
    expect(field(sections, "memory.recall.filter.effort")).toMatchObject({ value: "low", source: "json" });
    expect(field(sections, "memory.recall.filter.timeoutMs")).toMatchObject({ value: "3000", source: "default" });
  });

  it("flags an inline core secret with a usable apiKeyEnv reference", () => {
    const sections = buildView({
      memory: {
        mode: "journal",
        path: "/repo/memory",
        embeddings: { provider: "openai", model: "text-embedding-3-small", apiKey: "secret" },
      },
    });
    expect(findJsonSecretConfigWarnings(sections)).toEqual([
      "[WARN] memory.embeddings.apiKey is a secret read from mono-agent.config.json — put it in an environment variable of your choice and set memory.embeddings.apiKeyEnv in JSON to that variable's name.",
    ]);
    expect(field(sections, "memory.embeddings.apiKey")).toMatchObject({ value: "set", redacted: true });
  });

  it("keeps removed JSON warnings but silently ignores stale env names", () => {
    expect(findRemovedConfigWarnings({
      json: { memory: { reflection: { enabled: true } } },
    })).toEqual(["[WARN] memory.reflection is removed and ignored; use memory.consolidation instead."]);
  });

  it("asks to remove a legacy blank browser command rather than treating it as unset", () => {
    const blank = "[WARN] tools.web.fetch.browserCommand is blank, which still means the explicit command agent-browser; "
      + "remove the browserCommand key from mono-agent.config.json to let Mono Agent choose agent-browser automatically.";
    for (const browserCommand of ["", "   ", "\t\n"]) {
      expect(findRemovedConfigWarnings({ json: { tools: { web: { fetch: { browserCommand } } } } })).toEqual([blank]);
    }
    for (const json of [{}, { tools: { web: { fetch: {} } } }, { tools: { web: { fetch: { browserCommand: "agent-browser" } } } },
      { tools: { web: { fetch: { browserCommand: "/opt/example/bin/agent-browser" } } } }]) {
      expect(findRemovedConfigWarnings({ json })).toEqual([]);
    }
  });
});

describe("sameJsonValue", () => {
  it("compares objects structurally while preserving array order", () => {
    expect(sameJsonValue({ a: 1, b: { c: true } }, { b: { c: true }, a: 1 })).toBe(true);
    expect(sameJsonValue([1, 2], [2, 1])).toBe(false);
  });
});

import { sameJsonValue } from "../view/fields.js";
import { findJsonSecretConfigWarnings, findRemovedConfigWarnings } from "../view/warnings.js";
