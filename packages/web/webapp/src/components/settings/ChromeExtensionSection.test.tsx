import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api, ApiError } from "../../api";
import { BROWSER_CHANGED_EVENT } from "../../shared-chrome";
import { ChromeExtensionSection, STABLE_FOLDER_POLL_MS } from "./ChromeExtensionSection";

/**
 * Settings → Chrome extension against the stable folder, in jsdom: which
 * folder set-up offers, what the state says about the build Chrome runs, what
 * to do about it, and how answers that arrive late, fail, or belong to an
 * earlier connection are kept from saying anything. Fingerprints, folders and
 * addresses are fictional.
 */

/**
 * The page's text at every commit, recorded by a pass-through wrapper around
 * a component the section renders each time: layout effects run after the
 * commit's DOM changes and before anything else can, so a state that was
 * shown even for one render is in here.
 */
const commits = vi.hoisted((): string[] => []);
vi.mock("./BrowserAgentCheck", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./BrowserAgentCheck")>();
  const { createElement, useLayoutEffect } = await import("react");
  function Recorded(props: Parameters<typeof actual.BrowserAgentCheck>[0]) {
    useLayoutEffect(() => { commits.push(document.body.textContent ?? ""); });
    return createElement(actual.BrowserAgentCheck, props);
  }
  return { ...actual, BrowserAgentCheck: Recorded };
});

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../../../src/contracts.js").WebBrowserTestResult;

const OFFERED = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);
const STABLE = "/Users/example/.mono-agent/extensions/chrome";
const FOLDER = "/Users/example/.mono-agent/runtimes/agent-app/0.30.1/example/node_modules/@mono-agent/web/extension/dist";
/** Words that would give a difference an age or guess the folder Chrome loaded. */
const NO_AGE_OR_PATH_GUESS = /\b(?:older|earlier|newer|predates)\b|was loaded from|Chrome loads|another copy of the folder|update replaces/u;

const verified = { status: "verified", build: OFFERED, reason: null, path: STABLE } as const;
const unsupported = { status: "unsupported", build: null, reason: null, path: null } as const;
const localPackage = (patch: Partial<ExtensionPackage> = {}): ExtensionPackage => ({
  id: "kehghgpcncogfhnhfjcflnclopebgfcj", available: true, version: "0.30.1", directory: FOLDER,
  permissions: ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"], hostPermissions: ["<all_urls>"],
  local: true, consoleUrl: "http://localhost:6060", defaultConsoleUrl: "http://localhost:5050", hostPlatform: "mac", features: ["focus", "probe", "share"],
  build: OFFERED, stableFolder: verified, ...patch,
});
const remotePackage = (patch: Partial<ExtensionPackage> = {}): ExtensionPackage => localPackage({
  directory: null, local: false, hostPlatform: null, stableFolder: { ...verified, path: null }, ...patch,
});
const disconnected = (): BrowserStatus => ({ connected: false, extension: null, groups: [], handoffs: [] });
const connected = (patch: Partial<NonNullable<BrowserStatus["extension"]>> = {}, status: Partial<BrowserStatus> = {}): BrowserStatus => ({
  connected: true, groups: [], handoffs: [],
  extension: { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe", "share"], build: OFFERED, layout: "versioned", ...patch },
  ...status,
});
/** A copy that reports no build (and so no layout either). */
const unreported = (patch: Partial<NonNullable<BrowserStatus["extension"]>> = {}): BrowserStatus => {
  const { build: _build, layout: _layout, ...copy } = connected(patch).extension!;
  return { ...connected(), extension: copy };
};
const stable = (status: "pending" | "uncertain" | "refused", reason: string | null = null) =>
  ({ status, build: null, reason, path: null }) as unknown as ExtensionPackage["stableFolder"];
const testResult = (patch: Partial<TestResult["extension"]> = {}): TestResult => ({
  extension: { ...connected().extension!, features: ["focus", "probe", "share"], ...patch },
  roundTripMs: 5, permissions: ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"], hostAccess: "all",
});

const push = (status: BrowserStatus): void => {
  act(() => { window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status })); });
};
const state = (): HTMLElement => document.querySelector<HTMLElement>(".connect-chrome-state")!;
const attention = (): HTMLElement => screen.getByRole("region", { name: "Needs attention" });
const poll150 = async (): Promise<void> => {
  for (let poll = 0; poll < 150; poll += 1) await act(async () => { await vi.advanceTimersByTimeAsync(STABLE_FOLDER_POLL_MS); });
};

function mockConsole(pkg: ExtensionPackage | (() => Promise<ExtensionPackage>), status: BrowserStatus) {
  const read = vi.spyOn(api, "browserExtensionPackage").mockImplementation(typeof pkg === "function" ? pkg : async () => pkg);
  const statusRead = vi.spyOn(api, "browserStatus").mockResolvedValue(status);
  const test = vi.spyOn(api, "browserTest");
  return { read, statusRead, test };
}

async function open(): Promise<HTMLElement> {
  const view = render(<div className="settings-page"><ChromeExtensionSection agent={null} live supported /></div>);
  await waitFor(() => expect(state().textContent).not.toBe("Checking…"));
  return view.container;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  commits.length = 0;
});

describe("set-up from the stable folder", () => {
  it("offers the stable folder as the folder to load on this computer, once, and not the build folder", async () => {
    mockConsole(localPackage(), disconnected());
    const page = await open();
    const steps = screen.getByRole("list", { name: "Connect Chrome on this computer" });
    expect(within(steps).getByText("Load unpacked, and choose the stable folder")).toBeInTheDocument();
    expect(within(steps).getByText(STABLE)).toBeInTheDocument();
    expect(within(steps).getByRole("button", { name: "Copy the stable folder path" })).toBeInTheDocument();
    expect(within(steps).getByText(/You load it once\. After each console update, press ↻ on its card/u)).toBeInTheDocument();
    expect(page.textContent).not.toContain(FOLDER);
    expect(state()).toHaveTextContent("Waiting for Chrome…");
  });

  it("while the folder is prepared, waits for it and keeps the build folder one step away; reads again until it is ready", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer = localPackage({ stableFolder: stable("pending") });
    const { read } = mockConsole(async () => answer, disconnected());
    await open();
    const steps = screen.getByRole("list", { name: "Connect Chrome on this computer" });
    expect(within(steps).getByText(/This console is preparing its stable folder\. This page updates by itself/u)).toBeInTheDocument();
    const fallback = within(steps).getByText("Use this console's build folder instead").closest("details")!;
    expect(fallback.open).toBe(false);
    expect(within(fallback).getByText(FOLDER)).toBeInTheDocument();
    const before = read.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(STABLE_FOLDER_POLL_MS); });
    expect(read.mock.calls.length).toBe(before + 1);
    answer = localPackage();
    await act(async () => { await vi.advanceTimersByTimeAsync(STABLE_FOLDER_POLL_MS); });
    await waitFor(() => expect(within(screen.getByRole("list", { name: "Connect Chrome on this computer" })).getByText(STABLE)).toBeInTheDocument());
    // Ready: no more reads.
    const settled = read.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(STABLE_FOLDER_POLL_MS * 5); });
    expect(read.mock.calls.length).toBe(settled);
  });

  it("stops reading after five minutes of preparing, and lets the user check again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { read } = mockConsole(localPackage({ stableFolder: stable("pending") }), disconnected());
    await open();
    await poll150();
    const steps = screen.getByRole("list", { name: "Connect Chrome on this computer" });
    await waitFor(() => expect(within(steps).getByRole("button", { name: "Check again" })).toBeInTheDocument());
    const stopped = read.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(STABLE_FOLDER_POLL_MS * 5); });
    expect(read.mock.calls.length).toBe(stopped);
    await act(async () => { within(steps).getByRole("button", { name: "Check again" }).click(); });
    await waitFor(() => expect(read.mock.calls.length).toBe(stopped + 1));
  });

  it.each([
    ["refused while an update ran", stable("refused", "lifecycle_busy"), /couldn't update its stable folder when it started \(lifecycle_busy\).*mono-agent web restart/u],
    ["found other than the console left it", stable("refused", "foreign_entry"), /found its stable folder other than it left it \(foreign_entry\).*rename the folder ~\/\.mono-agent\/extensions/u],
    ["full", stable("refused", "retention_full"), /holds as many builds as it keeps \(retention_full\).*never deletes them by itself/u],
    ["uncertain", stable("uncertain"), /may have changed its stable folder but couldn't confirm it/u],
    ["inconsistent with this console", { ...verified, build: OTHER }, /The stable folder and the build this console offers don't match/u],
  ])("says why the stable folder isn't ready (%s) and offers the build folder until it is, never deleting anything", async (_label, folder, text) => {
    mockConsole(localPackage({ stableFolder: folder as ExtensionPackage["stableFolder"] }), disconnected());
    await open();
    const steps = screen.getByRole("list", { name: "Connect Chrome on this computer" });
    expect(within(steps).getByText("Load unpacked, and choose this folder")).toBeInTheDocument();
    expect(steps.textContent).toMatch(text);
    expect(within(steps).getByText(FOLDER)).toBeInTheDocument();
    expect(steps.textContent).not.toContain(STABLE);
    expect(steps.textContent).not.toMatch(/\bdelete (it|the|them)\b|rm -|Remove the folder/u);
  });

  it("keeps the build folder as the one to load where the console keeps no stable folder", async () => {
    mockConsole(localPackage({ stableFolder: unsupported }), disconnected());
    const page = await open();
    const steps = screen.getByRole("list", { name: "Connect Chrome on this computer" });
    expect(within(steps).getByText("Load unpacked, and choose this folder")).toBeInTheDocument();
    expect(within(steps).getByRole("button", { name: "Copy the folder path" })).toBeInTheDocument();
    expect(page.textContent).not.toMatch(/stable folder/u);
  });
});

describe("the build Chrome runs", () => {
  it("says reload required for the same version but another build, warns about unsent text first, and confirms the build after ↻", async () => {
    mockConsole(localPackage(), connected({ build: OTHER }));
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(document.body.textContent).not.toContain("Up to date");
    const needs = attention();
    expect(needs).toHaveTextContent("Reload required.");
    expect(needs).toHaveTextContent(`Chrome runs build ${OTHER.slice(0, 12)}, with the same version number (0.30.1) as this console's build ${OFFERED.slice(0, 12)}.`);
    expect(needs).toHaveTextContent("Reloading closes Chrome's side panel, and anything not yet sent there (a message, its attachments, design notes) may be lost: send or copy it first. Settings never reloads the extension for you.");
    expect(needs).toHaveTextContent("Then press ↻ on the extension's card in chrome://extensions; this page confirms the new build when it reconnects.");
    // If ↻ didn't help, the stable folder is loaded once more: no guess about which folder Chrome uses.
    expect(needs).toHaveTextContent("If it still shows another build afterwards, Load unpacked the stable folder in the set-up steps below.");
    expect(needs.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
    // The running build in the connection's summary (also in the folded set-up steps).
    expect(screen.getAllByText(/^mono-agent for Chrome 0\.30\.1 · protocol 1 · Chrome on Mac · since .* · build fedcba987654$/u)[0]).toBeInTheDocument();
    // The user pressed ↻: a new connection, running this console's build.
    push(connected({ connectedAt: "2030-01-02T10:09:00.000Z" }));
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    expect(screen.getAllByText(/· build 0123456789ab$/u)[0]).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("moves a copy laid out like a build folder to the stable folder once, instead of a reload that may not load this build", async () => {
    mockConsole(localPackage(), connected({ build: OTHER, layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    const needs = attention();
    expect(needs).toHaveTextContent("It runs from a folder laid out like a build folder or the download, not like the stable folder, so ↻ may not load this console's build.");
    expect(needs).toHaveTextContent("Move it to the stable folder once; after that, each update needs only ↻ on its card.");
    expect(within(needs).getByText(STABLE)).toBeInTheDocument();
    expect(within(needs).getByRole("button", { name: "Copy the stable folder path" })).toBeInTheDocument();
    expect(needs).toHaveTextContent("Send or copy anything not yet sent in Chrome's side panel");
    expect(needs).toHaveTextContent("if it still shows the old one, Remove it and choose Load unpacked again.");
    expect(needs).toHaveTextContent("This page confirms the build Chrome runs once it reconnects.");
    expect(needs.textContent).not.toContain("press ↻ on the extension's card");
    expect(needs.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
  });

  it("says a copy without a layout may not load this build with ↻, without guessing its folder", async () => {
    mockConsole(localPackage(), connected({ build: OTHER, layout: undefined }));
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(attention()).toHaveTextContent("It doesn't say how its folder is laid out, so ↻ may not load this console's build.");
    expect(attention().textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
  });

  it.each([
    ["no build", unreported()],
    ["a malformed build", connected({ build: "not-a-fingerprint", layout: undefined })],
  ])("a copy that reports %s at the same version and abilities is unconfirmed, not reload required, with the move as an option that confirms it", async (_label, status) => {
    mockConsole(localPackage(), status);
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(state()).toHaveClass("is-connected");
    expect(screen.getByText("The same version as this console's copy, but it doesn't report its build, so Settings can't confirm which one it runs (see below).")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
    const optional = screen.getByRole("region", { name: "Optional" });
    expect(optional).toHaveTextContent("It doesn't report its build, so Settings can't confirm that it runs this console's build. Move it to the stable folder once");
    expect(optional).toHaveTextContent("Send or copy anything not yet sent in Chrome's side panel");
    expect(optional).toHaveTextContent("This page confirms the build Chrome runs once it reconnects.");
    expect(document.body.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
    // (Troubleshooting, folded away, still names the label it explains.)
    expect(document.body.textContent).not.toMatch(/Up to date|Reload required\./u);
    // Moved: the page confirms the build.
    push(connected({ connectedAt: "2030-01-02T10:12:00.000Z" }));
    await waitFor(() => expect(screen.getByText("Up to date with this console.")).toBeInTheDocument());
    expect(screen.queryByRole("region", { name: "Optional" })).toBeNull();
  });

  it.each([
    ["another version", connected({ version: "0.29.0" }), "Chrome's copy reports this console's build 0123456789ab, but version 0.29.0 (this console's is 0.30.1), so it doesn't match that build."],
    ["a missing ability", connected({ features: ["focus", "probe"] }), "Chrome's copy reports this console's build 0123456789ab, but lacks Share this tab, so it doesn't match that build."],
  ])("doesn't call a copy with this console's fingerprint up to date when it reports %s", async (_label, status, text) => {
    mockConsole(localPackage(), status);
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(document.body.textContent).not.toContain("Up to date");
    expect(attention()).toHaveTextContent(text);
    expect(attention()).toHaveTextContent("Then press ↻ on the extension's card");
  });

  it.each([
    ["a later version", unreported({ version: "0.31.0" }), "Chrome runs a copy that reports no build, at version 0.31.0; this console's build is 0123456789ab (version 0.30.1)."],
    ["an earlier version", unreported({ version: "0.29.0" }), "Chrome runs a copy that reports no build, at version 0.29.0; this console's build is 0123456789ab (version 0.30.1)."],
    ["the same version without an ability", unreported({ features: ["focus"] }), "Chrome runs a copy that reports no build, with the same version number (0.30.1) as this console's build 0123456789ab. It lacks the connection test and Share this tab, which this console's build has."],
    ["another fingerprint at a later version", connected({ build: OTHER, version: "0.31.0" }), "Chrome runs build fedcba987654 (version 0.31.0); this console's is 0123456789ab (version 0.30.1)."],
  ])("describes what differs, never which is older (%s)", async (_label, status, text) => {
    mockConsole(localPackage(), status);
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(attention()).toHaveTextContent(text);
    expect(document.body.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
  });

  it("recommends the move for an up-to-date copy laid out like a build folder, without a warning", async () => {
    mockConsole(localPackage(), connected({ layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
    expect(screen.getByRole("region", { name: "Recommended" })).toHaveTextContent("Chrome runs this console's build from a folder laid out like a build folder or the download, so ↻ may not pick up later console updates.");
    expect(document.body.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
  });

  it("is up to date with nothing more to do from the stable folder", async () => {
    mockConsole(localPackage(), connected());
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(state()).toHaveClass("is-connected");
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Recommended" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it.each([
    ["it is still being prepared", stable("pending"), /Until this console's stable folder is ready, ↻ may not load its build, so this page doesn't suggest it\..*preparing its stable folder/u],
    ["an update held it back", stable("refused", "lifecycle_busy"), /Settings can't confirm that the stable folder holds this console's build, so ↻ may load another one.*lifecycle_busy.*send or copy anything not yet sent in Chrome's side panel, then Load unpacked its own build folder/u],
    ["its state is uncertain", stable("uncertain"), /Settings can't confirm that the stable folder holds this console's build.*couldn't confirm it.*Load unpacked its own build folder/u],
    ["it names another build", { ...verified, build: OTHER }, /Settings can't confirm that the stable folder holds this console's build.*don't match.*Load unpacked its own build folder/u],
  ])("never suggests ↻ while Settings can't confirm the stable folder holds this console's build (%s)", async (_label, folder, text) => {
    mockConsole(localPackage({ stableFolder: folder as ExtensionPackage["stableFolder"] }), connected({ build: OTHER }));
    await open();
    expect(state()).toHaveTextContent("Connected · another build");
    expect(attention().textContent).toMatch(text);
    expect(attention().textContent).not.toMatch(/press ↻|Reload required|doesn't hold|won't help|wouldn't/u);
    expect(document.body.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
  });

  it("where the console keeps no stable folder, reloads from its build folder as before", async () => {
    mockConsole(localPackage({ stableFolder: unsupported }), connected({ build: OTHER, layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(attention()).toHaveTextContent("Then press ↻ on its card in chrome://extensions. If Chrome says its folder is missing, or this page still shows another build afterwards, Remove the extension and Load unpacked the folder in the set-up steps below.");
    expect(document.body.textContent).not.toMatch(/stable folder/u);
    expect(document.body.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
  });

  it("says the stable folder's trouble without alarm while Chrome runs this console's build", async () => {
    mockConsole(localPackage({ stableFolder: stable("refused", "foreign_entry") }), connected({ layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(screen.getByRole("region", { name: "Stable folder" })).toHaveTextContent(/foreign_entry.*Chrome keeps running its current build meanwhile/u);
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("claims nothing about a build this console can't verify, beyond a version or ability that differs", async () => {
    mockConsole(localPackage({ build: null, stableFolder: unsupported }), connected());
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(screen.getByText("The same version as this console's copy; Settings can't confirm which build it runs.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Up to date");
    push(connected({ connectedAt: "2030-01-02T10:05:00.000Z", features: ["focus"] }));
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    expect(attention()).toHaveTextContent("The connected copy has the same version number as this console's (0.30.1), but lacks the connection test and Share this tab.");
    expect(document.body.textContent).not.toMatch(NO_AGE_OR_PATH_GUESS);
  });

  it.each([
    ["↻ from the stable folder", localPackage(), connected({ build: OTHER })],
    ["the one-time move", localPackage(), connected({ build: OTHER, layout: "flat" })],
    ["the build folder while the stable folder is uncertain", localPackage({ stableFolder: stable("uncertain") }), connected({ build: OTHER })],
    ["↻ without a stable folder", localPackage({ stableFolder: unsupported }), connected({ build: OTHER, layout: "flat" })],
    ["removing a copy of another protocol", localPackage(), { ...disconnected(), refused: { version: "0.40.0", protocol: 2, at: "2030-01-02T10:00:00.000Z" } }],
  ])("says to send or copy what is unsent before any step that reloads, moves or removes it (%s)", async (_label, pkg, status) => {
    mockConsole(pkg, status);
    await open();
    const text = attention().textContent ?? "";
    const save = text.search(/send or copy/iu);
    expect(save).toBeGreaterThanOrEqual(0);
    expect(text.search(/press ↻|Load unpacked|Remove/u)).toBeGreaterThan(save);
  });
});

describe("answers that arrive late, fail, or belong to another connection", () => {
  it("re-reads the console's build on a new connection and says nothing until that answer, ignoring one overtaken", async () => {
    const answers: Array<{ resolve: (value: ExtensionPackage) => void; signal: AbortSignal | undefined }> = [];
    const { read } = mockConsole(async () => localPackage(), connected());
    await open();
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    read.mockImplementation((signal) => new Promise((resolve) => { answers.push({ resolve, signal }); }));
    // The console updated, and Chrome reconnected still running the earlier build: until the console is read again, nothing is claimed.
    push(connected({ connectedAt: "2030-01-02T10:20:00.000Z" }));
    await waitFor(() => expect(answers).toHaveLength(1));
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(screen.getByText("Checking which build it runs…")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Up to date");
    // Another reconnection overtakes that read: its late answer is dropped.
    push(connected({ connectedAt: "2030-01-02T10:21:00.000Z" }));
    await waitFor(() => expect(answers).toHaveLength(2));
    expect(answers[0]!.signal?.aborted).toBe(true);
    answers[1]!.resolve(localPackage({ build: OTHER, stableFolder: { ...verified, build: OTHER } }));
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    answers[0]!.resolve(localPackage());
    await new Promise((settle) => setTimeout(settle, 20));
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(attention()).toHaveTextContent(`this console's build ${OTHER.slice(0, 12)}`);
  });

  it("never shows a new connection beside the console's answer for the earlier one, not even for one render", async () => {
    const { read } = mockConsole(localPackage(), connected());
    await open();
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    read.mockImplementation(() => new Promise<ExtensionPackage>(() => undefined));
    commits.length = 0;
    push(connected({ connectedAt: "2030-01-02T10:20:00.000Z", build: OTHER }));
    await waitFor(() => expect(screen.getByText("Checking which build it runs…")).toBeInTheDocument());
    expect(commits.length).toBeGreaterThan(0);
    for (const text of commits) {
      expect(text).toContain("build fedcba987654");
      expect(text).not.toMatch(/Up to date|reload required|Reload required|Needs attention|Set-up steps|What it can do/u);
    }
  });

  it("says a failed re-read on a new connection, with Try again even when that fails too, and shows nothing from the earlier answer meanwhile", async () => {
    const { read } = mockConsole(localPackage(), connected());
    await open();
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    read.mockRejectedValue(new Error("offline"));
    push(connected({ connectedAt: "2030-01-02T10:20:00.000Z" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't read this console's extension build, so set-up isn't shown and Settings can't check the build Chrome runs.");
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(state()).toHaveTextContent(/^Connected$/u);
    // Nothing read for the earlier connection is shown as this one's: no claim, no set-up, no folder.
    expect(document.body.textContent).not.toMatch(/Up to date|Checking which build|reload required|Set-up steps/u);
    expect(document.body.textContent).not.toContain(STABLE);
    // Try again fails as well: it still says so, with Try again.
    const failed = read.mock.calls.length;
    await act(async () => { within(alert).getByRole("button", { name: "Try again" }).click(); });
    await waitFor(() => expect(read.mock.calls.length).toBe(failed + 1));
    const again = await screen.findByRole("button", { name: "Try again" });
    read.mockResolvedValue(localPackage());
    await act(async () => { again.click(); });
    await waitFor(() => expect(screen.getByText("Up to date with this console.")).toBeInTheDocument());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("re-reads on a replacement within the same millisecond, by another build or by an identical copy, and not for other news", async () => {
    const { read, statusRead } = mockConsole(localPackage(), connected());
    await open();
    const before = read.mock.calls.length;
    push(connected({ build: OTHER }));
    await waitFor(() => expect(read.mock.calls.length).toBe(before + 1));
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    push(connected({ build: OTHER }, { replacedAt: ["2030-01-02T10:02:00.000Z"] }));
    await waitFor(() => expect(read.mock.calls.length).toBe(before + 2));
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    push(connected({ build: OTHER }, { replacedAt: ["2030-01-02T10:02:00.000Z"], groups: [{ threadId: "t1", tabCount: 1, sharedTabCount: 0, agentConnected: true, driver: "agent" }] }));
    await new Promise((settle) => setTimeout(settle, 20));
    expect(read.mock.calls.length).toBe(before + 2);
    expect(statusRead).toHaveBeenCalledTimes(1);
  });

  it("keeps a test started as soon as its button appears", async () => {
    const { test } = mockConsole(localPackage(), connected());
    test.mockResolvedValue(testResult());
    // Click on the first DOM commit that offers the test, before passive effects run.
    const observer = new MutationObserver(() => {
      const button = screen.queryByRole("button", { name: "Test connection" });
      if (button === null) return;
      observer.disconnect();
      button.click();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await open();
    } finally {
      observer.disconnect();
    }
    expect(test).toHaveBeenCalledTimes(1);
    expect(test.mock.calls[0]![0]?.aborted).toBe(false);
    expect(await screen.findByRole("list", { name: "Connection test" })).toBeInTheDocument();
  });

  it("drops a connection test's result when the connection changes, from the first render with the new one, even within the same millisecond", async () => {
    const { test } = mockConsole(localPackage(), connected());
    test.mockResolvedValue(testResult());
    await open();
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    expect(await screen.findByRole("list", { name: "Connection test" })).toBeInTheDocument();
    commits.length = 0;
    // An identical copy replaced it in the same millisecond: only the relay's count of replacements tells.
    push(connected({}, { replacedAt: ["2030-01-02T10:02:00.000Z"] }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Connection test" })).toBeNull());
    expect(commits.length).toBeGreaterThan(0);
    for (const text of commits) expect(text).not.toContain("The extension answered in");
    // Another build in the same millisecond: gone too.
    await waitFor(() => expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled());
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    expect(await screen.findByRole("list", { name: "Connection test" })).toBeInTheDocument();
    push(connected({ build: OTHER }, { replacedAt: ["2030-01-02T10:02:00.000Z", "2030-01-02T10:02:00.000Z"] }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Connection test" })).toBeNull());
  });

  it("aborts a pending connection test on replacement and ignores its late answer", async () => {
    const { test } = mockConsole(localPackage(), connected());
    let answer!: (result: TestResult) => void;
    test.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await open();
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    const signal = test.mock.calls[0]![0];
    expect(signal?.aborted).toBe(false);
    push(connected({}, { replacedAt: ["2030-01-02T10:02:00.000Z"] }));
    expect(signal?.aborted).toBe(true);
    // Wait until the replacement can show a result before delivering the old one.
    await waitFor(() => expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled());
    await act(async () => { answer(testResult()); });
    expect(screen.queryByRole("list", { name: "Connection test" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sets aside a test answered by another copy with the same connection time", async () => {
    const { test } = mockConsole(localPackage(), connected());
    test.mockResolvedValue(testResult({ build: OTHER }));
    await open();
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    expect(await screen.findByRole("alert")).toHaveTextContent("Chrome reconnected during the test. Run it again.");
    expect(screen.queryByRole("list", { name: "Connection test" })).toBeNull();
  });

  it("reads nothing but this console's package, and only when the connection changes or the folder is prepared", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { read, statusRead } = mockConsole(localPackage(), connected());
    await open();
    const settled = read.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(read.mock.calls.length).toBe(settled);
    expect(statusRead).toHaveBeenCalledTimes(1);
  });
});

describe("a stable folder still being prepared after five minutes", () => {
  it.each([
    ["on this computer, with set-up folded away", localPackage({ stableFolder: stable("pending") })],
    ["on another device", remotePackage({ stableFolder: stable("pending") })],
  ])("keeps Check again in reach while Chrome runs another build (%s)", async (_label, pkg) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { read } = mockConsole(pkg, connected({ build: OTHER }));
    await open();
    expect(state()).toHaveTextContent("Connected · another build");
    expect(attention()).toHaveTextContent("This page updates by itself when it's ready.");
    await poll150();
    await waitFor(() => expect(within(attention()).getByRole("button", { name: "Check again" })).toBeInTheDocument());
    expect(attention()).not.toHaveTextContent("updates by itself");
    expect(attention().textContent).not.toMatch(/press ↻/u);
    const stopped = read.mock.calls.length;
    await act(async () => { within(attention()).getByRole("button", { name: "Check again" }).click(); });
    await waitFor(() => expect(read.mock.calls.length).toBe(stopped + 1));
  });

  it("keeps Check again in reach while Chrome runs this console's build, and checks afresh for a new connection", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { read } = mockConsole(localPackage({ stableFolder: stable("pending") }), connected());
    await open();
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    // No alarm while it is prepared as usual.
    expect(screen.queryByRole("region", { name: "Stable folder" })).toBeNull();
    await poll150();
    const aside = await screen.findByRole("region", { name: "Stable folder" });
    expect(within(aside).getByRole("button", { name: "Check again" })).toBeInTheDocument();
    expect(aside).toHaveTextContent("Chrome keeps running its current build meanwhile.");
    push(connected({ connectedAt: "2030-01-02T10:30:00.000Z" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Stable folder" })).toBeNull());
    await waitFor(() => expect(screen.getByText("Up to date with this console.")).toBeInTheDocument());
    const resumed = read.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(STABLE_FOLDER_POLL_MS); });
    expect(read.mock.calls.length).toBe(resumed + 1);
  });
});

describe("the connection test's advice", () => {
  it.each([
    ["laid out like the stable folder, which holds this build", localPackage(), "versioned" as const, "To reload it, send or copy anything not yet sent in Chrome's side panel, then press ↻ on its card in chrome://extensions."],
    ["laid out like a build folder", localPackage(), "flat" as const, "To reload it, send or copy anything not yet sent in Chrome's side panel, then Load unpacked the stable folder in the set-up steps below."],
    ["while the stable folder is uncertain", localPackage({ stableFolder: stable("uncertain") }), "versioned" as const, "To reload it, send or copy anything not yet sent in Chrome's side panel, then Load unpacked this console's own build folder in the set-up steps below."],
    ["while the stable folder is prepared", localPackage({ stableFolder: stable("pending") }), "versioned" as const, "To reload it, send or copy anything not yet sent in Chrome's side panel, then Load unpacked this console's own build folder in the set-up steps below."],
  ])("never advises a reload that may load another build when the test fails (%s)", async (_label, pkg, layout, fix) => {
    const { test } = mockConsole(pkg, connected({ layout }));
    test.mockRejectedValueOnce(new ApiError("outdated", 409, "browser_extension_outdated")).mockRejectedValueOnce(new ApiError("slow", 504, "browser_test_timeout"));
    await open();
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    const outdated = await screen.findByRole("alert");
    expect(outdated).toHaveTextContent(`This copy of the extension can't run the test. ${fix}`);
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(`The extension didn't answer within 3 seconds. Run the test again; if it still doesn't answer, reload it. ${fix}`));
    if (layout !== "versioned" || pkg.stableFolder?.status !== "verified") expect(screen.getByRole("alert").textContent).not.toContain("↻");
  });

  it("names what the copy lacks and how to load this build from where it runs", async () => {
    const lacking = { features: ["focus", "probe"], layout: "flat" as const };
    const { test } = mockConsole(localPackage(), connected(lacking));
    test.mockResolvedValue(testResult(lacking));
    await open();
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    const checks = await screen.findByRole("list", { name: "Connection test" });
    expect([...checks.querySelectorAll("li")].at(-1)!.textContent).toBe("This copy doesn't support Share this tab. To reload it, send or copy anything not yet sent in Chrome's side panel, then Load unpacked the stable folder in the set-up steps below.");
  });
});

describe("another device", () => {
  it("shows the state and what to do on the console's computer, never a path or a copy button", async () => {
    mockConsole(remotePackage(), connected({ build: OTHER }));
    const page = await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(attention()).toHaveTextContent("Load unpacked the stable folder Settings shows at http://localhost:6060 on the console's computer.");
    expect(page.textContent).not.toContain("/Users/");
    expect(screen.queryByRole("button", { name: /Copy/u })).toBeNull();
    expect(screen.queryByRole("list", { name: "Connect Chrome on this computer" })).toBeNull();
  });

  it("offers the optional move for a copy that reports no build, without a path", async () => {
    mockConsole(remotePackage(), unreported());
    const page = await open();
    expect(screen.getByRole("region", { name: "Optional" })).toHaveTextContent("select the stable folder Settings shows at http://localhost:6060 on the console's computer.");
    expect(page.textContent).not.toContain("/Users/");
    expect(screen.queryByRole("button", { name: /Copy/u })).toBeNull();
  });

  it("says why the stable folder isn't ready while Chrome isn't connected", async () => {
    mockConsole(remotePackage({ stableFolder: stable("refused", "lifecycle_busy") }), disconnected());
    const page = await open();
    expect(screen.getByRole("region", { name: "Set up on the console's computer" })).toHaveTextContent("lifecycle_busy");
    expect(page.textContent).not.toContain("/Users/");
  });
});
