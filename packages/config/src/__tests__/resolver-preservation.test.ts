import { createHash } from "node:crypto";
import { homedir } from "node:os";

import { describe, expect, it } from "vitest";

import { resolveJsonMonoAgentConfig } from "../config.js";
import { redactMonoAgentConfig } from "../redact.js";
import { buildMonoAgentConfigView } from "../config-view.js";
import type { MonoAgentConfigJson } from "../json-types.js";

const base = {
  runtime: { model: "anthropic:claude-sonnet-4-6" },
  context: { identityPath: "IDENTITY.md" },
};
const memory = {
  path: "memory", mode: "bujo", embeddings: { provider: "ollama" },
  llm: { provider: "ollama", model: "fictional-model" },
};

// Frozen before extraction. Encode undefined and preserve insertion/array order:
// serializing ordinary JSON alone would hide absent-versus-present changes.
function fingerprint(value: unknown): string {
  const bytes = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === undefined) return { $undefined: true };
    if (typeof entry === "string") return entry.replaceAll(homedir(), "/fictional/home");
    return entry;
  });
  return createHash("sha256").update(bytes).digest("hex");
}

const valid: Record<string, unknown> = {
  defaults: base,
  sparse: { ...base, memory: {}, sandbox: {}, concurrency: {}, subagents: { definitions: { version: 2, profiles: [] } },
    runtime: { ...base.runtime, maxTurns: 0, session: { rolloverNotice: false, isolateProactive: false } },
    tools: { allowedTools: [], disallowedTools: [], filesystem: { readableRoots: [] } } },
  domains: { ...base, agent: { name: "Morgan" }, memory,
    runtime: { ...base.runtime, retry: { primaryAttempts: 3, backoffMs: 0 }, session: { root: "sessions" } },
    tools: { conversationSearch: { datedSnippets: true }, filesystem: { readableRoots: ["a,b", "c"] },
      web: { search: { backend: ["ollama", "parallel"], parallel: { apiKeyEnv: "FICTIONAL_SEARCH_KEY" } } } },
    subagents: { definitions: { version: 2, profiles: [{ name: "researcher", description: "Research", prompt: "Read", native: { allowedTools: ["Read"] } }] } },
    artifacts: { retention: { dryRun: true }, replyFiles: { maxStorageBytes: "unlimited" } } },
  providers: { ...base, providers: { piAuthPath: "~/fictional-auth.json",
    zebra: { type: "openai_compat", baseUrl: "http://127.0.0.1:11499/v1", enabled: false, apiKey: "fictional-secret" },
    alpha: { type: "openai_compat", baseUrl: "http://127.0.0.1:11498/v1" } },
    runtime: { ...base.runtime, fallbacks: [{ model: "zebra:fictional", attempts: 2 }] } },
};

// Pin the earlier view before the outage-budget row, the 95% requested
// compaction trigger and the continuous-mode default sessions root. The 400k
// ceiling, field/section order, and absent-versus-present properties remain
// part of the frozen fingerprints.
const legacyViews: Record<string, string> = {
  defaults: "3a5e97571eb3265d4b5745ecaacfa110fedf2639bef9c9fb6bdad783b3caf4cb",
  domains: "adcbaf209255f79b6582d0cf286350f0185f16ae2ff142cd95853c41322ecbd0",
  providers: "d1952abcdead5b36c704aeca0aff93d9d5dde8c6cb3309c26019c1a03191bf64",
  sparse: "d2599b4e1b9addb55fb3e5c187a41cda68c38e8542c94d4d42fc76ae16a942e2",
};

const invalid: Record<string, { json: unknown; cwd?: string }> = {
  "retired before cwd": { json: { runtime: { permissionMode: "fictional" } }, cwd: "" },
  "cwd before model": { json: {}, cwd: "" },
  "model before identity": { json: {} },
  "fallback before retry": { json: { ...base, runtime: { ...base.runtime, fallbacks: false, retry: false } } },
  "retry before duplicate": { json: { ...base, runtime: { ...base.runtime, retry: false, fallbacks: [{ model: base.runtime.model }] } } },
  "identity before memory": { json: { runtime: base.runtime, memory: false } },
  "memory before tools": { json: { ...base, memory: false, tools: { computerUse: false } } },
  "tools before sandbox": { json: { ...base, tools: { computerUse: false }, sandbox: false } },
  "sandbox before artifacts": { json: { ...base, sandbox: false, artifacts: { replyFiles: { maxFileBytes: 0 } } } },
  "artifacts before providers": { json: { ...base, artifacts: { replyFiles: { maxFileBytes: 0 } }, providers: false } },
  "providers before effort": { json: { ...base, providers: false, runtime: { ...base.runtime, effort: "fictional" } } },
  "effort before subagents": { json: { ...base, runtime: { ...base.runtime, effort: "fictional" }, subagents: false } },
  "subagents before timeout": { json: { ...base, subagents: false, tools: { mcpCallTimeoutMs: -1 } } },
  "web before filesystem": { json: { ...base, tools: { web: { search: { endpoint: "invalid" } }, filesystem: { readableRoots: false } } } },
  "tool list before switch root": { json: { ...base, runtime: { ...base.runtime, session: { modelSwitch: { enabled: true } } }, tools: { allowedTools: false } } },
  "context1M before coverage": { json: { ...base, runtime: { model: { model: "fictional:model", context1M: true } } } },
  "coverage after domains": { json: { ...base, runtime: { model: "fictional:model" } } },
  "retired ordered diagnostics": { json: { ...base, runtime: { ...base.runtime, permissionMode: true }, observability: { exporters: ["fictional-secret"] } } },
};

describe("resolver extraction preservation", () => {
  for (const [name, json] of Object.entries(valid)) {
    it(`preserves the legacy view except for inline replies, outage budget, compaction trigger and sessions-root defaults: ${name}`, () => {
      const config = resolveJsonMonoAgentConfig({ cwd: "/fictional/repo", json: json as MonoAgentConfigJson });
      const view = buildMonoAgentConfigView({ redacted: redactMonoAgentConfig(config), json: json as MonoAgentConfigJson });
      const inlineId = "artifacts.replyFiles.inline";
      const budgetId = "providers.piNative.requestRetryBudgetMs";
      const triggerId = "runtime.compaction.triggerRatio";
      const rootId = "runtime.session.root";
      const fields = view.flatMap((section) => section.fields);
      const defaultRoot = (json as { runtime?: { session?: { root?: unknown } } }).runtime?.session?.root === undefined;
      if (defaultRoot) {
        expect(fields.filter((field) => field.id === rootId)).toStrictEqual([
          { id: rootId, label: "Sessions root", value: "/fictional/repo/.mono-agent/sessions", source: "default" },
        ]);
      }
      expect(fields.filter((field) => field.id === budgetId)).toEqual([
        { id: budgetId, label: "Pi request outage budget (ms)", value: "120000", source: "default" },
      ]);
      expect(fields.filter((field) => field.id === triggerId)).toStrictEqual([
        { id: triggerId, label: "Compaction trigger ratio", value: "0.95", source: "default" },
      ]);
      expect(fields.filter((field) => field.id === inlineId)).toStrictEqual([
        { id: inlineId, label: "Inline reply files", value: name === "sparse" ? "no" : "yes", source: "default" },
      ]);
      const legacyView = view.map((section) => ({ ...section, fields: section.fields
        .filter((field) => field.id !== budgetId && field.id !== inlineId)
        .map((field) => field.id === triggerId ? { ...field, value: "0.9" }
          : defaultRoot && field.id === rootId ? { ...field, value: "in-memory" } : field) }));
      expect(fingerprint(legacyView)).toBe(legacyViews[name]);
    });
    it(`preserves complete shapes and ordered views: ${name}`, () => {
      const config = resolveJsonMonoAgentConfig({ cwd: "/fictional/repo", json: json as MonoAgentConfigJson });
      const redacted = redactMonoAgentConfig(config);
      expect({ config: fingerprint(config), redacted: fingerprint(redacted),
        view: fingerprint(buildMonoAgentConfigView({ redacted, json: json as MonoAgentConfigJson })) }).toMatchSnapshot();
    });
  }
  for (const [name, input] of Object.entries(invalid)) {
    it(`preserves first error: ${name}`, () => {
      let error: unknown;
      try { resolveJsonMonoAgentConfig({ cwd: input.cwd ?? "/fictional/repo", json: input.json as MonoAgentConfigJson }); }
      catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      const typed = error as Error & { readonly code?: string; readonly details?: unknown };
      expect({ name: typed.name, message: typed.message, code: typed.code, details: typed.details }).toMatchSnapshot();
    });
  }
});
