import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "../../api";
import { BROWSER_CHANGED_EVENT } from "../../shared-chrome";
import { ChromeExtensionSection, STABLE_FOLDER_POLL_MS } from "./ChromeExtensionSection";

/**
 * Settings → Chrome extension against the stable folder, in jsdom: which
 * folder set-up offers, what the state says about the build Chrome runs, what
 * to do about it, and how answers that arrive late or for an earlier
 * connection are kept from saying anything. Fingerprints, folders and
 * addresses are fictional.
 */

type ExtensionPackage = import("../../../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../../../src/contracts.js").WebBrowserTestResult;

const OFFERED = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);
const STABLE = "/Users/example/.mono-agent/extensions/chrome";
const FOLDER = "/Users/example/.mono-agent/runtimes/agent-app/0.30.1/example/node_modules/@mono-agent/web/extension/dist";

const verified = { status: "verified", build: OFFERED, reason: null, path: STABLE } as const;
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
const connected = (patch: Partial<NonNullable<BrowserStatus["extension"]>> = {}): BrowserStatus => ({
  connected: true, groups: [], handoffs: [],
  extension: { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe", "share"], build: OFFERED, layout: "versioned", ...patch },
});
const stable = (status: "pending" | "uncertain" | "refused", reason: string | null = null) =>
  ({ status, build: null, reason, path: null }) as unknown as ExtensionPackage["stableFolder"];

const push = (status: BrowserStatus): void => {
  act(() => { window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status })); });
};
const state = (): HTMLElement => document.querySelector<HTMLElement>(".connect-chrome-state")!;
const attention = (): HTMLElement => screen.getByRole("region", { name: "Needs attention" });

function mockConsole(pkg: ExtensionPackage | (() => Promise<ExtensionPackage>), status: BrowserStatus) {
  const read = vi.spyOn(api, "browserExtensionPackage").mockImplementation(typeof pkg === "function" ? pkg : async () => pkg);
  vi.spyOn(api, "browserStatus").mockResolvedValue(status);
  const test = vi.spyOn(api, "browserTest");
  return { read, test };
}

async function open(): Promise<HTMLElement> {
  const view = render(<div className="settings-page"><ChromeExtensionSection agent={null} live supported /></div>);
  await waitFor(() => expect(state().textContent).not.toBe("Checking…"));
  return view.container;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
    for (let poll = 0; poll < 150; poll += 1) await act(async () => { await vi.advanceTimersByTimeAsync(STABLE_FOLDER_POLL_MS); });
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
    ["changed by something else", stable("refused", "foreign_entry"), /Something other than this console changed its stable folder \(foreign_entry\).*rename the folder ~\/\.mono-agent\/extensions/u],
    ["full", stable("refused", "retention_full"), /holds as many builds as it keeps \(retention_full\).*never deletes them by itself/u],
    ["uncertain", stable("uncertain"), /may have changed its stable folder but couldn't confirm it/u],
    ["inconsistent with this console", { ...verified, build: OTHER }, /doesn't hold the build this console offers/u],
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
    mockConsole(localPackage({ stableFolder: { status: "unsupported", build: null, reason: null, path: null } }), disconnected());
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
    // The running build in the connection's summary (also in the folded set-up steps).
    expect(screen.getAllByText(/^mono-agent for Chrome 0\.30\.1 · protocol 1 · Chrome on Mac · since .* · build fedcba987654$/u)[0]).toBeInTheDocument();
    // The user pressed ↻: a new connection, running this console's build.
    push(connected({ connectedAt: "2030-01-02T10:09:00.000Z" }));
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    expect(screen.getAllByText(/· build 0123456789ab$/u)[0]).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("moves a copy from a build folder to the stable folder once, instead of a reload that can't help", async () => {
    mockConsole(localPackage(), connected({ build: OTHER, layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    const needs = attention();
    expect(needs).toHaveTextContent("It was loaded from a folder that a console update replaces, so ↻ can't bring it up to date.");
    expect(needs).toHaveTextContent("Move it to the stable folder once; after that, each update needs only ↻ on its card.");
    expect(within(needs).getByText(STABLE)).toBeInTheDocument();
    expect(within(needs).getByRole("button", { name: "Copy the stable folder path" })).toBeInTheDocument();
    expect(needs).toHaveTextContent("Send or copy anything not yet sent in Chrome's side panel");
    expect(needs).toHaveTextContent("if it still shows the old one, Remove it and choose Load unpacked again.");
    expect(needs.textContent).not.toContain("press ↻ on the extension's card");
  });

  it("moves an earlier copy that reports no build, whatever its version says", async () => {
    const { build: _build, layout: _layout, ...legacy } = connected().extension!;
    mockConsole(localPackage(), { ...connected(), extension: legacy });
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(attention()).toHaveTextContent("Chrome runs an earlier build (version 0.30.1) that predates build checks; this console's is 0123456789ab with the same version number.");
    expect(attention()).toHaveTextContent("Move it to the stable folder once");
  });

  it("recommends the move for an up-to-date copy loaded from a build folder, without a warning", async () => {
    mockConsole(localPackage(), connected({ layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(screen.getByText("Up to date with this console.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
    expect(screen.getByRole("region", { name: "Recommended" })).toHaveTextContent("Chrome runs this console's build from a folder that the next console update replaces.");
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
    ["it is still being prepared", stable("pending"), "Connected · older build", /still preparing its stable folder, so reloading wouldn't load its build yet/u],
    ["an update held it back", stable("refused", "lifecycle_busy"), "Connected · older build", /reloading won't help yet.*lifecycle_busy.*Load unpacked its own build folder/u],
    ["its state is uncertain", stable("uncertain"), "Connected · older build", /reloading won't help yet.*couldn't confirm it/u],
  ])("never suggests ↻ when the stable folder doesn't hold this console's build (%s)", async (_label, folder, label, text) => {
    mockConsole(localPackage({ stableFolder: folder }), connected({ build: OTHER }));
    await open();
    expect(state()).toHaveTextContent(label);
    expect(attention().textContent).toMatch(text);
    expect(attention().textContent).not.toMatch(/press ↻|Reload required/u);
  });

  it("where the console keeps no stable folder, reloads from its build folder as before", async () => {
    mockConsole(localPackage({ stableFolder: { status: "unsupported", build: null, reason: null, path: null } }), connected({ build: OTHER, layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent("Connected · reload required");
    expect(attention()).toHaveTextContent("Then press ↻ on its card in chrome://extensions. If Chrome says the folder is missing (an update moved it), or this page still says so afterwards, Remove the extension and Load unpacked the folder in the set-up steps below.");
    expect(document.body.textContent).not.toMatch(/stable folder/u);
  });

  it("says the stable folder's trouble without alarm while Chrome runs this console's build", async () => {
    mockConsole(localPackage({ stableFolder: stable("refused", "foreign_entry") }), connected({ layout: "flat" }));
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(screen.getByRole("region", { name: "Stable folder" })).toHaveTextContent(/foreign_entry.*Chrome keeps running its current build meanwhile/u);
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("claims nothing about a build this console can't verify, beyond a version or ability that differs", async () => {
    mockConsole(localPackage({ build: null, stableFolder: { status: "unsupported", build: null, reason: null, path: null } }), connected());
    await open();
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(screen.getByText("The same version as this console's copy; Settings can't confirm which build it runs.")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Up to date");
    push(connected({ connectedAt: "2030-01-02T10:05:00.000Z", features: ["focus"] }));
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    expect(attention()).toHaveTextContent("The connected copy has the same version number as this console's, but is an earlier build: it lacks the connection test and Share this tab.");
  });
});

describe("answers that arrive late", () => {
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

  it("drops a connection test's result when the connection changes", async () => {
    const { test } = mockConsole(localPackage(), connected());
    const result: TestResult = {
      extension: { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe", "share"], build: OFFERED, layout: "versioned" },
      roundTripMs: 5, permissions: ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"], hostAccess: "all",
    };
    test.mockResolvedValue(result);
    await open();
    await act(async () => { screen.getByRole("button", { name: "Test connection" }).click(); });
    expect(await screen.findByRole("list", { name: "Connection test" })).toBeInTheDocument();
    push(connected({ connectedAt: "2030-01-02T10:30:00.000Z", build: OTHER }));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Connection test" })).toBeNull());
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

  it("says why the stable folder isn't ready while Chrome isn't connected", async () => {
    mockConsole(remotePackage({ stableFolder: stable("refused", "lifecycle_busy") }), disconnected());
    const page = await open();
    expect(screen.getByRole("region", { name: "Set up on the console's computer" })).toHaveTextContent("lifecycle_busy");
    expect(page.textContent).not.toContain("/Users/");
  });
});
