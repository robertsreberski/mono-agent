import { effectiveSandboxBoundary, effectiveSandboxReport } from "../service/sandbox/effective-sandbox.js";
import { antigravityDiscoverySandbox } from "../host/app-controller-channels.js";
import { describe, expect, it } from "vitest";

import type { MonoAgentConfig } from "@mono-agent/config";
import { createSandboxPolicy } from "@mono-agent/turn/host/sandbox";

import {
  PROCESS_JOBS_UNSAFE_HOST_WARNING,
  processJobsProtectionStatus,
  resolveProcessJobsProtectionPosture,
  unsafeProcessJobsProtectionStatus,
} from "../process-jobs/process-jobs-protection.js";
import type { ProcessJobsRootRegistrySnapshot } from "../process-jobs/process-jobs-root-registry.js";

const PI = { provider: "openai-codex", model: "gpt-5.6-sol", reference: "openai-codex:gpt-5.6-sol" } as const;
const CLAUDE = { provider: "anthropic", model: "claude-opus-4-8", reference: "anthropic:claude-opus-4-8" } as const;
const EMPTY = { kind: "empty", roots: [], protectedRoots: [] } as never;
const READY = { kind: "ready", roots: [{}], protectedRoots: ["private"] } as never;
const FAILED = { kind: "failed", roots: [], protectedRoots: ["control"] } as never;

function config(input: {
  readonly sandbox?: "off" | "native" | "absent";
  readonly primary?: typeof PI | typeof CLAUDE;
  readonly fallback?: typeof PI | typeof CLAUDE;
  readonly child?: typeof PI | typeof CLAUDE;
  readonly memory?: typeof PI | typeof CLAUDE;
} = {}): MonoAgentConfig {
  const sandbox = input.sandbox ?? "off";
  return {
    runtime: {
      model: input.primary ?? PI,
      ...(input.fallback === undefined ? {} : { fallbacks: [{ model: input.fallback }] }),
      workspace: "/agent/workspace",
    },
    ...(input.child === undefined
      ? {}
      : { subagents: { enabled: true, profiles: [], denyTools: [], models: [{ name: "child", harness: "native", model: input.child }] } }),
    ...(input.memory === undefined
      ? {}
      : { memory: { llm: { provider: "agent-host", model: `${input.memory.provider}:${input.memory.model}` } } }),
    ...(sandbox === "absent"
      ? {}
      : { sandbox: createSandboxPolicy({ mode: sandbox, root: "/agent/workspace" }) }),
  } as never;
}

function resolve(input: {
  readonly enabled?: boolean;
  readonly unsafe?: boolean;
  readonly registry?: ProcessJobsRootRegistrySnapshot;
  readonly coreConfig?: MonoAgentConfig;
} = {}) {
  return resolveProcessJobsProtectionPosture({
    settings: {
      enabled: input.enabled ?? true,
      unsafeAllowUnprotectedState: input.unsafe ?? true,
    },
    registry: input.registry ?? READY,
    coreConfig: input.coreConfig ?? config(),
  });
}

describe("ProcessJobs app-private protection posture", () => {
  it("keeps the safe default inert or SRT-protected", () => {
    const inactive = resolve({ unsafe: false, enabled: false, registry: EMPTY });
    expect(inactive).toMatchObject({
      kind: "inactive",
      suppressSyntheticSandbox: false,
    });
    const protectedPosture = resolve({ unsafe: false, enabled: false, registry: READY });
    expect(protectedPosture).toMatchObject({
      kind: "srt-protected",
      requiresPiNative: true,
      suppressSyntheticSandbox: false,
    });
    expect(unsafeProcessJobsProtectionStatus(inactive)).toBeUndefined();
    expect(unsafeProcessJobsProtectionStatus(protectedPosture)).toBeUndefined();
  });

  it("accepts explicit-off unsafe mode for either enabled jobs or retained roots", () => {
    expect(resolve({ enabled: true, registry: EMPTY })).toMatchObject({
      kind: "unsafe-unprotected",
      retainedRoots: false,
      suppressSyntheticSandbox: true,
      warning: PROCESS_JOBS_UNSAFE_HOST_WARNING,
    });
    const retained = resolve({ enabled: false, registry: READY });
    expect(processJobsProtectionStatus(retained)).toEqual({
      protection: "unsafe-unprotected",
      retainedRoots: true,
      unsafeAllowUnprotectedState: true,
      warning: PROCESS_JOBS_UNSAFE_HOST_WARNING,
    });
  });

  it("rejects unsafe mode without enabled jobs or retained roots", () => {
    expect(() => resolve({ enabled: false, registry: EMPTY })).toThrow(/enabled=true or retained/u);
  });

  it.each(["absent", "native"] as const)(
    "rejects unsafe mode when sandbox.mode is %s",
    (sandbox) => {
      expect(() => resolve({ coreConfig: config({ sandbox }) })).toThrow(/explicit sandbox\.mode of off/u);
    },
  );

  it.each([
    ["primary", { primary: CLAUDE }],
    ["fallback", { fallback: CLAUDE }],
    ["Agent child", { child: CLAUDE }],
    ["agent-host memory", { memory: CLAUDE }],
  ] as const)("accepts a parsed provider route for %s", (_label, route) => {
    expect(resolve({ coreConfig: config(route) })).toMatchObject({ kind: "unsafe-unprotected" });
  });

  it("gives failed registry state precedence over every unsafe eligibility error", () => {
    expect(resolve({
      enabled: false,
      registry: FAILED,
      coreConfig: config({ sandbox: "native", primary: CLAUDE }),
    })).toMatchObject({
      kind: "unavailable",
      suppressSyntheticSandbox: false,
      unsafeAllowUnprotectedState: false,
    });
  });
});

describe("effective subprocess boundary", () => {
  it.each(["off", "absent", "native"] as const)("keeps %s ordinary policy separate from mandatory protection", async (sandbox) => {
    const coreConfig = config({ sandbox });
    for (const registry of [EMPTY, READY, FAILED]) {
      const posture = resolve({ unsafe: false, enabled: false, registry, coreConfig });
      const boundary = effectiveSandboxBoundary({ config: coreConfig, posture,
        protectedRoots: registry === READY ? ["/agent/private/jobs"] : [] });
      expect(posture.suppressSyntheticSandbox).toBe(false);
      expect(boundary.blocked).toBe(registry === FAILED);
      expect(boundary.policy?.mode).toBe(registry === READY ? "native" : coreConfig.sandbox?.mode);
      if (registry === READY) {
        expect(boundary.policy).toMatchObject({ fallback: "fail-closed", unsafeAllowHostProcess: false,
          protectedRoots: ["/agent/private/jobs"] });
      }
      const engine = { id: "srt", isAvailable: async () => false } as never;
      const report = await effectiveSandboxReport(coreConfig, boundary, engine);
      if (registry === FAILED || registry === READY) {
        expect(report.state.effective).toBe("blocked");
        expect(report.detail).not.toContain("run unwrapped");
      } else if (sandbox !== "native") {
        expect(report.state.effective).toBe("off");
        expect(report.detail).toContain("reachable by same-UID subprocesses");
      }
      expect(report.state.configuredMode).toBe(coreConfig.sandbox?.mode);
    }
  });

  it("does not turn ordinary host execution into unsafe ProcessJobs authority", () => {
    const coreConfig = config();
    const posture = resolve({ unsafe: false, enabled: false, registry: EMPTY, coreConfig });
    expect(effectiveSandboxBoundary({ config: coreConfig, posture, protectedRoots: [] }).requiresEngine).toBe(false);
    expect(effectiveSandboxBoundary({ config: coreConfig, posture,
      protectedRoots: ["/agent/private/jobs"] }).policy).toMatchObject({ mode: "native",
        protectedRoots: ["/agent/private/jobs"], fallback: "fail-closed" });
    const unsafe = resolve({ coreConfig });
    expect(effectiveSandboxBoundary({ config: coreConfig, posture: unsafe,
      protectedRoots: ["/agent/private/jobs"] }).policy?.mode).toBe("off");
  });
});

describe("Antigravity model discovery boundary", () => {
  it("uses the running boundary, including protection synthesized for retained jobs, and fails closed", () => {
    const engine = { id: "srt" } as never;
    const engines: unknown[] = [];
    const controller = (registry: ProcessJobsRootRegistrySnapshot | undefined, withEngine = true) => ({ processJobsRegistry: registry,
      agentRootOwnership: { agentRoot: "/agent" }, sandboxEngineFor: (used: MonoAgentConfig) => { engines.push(used.sandbox); return (withEngine ? engine : undefined) as never; } });
    // Sandbox off in the file, but retained job state: discovery still runs under native protection with its engine.
    const retained = antigravityDiscoverySandbox(controller({ kind: "ready", roots: [{}], protectedRoots: ["/agent/private/jobs"] } as never), config({ sandbox: "off" }));
    expect(retained).toMatchObject({ blocked: false, engine, policy: { mode: "native", fallback: "fail-closed", protectedRoots: ["/agent/private/jobs"] } });
    expect(engines.at(-1)).toBe(retained.policy);
    expect(antigravityDiscoverySandbox(controller(EMPTY), config({ sandbox: "off" }))).toEqual({ blocked: false, policy: expect.objectContaining({ mode: "off" }) });
    expect(antigravityDiscoverySandbox(controller(EMPTY), config({ sandbox: "native" }))).toMatchObject({ blocked: false, engine, policy: { mode: "native" } });
    // Unavailable protection, a missing engine, or no boundary at all: nothing runs.
    expect(antigravityDiscoverySandbox(controller({ kind: "failed", roots: [], protectedRoots: ["/agent/control"] } as never), config({ sandbox: "native" }))).toEqual({ blocked: true });
    expect(antigravityDiscoverySandbox(controller(FAILED), config({ sandbox: "native" }))).toEqual({ blocked: true });
    expect(antigravityDiscoverySandbox(controller(undefined), config({ sandbox: "native" }))).toEqual({ blocked: true });
    expect(antigravityDiscoverySandbox(controller(EMPTY, false), config({ sandbox: "native" }))).toEqual({ blocked: true });
    expect(antigravityDiscoverySandbox({}, config({ sandbox: "native" }))).toEqual({ blocked: true });
  });
});
