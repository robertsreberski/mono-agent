import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { parseSettingsV2Preview, type SettingsV2Edit, type SettingsV2Group } from "@mono-agent/channel-operator";
import { resolveConfiguredProviders, resolveJsonMonoAgentConfig } from "@mono-agent/config";
import { trustedTestScratch } from "./trusted-test-scratch.js";

// A real retained root, registered under a private coordinator home, so Review
// compares the actual before/after protection, not an injected inspection.
const coordinatorHome = vi.hoisted(() => ({ path: "" }));
vi.mock("../host/account-home.js", () => ({ accountHomeDirectory: () => coordinatorHome.path }));
vi.mock("@mono-agent/conversation/process-incarnation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@mono-agent/conversation/process-incarnation")>(),
  currentProcessIncarnation: async () => ({ schema: "mono-agent.process-incarnation.v1" as const, bootSessionId: "test-boot", processStartId: "vitest-helpers-retained" }),
  isSameProcessIncarnation: () => true,
  isProcessIncarnationLive: () => true,
}));
const { acquireAgentRootOwnership, releaseAgentRootOwnershipWhenIdle } = await import("../durable-state/agent-root-coordinator.js");
const { loadProcessJobsRootRegistryProtection, registerProcessJobsRoot } = await import("../process-jobs/process-jobs-root-registry.js");
const { buildProviderModelCatalog } = await import("../providers/provider-model-catalog.js");
const { configuredRuntimeModels } = await import("../composition/runtime-routes.js");
const { inspectEffectiveSandboxBoundary } = await import("../service/sandbox/effective-sandbox.js");
const { createAgentSettingsService } = await import("../setup/agent-settings.js");

const roots: string[] = [];
beforeAll(async () => { coordinatorHome.path = await mkdtemp(join(tmpdir(), "helpers-retained-coordinator-home-")); });
afterEach(async () => { await Promise.all(roots.splice(0).map((cwd) => rm(cwd, { force: true, recursive: true }))); });
afterAll(async () => {
  await vi.waitFor(async () => {
    expect((await readdir(join(coordinatorHome.path, ".mono-agent", "agent-root-leases"))).filter((name) => name !== ".mutation-gate.sqlite")).toEqual([]);
  }, { timeout: 2_000, interval: 10 });
  await rm(coordinatorHome.path, { recursive: true, force: true });
});
const model = "openai-codex:gpt-6.1-terra";
const HELPERS: readonly SettingsV2Group[] = ["delegation", "tools", "sandbox", "helpers"];

it("restates the trusted-host posture when jobs are disabled with storage retained, without claiming protection", async () => {
  const cwd = trustedTestScratch(".helpers-retained-"); roots.push(cwd);
  const configPath = join(cwd, "mono-agent.config.json");
  const config = { runtime: { model }, context: { identityPath: "IDENTITY.md" }, tools: { allowedTools: ["*"] },
    subagents: { enabled: true, definitions: { version: 2 as const, profiles: [] } },
    sandbox: { mode: "off" }, processJobs: { enabled: true, unsafeAllowUnprotectedState: true } };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await writeFile(join(cwd, "IDENTITY.md"), "# Atlas\n", { mode: 0o600 });
  const resolved = resolveJsonMonoAgentConfig({ cwd, json: config });
  // Retain one root, as an earlier start with jobs enabled would have.
  const ownership = await acquireAgentRootOwnership(cwd);
  try {
    const registry = await loadProcessJobsRootRegistryProtection(ownership.agentRoot, resolved.runtime.workspace);
    ownership.coordinator.synchronizeGeneration(registry.generation);
    await registerProcessJobsRoot({ agentRoot: ownership.agentRoot, workspace: resolved.runtime.workspace, stateDir: join(cwd, ".state", "jobs"), coordinator: ownership.coordinator });
  } finally { await releaseAgentRootOwnershipWhenIdle(ownership); }
  const catalog = buildProviderModelCatalog({ configuredRoutes: configuredRuntimeModels(resolved.runtime), providers: resolveConfiguredProviders(resolved).entries });
  const service = createAgentSettingsService({ cwd, configPath, env: { HOME: cwd, PATH: cwd }, loaded: resolved, catalog, provenance: async () => "Fixture", routeInputsKnown: true,
    log: vi.fn(), policy: { desktopHome: cwd, desktopSupported: false, getuid: () => process.getuid!(), sandboxBoundary: inspectEffectiveSandboxBoundary } });
  const edit = async (edits: readonly SettingsV2Edit[]) => {
    const { version, process, revision } = await service.v2.read("delegation");
    return parseSettingsV2Preview(await service.v2.preview({ version, process, revision, groups: HELPERS, intent: { kind: "edit", basic: [], edits } }));
  };
  const disable = await edit([{ kind: "set", field: "processJobs.enabled", value: false }]);
  expect(disable).toMatchObject({ kind: "ready" });
  expect(disable.effects).toEqual(expect.arrayContaining([{ code: "background-disabled", channel: "helpers" }, { code: "background-unprotected-state", channel: "helpers" }]));
  expect(disable.effects).not.toContainEqual({ code: "background-protection-removed", channel: "helpers" });
  // The read reports the retained root and the posture together.
  const helpers = await service.v2.read("helpers", { helpers: true });
  expect(helpers.background).toMatchObject({ saved: { enabled: true, unprotectedState: true }, protection: { required: false, retainedRoots: 1 } });
});
