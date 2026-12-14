import { describe, expect, it } from "vitest";

import { advice, connectedLabel, refusalKind, runningBuild, shortBuild, stableFolder, type StableFolder } from "./chrome-extension-state";

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;

/** Fictional fingerprints and folders only. */
const OFFERED = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);
const STABLE = "/Users/example/.mono-agent/extensions/chrome";

const pkg = (patch: Partial<ExtensionPackage> = {}): ExtensionPackage => ({
  id: "kehghgpcncogfhnhfjcflnclopebgfcj", available: true, version: "0.30.1", directory: "/Users/example/build/extension/dist",
  permissions: ["tabs"], hostPermissions: ["<all_urls>"], local: true, consoleUrl: "http://localhost:6060", defaultConsoleUrl: "http://localhost:5050",
  hostPlatform: "mac", features: ["focus", "probe", "share"], build: OFFERED,
  stableFolder: { status: "verified", build: OFFERED, reason: null, path: STABLE }, ...patch,
});
const connected = (patch: Partial<NonNullable<BrowserStatus["extension"]>> = {}): BrowserStatus => ({
  connected: true, groups: [], handoffs: [],
  extension: { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe", "share"], build: OFFERED, layout: "versioned", ...patch },
});

describe("the stable folder as Settings may use it", () => {
  it("is ready only when it names exactly the build this console offers, with its path only for this computer", () => {
    expect(stableFolder(pkg())).toEqual({ kind: "ready", build: OFFERED, path: STABLE });
    expect(stableFolder(pkg({ local: false, stableFolder: { status: "verified", build: OFFERED, reason: null, path: null } }))).toEqual({ kind: "ready", build: OFFERED, path: null });
    // A path is never taken for another device, even if one were sent.
    expect(stableFolder(pkg({ local: false }))).toEqual({ kind: "ready", build: OFFERED, path: null });
  });

  it("is inconsistent when it names another build than the one this console offers, or this console's build does not verify", () => {
    expect(stableFolder(pkg({ stableFolder: { status: "verified", build: OTHER, reason: null, path: STABLE } }))).toEqual({ kind: "inconsistent" });
    expect(stableFolder(pkg({ build: null }))).toEqual({ kind: "inconsistent" });
  });

  it.each([
    ["an older console that doesn't say", pkg({ stableFolder: undefined })],
    ["a console that keeps none", pkg({ stableFolder: { status: "unsupported", build: null, reason: null, path: null } })],
    ["a console without a build", pkg({ available: false })],
  ])("is none for %s", (_label, value) => {
    expect(stableFolder(value)).toEqual({ kind: "none" });
  });

  it("keeps pending, uncertain and refusals apart, and claims nothing for a status it doesn't know", () => {
    expect(stableFolder(pkg({ stableFolder: { status: "pending", build: null, reason: null, path: null } }))).toEqual({ kind: "pending" });
    expect(stableFolder(pkg({ stableFolder: { status: "uncertain", build: null, reason: null, path: null } }))).toEqual({ kind: "uncertain" });
    expect(stableFolder(pkg({ stableFolder: { status: "refused", build: null, reason: "lifecycle_busy", path: null } }))).toEqual({ kind: "refused", reason: "lifecycle_busy", refusal: "retry" });
    expect(stableFolder(pkg({ stableFolder: { status: "later" as never, build: OFFERED, reason: null, path: STABLE } }))).toEqual({ kind: "uncertain" });
  });

  it.each([
    ["lifecycle_busy", "retry"], ["authority_lost", "retry"], ["not_serving_console", "retry"],
    ["foreign_entry", "changed"], ["pointer_modified", "changed"], ["root_replaced", "changed"], ["record_invalid", "changed"],
    ["retention_full", "full"],
    ["source_unverified", "error"], ["lifecycle_unverified", "error"], ["io_error", "error"], ["a reason from a newer console", "error"],
  ])("sorts the refusal %s as %s", (reason, kind) => {
    expect(refusalKind(reason)).toBe(kind);
  });
});

describe("the build Chrome runs", () => {
  it("matches only on the same fingerprint, never on the version alone", () => {
    expect(runningBuild(connected(), pkg(), true)).toEqual({ kind: "matches", build: OFFERED });
    expect(runningBuild(connected({ build: OTHER }), pkg(), true)).toEqual({ kind: "differs", running: OTHER, offered: OFFERED, sameVersion: true });
    // The same version without a fingerprint: an earlier build, since every build this console offers reports one.
    const { build: _none, layout: _layout, ...legacy } = connected().extension!;
    expect(runningBuild({ ...connected(), extension: legacy }, pkg(), true)).toEqual({ kind: "differs", running: null, offered: OFFERED, sameVersion: true });
    expect(runningBuild(connected({ build: "not-a-fingerprint" }), pkg(), true)).toMatchObject({ kind: "differs", running: null });
  });

  it("claims nothing while the console's answers predate the connection, or without a connection", () => {
    expect(runningBuild(connected(), pkg(), false)).toEqual({ kind: "checking" });
    expect(runningBuild({ connected: false, extension: null, groups: [], handoffs: [] }, pkg(), true)).toEqual({ kind: "disconnected" });
    expect(runningBuild(null, pkg(), true)).toEqual({ kind: "disconnected" });
  });

  it("without this console's fingerprint, proves another build only by version or a missing ability", () => {
    expect(runningBuild(connected(), pkg({ build: null }), true)).toEqual({ kind: "unknown" });
    expect(runningBuild(connected({ version: "0.29.0" }), pkg({ build: null }), true)).toMatchObject({ kind: "differs", offered: null, sameVersion: false });
    expect(runningBuild(connected({ features: ["focus"] }), pkg({ build: null }), true)).toMatchObject({ kind: "differs", offered: null, sameVersion: true });
    expect(runningBuild(connected(), null, true)).toEqual({ kind: "unknown" });
    expect(runningBuild(connected(), pkg({ available: false }), true)).toEqual({ kind: "unknown" });
  });
});

describe("what to do about it", () => {
  const ready: StableFolder = { kind: "ready", build: OFFERED, path: STABLE };
  const differs = { kind: "differs", running: OTHER, offered: OFFERED, sameVersion: true } as const;
  const matches = { kind: "matches", build: OFFERED } as const;

  it("reloads only a copy laid out like the stable folder, and moves any other to it once", () => {
    expect(advice(differs, ready, "versioned")).toEqual({ kind: "reload" });
    expect(advice(differs, ready, "flat")).toEqual({ kind: "move", needed: true });
    // An older copy that doesn't say: ↻ may not help, loading the stable folder always does.
    expect(advice(differs, ready, undefined)).toEqual({ kind: "move", needed: true });
  });

  it("recommends the move for an up-to-date copy from a build folder, and nothing else", () => {
    expect(advice(matches, ready, "flat")).toEqual({ kind: "move", needed: false });
    expect(advice(matches, ready, "versioned")).toEqual({ kind: "none" });
    expect(advice(matches, ready, undefined)).toEqual({ kind: "none" });
    expect(advice(matches, { kind: "none" }, "flat")).toEqual({ kind: "none" });
    expect(advice({ kind: "checking" }, ready, "flat")).toEqual({ kind: "none" });
  });

  it("never suggests a reload the stable folder can't answer: while it is prepared, refused, uncertain or inconsistent", () => {
    expect(advice(differs, { kind: "pending" }, "versioned")).toEqual({ kind: "wait" });
    for (const folder of [
      { kind: "refused", reason: "lifecycle_busy", refusal: "retry" }, { kind: "uncertain" }, { kind: "inconsistent" },
    ] as const) expect(advice(differs, folder, "versioned")).toEqual({ kind: "unavailable" });
    // A console that keeps no stable folder: its own build folder, as before.
    expect(advice(differs, { kind: "none" }, "flat")).toEqual({ kind: "reload-folder" });
  });

  it("labels a proven mismatch reload required, unless reloading can't help yet", () => {
    expect(connectedLabel(matches, { kind: "none" })).toBe("Connected");
    expect(connectedLabel({ kind: "unknown" }, { kind: "none" })).toBe("Connected");
    expect(connectedLabel({ kind: "checking" }, { kind: "none" })).toBe("Connected");
    expect(connectedLabel(differs, { kind: "reload" })).toBe("Connected · reload required");
    expect(connectedLabel(differs, { kind: "move", needed: true })).toBe("Connected · reload required");
    expect(connectedLabel(differs, { kind: "reload-folder" })).toBe("Connected · reload required");
    expect(connectedLabel(differs, { kind: "wait" })).toBe("Connected · older build");
    expect(connectedLabel(differs, { kind: "unavailable" })).toBe("Connected · older build");
  });

  it("shows a fingerprint by its first 12 hex", () => {
    expect(shortBuild(OFFERED)).toBe("0123456789ab");
  });
});
