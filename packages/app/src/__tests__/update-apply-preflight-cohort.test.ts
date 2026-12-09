import { afterEach, describe, expect, it, vi } from "vitest";

import type { UpdateInventory } from "../service/update/types.js";
import { writeApplyJournal } from "../service/update/apply-journal.js";
import { updatePaths } from "../service/update/policy.js";
import { createUpdateFixture } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const inventory = vi.hoisted(() => ({ next: undefined as UpdateInventory | undefined }));
vi.mock("../service/update/inventory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../service/update/inventory.js")>();
  return { ...actual, collectUpdateInventory: vi.fn(async () => inventory.next!) };
});

const { applyHasNothingToDo, forecastServices, runApplyPreflight, selectPinnedPnpm } = await import("../service/update/apply-preflight.js");

let fixture: UpdateFixture | undefined;
afterEach(() => { fixture?.cleanup(); fixture = undefined; });

function service(id: string, kind: "agent" | "web-console", ownership: "owned" | "managed-elsewhere", loaded = true, runningBuild: unknown = { state: "unknown", reason: "build_identity_unavailable" }) {
  return { id, kind, displayName: id, ownership, ownershipEvidence: "loaded", ownershipReason: "fixture", loaded, runningBuild, needsRestart: false };
}

const preflightInput = (f: UpdateFixture) => ({
  env: f.env({ platform: "darwin" }),
  operationId: "op-0123456789",
  resolveTools: async () => ({ node: "/opt/example/node", pnpm: ["/opt/example/pnpm"], pnpmVersion: "11.18.0", git: "/usr/bin/git" }),
  freeBytes: async () => ({ device: "1", free: 100 * 1024 ** 3 }),
  guiDomain: async () => true,
});

describe("apply preflight cohort", () => {
  it("requires guard capability only of LOADED helpers; stopped agents are excluded and listed", async () => {
    fixture = createUpdateFixture();
    fixture.writePolicy();
    const services = [
      service("a", "agent", "owned"), service("b", "agent", "owned"), service("c", "agent", "owned"),
      service("d", "agent", "managed-elsewhere"), service("e", "agent", "owned", false), service("m", "agent", "owned"),
      service("w", "web-console", "owned"),
    ] as unknown as UpdateInventory["services"];
    const details: UpdateInventory["details"] = [
      { id: "a", label: "com.mono-agent.alpha-0123abcd", plistPath: "/home/example/a.plist", helperSourceGuard: true, helperLoaded: true },
      { id: "b", label: "com.mono-agent.bravo-0123abcd", plistPath: "/home/example/b.plist", helperSourceGuard: false, helperLoaded: true },
      { id: "c", label: "com.mono-agent.charlie-0123abcd", plistPath: "/home/example/c.plist", helperSourceGuard: null, helperLoaded: true },
      { id: "d", label: "com.mono-agent.delta-0123abcd", plistPath: "/home/example/d.plist" },
      // No loaded job at all: not a refusal (it uses the new build when started).
      { id: "e", label: "com.mono-agent.echo-0123abcd", plistPath: "/home/example/e.plist", helperSourceGuard: null, helperLoaded: false },
      // Main loaded, helper not loaded: included (no helper to protect against).
      { id: "m", label: "com.mono-agent.morgan-0123abcd", plistPath: "/home/example/m.plist", helperSourceGuard: null, helperLoaded: false },
      { id: "w", label: "com.mono-agent-web", plistPath: "/home/example/w.plist" },
    ];
    inventory.next = { platform: "launchd", services, details };
    const result = await runApplyPreflight(preflightInput(fixture));
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") return;
    expect(result.refusals).toEqual([
      expect.objectContaining({ code: "helper-not-guard-capable", services: ["com.mono-agent.bravo-0123abcd"] }),
      expect.objectContaining({ code: "helper-capability-unknown", services: ["com.mono-agent.charlie-0123abcd"] }),
    ]);
    const keep = (entry: { readonly id: string }) => entry.id !== "b" && entry.id !== "c";
    inventory.next = { platform: "launchd", services: services.filter(keep), details: details.filter(keep) };
    const ok = await runApplyPreflight(preflightInput(fixture));
    expect(ok.kind).toBe("plan");
    if (ok.kind === "plan") {
      expect(ok.plan.cohort).toEqual([
        { id: "a", kind: "agent", label: "com.mono-agent.alpha-0123abcd", helperSourceGuard: true },
        { id: "m", kind: "agent", label: "com.mono-agent.morgan-0123abcd", helperSourceGuard: null },
        { id: "w", kind: "web-console", label: "com.mono-agent-web", helperSourceGuard: null },
      ]);
      expect(ok.plan.managedElsewhere).toEqual(["com.mono-agent.delta-0123abcd"]);
      expect(ok.plan.notRunning).toEqual(["com.mono-agent.echo-0123abcd"]);
    }
  });

  it("resolves the owner's agent names, records the selection and forecasts what the cutover restarts", async () => {
    fixture = createUpdateFixture();
    fixture.writePolicy();
    const head = fixture.git(fixture.checkout, "rev-parse", "HEAD");
    const onTarget = { state: "known", version: "0.1.0", commit: head, sourceState: "clean", matchesInstall: null, matchesTarget: null };
    const services = [
      service("a", "agent", "owned", true, onTarget), service("b", "agent", "owned"),
      service("d", "agent", "managed-elsewhere"), service("e", "agent", "owned", false), service("w", "web-console", "owned"),
    ] as unknown as UpdateInventory["services"];
    const details: UpdateInventory["details"] = [
      { id: "a", label: "com.mono-agent.alpha-0123abcd", plistPath: "/home/example/a.plist", helperSourceGuard: true, helperLoaded: true },
      { id: "b", label: "com.mono-agent.bravo-0123abcd", plistPath: "/home/example/b.plist", helperSourceGuard: true, helperLoaded: true },
      { id: "d", label: "com.mono-agent.delta-0123abcd", plistPath: "/home/example/d.plist" },
      { id: "e", label: "com.mono-agent.echo-0123abcd", plistPath: "/home/example/e.plist", helperSourceGuard: null, helperLoaded: false },
      { id: "w", label: "com.mono-agent-web", plistPath: "/home/example/w.plist" },
    ];
    inventory.next = { platform: "launchd", services, details };

    const everything = await runApplyPreflight({ ...preflightInput(fixture), consoleBuild: async () => ({ commit: head, sourceState: "clean" }) });
    expect(everything.kind).toBe("plan");
    if (everything.kind !== "refused") {
      expect(everything.plan.selection).toEqual({ agents: "all", console: true });
      expect(everything.restart).toEqual(["com.mono-agent.bravo-0123abcd"]);
      expect(everything.onTarget).toEqual(["com.mono-agent.alpha-0123abcd", "com.mono-agent-web"]);
    }

    const subset = await runApplyPreflight({ ...preflightInput(fixture), selection: { agents: ["bravo", "com.mono-agent.echo-0123abcd"], console: false } });
    expect(subset.kind !== "refused" && subset.plan.selection).toEqual({ agents: ["com.mono-agent.bravo-0123abcd", "com.mono-agent.echo-0123abcd"], console: false });
    expect(subset.kind !== "refused" && subset.restart).toEqual(["com.mono-agent.bravo-0123abcd"]);

    const consoleOnly = await runApplyPreflight({ ...preflightInput(fixture), selection: { agents: [], console: true } });
    expect(consoleOnly.kind !== "refused" && consoleOnly.restart).toEqual(["com.mono-agent-web"]);

    for (const [name, message] of [["delta", /another mono-agent install/u], ["nobody", /No agent managed by this install/u]] as const) {
      const refused = await runApplyPreflight({ ...preflightInput(fixture), selection: { agents: [name], console: false } });
      expect(refused.kind).toBe("refused");
      if (refused.kind === "refused") expect(refused.refusals).toEqual([expect.objectContaining({ code: "selection-invalid", message: expect.stringMatching(message) })]);
    }
  });

  it("already built with every loaded selected service on the target: nothing to do (no updater job)", async () => {
    fixture = createUpdateFixture();
    fixture.writePolicy();
    const head = fixture.git(fixture.checkout, "rev-parse", "HEAD");
    fixture.writeMarker(head);
    const onTarget = { state: "known", version: "0.1.0", commit: head, sourceState: "clean", matchesInstall: null, matchesTarget: null };
    const services = [service("a", "agent", "owned", true, onTarget), service("e", "agent", "owned", false), service("w", "web-console", "owned")] as unknown as UpdateInventory["services"];
    const details: UpdateInventory["details"] = [
      { id: "a", label: "com.mono-agent.alpha-0123abcd", plistPath: "/home/example/a.plist", helperSourceGuard: true, helperLoaded: true },
      { id: "e", label: "com.mono-agent.echo-0123abcd", plistPath: "/home/example/e.plist", helperSourceGuard: null, helperLoaded: false },
      { id: "w", label: "com.mono-agent-web", plistPath: "/home/example/w.plist" },
    ];
    inventory.next = { platform: "launchd", services, details };
    const done = await runApplyPreflight({ ...preflightInput(fixture), consoleBuild: async () => ({ commit: head, sourceState: "clean" }) });
    expect(done.kind).toBe("already-built");
    expect(applyHasNothingToDo(done)).toBe(true);
    // The console's build cannot be read: it is restarted rather than assumed current.
    const unknown = await runApplyPreflight({ ...preflightInput(fixture), consoleBuild: async () => undefined });
    expect(applyHasNothingToDo(unknown)).toBe(false);
    expect(unknown.kind !== "refused" && unknown.restart).toEqual(["com.mono-agent-web"]);
  });

  it("forecasts per service for the read-only status plan view: on target needs clean provenance; private registries and retries count", async () => {
    const target = "c".repeat(40);
    const known = (commit: string, sourceState: string) => ({ state: "known", version: "0.1.0", commit, sourceState, matchesInstall: null, matchesTarget: null });
    const unknown = { state: "unknown", reason: "no_live_source" };
    const services = [
      { label: "com.mono-agent.bravo-0123abcd", kind: "agent", ownership: "owned", loaded: true, runningBuild: known(target, "dirty") },
      { label: "com.mono-agent.alpha-0123abcd", kind: "agent", ownership: "owned", loaded: true, runningBuild: known(target, "clean") },
      { label: "com.mono-agent.charlie-0123abcd", kind: "agent", ownership: "owned", loaded: true, runningBuild: unknown },
      { label: "com.mono-agent.delta-0123abcd", kind: "agent", ownership: "managed-elsewhere", loaded: true, runningBuild: unknown },
      { label: "com.mono-agent.echo-0123abcd", kind: "agent", ownership: "owned", loaded: false, runningBuild: unknown },
      { label: "com.mono-agent.foxtrot-0123abcd", kind: "agent", ownership: "owned", loaded: false, runningBuild: unknown },
      { label: "com.mono-agent-web", kind: "web-console", ownership: "owned", loaded: true, runningBuild: unknown },
    ] as unknown as Parameters<typeof forecastServices>[0]["services"];
    const forecast = await forecastServices({
      targetCommit: target, services, retry: ["com.mono-agent.foxtrot-0123abcd"],
      agentBuild: async (label) => (label === "com.mono-agent.charlie-0123abcd" ? { commit: target, sourceState: "clean" } : undefined),
      // A dirty console build at the target commit is not the target.
      consoleBuild: async () => ({ commit: target, sourceState: "dirty" }),
    });
    expect(forecast.map((entry) => [entry.label.replace(/^com\.mono-agent[.-]/u, ""), entry.forecast])).toEqual([
      ["alpha-0123abcd", "on-target"],
      ["bravo-0123abcd", "will-restart"],
      ["charlie-0123abcd", "on-target"],
      ["delta-0123abcd", "managed-elsewhere"],
      ["echo-0123abcd", "not-running"],
      ["foxtrot-0123abcd", "will-restart"],
      ["web", "will-restart"],
    ]);
  });

  it("keeps searching the approved pnpm locations past a version mismatch", async () => {
    const versions: Record<string, string> = { "/opt/example/node-bin/pnpm": "10.0.0", "/opt/homebrew/bin/pnpm": "11.18.0", "/usr/local/bin/pnpm": "9.0.0" };
    const probe = {
      resolve: async (path: string) => path, trusted: async () => true, isScript: async () => false,
      version: async (argv: readonly string[]) => versions[argv[0]!],
    };
    const candidates = Object.keys(versions);
    expect(await selectPinnedPnpm(candidates, "11.18.0", "/opt/example/node", probe)).toEqual({ argv: ["/opt/homebrew/bin/pnpm"], version: "11.18.0" });
    expect(await selectPinnedPnpm(candidates, "12.0.0", "/opt/example/node", probe)).toMatchObject({ code: "pnpm-version-mismatch", message: expect.stringContaining("10.0.0, 11.18.0, 9.0.0") });
    expect(await selectPinnedPnpm([], "12.0.0", "/opt/example/node", probe)).toMatchObject({ code: "tool-unavailable" });
  });

  it("stable: a service on the target commit but another version is not on target (same rule as the cutover)", async () => {
    const target = "c".repeat(40);
    const services = [
      { label: "com.mono-agent.alpha-0123abcd", kind: "agent", ownership: "owned", loaded: true, runningBuild: { state: "known", commit: target, sourceState: "clean", version: "0.29.0" } },
      { label: "com.mono-agent.bravo-0123abcd", kind: "agent", ownership: "owned", loaded: true, runningBuild: { state: "known", commit: target, sourceState: "clean", version: "0.30.0" } },
    ] as unknown as Parameters<typeof forecastServices>[0]["services"];
    const forecast = await forecastServices({ targetCommit: target, targetVersion: "0.30.0", services });
    expect(forecast.map((entry) => entry.forecast)).toEqual(["will-restart", "on-target"]);
    // Nightly has no version to compare.
    expect((await forecastServices({ targetCommit: target, services })).map((entry) => entry.forecast)).toEqual(["on-target", "on-target"]);
  });

  it("plans a retry of an agent an earlier failed update left stopped, and restarts it although it is not loaded", async () => {
    fixture = createUpdateFixture();
    fixture.writePolicy();
    const at = "2026-12-01T10:00:00.000Z";
    await writeApplyJournal(updatePaths(fixture.home), {
      schema: "mono-agent.update-apply-journal.v1", operationId: "op-earlier-0002", checkoutPath: fixture.checkout, target: null,
      state: "terminal", createdAt: at, updatedAt: at, phases: [{ name: "submitting", at }, { name: "terminal", at }],
      services: [{ id: "com.mono-agent.echo-0123abcd", kind: "agent", label: "com.mono-agent.echo-0123abcd", state: "failed", updatedAt: at, previousPid: 4321, wasRunning: true }],
      updater: { label: "com.mono-agent-update" }, outcome: { result: "failed", at },
    });
    const services = [service("e", "agent", "owned", false)] as unknown as UpdateInventory["services"];
    const details: UpdateInventory["details"] = [
      { id: "e", label: "com.mono-agent.echo-0123abcd", plistPath: "/home/example/e.plist", helperSourceGuard: null, helperLoaded: false },
    ];
    inventory.next = { platform: "launchd", services, details };
    const result = await runApplyPreflight(preflightInput(fixture));
    expect(result.kind !== "refused" && result.plan.retry).toEqual(["com.mono-agent.echo-0123abcd"]);
    expect(result.kind !== "refused" && result.restart).toEqual(["com.mono-agent.echo-0123abcd"]);
  });

  it("plans a retry of a console an earlier update's replacement left down after its launch boundary (not \"nothing to do\")", async () => {
    fixture = createUpdateFixture();
    fixture.writePolicy();
    const at = "2026-12-01T10:00:00.000Z";
    await writeApplyJournal(updatePaths(fixture.home), {
      schema: "mono-agent.update-apply-journal.v1", operationId: "op-earlier-0003", checkoutPath: fixture.checkout, target: null,
      state: "terminal", createdAt: at, updatedAt: at, phases: [{ name: "submitting", at }, { name: "terminal", at }],
      services: [{ id: "web", kind: "web", label: "com.mono-agent-web", state: "failed", updatedAt: at, previousPid: 4321, wasRunning: true }],
      updater: { label: "com.mono-agent-update" }, outcome: { result: "failed", at },
    });
    const services = [service("w", "web-console", "owned", false)] as unknown as UpdateInventory["services"];
    const details: UpdateInventory["details"] = [{ id: "w", label: "com.mono-agent-web", plistPath: "/home/example/w.plist" }];
    inventory.next = { platform: "launchd", services, details };
    const result = await runApplyPreflight(preflightInput(fixture));
    expect(result.kind !== "refused" && result.plan.retry).toEqual(["com.mono-agent-web"]);
    expect(result.kind !== "refused" && result.restart).toEqual(["com.mono-agent-web"]);
    // Not selected: the console is not restarted.
    const agentsOnly = await runApplyPreflight({ ...preflightInput(fixture), selection: { agents: "all", console: false } });
    expect(agentsOnly.kind !== "refused" && agentsOnly.restart).toEqual([]);
  });
});
