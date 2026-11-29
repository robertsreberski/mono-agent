import { afterEach, describe, expect, it, vi } from "vitest";

import type { UpdateInventory } from "../service/update/types.js";
import { createUpdateFixture } from "./fixtures/update-check-fixture.js";
import type { UpdateFixture } from "./fixtures/update-check-fixture.js";

const inventory = vi.hoisted(() => ({ next: undefined as UpdateInventory | undefined }));
vi.mock("../service/update/inventory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../service/update/inventory.js")>();
  return { ...actual, collectUpdateInventory: vi.fn(async () => inventory.next!) };
});

const { runApplyPreflight } = await import("../service/update/apply-preflight.js");

let fixture: UpdateFixture | undefined;
afterEach(() => { fixture?.cleanup(); fixture = undefined; });

function service(id: string, kind: "agent" | "web-console", ownership: "owned" | "managed-elsewhere", loaded = true) {
  return { id, kind, displayName: id, ownership, ownershipEvidence: "loaded", ownershipReason: "fixture", loaded, runningBuild: null, needsRestart: false };
}

const preflightInput = (f: UpdateFixture) => ({
  env: f.env({ platform: "darwin" }),
  operationId: "op-0123456789",
  restartMode: "now" as const,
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
});
