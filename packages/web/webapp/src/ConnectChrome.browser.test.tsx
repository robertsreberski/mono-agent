import { act, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiError } from "./api";
import { type ProviderCatalogState } from "./console-store";
import { BROWSER_CHANGED_EVENT } from "./shared-chrome";
import { agent } from "./test/fixtures";
import { expectReadableType } from "./test/settings-system-checks";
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
  loading: false, connection: "live",
  bootstrap: { browserExtension: { ids: [], agentCheckVersion: 1 }, threads: [], console: { hostName: "console-host", displayName: "console-host", theme: "ocean" as const, appearance: { name: "Garden Console", theme: "ocean" as const, monogram: "GC" }, build: { version: "0.30.1", commit: "a".repeat(40) } } },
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
/** A fictional stable folder and fingerprints. */
const STABLE = "/Users/example/.mono-agent/extensions/chrome";
const BUILD = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);
const PERMISSIONS = ["alarms", "debugger", "scripting", "sidePanel", "storage", "tabGroups", "tabs"];

const localPackage = (patch: Partial<ExtensionPackage> = {}): ExtensionPackage => ({
  id: "kehghgpcncogfhnhfjcflnclopebgfcj", available: true, version: "0.30.1", directory: FOLDER,
  permissions: PERMISSIONS, hostPermissions: ["<all_urls>"],
  local: true, consoleUrl: "http://localhost:6060", defaultConsoleUrl: "http://localhost:5050", hostPlatform: "mac", features: ["focus", "probe", "share"],
  build: BUILD, ...patch,
});
const remotePackage = (patch: Partial<ExtensionPackage> = {}): ExtensionPackage => localPackage({ directory: null, local: false, hostPlatform: null, ...patch });
/** The managed console's stable folder, ready with its build (its path only for this computer). */
const stablePackage = (patch: Partial<ExtensionPackage> = {}): ExtensionPackage => localPackage({ stableFolder: { status: "verified", build: BUILD, reason: null, path: STABLE }, ...patch });

const disconnected = (patch: Partial<BrowserStatus> = {}): BrowserStatus => ({ connected: false, extension: null, groups: [], handoffs: [], ...patch });
const connected = (patch: Partial<NonNullable<BrowserStatus["extension"]>> = {}, status: Partial<BrowserStatus> = {}): BrowserStatus => ({
  connected: true, groups: [], handoffs: [],
  extension: { version: "0.30.1", protocol: 1, connectedAt: "2030-01-02T10:02:00.000Z", platform: "mac", features: ["focus", "probe", "share"], build: BUILD, ...patch },
  ...status,
});
/** The connected copy's answer: the same copy the status reports (the relay builds both from one record). */
const testResult = (connectedAt = "2030-01-02T10:02:00.000Z", patch: Partial<TestResult> = {}): TestResult => ({
  extension: { version: "0.30.1", protocol: 1, connectedAt, platform: "mac", features: ["focus", "probe", "share"], build: BUILD },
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
  // The Chrome extension leaf reads on the Settings type scale in every state these tests open.
  expectReadableType();
  return document.querySelector<HTMLElement>(".settings-content") ?? document.body;
}

let themed = false;
beforeEach(() => {
  storeMock.selectedAgent = agent("atlas", { label: "Atlas", browserCheckInstance: "12345678-1234-1234-1234-123456789012", restart: { supported: true } }) as never;
});
afterEach(async () => {
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  if (themed) await commands.emulateColorScheme(null);
  themed = false;
});

const state = (): HTMLElement => document.querySelector<HTMLElement>(".connect-chrome-state")!;

const ready = { version: 1, cli: { state: "compatible", version: "0.33.1" },
  policy: { browser: true, commands: true, handoff: true, status: true },
  sandbox: { state: "native", sharedLoopback: true, isolatedNetwork: true } } as const;

describe("Agent check in Chrome Settings", () => {
  it.each([[1280, 900], [390, 844], [320, 760]])("checks explicitly, guides setup and rechecks at %ipx", async (width, height) => {
    await page.viewport(width, height);
    const { clipboard, test } = mockConsole(localPackage(), connected());
    const check = vi.spyOn(api, "browserReadiness").mockResolvedValueOnce({ ...ready, cli: { state: "missing" } }).mockResolvedValue(ready);
    const section = await openSection();
    const button = await within(section).findByRole("button", { name: "Check agent" });
    const region = within(section).getByRole("region", { name: "Agent prerequisites" });
    expect(region).toHaveTextContent("Atlas");
    expect(region).toHaveTextContent("Not checked");
    expect(check).not.toHaveBeenCalled();
    await userEvent.click(button);
    expect(check).toHaveBeenCalledWith("atlas", "12345678-1234-1234-1234-123456789012", expect.any(AbortSignal));
    expect(state()).toHaveTextContent(/^Connected$/u);
    expect(region).toHaveTextContent("Can’t find agent-browser");
    await userEvent.click(within(region).getByText("Set up on the agent computer"));
    const copy = within(region).getByRole("button", { name: "Copy the agent setup command" });
    await userEvent.click(copy);
    const recipe = clipboard.mock.lastCall?.[0];
    expect(recipe).toContain("--global=false --ignore-scripts");
    expect(recipe).toContain("agent-browser@0.33.1");
    expect(recipe).not.toMatch(/sudo|npx|agent-browser install|Atlas/u);
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    expect(copy.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    if (width < 640) region.scrollIntoView({ block: "start" });
    await capture(`agent-setup-${width}`);
    await userEvent.click(within(region).getByRole("button", { name: "Check again" }));
    expect(region).toHaveTextContent("Agent prerequisites passed · agent-browser 0.33.1");
    expect(test).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledTimes(2);
    await capture(`agent-checked-${width}`);
    push(disconnected());
    await waitFor(() => expect(section).not.toHaveTextContent("Agent prerequisites passed"));
  });

  it("keeps policy, timeout, sandbox and transient errors distinct; discards a late check on replacement", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage(), connected());
    let resolve!: (value: typeof ready) => void;
    const pending = new Promise<typeof ready>(done => { resolve = done; });
    const check = vi.spyOn(api, "browserReadiness").mockResolvedValueOnce({ ...ready, cli: { state: "not_checked" }, policy: { ...ready.policy, commands: false } })
      .mockResolvedValueOnce({ ...ready, cli: { state: "timeout" } })
      .mockResolvedValueOnce({ ...ready, sandbox: { ...ready.sandbox, sharedLoopback: false } })
      .mockRejectedValueOnce(new Error("private error"))
      .mockReturnValueOnce(pending);
    const section = await openSection();
    await userEvent.click(await within(section).findByRole("button", { name: "Check agent" }));
    expect(section).toHaveTextContent("Browser not allowed");
    const again = async () => userEvent.click(within(section).getByRole("button", { name: "Check again" }));
    await again(); expect(section).toHaveTextContent("Check timed out");
    await again(); expect(section).toHaveTextContent("Sandbox blocks");
    await again(); expect(section).toHaveTextContent("Couldn’t check. Try again.");
    expect(section).not.toHaveTextContent("private error");
    await again();
    const signal = check.mock.lastCall![2];
    push(connected({ connectedAt: "2030-01-02T10:15:00.000Z" }));
    await waitFor(() => expect(signal.aborted).toBe(true));
    await act(async () => resolve(ready));
    expect(section).not.toHaveTextContent("Agent prerequisites passed");
  });

  it.each([["offline", "Agent offline"], ["online", "update and restart"]] as const)("withholds a check for %s without a verified target", async (status, note) => {
    storeMock.selectedAgent = agent("atlas", { label: "Atlas", status }) as never;
    await page.viewport(1280, 900);
    mockConsole(localPackage(), connected());
    const section = await openSection();
    await waitFor(() => expect(section).toHaveTextContent(note));
    expect(within(section).queryByRole("button", { name: "Check agent" })).toBeNull();
  });
});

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
    // The confirmation sits with the field it copied.
    const folderField = within(steps).getByRole("button", { name: "Copy the folder path" }).closest<HTMLElement>(".connect-chrome-copy")!;
    expect(await within(folderField).findByRole("status")).toHaveTextContent("Copied the folder path.");
    await userEvent.click(within(steps).getByRole("button", { name: "Copy the extensions page address" }));
    expect(calls.clipboard).toHaveBeenLastCalledWith("chrome://extensions");
    await capture(`connect-chrome-desktop-setup-${scheme}`);

    // The relay sees the extension: the page follows on its own.
    push(connected());
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(within(section).getAllByText(/^mono-agent for Chrome 0\.30\.1 · protocol 1 · Chrome on Mac · since /u)[0]).toBeVisible();
    // The console's build is read again for the new connection before anything is claimed.
    expect(await within(section).findByText("Up to date with this console.")).toBeVisible();
    // Set-up folds away once it is done.
    expect(within(section).getByText("Set-up steps").closest("details")!.open).toBe(false);
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    const checks = await within(section).findByRole("list", { name: "Connection test" });
    expect(calls.test).toHaveBeenCalledTimes(1);
    expect([...checks.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "The extension answered in 6 ms.", "Chrome granted the 7 permissions its manifest asks for.",
      "Chrome granted its access to all sites (pages Chrome protects stay off limits).", "This copy supports Show tab and Share this tab.",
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
    await userEvent.click(await within(section).findByRole("button", { name: "Test connection" }));
    expect(await within(section).findByRole("alert")).toHaveTextContent("Chrome reconnected during the test. Run it again.");
    // Limited site access is a warning with the fix, not a pass.
    calls.test.mockResolvedValueOnce(testResult("2030-01-02T10:05:00.000Z", { hostAccess: "some", permissions: PERMISSIONS.filter((item) => item !== "debugger") }));
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    const checks = await within(section).findByRole("list", { name: "Connection test" });
    expect(checks.textContent).toContain("Chrome hasn't granted: debugger.");
    expect(checks.textContent).toContain("Site access → On all sites");
    // Chrome's permissions API failed: unknown, never reported as missing grants or no site access.
    calls.test.mockResolvedValueOnce(testResult("2030-01-02T10:05:00.000Z", { permissions: null, hostAccess: "unknown" }));
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(within(section).getByRole("list", { name: "Connection test" }).textContent).toContain("couldn't report its permissions"));
    const unknown = within(section).getByRole("list", { name: "Connection test" }).textContent ?? "";
    expect(unknown).toContain("Chrome couldn't report its site access, so it wasn't checked.");
    expect(unknown).not.toMatch(/hasn't granted|no site access|granted the/u);
    calls.test.mockRejectedValueOnce(new ApiError("old", 409, "browser_extension_outdated"));
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    // Without a stable folder, ↻ is how it reloads (as before), after saving what is unsent.
    expect(await within(section).findByRole("alert")).toHaveTextContent("This copy of the extension can't run the test. To reload it, send or copy anything not yet sent in Chrome's side panel, then press ↻ on its card in chrome://extensions.");
  });

  it("names what needs attention: another version, a refused protocol, two profiles taking turns", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage(), connected({ version: "0.29.0", features: [], build: undefined }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    const attention = within(section).getByRole("region", { name: "Needs attention" });
    expect(attention.textContent).toContain("Chrome runs a copy that reports no build, at version 0.29.0; this console's build is 0123456789ab (version 0.30.1).");
    expect(attention.textContent).not.toMatch(/\b(?:older|earlier|newer|predates)\b/u);
    expect(attention.textContent).toContain("Then press ↻ on its card in chrome://extensions.");
    expect(attention.textContent).toContain("Load unpacked the folder in the set-up steps below");
    // No test that cannot run: the visible advice is to reload.
    expect(within(section).queryByRole("button", { name: "Test connection" })).toBeNull();
    await capture("connect-chrome-desktop-update");
    const now = Date.now();
    push(connected({}, { replacedAt: [now - 30_000, now - 20_000, now - 5_000].map((at) => new Date(at).toISOString()) }));
    await waitFor(() => expect(within(section).getByRole("region", { name: "Needs attention" }).textContent).toContain("two Chrome profiles"));
    push(disconnected({ refused: { version: "0.40.0", protocol: 2, at: new Date(now).toISOString() } }));
    await waitFor(() => expect(state()).toHaveTextContent("Not connected · reload needed"));
    expect(within(section).getByRole("region", { name: "Needs attention" }).textContent).toContain("speaks protocol 2, and this console speaks protocol 1");
  });

  it("the same version from before the test (Show tab only) is not up to date: reload, then load the shown folder", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage(), connected({ features: ["focus"], build: undefined }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    expect(section.textContent).not.toContain("Up to date");
    expect(within(section).getByText("The same version as this console's (0.30.1), but another build: reload it (see below). It lacks the connection test and Share this tab.")).toBeVisible();
    const attention = within(section).getByRole("region", { name: "Needs attention" });
    expect(attention).toHaveTextContent("Chrome runs a copy that reports no build, with the same version number (0.30.1) as this console's build 0123456789ab. It lacks the connection test and Share this tab, which this console's build has.");
    expect(attention).toHaveTextContent("Then press ↻ on its card in chrome://extensions. If Chrome says its folder is missing, or this page still shows another build afterwards, Remove the extension and Load unpacked the folder in the set-up steps below.");
    expect(within(section).queryByRole("button", { name: "Test connection" })).toBeNull();
    await capture("connect-chrome-desktop-reload-needed");
    // Reloaded from the shown folder: up to date, and the test is offered.
    push(connected({ connectedAt: "2030-01-02T10:09:00.000Z" }));
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(within(section).queryByRole("region", { name: "Needs attention" })).toBeNull();
    expect(await within(section).findByRole("button", { name: "Test connection" })).toBeEnabled();
  });

  it("the same version from before Share this tab is not up to date, and its connection test says what it lacks", async () => {
    await page.viewport(1280, 900);
    const calls = mockConsole(localPackage(), connected({ features: ["focus", "probe"], build: undefined }));
    calls.test.mockResolvedValue(testResult(undefined, { extension: { ...testResult().extension, features: ["focus", "probe"], build: undefined } }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    expect(section.textContent).not.toContain("Up to date");
    expect(within(section).getByText("The same version as this console's (0.30.1), but another build: reload it (see below). It lacks Share this tab.")).toBeVisible();
    expect(within(section).getByRole("region", { name: "Needs attention" }))
      .toHaveTextContent("Chrome runs a copy that reports no build, with the same version number (0.30.1) as this console's build 0123456789ab. It lacks Share this tab, which this console's build has.");
    // That copy can still run the test (it has the probe), which names what it lacks.
    await userEvent.click(within(section).getByRole("button", { name: "Test connection" }));
    const checks = await within(section).findByRole("list", { name: "Connection test" });
    expect(calls.test).toHaveBeenCalledTimes(1);
    expect([...checks.querySelectorAll("li")].at(-1)!.textContent).toBe("This copy doesn't support Share this tab. To reload it, send or copy anything not yet sent in Chrome's side panel, then press ↻ on its card in chrome://extensions.");
  });

  it("failed reads say so and recover; set-up and the test wait for a known local build", async () => {
    await page.viewport(1280, 900);
    let pkgAnswer = (): Promise<ExtensionPackage> => Promise.reject(new Error("offline"));
    let statusAnswer = (): Promise<BrowserStatus> => Promise.reject(new Error("offline"));
    vi.spyOn(api, "browserExtensionPackage").mockImplementation(() => pkgAnswer());
    vi.spyOn(api, "browserStatus").mockImplementation(() => statusAnswer());
    vi.spyOn(api, "browserTest").mockResolvedValue(testResult());
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Couldn't check"));
    expect(within(section).getByText(/Couldn't read whether Chrome is connected/u)).toBeVisible();
    expect(within(section).getByText(/Couldn't read this console's extension build/u)).toBeVisible();
    statusAnswer = () => Promise.resolve(connected());
    await userEvent.click(within(section).getByText(/Couldn't read whether Chrome/u).querySelector("button")!);
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    // Without the build, nothing says it is up to date, and neither set-up nor the test is offered.
    expect(section.textContent).not.toContain("Up to date");
    expect(within(section).queryByRole("button", { name: "Test connection" })).toBeNull();
    expect(within(section).queryByText("Set-up steps")).toBeNull();
    pkgAnswer = () => Promise.resolve(localPackage());
    await userEvent.click(within(section).getByText(/Couldn't read this console's extension build/u).querySelector("button")!);
    await within(section).findByText("Up to date with this console.");
    expect(within(section).getByRole("button", { name: "Test connection" })).toBeEnabled();
  });

  it("without a build: no set-up, no test, no waiting", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage({ available: false, version: null, directory: null, permissions: [], hostPermissions: [], features: [] }), connected());
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(within(section).getByText(/This console has no extension build/u)).toBeVisible();
    expect(section.textContent).not.toContain("Up to date");
    expect(within(section).queryByRole("button", { name: "Test connection" })).toBeNull();
    expect(within(section).queryByText("Set-up steps")).toBeNull();
  });

  it("a console on the default address needs no address step; one not on localhost says so without widening its address", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage({ consoleUrl: "http://localhost:5050", hostPlatform: "linux" }), disconnected());
    const section = await openSection();
    await within(section).findByText("Nothing to set: the address matches");
    expect([...section.querySelectorAll(".connect-chrome-tip")].some((tip) => tip.textContent?.includes("press Ctrl L, paste the path"))).toBe(true);
  });

  it("a console not listening on localhost: explains it on this computer and elsewhere, never suggesting 0.0.0.0", async () => {
    await page.viewport(1280, 900);
    mockConsole(localPackage({ consoleUrl: null }), disconnected());
    const section = await openSection();
    const steps = await within(section).findByRole("list", { name: "Connect Chrome on this computer" });
    expect(within(steps).getByRole("note")).toHaveTextContent("This console doesn't listen on this computer's own address (localhost), so the extension can't reach it.");
    expect(document.body.textContent).not.toContain("0.0.0.0");
  });

  it("a remote viewer of a console not on localhost is told set-up can't be finished, not where to open it", async () => {
    await page.viewport(390, 844);
    mockConsole(remotePackage({ consoleUrl: null }), disconnected());
    const section = await openSection();
    const remote = await within(section).findByRole("region", { name: "Set up on the console's computer" });
    expect(remote).toHaveTextContent("this console doesn't listen there, so set-up can't be finished");
    expect(remote.querySelector("ol")).toBeNull();
    expect(document.body.textContent).not.toContain("0.0.0.0");
  });

  it("phone or another device: read-only status and where to set up, never a local path", async () => {
    await page.viewport(390, 844);
    mockConsole(remotePackage(), disconnected());
    const section = await openSection();
    const remote = await within(section).findByRole("region", { name: "Set up on the console's computer" });
    // Not "open this same page there": that address doesn't offer set-up, even on the console's computer.
    expect(remote).toHaveTextContent("Chrome connects only on the computer that runs this console, through that computer's own address.");
    expect(remote).toHaveTextContent("Open http://localhost:6060 in Chrome.");
    expect(remote).toHaveTextContent("This page's address doesn't offer set-up, even on that computer.");
    expect(within(section).queryByRole("button", { name: "Try again" })).toBeNull();
    await waitFor(() => expect(state()).toHaveTextContent(/^Not connected$/u));
    expect(within(section).queryByRole("list", { name: "Connect Chrome on this computer" })).toBeNull();
    expect(document.body.textContent).not.toContain("/Users/");
    expect(within(section).queryByRole("button", { name: /Copy/u })).toBeNull();
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    await capture("connect-chrome-phone-remote-waiting");
    push(connected());
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(within(section).queryByRole("button", { name: "Test connection" })).toBeNull();
    expect(await within(section).findByRole("region", { name: "On the console's computer" })).toHaveTextContent("is connected");
    expect(within(section).getByRole("region", { name: "On the console's computer" })).toHaveTextContent("Open http://localhost:6060 in Chrome.");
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
    // The copy confirmation shows next to the button pressed, on screen.
    const copyFolder = within(steps).getByRole("button", { name: "Copy the folder path" });
    copyFolder.scrollIntoView({ block: "center" });
    await userEvent.click(copyFolder);
    const confirmation = await within(copyFolder.closest<HTMLElement>(".connect-chrome-copy")!).findByText("Copied the folder path.");
    const note = confirmation.getBoundingClientRect();
    expect(note.top).toBeGreaterThanOrEqual(0);
    expect(note.bottom).toBeLessThanOrEqual(780);
    expect(note.top - copyFolder.getBoundingClientRect().bottom).toBeLessThan(40);
    await capture("connect-chrome-narrow-setup");
    push(connected());
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    await within(section).findByText("Up to date with this console.");
    await capture("connect-chrome-narrow-connected");
  });
});

/**
 * The managed console's stable folder: the one folder to load, a reload
 * required for another build (even at the same version), the one-time move
 * for a copy not laid out like it, the optional move for a copy that reports
 * no build, a failed re-read, and the states in which Settings can't confirm
 * the folder holds the console's build. Screenshot scenarios for review
 * (`VITE_CONNECT_CHROME_SHOTS`).
 */
describe("The stable folder in Settings", () => {
  it.each([[1280, 900], [360, 780]])("is the folder to load on this computer, copied in one step (%ipx)", async (width, height) => {
    await page.viewport(width, height);
    const calls = mockConsole(stablePackage(), disconnected());
    const section = await openSection();
    const steps = await within(section).findByRole("list", { name: "Connect Chrome on this computer" });
    expect(within(steps).getByText("Load unpacked, and choose the stable folder")).toBeVisible();
    expect(within(steps).getByText(STABLE)).toBeVisible();
    expect(section.textContent).not.toContain(FOLDER);
    expect(within(steps).getByText(/You load it once\. After each console update, press ↻ on its card/u)).toBeVisible();
    const copy = within(steps).getByRole("button", { name: "Copy the stable folder path" });
    copy.scrollIntoView({ block: "center" });
    await userEvent.click(copy);
    expect(calls.clipboard).toHaveBeenCalledWith(STABLE);
    expect(copy.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    await capture(`stable-folder-setup-${width}`);
  });

  it.each([["light"], ["dark"]] as const)("says reload required for the same version but another build, then confirms the running build after ↻ (%s)", async (scheme) => {
    await page.viewport(1280, 900);
    await commands.emulateColorScheme(scheme);
    themed = true;
    mockConsole(stablePackage(), connected({ build: OTHER, layout: "versioned" }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    const attention = within(section).getByRole("region", { name: "Needs attention" });
    expect(attention).toHaveTextContent(`Chrome runs build ${OTHER.slice(0, 12)}, with the same version number (0.30.1) as this console's build ${BUILD.slice(0, 12)}.`);
    expect(attention).toHaveTextContent("may be lost: send or copy it first. Settings never reloads the extension for you.");
    expect(within(section).queryByRole("button", { name: "Test connection" })).not.toBeNull();
    await capture(`stable-folder-reload-required-${scheme}`);
    push(connected({ connectedAt: "2030-01-02T10:09:00.000Z", layout: "versioned" }));
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(await within(section).findByText("Up to date with this console.")).toBeVisible();
    expect(within(section).queryByRole("region", { name: "Needs attention" })).toBeNull();
    await capture(`stable-folder-confirmed-${scheme}`);
  });

  it.each([[1280, 900], [390, 844]])("moves a copy laid out like a build folder to the stable folder once (%ipx)", async (width, height) => {
    await page.viewport(width, height);
    mockConsole(stablePackage(), connected({ build: OTHER, layout: "flat" }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    const attention = within(section).getByRole("region", { name: "Needs attention" });
    expect(attention).toHaveTextContent("so ↻ may not load this console's build. Move it to the stable folder once");
    expect(within(attention).getByText(STABLE)).toBeVisible();
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    attention.scrollIntoView({ block: "start" });
    await capture(`stable-folder-move-${width}`);
  });

  it("recommends the move, without a warning, for an up-to-date copy laid out like a build folder", async () => {
    await page.viewport(1280, 900);
    mockConsole(stablePackage(), connected({ layout: "flat" }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    expect(within(section).getByRole("region", { name: "Recommended" })).toHaveTextContent("from a folder laid out like a build folder or the download");
    expect(within(section).queryByRole("region", { name: "Needs attention" })).toBeNull();
    await capture("stable-folder-recommended");
  });

  it.each([[1280, 900], [390, 844]])("offers the move as an option for a copy that reports no build, without calling it older or reload required (%ipx)", async (width, height) => {
    await page.viewport(width, height);
    mockConsole(stablePackage(), connected({ build: undefined }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent(/^Connected$/u));
    const optional = within(section).getByRole("region", { name: "Optional" });
    expect(optional).toHaveTextContent("It doesn't report its build, so Settings can't confirm that it runs this console's build.");
    expect(optional).toHaveTextContent("This page confirms the build Chrome runs once it reconnects.");
    expect(within(section).queryByRole("region", { name: "Needs attention" })).toBeNull();
    expect(section.textContent).not.toMatch(/\b(?:older|earlier|predates)\b|Up to date/u);
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    optional.scrollIntoView({ block: "start" });
    await capture(`stable-folder-unconfirmed-${width}`);
  });

  it("says a failed re-read after Chrome reconnects, with Try again, and claims nothing until it reads", async () => {
    await page.viewport(1280, 900);
    mockConsole(stablePackage(), connected({ layout: "versioned" }));
    const section = await openSection();
    expect(await within(section).findByText("Up to date with this console.")).toBeVisible();
    const read = vi.spyOn(api, "browserExtensionPackage").mockRejectedValue(new Error("offline"));
    push(connected({ connectedAt: "2030-01-02T10:20:00.000Z", layout: "versioned" }));
    const failed = await within(section).findByText(/Couldn't read this console's extension build/u);
    expect(section.textContent).not.toMatch(/Up to date|Checking which build/u);
    expect(within(section).queryByText(STABLE)).toBeNull();
    await capture("stable-folder-reread-failed");
    read.mockResolvedValue(stablePackage());
    await userEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(await within(section).findByText("Up to date with this console.")).toBeVisible();
  });

  it("offers no reload while Settings can't confirm the folder holds the console's build, and the build folder instead", async () => {
    await page.viewport(1280, 900);
    mockConsole(stablePackage({ stableFolder: { status: "uncertain", build: null, reason: null, path: null } }), connected({ build: OTHER, layout: "versioned" }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · another build"));
    const attention = within(section).getByRole("region", { name: "Needs attention" });
    expect(attention).toHaveTextContent("Settings can't confirm that the stable folder holds this console's build");
    expect(attention).toHaveTextContent("then Load unpacked its own build folder in the set-up steps below");
    expect(attention.textContent).not.toMatch(/press ↻|Reload required|doesn't hold/u);
    await capture("stable-folder-uncertain");
  });

  it("waits while the folder is prepared, then offers it", async () => {
    await page.viewport(1280, 900);
    const calls = mockConsole(stablePackage({ stableFolder: { status: "pending", build: null, reason: null, path: null } }), disconnected());
    const section = await openSection();
    const steps = await within(section).findByRole("list", { name: "Connect Chrome on this computer" });
    expect(steps).toHaveTextContent("This console is preparing its stable folder. This page updates by itself when it's ready.");
    await capture("stable-folder-preparing");
    vi.spyOn(api, "browserExtensionPackage").mockResolvedValue(stablePackage());
    await waitFor(() => expect(within(section).getByText(STABLE)).toBeVisible(), { timeout: 6_000 });
    expect(calls.test).not.toHaveBeenCalled();
  });

  it("offers no reload while an update held the folder back, and says what happens next", async () => {
    await page.viewport(1280, 900);
    mockConsole(stablePackage({ stableFolder: { status: "refused", build: null, reason: "lifecycle_busy", path: null } }), connected({ build: OTHER, layout: "versioned" }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · another build"));
    const attention = within(section).getByRole("region", { name: "Needs attention" });
    expect(attention).toHaveTextContent("Settings can't confirm that the stable folder holds this console's build, so ↻ may load another one");
    expect(attention).toHaveTextContent("lifecycle_busy");
    expect(attention.textContent).not.toMatch(/press ↻|Reload required/u);
    await capture("stable-folder-refused");
  });

  it("phone: reload required, with where to do it, and never a path", async () => {
    await page.viewport(390, 844);
    mockConsole(remotePackage({ stableFolder: { status: "verified", build: BUILD, reason: null, path: null } }), connected({ build: OTHER, layout: "versioned" }));
    const section = await openSection();
    await waitFor(() => expect(state()).toHaveTextContent("Connected · reload required"));
    expect(within(section).getByRole("region", { name: "Needs attention" })).toHaveTextContent("Load unpacked the stable folder Settings shows at http://localhost:6060 on the console's computer.");
    expect(document.body.textContent).not.toContain("/Users/");
    expect(within(section).queryByRole("button", { name: /Copy/u })).toBeNull();
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    await capture("stable-folder-phone-reload-required");
  });
});
