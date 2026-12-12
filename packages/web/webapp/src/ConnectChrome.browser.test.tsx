import { act, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiError } from "./api";
import { type ProviderCatalogState } from "./console-store";
import { BROWSER_CHANGED_EVENT } from "./shared-chrome";
import { agent } from "./test/fixtures";
import "./styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands {
    emulateColorScheme(colorScheme: "light" | "dark" | null): Promise<void>;
    parkPointer(): Promise<void>;
  }
}

type ExtensionPackage = import("../../src/contracts.js").WebBrowserExtensionPackage;
type BrowserStatus = import("../../src/contracts.js").WebBrowserStatus;
type TestResult = import("../../src/contracts.js").WebBrowserTestResult;

const storeMock = vi.hoisted(() => ({
  loading: false,
  bootstrap: { threads: [], console: { hostName: "console-host", displayName: "console-host", theme: "ocean" as const, appearance: { name: "Garden Console", theme: "ocean" as const, monogram: "GC" }, build: { version: "0.30.1", commit: "a".repeat(40) } } },
  error: null, actionError: null as string | null, clearActionError: vi.fn(),
  agents: [], visibleAgents: [], selectedAgent: null, selectionLoading: false, selectionError: null, selectedThread: null, hasRunningThread: false,
  openProjectId: null as string | null, openProjectById: vi.fn(), closeProject: vi.fn(), showArchived: false, showOfflineAgents: false, hiddenOfflineAgentCount: 0,
  createThread: vi.fn(), selectThread: vi.fn(), renameThread: vi.fn(), setAgentPinned: vi.fn(), setAgentRunDefaults: vi.fn(), clearAgentRunDefaults: vi.fn(),
  catalogByProvider: {} as Record<string, ProviderCatalogState>, catalogBySource: {} as Record<string, Record<string, ProviderCatalogState>>,
  ensureProviderCatalog: vi.fn(), setShowArchived: vi.fn(), setShowOfflineAgents: vi.fn(), selectAgent: vi.fn(),
  clearCachedData: vi.fn(async (): Promise<import("./thread-persistence").CacheClearResult> => ({ status: "cleared" })),
  clearError: vi.fn(), retry: vi.fn(), retrySelection: vi.fn(), hasServerSnapshot: true, setConversationVisible: vi.fn(), setNavigationDestination: vi.fn(),
}));
vi.mock("./console-store", () => ({ useConsoleStore: () => storeMock }));
vi.mock("./components/BrandMark", () => ({ BrandMark: () => <span>mono-agent</span> }));
vi.mock("./components/Chat", () => ({ Chat: () => <main>Chat</main> }));
vi.mock("./components/dashboard/Dashboard", () => ({ Dashboard: () => <div data-testid="dashboard" /> }));
const latestRestart = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("./api", async (original) => {
  const module = await original<typeof import("./api")>();
  return { ...module, api: { ...module.api, latestAgentRestart: latestRestart } };
});
import { App } from "./App";

const shotDirectory = import.meta.env.VITE_CONNECT_CHROME_SHOTS as string | undefined;
const capture = async (name: string): Promise<void> => {
  if (!shotDirectory) return;
  await commands.parkPointer();
  await page.screenshot({ path: `${shotDirectory}/${name}.png` });
};

/** A fictional install folder: never a real one. */
const FOLDER = "/Users/example/.local/share/mono-agent/node_modules/@mono-agent/web/extension/dist";
const PERMISSIONS = ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"];

const localPackage = (patch: Partial<ExtensionPackage> = {}): ExtensionPackage => ({
  id: "kehghgpcncogfhnhfjcflnclopebgfcj", available: true, version: "0.30.1", directory: FOLDER,
  permissions: PERMISSIONS, hostPermissions: ["<all_urls>"],
  local: true, consoleUrl: "http://localhost:6060", defaultConsoleUrl: "http://localhost:5050", hostPlatform: "mac", ...patch,
});
const remotePackage = (): ExtensionPackage => localPackage({ directory: null, local: false, consoleUrl: null, hostPlatform: null });

const disconnected = (patch: Partial<BrowserStatus> = {}): BrowserStatus => ({ connected: false, extension: null, groups: [], handoffs: [], ...patch });
const connected = (patch: Partial<NonNullable<BrowserStatus["extension"]>> = {}, status: Partial<BrowserStatus> = {}): BrowserStatus => ({
  connected: true, groups: [], handoffs: [],
  extension: { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe"], ...patch },
  ...status,
});
const testResult = (connectedAt = "2030-01-02T10:02:00.000Z", patch: Partial<TestResult> = {}): TestResult => ({
  extension: { version: "0.30.1", protocol: 1, connectedAt, platform: "mac", features: ["focus", "probe"] },
  roundTripMs: 6, permissions: PERMISSIONS, hostAccess: "all", ...patch,
});

/** The console's event stream reported a new relay status. */
const push = (status: BrowserStatus): void => {
  act(() => { window.dispatchEvent(new CustomEvent(BROWSER_CHANGED_EVENT, { detail: status })); });
};

function mockConsole(pkg: ExtensionPackage, status: BrowserStatus) {
  vi.spyOn(api, "browserExtensionPackage").mockResolvedValue(pkg);
  vi.spyOn(api, "browserStatus").mockResolvedValue(status);
  const test = vi.spyOn(api, "browserTest").mockResolvedValue(testResult());
  const clipboard = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  return { test, clipboard };
}

async function openSection(): Promise<HTMLElement> {
  window.history.replaceState(null, "", "/?settings=chrome-extension");
  render(<App />);
  await screen.findByText("mono-agent for Chrome");
  // On a narrow screen Settings slides in over the console first.
  const surface = document.querySelector<HTMLElement>(".settings-region");
  if (surface !== null && window.innerWidth <= 640) await waitFor(() => expect(Math.abs(surface.getBoundingClientRect().left)).toBeLessThan(1));
  return document.querySelector<HTMLElement>(".settings-content") ?? document.body;
}

let themed = false;
beforeEach(() => {
  storeMock.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true } }) as never;
});
afterEach(async () => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  if (themed) await commands.emulateColorScheme(null);
  themed = false;
});

const state = (): HTMLElement => document.querySelector<HTMLElement>(".connect-chrome-state")!;

describe("Connect Chrome in Settings", () => {
  it.each([["light"], ["dark"]] as const)("desktop: guides set-up from the shipped folder, waits for the relay, then proves the connection (%s)", async (scheme) => {
    await page.viewport(1280, 900);
    await commands.emulateColorScheme(scheme);
    themed = true;
    const calls = mockConsole(localPackage(), disconnected());
    const section = await openSection();
    const steps = await within(section).findByRole("list", { name: "Connect Chrome on this computer" });
    await waitFor(() => expect(state()).toHaveTextContent("Waiting for Chrome…"));
    // chrome:// is copied, never linked; no download, no zip, no terminal.
    expect(within(steps).getByText("chrome://extensions").closest("a")).toBeNull();
    expect(document.querySelector("a[href^='chrome:']")).toBeNull();
    expect(section.textContent).not.toMatch(/\.zip|Download|unzip/u);
    expect(within(steps).getByText(FOLDER)).toBeVisible();
    expect(within(steps).getByText(/⇧/u).closest("p")).toHaveTextContent("In the folder dialog, press ⌘ ⇧ G, paste the path and press Return");
    expect(within(steps).getByText("http://localhost:6060")).toBeVisible();
    await userEvent.click(within(steps).getByRole("button", { name: "Copy the folder path" }));
    expect(calls.clipboard).toHaveBeenCalledWith(FOLDER);
    await within(section).findByText("Copied the folder path.");
    await userEvent.click(within(steps).getByRole("button", { name: "Copy the extensions page address" }));
    expect(calls.clipboard).toHaveBeenLastCalledWith("chrome://extensions");
    await capture(`connect-chrome-desktop-setup-${scheme}`);

    // The relay sees the extension: the page follows on its own.
    push(connected());
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(within(section).getAllByText(/^mono-agent for Chrome 0\.30\.1 · protocol 1 · Chrome on Mac · since /u)[0]).toBeVisible();
    expect(within(section).getByText("Up to date with this console.")).toBeVisible();
    // Set-up folds away once it is done.
    expect(within(section).getByText("Set-up steps").closest("details")!.open).toBe(false);
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    const checks = await within(section).findByRole("list", { name: "Connection test" });
    expect(calls.test).toHaveBeenCalledTimes(1);
    expect([...checks.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "The extension answered in 6 ms.", "Chrome granted every permission it asks for.", "It can work on all sites.", "Show tab in conversations works.",
    ]);
    await userEvent.click(within(section).getByText("What it can do in Chrome"));
    for (const permission of PERMISSIONS) expect(within(section).getByText(permission, { selector: "code" })).toBeVisible();
    expect(within(section).getByText("All sites")).toBeVisible();
    await capture(`connect-chrome-desktop-connected-${scheme}`);
  });

  it("never shows an answer from a connection that was replaced, and says why the test could not run", async () => {
    await page.viewport(1280, 900);
    const calls = mockConsole(localPackage(), connected());
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    let resolve!: (result: TestResult) => void;
    let signal: AbortSignal | undefined;
    calls.test.mockImplementationOnce((given) => { signal = given; return new Promise((done) => { resolve = done; }); });
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    // Chrome reconnects while the test runs: the request is dropped with the old connection.
    push(connected({ connectedAt: "2030-01-02T10:05:00.000Z" }));
    await waitFor(() => expect(signal?.aborted).toBe(true));
    resolve(testResult());
    await new Promise((settle) => setTimeout(settle, 50));
    expect(within(section).queryByRole("list", { name: "Connection test" })).toBeNull();
    // An answer naming another connection is set aside, not shown as this one's.
    calls.test.mockResolvedValueOnce(testResult("2030-01-02T10:02:00.000Z"));
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    expect(await within(section).findByRole("alert")).toHaveTextContent("Chrome reconnected during the test. Run it again.");
    // Limited site access is a warning with the fix, not a pass.
    calls.test.mockResolvedValueOnce(testResult("2030-01-02T10:05:00.000Z", { hostAccess: "some", permissions: PERMISSIONS.filter((item) => item !== "debugger") }));
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    const checks = await within(section).findByRole("list", { name: "Connection test" });
    expect(checks.textContent).toContain("Chrome hasn't granted: debugger.");
    expect(checks.textContent).toContain("Site access → On all sites");
    calls.test.mockRejectedValueOnce(new ApiError("old", 409, "browser_extension_outdated"));
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    expect(await within(section).findByRole("alert")).toHaveTextContent("This copy of the extension can't run the test. Reload it");
  });

  it("names what needs attention: an older copy, a refused protocol, two profiles taking turns", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage(), connected({ version: "0.29.0", features: [] }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · update"));
    const attention = within(section).getByRole("region", { name: "Needs attention" });
    expect(attention.textContent).toContain("Chrome runs version 0.29.0; this console ships 0.30.1. Press ↻");
    expect(attention.textContent).toContain("predates Show tab and the connection test");
    // An extension without the test is told to reload rather than offered a test that cannot run.
    expect(within(section).getByRole("button", { name: "Test connection" })).toBeDisabled();
    await capture("connect-chrome-desktop-update");
    const now = Date.now();
    push(connected({}, { replacedAt: [now - 30_000, now - 20_000, now - 5_000].map((at) => new Date(at).toISOString()) }));
    await waitFor(() => expect(within(section).getByRole("region", { name: "Needs attention" }).textContent).toContain("two Chrome profiles"));
    push(disconnected({ refused: { version: "0.40.0", protocol: 2, at: new Date(now).toISOString() } }));
    await waitFor(() => expect(state()).toHaveTextContent("Not connected · reload needed"));
    expect(within(section).getByRole("region", { name: "Needs attention" }).textContent).toContain("speaks protocol 2, and this console speaks protocol 1");
  });

  it("a console on the default address needs no address step; one bound elsewhere says Chrome can't reach it", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage({ consoleUrl: "http://localhost:5050", hostPlatform: "linux" }), disconnected());
    const section = await openSection();
    await within(section).findByText("Nothing to set: the address matches");
    expect([...section.querySelectorAll(".connect-chrome-tip")].some((tip) => tip.textContent?.includes("press Ctrl L, paste the path"))).toBe(true);
  });

  it("phone or another device: read-only status and where to set up, never a local path", async () => {
    await page.viewport(390, 844);
    mockConsole(remotePackage(), disconnected());
    const section = await openSection();
    const remote = await within(section).findByRole("region", { name: "Set up on the console's computer" });
    expect(remote).toHaveTextContent("Chrome can connect only on the computer that runs this console.");
    await waitFor(() => expect(state()).toHaveTextContent(/^Not connected$/u));
    expect(within(section).queryByRole("list", { name: "Connect Chrome on this computer" })).toBeNull();
    expect(document.body.textContent).not.toContain("/Users/");
    expect(within(section).queryByRole("button", { name: /Copy/u })).toBeNull();
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    await capture("connect-chrome-phone-remote-waiting");
    push(connected());
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(within(section).queryByRole("button", { name: "Test connection" })).toBeNull();
    expect(within(section).getByRole("region", { name: "On the console's computer" })).toHaveTextContent("is connected");
    await capture("connect-chrome-phone-remote-connected");
  });

  it("narrow on this computer (the side panel width): the steps fit, with copy buttons in reach", async () => {
    await page.viewport(360, 780);
    mockConsole(localPackage(), disconnected());
    const section = await openSection();
    const steps = await within(section).findByRole("list", { name: "Connect Chrome on this computer" });
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    for (const button of within(steps).getAllByRole("button", { name: /^Copy/u })) {
      const box = button.getBoundingClientRect();
      expect(box.right).toBeLessThanOrEqual(360);
    }
    await capture("connect-chrome-narrow-setup");
    push(connected());
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    await capture("connect-chrome-narrow-connected");
  });
});
