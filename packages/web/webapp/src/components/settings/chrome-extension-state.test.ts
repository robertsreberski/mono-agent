import { describe, expect, it } from "vitest";

import {
  advice, connectedLabel, connectionGeneration, copyIdentity, loadWay, refusalKind, runningBuild, shortBuild, stableFolder, type StableFolder,
} from "./chrome-extension-state";

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../../../src/contracts.js").WebBrowserTestResult;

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
const connected = (patch: Partial<NonNullable<BrowserStatus["extension"]>> = {}, status: Partial<BrowserStatus> = {}): BrowserStatus => ({
  connected: true, groups: [], handoffs: [],
  extension: { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe", "share"], build: OFFERED, layout: "versioned", ...patch },
  ...status,
});
const { build: _none, layout: _layout, ...unreported } = connected().extension!;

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

describe("which connection the console's answers belong to", () => {
  it("is unknown without a status, none without a copy, and the copy itself otherwise", () => {
    expect(connectionGeneration(null)).toBeUndefined();
    expect(connectionGeneration({ connected: false, extension: null, groups: [], handoffs: [] })).toBe("none");
    expect(connectionGeneration(connected())).toBe(connectionGeneration(connected()));
  });

  it("tells copies apart that connected in the same millisecond: by what they report, then by the replacements counted", () => {
    const first = connectionGeneration(connected());
    for (const patch of [{ build: OTHER }, { layout: "flat" as const }, { version: "0.30.2" }, { features: ["focus"] }, { platform: "linux" as const }]) {
      expect(connectionGeneration(connected(patch))).not.toBe(first);
    }
    expect(connectionGeneration({ ...connected(), extension: unreported })).not.toBe(first);
    // An identical copy replacing the one before it within the same millisecond: the relay counts the replacement.
    expect(connectionGeneration(connected({}, { replacedAt: ["2030-01-02T10:02:00.000Z"] }))).not.toBe(first);
  });

  it("stays the same while only the groups, handoffs or a refusal change", () => {
    const first = connectionGeneration(connected());
    expect(connectionGeneration(connected({}, { groups: [{ threadId: "t1", tabCount: 2, sharedTabCount: 0, agentConnected: true, driver: "agent" }] }))).toBe(first);
    expect(connectionGeneration(connected({}, { handoffs: [{ handoffId: "h1", threadId: "t1", reason: "Sign in", expiresAt: "2030-01-02T10:10:00.000Z" }] }))).toBe(first);
  });

  it("is the same copy in a connection test's answer as in the status that reported it", () => {
    const answer: TestResult["extension"] = { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe", "share"], build: OFFERED, layout: "versioned" };
    expect(copyIdentity(answer)).toBe(copyIdentity(connected().extension!));
    expect(copyIdentity({ ...answer, build: OTHER })).not.toBe(copyIdentity(connected().extension!));
    // An older console's status without abilities reads as none, as a test answer says.
    const { features: _features, ...bare } = connected().extension!;
    expect(copyIdentity(bare)).toBe(copyIdentity({ ...answer, features: [] }));
  });
});

describe("the build Chrome runs", () => {
  it("matches only on the same fingerprint, never on the version alone", () => {
    expect(runningBuild(connected(), pkg(), true)).toEqual({ kind: "matches", build: OFFERED });
    expect(runningBuild(connected({ build: OTHER }), pkg(), true)).toEqual({ kind: "differs", running: OTHER, offered: OFFERED, sameVersion: true, lacking: [] });
  });

  it("proves nothing from a copy that reports no fingerprint, or a malformed one, at the same version and abilities", () => {
    expect(runningBuild({ ...connected(), extension: unreported }, pkg(), true)).toEqual({ kind: "unknown", why: "unreported" });
    expect(runningBuild(connected({ build: "not-a-fingerprint" }), pkg(), true)).toEqual({ kind: "unknown", why: "unreported" });
  });

  it("describes a copy without a fingerprint as another build only by what it shows: its version or a missing ability", () => {
    expect(runningBuild({ ...connected(), extension: { ...unreported, version: "0.29.0" } }, pkg(), true))
      .toEqual({ kind: "differs", running: null, offered: OFFERED, sameVersion: false, lacking: [] });
    // Another version may be a later one too (the console was rolled back): nothing here says older.
    expect(runningBuild({ ...connected(), extension: { ...unreported, version: "0.31.0" } }, pkg(), true)).toMatchObject({ kind: "differs", sameVersion: false });
    expect(runningBuild({ ...connected(), extension: { ...unreported, features: ["focus"] } }, pkg(), true))
      .toEqual({ kind: "differs", running: null, offered: OFFERED, sameVersion: true, lacking: ["probe", "share"] });
  });

  it("doesn't call a copy up to date when its fingerprint matches but its version or abilities contradict it", () => {
    expect(runningBuild(connected({ version: "0.29.0" }), pkg(), true)).toEqual({ kind: "differs", running: OFFERED, offered: OFFERED, sameVersion: false, lacking: [] });
    expect(runningBuild(connected({ features: ["focus", "probe"] }), pkg(), true)).toEqual({ kind: "differs", running: OFFERED, offered: OFFERED, sameVersion: true, lacking: ["share"] });
  });

  it("claims nothing while the console's answers belong to an earlier connection, or without a connection", () => {
    expect(runningBuild(connected(), pkg(), false)).toEqual({ kind: "checking" });
    expect(runningBuild(connected(), null, false)).toEqual({ kind: "checking" });
    expect(runningBuild({ connected: false, extension: null, groups: [], handoffs: [] }, pkg(), true)).toEqual({ kind: "disconnected" });
    expect(runningBuild(null, pkg(), true)).toEqual({ kind: "disconnected" });
  });

  it("without this console's fingerprint, shows another build only by version or a missing ability", () => {
    expect(runningBuild(connected(), pkg({ build: null }), true)).toEqual({ kind: "unknown", why: "unverified" });
    expect(runningBuild(connected({ version: "0.29.0" }), pkg({ build: null }), true)).toMatchObject({ kind: "differs", offered: null, sameVersion: false });
    expect(runningBuild(connected({ features: ["focus"] }), pkg({ build: null }), true)).toMatchObject({ kind: "differs", offered: null, sameVersion: true });
    // A failed read for this connection, or a console without a build: nothing to compare with.
    expect(runningBuild(connected(), null, true)).toEqual({ kind: "unknown", why: "no-build" });
    expect(runningBuild(connected(), pkg({ available: false }), true)).toEqual({ kind: "unknown", why: "no-build" });
  });
});

describe("what to do about it", () => {
  const ready: StableFolder = { kind: "ready", build: OFFERED, path: STABLE };
  const differs = { kind: "differs", running: OTHER, offered: OFFERED, sameVersion: true, lacking: [] } as const;
  const matches = { kind: "matches", build: OFFERED } as const;
  const notReady = [{ kind: "refused", reason: "lifecycle_busy", refusal: "retry" }, { kind: "uncertain" }, { kind: "inconsistent" }] as const;

  it("reloads only a copy laid out like the stable folder, and moves any other to it once", () => {
    expect(advice(differs, ready, "versioned")).toEqual({ kind: "reload" });
    expect(advice(differs, ready, "flat")).toEqual({ kind: "move", needed: true });
    // A copy that doesn't say: ↻ may not help, loading the stable folder does.
    expect(advice(differs, ready, undefined)).toEqual({ kind: "move", needed: true });
  });

  it("recommends the move for an up-to-date copy laid out like a build folder, and nothing else", () => {
    expect(advice(matches, ready, "flat")).toEqual({ kind: "move", needed: false });
    expect(advice(matches, ready, "versioned")).toEqual({ kind: "none" });
    expect(advice(matches, ready, undefined)).toEqual({ kind: "none" });
    expect(advice(matches, { kind: "none" }, "flat")).toEqual({ kind: "none" });
    expect(advice({ kind: "checking" }, ready, "flat")).toEqual({ kind: "none" });
  });

  it("offers a copy that reports no build the move as an option, so its build can be confirmed, never as required", () => {
    expect(advice({ kind: "unknown", why: "unreported" }, ready, undefined)).toEqual({ kind: "move", needed: false });
    expect(advice({ kind: "unknown", why: "unreported" }, { kind: "pending" }, undefined)).toEqual({ kind: "none" });
    expect(advice({ kind: "unknown", why: "unreported" }, { kind: "none" }, undefined)).toEqual({ kind: "none" });
    expect(advice({ kind: "unknown", why: "unverified" }, ready, undefined)).toEqual({ kind: "none" });
    expect(connectedLabel({ kind: "unknown", why: "unreported" }, { kind: "move", needed: false })).toBe("Connected");
  });

  it("never suggests a reload the stable folder isn't confirmed to answer: while it is prepared, refused, uncertain or inconsistent", () => {
    expect(advice(differs, { kind: "pending" }, "versioned")).toEqual({ kind: "wait" });
    for (const folder of notReady) expect(advice(differs, folder, "versioned")).toEqual({ kind: "unavailable" });
    // A console that keeps no stable folder: its own build folder, as before.
    expect(advice(differs, { kind: "none" }, "flat")).toEqual({ kind: "reload-folder" });
  });

  it("loads this console's build by ↻ only where ↻ loads it", () => {
    expect(loadWay(ready, "versioned")).toBe("reload");
    expect(loadWay({ kind: "none" }, "flat")).toBe("reload");
    expect(loadWay(ready, "flat")).toBe("move");
    expect(loadWay(ready, undefined)).toBe("move");
    expect(loadWay({ kind: "pending" }, "versioned")).toBe("wait");
    for (const folder of notReady) expect(loadWay(folder, "versioned")).toBe("build-folder");
  });

  it("labels an observed difference reload required where a safe step exists, and another build (never older) where it doesn't", () => {
    expect(connectedLabel(matches, { kind: "none" })).toBe("Connected");
    expect(connectedLabel({ kind: "unknown", why: "unverified" }, { kind: "none" })).toBe("Connected");
    expect(connectedLabel({ kind: "checking" }, { kind: "none" })).toBe("Connected");
    expect(connectedLabel(differs, { kind: "reload" })).toBe("Connected · reload required");
    expect(connectedLabel(differs, { kind: "move", needed: true })).toBe("Connected · reload required");
    expect(connectedLabel(differs, { kind: "reload-folder" })).toBe("Connected · reload required");
    expect(connectedLabel(differs, { kind: "wait" })).toBe("Connected · another build");
    expect(connectedLabel(differs, { kind: "unavailable" })).toBe("Connected · another build");
  });

  it("shows a fingerprint by its first 12 hex", () => {
    expect(shortBuild(OFFERED)).toBe("0123456789ab");
  });
});
