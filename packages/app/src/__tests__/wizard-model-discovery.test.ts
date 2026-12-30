import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listPiBuiltinModels, listPiBuiltinProviders, reasoningLevelsForPiModel } from "@mono-agent/turn/ai";
import { describe, expect, it, vi } from "vitest";

import {
  discoverWizardModelCandidates,
  guidedPiProviderProblem,
} from "../setup/wizard/model-discovery.js";

async function missingAuthStore() {
  return { status: "missing" as const };
}

function unavailableFetch(): Promise<Response> {
  return Promise.reject(new Error("unavailable"));
}

// Pi 0.99.1 removes kimi-k2.6; test discovery against a currently listed chat model.
describe("supported wizard model catalog", () => {
  it("lists all four GPT-6.2 routes with sibling efforts in guided init", async () => {
    const result = await discoverWizardModelCandidates({
      inspectPiAuthStore: missingAuthStore,
      execFile: async () => { throw new Error("fictional unavailable CLI"); },
      fetch: unavailableFetch as never,
    });
    for (const provider of ["openai", "openai-codex"]) for (const variant of ["sol", "astra"]) {
      const row = result.candidates.find((candidate) => candidate.value === `${provider}:gpt-6.2-${variant}`);
      const sibling = result.candidates.find((candidate) => candidate.value === `${provider}:${variant === "sol" ? "gpt-6.1-sol" : "gpt-6-astra"}`);
      expect(row).toMatchObject({ source: "pi", authState: "auth_required" });
      expect(row?.supportedEfforts).toEqual(sibling?.supportedEfforts);
    }
  });
  it("lists native GPT-6.3 Astra routes with GPT-6.2 Astra efforts in guided init", async () => {
    const result = await discoverWizardModelCandidates({
      inspectPiAuthStore: missingAuthStore,
      execFile: async () => { throw new Error("fictional unavailable CLI"); },
      fetch: unavailableFetch as never,
    });
    for (const provider of ["openai", "openai-codex"]) {
      const row = result.candidates.find((candidate) => candidate.value === `${provider}:gpt-6.3-astra`);
      const sibling = result.candidates.find((candidate) => candidate.value === `${provider}:gpt-6.2-astra`);
      expect(row).toMatchObject({ source: "pi", authState: "auth_required" });
      expect(row?.supportedEfforts).toEqual(sibling?.supportedEfforts);
    }
    expect(result.candidates.find((row) => row.value === "github-copilot:gpt-6.3-astra")).toMatchObject({
      source: "pi", authState: "auth_required", supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    });
  });
  it("offers both native Anthropic 5.6 models with only their supported efforts", async () => {
    const result = await discoverWizardModelCandidates({
      inspectPiAuthStore: missingAuthStore,
      execFile: async () => { throw new Error("fictional unavailable CLI"); },
      fetch: unavailableFetch as never,
    });
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
      expect(result.candidates.filter((row) => row.value === `anthropic:${id}`)).toMatchObject([{
        source: "pi", authState: "auth_required", supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      }]);
    }
  });
  it("lists Gemini 4 Neon from Google and Copilot with route-specific effort and auth", async () => {
    const result = await discoverWizardModelCandidates({
      inspectPiAuthStore: missingAuthStore,
      execFile: async () => { throw new Error("fictional unavailable CLI"); },
      fetch: unavailableFetch as never,
      persistedEnv: { GEMINI_API_KEY: "fictional-test-key" },
    });
    expect(result.candidates.find((row) => row.value === "google:gemini-4-neon")).toMatchObject({
      label: "Pi Google · Gemini 4 Neon", source: "pi", authState: "credential_detected",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    });
    expect(result.candidates.find((row) => row.value === "github-copilot:gemini-4-neon")).toMatchObject({
      label: "Pi GitHub Copilot · Gemini 4 Neon", source: "pi", authState: "auth_required",
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    });
    expect(guidedPiProviderProblem("google")).toBeUndefined();
    expect(guidedPiProviderProblem("google-vertex")).toBeDefined();
  });
  it("rejects unsupported remote and undeclared custom providers in manual guided entry", () => {
    expect(guidedPiProviderProblem("cloudflare-workers-ai")).toMatch(/Configure other Pi providers manually/u);
    expect(guidedPiProviderProblem("amazon-bedrock")).toMatch(/Configure other Pi providers manually/u);
    expect(guidedPiProviderProblem("openai-codex")).toBeUndefined();
    expect(guidedPiProviderProblem("ollama")).toBeUndefined();
    expect(guidedPiProviderProblem("lmstudio")).toBeUndefined();
    expect(guidedPiProviderProblem("llamacpp")).toMatch(/providers\.local/u);
    expect(guidedPiProviderProblem("my-local-server")).toMatch(/providers\.local/u);
  });

  it.skipIf(process.platform === "win32")("rejects a group-readable default Pi auth store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-wizard-auth-mode-"));
    const authPath = join(dir, "auth.json");
    try {
      await writeFile(authPath, JSON.stringify({ "opencode-go": { type: "api_key", key: "secret" } }), { mode: 0o644 });
      await chmod(authPath, 0o644);

      const result = await discoverWizardModelCandidates({
        piAuthPath: authPath,
        execFile: async () => { throw new Error("provider CLI unavailable"); },
        fetch: unavailableFetch as never,
      });

      expect(result.statuses.find((status) => status.provider === "Pi"))
        .toMatchObject({ status: "unavailable" });
      expect(result.statuses.find((status) => status.provider === "Pi")?.detail).toContain("not-owner-only");
      expect(result.candidates.find((candidate) => candidate.value === "opencode-go:kimi-k3"))
        .toMatchObject({ authState: "auth_required", setupRequired: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects a symbolic-link default Pi auth store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-wizard-auth-link-"));
    const target = join(dir, "target.json");
    const authPath = join(dir, "auth.json");
    try {
      await writeFile(target, JSON.stringify({ "opencode-go": { type: "api_key", key: "secret" } }), { mode: 0o600 });
      await chmod(target, 0o600);
      await symlink(target, authPath);

      const result = await discoverWizardModelCandidates({
        piAuthPath: authPath,
        execFile: async () => { throw new Error("provider CLI unavailable"); },
        fetch: unavailableFetch as never,
      });

      expect(result.statuses.find((status) => status.provider === "Pi"))
        .toMatchObject({ status: "unavailable" });
      expect(result.statuses.find((status) => status.provider === "Pi")?.detail).toContain("symbolic-link");
      expect(result.candidates.find((candidate) => candidate.value === "opencode-go:kimi-k3"))
        .toMatchObject({ authState: "auth_required", setupRequired: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("detects credentials in an owner-only regular Pi auth store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mono-agent-wizard-auth-valid-"));
    const authPath = join(dir, "auth.json");
    try {
      await writeFile(authPath, JSON.stringify({ "opencode-go": { type: "api_key", key: "secret" } }), { mode: 0o600 });
      await chmod(authPath, 0o600);

      const result = await discoverWizardModelCandidates({
        piAuthPath: authPath,
        execFile: async () => { throw new Error("provider CLI unavailable"); },
        fetch: unavailableFetch as never,
      });

      expect(result.statuses.find((status) => status.provider === "Pi"))
        .toMatchObject({ status: "detected" });
      expect(result.candidates.find((candidate) => candidate.value === "opencode-go:kimi-k3"))
        .toMatchObject({ authState: "credential_detected" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("includes every model for the guided Pi providers without advertising unsupported cloud providers", async () => {
    const result = await discoverWizardModelCandidates({
      execFile: vi.fn(async () => { throw new Error("provider CLI unavailable"); }),
      inspectPiAuthStore: missingAuthStore,
      fetch: unavailableFetch as never,
    });

    const pi = result.candidates.filter((candidate) => candidate.source === "pi");
    const guidedProviders = new Set(["anthropic", "github-copilot", "google", "openai-codex", "openai", "opencode-go"]);
    const expectedModels = listPiBuiltinProviders()
      .filter((provider) => guidedProviders.has(provider.id))
      .flatMap((provider) => listPiBuiltinModels(provider.id).map((model) => ({ provider, model })));
    expect(pi.map((candidate) => candidate.value).sort()).toEqual(
      expectedModels.map(({ model }) => `${model.provider}:${model.id}`).sort(),
    );
    for (const { provider, model } of expectedModels) {
      expect(pi.find((candidate) => candidate.value === `${provider.id}:${model.id}`)).toMatchObject({
        label: `Pi ${provider.id === "opencode-go" ? "OpenCode-Go" : provider.label} · ${model.name || model.id}`,
        supportedEfforts: reasoningLevelsForPiModel(model),
      });
    }
    expect(pi.length).toBeGreaterThan(20);
    expect(pi.some((candidate) => candidate.value.startsWith("anthropic:"))).toBe(true);
    expect(pi.some((candidate) => candidate.value.startsWith("github-copilot:"))).toBe(true);
    expect(pi.some((candidate) => candidate.value.startsWith("openai-codex:"))).toBe(true);
    expect(pi).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: "opencode-go:glm-5.4", supportedEfforts: ["low", "high", "max"] }),
      expect.objectContaining({ value: "opencode-go:minimax-m4", supportedEfforts: ["none", "minimal", "low", "medium", "high"] }),
      expect.objectContaining({ value: "opencode-go:kimi-k3.2-flash", supportedEfforts: ["low", "high", "max"] }),
      expect.objectContaining({ value: "opencode-go:subq-savant-1.4", supportedEfforts: ["low", "high", "max"] }),
      expect.objectContaining({ value: "opencode-go:subq-savant-1.5", supportedEfforts: ["low", "high", "max"] }),
    ]));
    expect(pi.some((candidate) => candidate.value === "opencode-go:subq-savant-1.4-free")).toBe(false);
    expect(pi.some((candidate) => candidate.value.startsWith("amazon-bedrock:"))).toBe(false);
    expect(pi.some((candidate) => candidate.value.startsWith("cloudflare-"))).toBe(false);
    expect(pi.some((candidate) => candidate.value.startsWith("openai:"))).toBe(true);
    expect(pi.every((candidate) => candidate.availability === "catalog_available")).toBe(true);
    expect(pi.some((candidate) => candidate.supportedEfforts?.includes("minimal"))).toBe(true);
    expect(pi.find((candidate) => candidate.value === "github-copilot:gemini-4-hydrogen")).toMatchObject({
      authState: "auth_required",
      setupRequired: true,
    });
    expect(pi.find((candidate) => candidate.value === "github-copilot:grok-4.7")).toMatchObject({
      authState: "auth_required",
      setupRequired: true,
    });
    expect(pi.find((candidate) => candidate.value === "openai-codex:gpt-6-astra")).toMatchObject({
      authState: "auth_required",
      setupRequired: true,
      supportedEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
    });
    expect(pi.find((candidate) => candidate.value === "openai-codex:gpt-6-astra")?.defaultEffort).toBeUndefined();
  });


});
