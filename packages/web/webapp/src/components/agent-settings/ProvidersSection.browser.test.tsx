import { fixtureSettings } from "../../test/agent-settings-fixture";
import { parseSettingsV2PreviewInput, type SettingsV2Row } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { agent } from "../../test/fixtures";
import { discardSettingsDraft, setSettingsDraft } from "../../settings-drafts";
import { UsageAnalyticsView } from "../usage-analytics/UsageAnalyticsView";
import { usageAnalyticsFixture } from "../../test/usage-analytics-fixtures";
import type { AgentSummary, ProviderAuthSessionSnapshot } from "../../types";
import { expectReadableType, expectSelectChevron } from "../../test/settings-system-checks";
import "../../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands { tapAboutAgentRow(): Promise<void>; }
}

const store = vi.hoisted(() => ({ bootstrap: { console: { build: { version: "1.2.3", commit: "a".repeat(40) } } }, selectedAgent: null as AgentSummary | null, agents: [] as AgentSummary[], activeThreads: null, catalogByProvider: {}, catalogBySource: {}, ensureProviderCatalog: vi.fn(), setAgentPinned: vi.fn(), setAgentRunDefaults: vi.fn(), clearAgentRunDefaults: vi.fn() }));
const mocks = vi.hoisted(() => ({ agentSettings: vi.fn(), agentSettingsV2: vi.fn(), detectLocalProviders: vi.fn(), managedSettingsEligibility: vi.fn(), managedSettingsStatus: vi.fn(), saveAndRestartSettings: vi.fn(),
  previewAgentSettingsV2: vi.fn(), saveAgentSettingsV2: vi.fn(), providerAuthStatus: vi.fn(), providerUsage: vi.fn(), latestAgentRestart: vi.fn(), beginProviderAuth: vi.fn(), providerAuthSession: vi.fn(), cancelProviderAuth: vi.fn() }));
vi.mock("../../console-store", () => ({ useConsoleStore: () => store }));
vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: mocks }));
import { AgentSettingsScreen } from "./AgentSettingsScreen";

afterEach(async () => { await commands.emulateReducedMotion(null); });
beforeEach(() => {
  vi.clearAllMocks();
  store.agents = [];
  store.selectedAgent = agent("atlas", { label: "Atlas", supportsProviderAuth: true, supportsProviderUsage: true, supportsProviderUsageRefresh: true, supportsProviderAuthChecks: true });
  mocks.latestAgentRestart.mockResolvedValue(null);
  mocks.managedSettingsStatus.mockResolvedValue(null);
  mocks.providerAuthStatus.mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: new Date().toISOString(), providers: [
    { providerId: "anthropic", label: "Claude", state: "missing", verification: "not_verified", methods: [{ authType: "oauth", strategy: "paste_back", label: "Sign in", recommended: true }] },
    { providerId: "openai-codex", label: "Codex", state: "present", verification: "verified_by_live_request", methods: [{ authType: "oauth", strategy: "paste_back", label: "Sign in", recommended: true }] },
  ] });
  mocks.providerUsage.mockResolvedValue({ schema: "mono-agent.provider-usage.v1", providers: [{ providerId: "openai-codex", label: "Codex", fetchedAt: new Date(Date.now() - 7_200_000).toISOString(), stale: true, windows: [{ kind: "weekly", label: "Weekly", usedPercent: 50, periodMs: 604800000, resetsAt: new Date(Date.now() + 300000000).toISOString() }] }] });
});
/** A Settings type role resolves from the design system's tokens (settings-system.css). */
const settingsType = (element: Element, role: "page" | "title" | "body" | "help" | "meta" | "code") => getComputedStyle(element).getPropertyValue(`--settings-type-${role}`).trim();
const touch = inject("providerUsageTouch");
function expectTouchTarget(target: HTMLElement) {
  target.scrollIntoView({ block: "center" });
  const bounds = target.getBoundingClientRect();
  const cx = (bounds.left + bounds.right) / 2;
  const cy = (bounds.top + bounds.bottom) / 2;
  // Measure 44px on both axes at the center (rounded corners aren't
  // interactive). The clickable element, not just its wrapper, must be hit.
  for (const [dx, dy] of [[-21.5, 0], [21.5, 0], [0, -21.5], [0, 21.5]] as const) {
    const hit = document.elementFromPoint(cx + dx, cy + dy);
    expect(target.contains(hit), `${target.textContent || target.getAttribute("aria-label") || target.getAttribute("value")} at (${dx}, ${dy})`).toBe(true);
  }
}

describe("settings provider density", () => {
  it("draws compact provider actions at 28px (fine) or 32px in a 44px slot (touch) and labels stale usage", async () => {
    const width = touch ? 390 : 1200;
    await page.viewport(width, 844);
    render(<AgentSettingsScreen section="providers" layout={touch ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} />);
    await screen.findByRole("progressbar", { name: /Codex Weekly used/ });
    expect(screen.getByText(/Last known ·/)).toBeVisible();
    expect(screen.getByText("Check access may use quota")).toBeVisible();
    const providerTitle = getComputedStyle(screen.getByText("Claude", { selector: ".settings-provider-name" }));
    expect(providerTitle.fontSize).toBe(settingsType(document.querySelector(".settings-provider-name")!, "title"));
    expect(providerTitle.fontWeight).toBe("650");
    const buttons = [screen.getByRole("button", { name: "Refresh usage" }), screen.getByRole("button", { name: "Check access" }), screen.getByRole("button", { name: "Authenticate Claude" })];
    for (const button of buttons) {
      expect(button.getBoundingClientRect().height).toBe(touch ? 32 : 28);
      expect(getComputedStyle(button).fontSize).toBe(settingsType(button, "help"));
      expect(parseFloat(getComputedStyle(button).fontSize)).toBeGreaterThanOrEqual(12);
      const slot = button.closest(".settings-hit")!;
      expect(slot.getBoundingClientRect().height).toBeGreaterThanOrEqual(touch ? 44 : 28);
    }
    // Providers reads on the Settings type scale: no label below 11px, no sentence below 12px.
    expectReadableType();
    expect(screen.getByRole("button", { name: "Check access" }).getAttribute("aria-describedby")).toBe("settings-provider-disclosure");
    expect(document.getElementById("settings-provider-disclosure")!.textContent).toContain("one small model request");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (touch) {
      await commands.emulateReducedMotion("reduce");
      for (const button of buttons) expectTouchTarget(button);
      expectTouchTarget(screen.getByRole("link", { name: "View usage history" }));
      expectTouchTarget(screen.getByRole("button", { name: "Back to settings" }));
      await page.viewport(320, 720);
      document.documentElement.style.fontSize = "125%";
      try { await waitFor(() => expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320)); }
      finally { document.documentElement.style.fontSize = ""; }
    }
  });
  it("shows Antigravity quota as a usage-only card with group windows, resets only where reported and no sign-in control", async () => {
    const width = touch ? 390 : 1440;
    await page.viewport(width, 1000);
    await commands.emulateReducedMotion("reduce");
    const now = Date.now();
    mocks.providerUsage.mockResolvedValue({ schema: "mono-agent.provider-usage.v1", providers: [
      { providerId: "openai-codex", label: "Codex", fetchedAt: new Date(now).toISOString(), stale: false, windows: [{ kind: "weekly", label: "Weekly", usedPercent: 50, periodMs: 604800000, resetsAt: new Date(now + 300000000).toISOString() }] },
      { providerId: "antigravity", label: "Antigravity", fetchedAt: new Date(now).toISOString(), stale: false, windows: [
        { kind: "gemini-5h", label: "Gemini · 5h", usedPercent: 60, periodMs: 18000000, resetsAt: new Date(now + 7_200_000).toISOString() },
        { kind: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 12, periodMs: 604800000, resetsAt: new Date(now + 259_200_000).toISOString() },
        { kind: "claude-gpt-5h", label: "Claude & GPT · 5h", usedPercent: 25, periodMs: 18000000 },
        { kind: "claude-gpt-weekly", label: "Claude & GPT · Weekly", usedPercent: 0, periodMs: 604800000 },
      ] },
    ] });
    render(<AgentSettingsScreen section="providers" layout={touch ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} />);
    const meters = await screen.findByRole("group", { name: "Antigravity subscription usage" });
    const card = meters.closest("article")!;
    expect(within(card).getByText("Antigravity", { selector: ".settings-provider-name" })).toBeVisible();
    expect(within(card).queryByRole("button")).toBeNull();
    expect(within(card).getAllByRole("progressbar").map((bar) => [bar.getAttribute("aria-label")!.split(" used")[0], bar.getAttribute("value")])).toEqual([
      ["Antigravity Gemini · 5h", "60"], ["Antigravity Gemini · Weekly", "12"], ["Antigravity Claude & GPT · 5h", "25"], ["Antigravity Claude & GPT · Weekly", "0"]]);
    expect(card.querySelectorAll("time")).toHaveLength(2);
    // Group labels stay whole at phone and desktop widths; "Gemini · 5h" never clips to "Gemini…".
    const labels = [...card.querySelectorAll<HTMLElement>(".context-display-plan-label, .provider-usage-label > span:first-child")];
    expect(labels.map((label) => label.textContent)).toEqual(["Gemini · 5h", "Gemini · Weekly", "Claude & GPT · 5h", "Claude & GPT · Weekly"]);
    for (const label of labels) expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    // The Codex auth row stays a single row; only Antigravity is added beside it.
    expect(screen.getAllByText("Codex", { selector: ".settings-provider-name" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Authenticate Claude" })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    expectReadableType();
    const shots = import.meta.env.VITE_ANTIGRAVITY_USAGE_SHOTS as string | undefined;
    if (shots) {
      card.scrollIntoView({ block: "center" });
      await commands.parkPointer();
      await page.screenshot({ path: `${shots}/providers-antigravity-${width}.png` });
    }
  });
  it("shows an Antigravity read failure as unavailable, never as an empty meter", async () => {
    mocks.providerUsage.mockResolvedValue({ schema: "mono-agent.provider-usage.v1", providers: [
      { providerId: "antigravity", label: "Antigravity", fetchedAt: new Date().toISOString(), stale: false, windows: [], error: { code: "timeout", message: "Provider request timed out." } },
    ] });
    render(<AgentSettingsScreen section="providers" layout={touch ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} />);
    const meters = await screen.findByRole("group", { name: "Antigravity subscription usage" });
    expect(within(meters).getByRole("status")).toHaveTextContent("Usage unavailable — Provider request timed out.");
    expect(within(meters).queryByRole("progressbar")).toBeNull();
  });
  it("keeps CLI quota out of a custom endpoint's auth row that shares the antigravity id", async () => {
    mocks.providerAuthStatus.mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: new Date().toISOString(), providers: [
      { providerId: "antigravity", label: "Local endpoint", state: "not_applicable", verification: "not_verified", methods: [] },
    ] });
    mocks.providerUsage.mockResolvedValue({ schema: "mono-agent.provider-usage.v1", providers: [
      { providerId: "antigravity", label: "Antigravity", fetchedAt: new Date().toISOString(), stale: false, windows: [
        { kind: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 12, periodMs: 604800000 },
      ] },
    ] });
    render(<AgentSettingsScreen section="providers" layout={touch ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} />);
    const row = (await screen.findByText("Local endpoint", { selector: ".settings-provider-name" })).closest("article")!;
    await screen.findByRole("group", { name: "Antigravity subscription usage" });
    expect(within(row).queryByRole("progressbar")).toBeNull();
    expect(screen.getAllByRole("group", { name: "Antigravity subscription usage" })).toHaveLength(1);
    expect(screen.getAllByRole("progressbar", { name: /Antigravity Gemini · Weekly used/ })).toHaveLength(1);
  });
  it("gives provider authentication selects a full 44px coarse hit target", async () => {
    if (!touch) return;
    await commands.emulateReducedMotion("reduce");
    await page.viewport(390, 844);
    expect(matchMedia("(pointer: coarse)").matches).toBe(true);
    const session = {
      schema: "mono-agent.provider-auth-session.v1", id: "example-session", providerId: "anthropic",
      authType: "oauth", strategy: "paste_back", state: "awaiting_input",
      createdAt: "2030-01-02T12:00:00Z", updatedAt: "2030-01-02T12:00:00Z", expiresAt: "2030-01-02T12:10:00Z",
      prompt: { id: "route", type: "select", message: "Choose a sign-in route", options: [{ id: "example", label: "Example route" }] },
    } satisfies ProviderAuthSessionSnapshot;
    mocks.beginProviderAuth.mockResolvedValueOnce(session);
    mocks.providerAuthSession.mockResolvedValue(session);
    mocks.cancelProviderAuth.mockResolvedValue(undefined);
    render(<AgentSettingsScreen section="providers" layout="stacked" onClose={() => undefined} onNotice={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "Authenticate Claude" }));
    const prompt = await screen.findByRole("combobox", { name: "Choose a sign-in route" });
    expect(prompt.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(getComputedStyle(prompt).fontSize).toBe("16px");
    // Inside the sign-in panel the field is raised; its chevron is still drawn, at rest and in focus.
    expectSelectChevron(prompt);
    expectTouchTarget(prompt);
    fireEvent.change(prompt, { target: { value: "example" } });
    expect(prompt).toHaveValue("example");
    expect(screen.getByRole("button", { name: "Submit once" })).toBeEnabled();
  });
  it("keeps save, discard and back controls in 44px coarse-pointer hitboxes", async () => {
    if (!touch) return;
    await commands.emulateReducedMotion("reduce");
    await page.viewport(360, 780);
    setSettingsDraft("atlas", { model: "grove/fast", effort: "low" });
    try {
      render(<AgentSettingsScreen section="new-conversations" layout="stacked" onClose={() => undefined} onNotice={() => undefined} />);
      const identifier = document.querySelector(".settings-kv-value code")!;
      expect(getComputedStyle(identifier).fontSize).toBe(settingsType(identifier, "code"));
      expect(getComputedStyle(identifier.parentElement!).fontSize).toBe(settingsType(identifier, "body"));
      for (const button of [screen.getByRole("button", { name: "Discard" }), screen.getByRole("button", { name: "Save for new conversations" }), screen.getByRole("button", { name: "Back to settings" })]) {
        expectTouchTarget(button);
      }
    } finally { discardSettingsDraft("atlas"); }
  });
  it("keeps data segments and Usage ranking targets tappable", async () => {
    if (!touch) return;
    await commands.emulateReducedMotion("reduce");
    await page.viewport(320, 780);
    const props = { layout: "stacked" as const, onClose: () => undefined, onNotice: () => undefined };
    const preview = render(<AgentSettingsScreen section="browser-data" {...props} />);
    for (const name of ["Auto", "Lean", "Full"]) {
      const radio = screen.getByRole("radio", { name });
      // The segmented track is the 44px control; each segment reaches its full height through a band.
      expect(radio.closest(".browser-data-modes")!.getBoundingClientRect().height).toBe(44);
      expect(radio.closest("label")!.getBoundingClientRect().height).toBeGreaterThanOrEqual(38);
      expectTouchTarget(radio);
    }
    preview.unmount();

    const onOpenConversation = vi.fn(), onOpenProject = vi.fn(), onRange = vi.fn();
    render(<section className="settings-page" style={{ height: "100dvh", overflowY: "auto" }}>
      <UsageAnalyticsView embedded {...usageAnalyticsFixture()} agentLabel="Atlas" range="24h" onClose={() => undefined}
        onRefresh={() => undefined} onRange={onRange} onOpenConversation={onOpenConversation} onOpenProject={onOpenProject} />
    </section>);
    for (const chip of document.querySelectorAll<HTMLElement>(".usage-actions button[aria-pressed]")) {
      // Compact on touch: 32px drawn, 44px through its band.
      expect(chip.getBoundingClientRect().height).toBe(32);
      expectTouchTarget(chip);
    }
    const conversation = screen.getByRole("link", { name: "Garden planning" });
    const project = screen.getByRole("button", { name: "Seed catalog" });
    expectTouchTarget(conversation);
    expectTouchTarget(project);
    fireEvent.click(conversation);
    fireEvent.click(project);
    expect(onOpenConversation).toHaveBeenCalledWith("fictional-garden");
    expect(onOpenProject).toHaveBeenCalledWith("fictional-project");
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  });
  it("stacks phone Agent fact labels above left-aligned values without changing desktop rows", async () => {
    await page.viewport(touch ? 360 : 1200, 780);
    store.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true },
      build: { version: "1.2.3", commit: "b".repeat(40) } });
    const props = { layout: touch ? "stacked" as const : "split" as const, onClose: () => undefined, onNotice: () => undefined };
    const view = render(<AgentSettingsScreen section="agent" {...props} />);
    await screen.findByText("No recent restart");
    const rows = [...document.querySelectorAll(".settings-agent-fact-row")];
    expect(rows.map(row => row.querySelector(".settings-row-title")?.textContent)).toEqual(["Running now", "Last restart"]);
    for (const row of rows) {
      const label = row.querySelector(".settings-row-title")!.getBoundingClientRect();
      const value = row.querySelector(".settings-row-value")!.getBoundingClientRect();
      if (touch) {
        expect(label.bottom).toBeLessThanOrEqual(value.top);
        expect(Math.abs(label.left - value.left)).toBeLessThanOrEqual(1);
      } else expect(Math.abs((label.top + label.bottom) / 2 - (value.top + value.bottom) / 2)).toBeLessThanOrEqual(2);
    }
    view.rerender(<AgentSettingsScreen section="agent-about" {...props} />);
    const agentBuild = screen.getByText("1.2.3 · bbbbbbbb").getBoundingClientRect();
    const mismatch = screen.getByText("Differs from console").getBoundingClientRect();
    const buildValue = document.querySelector(".settings-build-value")!.getBoundingClientRect();
    expect(mismatch.top).toBeGreaterThanOrEqual(agentBuild.bottom);
    expect(Math.abs(agentBuild.left - buildValue.left)).toBeLessThanOrEqual(1);
    expect(Math.abs(mismatch.left - buildValue.left)).toBeLessThanOrEqual(1);
  });

  const denseStatus = () => ({ schema: "mono-agent.provider-auth.v1", generatedAt: new Date().toISOString(), providers: Array.from({ length: 9 }, (_, index) => ({ providerId: `fixture-${index}`, label: `Provider ${index}`, state: "missing", verification: "not_verified", methods: [] })) });
  const denseUsage = () => ({ schema: "mono-agent.provider-usage.v1", providers: Array.from({ length: 9 }, (_, index) => ({ providerId: `fixture-${index}`, label: `Provider ${index}`, fetchedAt: new Date().toISOString(), stale: false, windows: [{ kind: "weekly", label: "Weekly", usedPercent: 25, periodMs: 604800000, resetsAt: new Date(Date.now() + 300000000).toISOString() }] })) });
  it("keeps Restart geometry and focus while delayed provider results arrive in a different leaf", async () => {
    await page.viewport(1200, 720);
    let resolveAuth!: (value: unknown) => void;
    let resolveUsage!: (value: unknown) => void;
    store.selectedAgent = agent("atlas", { label: "Atlas", supportsProviderAuth: true, supportsProviderUsage: true, restart: { supported: true } });
    mocks.providerAuthStatus.mockReturnValueOnce(new Promise((done) => { resolveAuth = done; })).mockResolvedValue(denseStatus());
    mocks.providerUsage.mockReturnValueOnce(new Promise((done) => { resolveUsage = done; }));
    render(<div style={{ height: "100dvh", width: "100vw" }}><AgentSettingsScreen section="agent" layout="split" onClose={() => undefined} onNotice={() => undefined} /></div>);
    const scroller = document.querySelector<HTMLElement>(".settings-content")!;
    scroller.style.overflowAnchor = "none";
    const restart = screen.getByRole("heading", { name: "Restart & status" });
    expect(document.activeElement).toBe(restart);
    await waitFor(() => expect(mocks.providerAuthStatus).toHaveBeenCalled());
    await waitFor(() => expect(mocks.providerUsage).toHaveBeenCalled());
    await screen.findByRole("button", { name: "Restart Atlas" });
    const initialTop = restart.getBoundingClientRect().top;
    const readsBeforeUsage = mocks.providerAuthStatus.mock.calls.length;
    await act(async () => { resolveAuth(denseStatus()); resolveUsage(denseUsage()); });
    await screen.findByRole("button", { name: "Providers Sign-in required" });
    // Completing usage causes a fresh passive auth read even while Restart shows.
    await waitFor(() => expect(mocks.providerAuthStatus.mock.calls.length).toBeGreaterThan(readsBeforeUsage));
    expect(restart.getBoundingClientRect().top).toBe(initialTop);
    expect(scroller.scrollTop).toBe(0);
    expect(document.activeElement).toBe(restart);
  });
  it.each(["wheel", "scrollbar", "dashboard"])('does not re-scroll after %s interaction while providers are pending', async (interaction) => {
    await page.viewport(1200, 720);
    let resolve!: (value: unknown) => void;
    store.selectedAgent = agent("atlas", { label: "Atlas", supportsProviderAuth: true, restart: { supported: true } });
    mocks.providerAuthStatus.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    render(<><button type="button">Dashboard search</button><div style={{ height: "100dvh", width: "100vw" }}><AgentSettingsScreen section="agent" layout="split" onClose={() => undefined} onNotice={() => undefined} /></div></>);
    const scroller = document.querySelector<HTMLElement>(".settings-content")!;
    scroller.style.overflowAnchor = "none";
    await waitFor(() => expect(mocks.providerAuthStatus).toHaveBeenCalled());
    await screen.findByRole("button", { name: "Restart Atlas" });
    scroller.style.maxHeight = "105px";
    scroller.scrollTop = 50;
    const position = scroller.scrollTop;
    expect(position).toBeGreaterThan(0);
    if (interaction === "wheel") fireEvent.wheel(scroller);
    if (interaction === "scrollbar") fireEvent.pointerDown(scroller, { clientX: scroller.getBoundingClientRect().right - 2 });
    if (interaction === "dashboard") screen.getByRole("button", { name: "Dashboard search" }).focus();
    await act(async () => resolve(denseStatus()));
    await screen.findByRole("button", { name: "Providers Sign-in required" });
    expect(scroller.scrollTop).toBe(position);
    if (interaction === "dashboard") expect(document.activeElement).toBe(screen.getByRole("button", { name: "Dashboard search" }));
  });

  it("keeps phone Restart focus and offset while the Providers owner resolves, without a second auth read on entry", async () => {
    if (!touch) return;
    await page.viewport(390, 844);
    await commands.emulateReducedMotion("reduce");
    let resolve!: (value: unknown) => void;
    store.selectedAgent = agent("atlas", { label: "Atlas", supportsProviderAuth: true, restart: { supported: true } });
    mocks.providerAuthStatus.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const props = { layout: "stacked" as const, onClose: () => undefined, onNotice: () => undefined };
    const view = render(<div style={{ height: "100dvh", width: "100vw" }}><AgentSettingsScreen section="agent" {...props} /></div>);
    const heading = screen.getByRole("heading", { name: "Restart & status" });
    await screen.findByRole("button", { name: "Restart Atlas" });
    const scroller = document.querySelector<HTMLElement>(".settings-content")!;
    scroller.style.maxHeight = "110px";
    scroller.scrollTop = 55;
    const position = scroller.scrollTop;
    expect(position).toBeGreaterThan(0);
    fireEvent.wheel(scroller);
    await act(async () => resolve(denseStatus()));
    expect(scroller.scrollTop).toBe(position);
    expect(document.activeElement).toBe(heading);
    view.rerender(<div style={{ height: "100dvh", width: "100vw" }}><AgentSettingsScreen section="providers" {...props} /></div>);
    expect(await screen.findByText("Provider 8")).toBeVisible();
    expect(mocks.providerAuthStatus).toHaveBeenCalledTimes(1);
  });

});


it.runIf(touch)("dismisses the picker on an outside tap without activating the underlying row", async () => {
  await page.viewport(390, 844);
  await commands.emulateReducedMotion("reduce");
  store.agents = [store.selectedAgent!, agent("grove", { label: "Grove", status: "offline" })];
  const navigate = vi.fn();
  render(<div className="settings-region"><AgentSettingsScreen layout="stacked" section={null}
    onClose={() => undefined} onNotice={() => undefined} onNavigate={navigate} onSelectAgent={() => undefined} /></div>);
  await page.getByRole("button", { name: "Settings agent: Atlas, online" }).click();
  await screen.findByRole("menu");
  await commands.tapAboutAgentRow();
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  expect(navigate).not.toHaveBeenCalled();
  await commands.tapAboutAgentRow();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("agent-about");
});

// The provider draft bar is not the end of its page: Refresh usage and Check
// access follow it. It must sit in the flow like any other row and leave both
// actions whole, where the page starts and wherever it is scrolled to.
it.each([844, 520])("keeps a pending provider draft bar clear of Refresh usage and Check access (viewport height %i)", async (height) => {
  const width = touch ? 390 : 1200;
  await commands.prepareCapabilityScreenshots(true);
  await commands.emulateReducedMotion("reduce");
  await page.viewport(width, height);
  const snapshot = { ...fixtureSettings(), eligibleProviders: ["openai-codex"] };
  const { revision, process } = snapshot;
  const saved: readonly SettingsV2Row[] = [{ handle: "1".repeat(64), cells: { id: "harbor" }, credentialBound: true, opaque: true }];
  store.selectedAgent = { ...store.selectedAgent!, generation: "first", agentSettingsVersion: 1, agentSettingsV2Groups: ["providers"] };
  mocks.agentSettings.mockResolvedValue(snapshot);
  mocks.agentSettingsV2.mockImplementation(async () => ({ version: 2, group: "providers", revision, process, fields: [{ id: "providers", saved: { state: "value", value: saved } }] }));
  mocks.detectLocalProviders.mockResolvedValue({ revision, process, ollama: "detected", lmstudio: "empty" });
  render(<AgentSettingsScreen section="providers" layout={touch ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add provider" }));
  fireEvent.click(await screen.findByRole("button", { name: /GitHub Copilot GitHub device code/ }));
  const bar = await screen.findByRole("region", { name: "Unsaved changes" });
  const dock = bar.closest<HTMLElement>(".cap-savebar-dock")!;
  const scroller = dock.closest<HTMLElement>(".settings-content")!;
  const actions = [await screen.findByRole("button", { name: "Refresh usage" }), screen.getByRole("button", { name: "Check access" })];
  for (const action of actions) expect(action).toBeEnabled();
  // The bar is followed by more of the page, so it is laid out before it.
  expect(dock.compareDocumentPosition(actions[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const overlaps = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
  const check = (where: string) => {
    const frame = dock.getBoundingClientRect(), card = bar.getBoundingClientRect(), port = scroller.getBoundingClientRect();
    for (const action of actions) {
      const name = `${action.getAttribute("aria-label")} ${where}`;
      // Its touch slot on a phone, its drawn box with a mouse.
      const target = (touch ? action.closest<HTMLElement>(".settings-hit")! : action).getBoundingClientRect();
      if (touch) expect(target.height, name).toBeGreaterThanOrEqual(44);
      expect(overlaps(frame, target), `${name}: dock ${Math.round(frame.top)}–${Math.round(frame.bottom)} over ${Math.round(target.top)}–${Math.round(target.bottom)}`).toBe(false);
      expect(overlaps(card, target), `${name} under the bar`).toBe(false);
      // Every part of the action that is in view answers to the action.
      const box = action.getBoundingClientRect();
      const band = touch ? (44 - box.height) / 2 : 0;
      for (const x of [box.left + 2, box.left + box.width / 2, box.right - 2]) for (const y of [box.top - band + 1.5, box.top + box.height / 2, box.bottom + band - 1.5]) {
        if (y <= port.top || y >= Math.min(port.bottom, innerHeight)) continue;
        const hit = document.elementFromPoint(x, y);
        expect(hit !== null && (action.contains(hit) || hit === action), `${name} at ${Math.round(x - box.left)},${Math.round(y - box.top)} → ${hit?.className}`).toBe(true);
      }
    }
    // The bar itself stays whole and usable.
    for (const button of within(bar).getAllByRole("button")) {
      const box = button.getBoundingClientRect();
      if (box.top < port.top || box.bottom > Math.min(port.bottom, innerHeight)) continue;
      expect(button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)), `${button.textContent} ${where}`).toBe(true);
    }
    return { frame, card, port };
  };
  scroller.scrollTop = 0;
  const start = check("at the top");
  // With room for both, both actions are fully in view under the bar.
  if (height === 844) for (const action of actions) expect(action.getBoundingClientRect().bottom).toBeLessThan(Math.min(start.port.bottom, innerHeight));
  // In the flow: nothing of the dock hangs below its card towards the actions.
  expect(start.frame.bottom - start.card.bottom).toBeLessThanOrEqual(0.5);
  const first = (touch ? actions[0]!.closest<HTMLElement>(".settings-hit")! : actions[0]!).getBoundingClientRect();
  expect(first.top - start.card.bottom, "space between the bar and the actions").toBeGreaterThanOrEqual(12);
  const screenshots = import.meta.env.VITE_AGENT_SETTINGS_SHOTS;
  if (screenshots && height === 844) {
    await commands.parkPointer();
    for (const scheme of ["dark", "light"] as const) { await commands.emulateColorScheme(scheme); await page.screenshot({ path: `${screenshots}/provider-draft-actions-${width}-${scheme}.png` }); }
    await commands.emulateColorScheme(null);
  }
  // Scrolled: with the actions at the top of the page, in the middle, and at the end.
  for (const [where, top] of [["with the actions at the top", first.top - start.port.top - 4], ["with the bar at the top", start.card.top - start.port.top - 4], ["at the end", scroller.scrollHeight]] as const) {
    scroller.scrollTop = Math.max(0, top);
    check(where);
  }
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
});

it.each(["Save only", "Save & restart"])("adds cloud and detected presets using %s and offers sign-in after restart", async (action) => {
  const width = touch ? 390 : 1200;
  await commands.prepareCapabilityScreenshots(true);
  await commands.emulateReducedMotion("reduce");
  await page.viewport(width, 844);
  const snapshot = { ...fixtureSettings(), eligibleProviders: ["openai-codex"] };
  const { revision, process } = snapshot;
  const custom: SettingsV2Row = { handle: "1".repeat(64), cells: { id: "harbor" }, credentialBound: true, opaque: true };
  const disabled = { handle: "2".repeat(64), cells: { id: "opencode-go", enabled: false } };
  const additions = ["github-copilot", "ollama"].map((id, index) => ({ handle: String(index + 3).repeat(64), cells: { id }, afterRestart: true as const }));
  let saved: readonly SettingsV2Row[] = [custom, disabled];
  const next = [custom, disabled, ...additions];
  store.selectedAgent = { ...store.selectedAgent!, generation: "first", agentSettingsVersion: 1, agentSettingsV2Groups: ["providers"] };
  mocks.agentSettings.mockResolvedValue(snapshot);
  mocks.agentSettingsV2.mockImplementation(async () => ({ version: 2, group: "providers", revision, process, fields: [{ id: "providers", saved: { state: "value", value: saved } }] }));
  mocks.detectLocalProviders.mockResolvedValueOnce({ revision, process, ollama: "detected", lmstudio: "empty" })
    .mockResolvedValue({ revision, process, ollama: "detected", lmstudio: "no-response" });
  mocks.previewAgentSettingsV2.mockImplementation(async (_source, raw) => ({ ...parseSettingsV2PreviewInput(raw), kind: "ready", intent: "edit", receipt: "a".repeat(64), expiresAt: new Date(Date.now() + 300_000).toISOString(),
    warnings: [], basicIssues: [], issues: [], basicChanges: [], effects: [{ code: "provider-destination" }],
    changes: [{ field: "providers", before: { state: "value", value: saved }, after: { state: "value", value: next } }] }));
  mocks.managedSettingsEligibility.mockResolvedValue({ available: true });
  mocks.saveAgentSettingsV2.mockImplementation(async () => {
    saved = next;
    return { version: 2, kind: "saved", revision, process, apply: "next-start" };
  });
  const shell = <AgentSettingsScreen section="providers" layout={touch ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} />;
  const view = render(shell);
  const add = await screen.findByRole("button", { name: "Add provider" });
  expect(mocks.detectLocalProviders).not.toHaveBeenCalled();
  fireEvent.click(add);
  await screen.findByText("Detected · No models");
  expect(screen.getByRole("button", { name: /OpenAI Codex Already added/ })).toBeDisabled();
  expect(await screen.findByRole("button", { name: /Claude Already added/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /OpenCode Go Off · Enable saved setup/ })).toBeEnabled();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(mocks.detectLocalProviders).toHaveBeenCalledWith("atlas", expect.any(AbortSignal));
  const screenshots = import.meta.env.VITE_AGENT_SETTINGS_SHOTS;
  if (screenshots && action === "Save only") {
    await commands.parkPointer();
    await page.screenshot({ path: `${screenshots}/provider-picker-${width}.png` });
  }
  fireEvent.click(screen.getByRole("button", { name: "Retry detection" }));
  await screen.findByText("No response");
  const copilot = screen.getByRole("button", { name: /GitHub Copilot GitHub device code/ });
  if (touch) expectTouchTarget(copilot);
  fireEvent.click(copilot);
  expect(add).toHaveFocus();
  fireEvent.click(add);
  expect(screen.getByRole("button", { name: /GitHub Copilot In draft/ })).toBeDisabled();
  fireEvent.click(await screen.findByRole("button", { name: /Ollama Models detected/ }));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(mocks.previewAgentSettingsV2).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByRole("button", { name: "Save & restart" });
  expect(mocks.previewAgentSettingsV2.mock.calls[0]?.[1].intent).toEqual({ kind: "edit", basic: [], edits: [{ field: "providers", kind: "rows", rows: [
    { handle: custom.handle, cells: {} }, { handle: disabled.handle, cells: {} }, { cells: { id: "github-copilot" } }, { cells: { id: "ollama" } },
  ] }] });
  expect(mocks.saveAgentSettingsV2).not.toHaveBeenCalled();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  const returnOnline = () => {
    saved = next.map((row) => ({ handle: row.handle, cells: row.cells }));
    mocks.providerAuthStatus.mockResolvedValue({ providers: [{ providerId: "github-copilot", label: "GitHub Copilot", state: "missing", methods: [{ authType: "oauth", strategy: "device_code", label: "Sign in", recommended: true }] }] });
  };
  if (action === "Save only") {
    fireEvent.click(screen.getByRole("button", { name: action }));
    await screen.findByText("Applies after restart");
    expect(mocks.saveAgentSettingsV2).toHaveBeenCalledOnce();
    expect(mocks.saveAndRestartSettings).not.toHaveBeenCalled();
    await screen.findAllByText("After restart");
    expect(document.querySelector(".managed-settings-status")).toBeNull();
    expect(screen.queryByRole("button", { name: "Authenticate GitHub Copilot" })).toBeNull();
    returnOnline();
    store.selectedAgent = { ...store.selectedAgent, generation: "second" };
    view.rerender(<AgentSettingsScreen {...shell.props} />);
  } else {
    const committed = { id: "apply", save: { kind: "committed", savedAt: new Date().toISOString(), changeCount: 1 }, restart: "accepted" };
    let acknowledge!: () => void;
    mocks.saveAndRestartSettings.mockImplementation(async () => {
      await new Promise<void>((resolve) => { acknowledge = resolve; });
      return { ...committed, reconnect: "waiting", waitingUntil: new Date(Date.now() + 60_000).toISOString(), recovery: { status: "unavailable", reason: "down_unverified" } };
    });
    mocks.agentSettingsV2.mockClear();
    fireEvent.click(screen.getByRole("button", { name: action }));
    await screen.findByRole("heading", { name: /Saving settings for Atlas/ });
    expect(screen.queryByRole("dialog")).toBeNull();
    acknowledge();
    const heading = await screen.findByRole("heading", { name: "Restarting Atlas with the saved settings" });
    await waitFor(() => expect(heading).toHaveFocus());
    store.selectedAgent = { ...store.selectedAgent, status: "offline" };
    view.rerender(<AgentSettingsScreen {...shell.props} />);
    expect(screen.getByRole("list", { name: "Settings progress" })).toBeVisible();
    expect(document.querySelector(".settings-workspace")).not.toHaveTextContent(/offline|Reconnect to add|Unsaved|Applies after restart|Authenticate/);
    expect(document.querySelectorAll(".managed-settings-status")).toHaveLength(1);
    if (screenshots) await page.screenshot({ path: `${screenshots}/provider-apply-${width}.png` });
    // Discovery may still give us the same generation. Verification must
    // refresh both the editor and provider auth before offering sign-in.
    store.selectedAgent = { ...store.selectedAgent, status: "online" };
    view.rerender(<AgentSettingsScreen {...shell.props} />);
    expect(mocks.agentSettingsV2).not.toHaveBeenCalled();
    returnOnline();
    mocks.managedSettingsStatus.mockResolvedValue({ ...committed, reconnect: "verified", recovery: { status: "unavailable", reason: "already_used" } });
    await screen.findByRole("heading", { name: "Running the saved settings" }, { timeout: 5000 });
    await screen.findByRole("button", { name: "Add provider" });
    expect(mocks.agentSettingsV2).toHaveBeenCalledOnce();
    expect(mocks.saveAndRestartSettings).toHaveBeenCalledOnce();
    expect(mocks.saveAgentSettingsV2).not.toHaveBeenCalled();
    expect(document.querySelectorAll(".managed-settings-status")).toHaveLength(1);
  }
  expect(screen.queryByText("Applies after restart")).toBeNull();
  await screen.findByRole("button", { name: "Authenticate GitHub Copilot" });
  expect(mocks.beginProviderAuth).not.toHaveBeenCalled();
});

it("keeps disabled metadata, rejects stale detection, and forgets the picker on agent changes", async () => {
  const { revision, process } = fixtureSettings();
  const disabled = { handle: "e".repeat(64), cells: { id: "ollama", enabled: false, baseUrl: "http://127.0.0.1:8000" }, credentialBound: true,
    models: [{ handle: "c".repeat(64), cells: { name: "small" }, opaque: true }] };
  store.selectedAgent = { ...store.selectedAgent!, agentSettingsV2Groups: ["providers"] };
  mocks.agentSettingsV2.mockResolvedValue({ version: 2, group: "providers", revision, process, fields: [{ id: "providers", saved: { state: "value", value: [disabled] } }] });
  mocks.detectLocalProviders.mockResolvedValueOnce({ revision: "d".repeat(64), process, ollama: "configured", lmstudio: "empty" })
    .mockRejectedValueOnce(new Error("unavailable"));
  mocks.previewAgentSettingsV2.mockResolvedValue({ version: 2, revision, process, intent: "edit", kind: "blocked", issues: [{ field: "providers", code: "opaque-row" }], changes: [], basicIssues: [], basicChanges: [], warnings: [], effects: [] });
  const props = { layout: touch ? "stacked" as const : "split" as const, onClose: () => undefined, onNotice: () => undefined };
  const view = render(<AgentSettingsScreen section="providers" {...props} />);
  fireEvent.click(await screen.findByRole("button", { name: "Add provider" }));
  await screen.findByText(/Agent settings changed/);
  const enable = screen.getByRole("button", { name: /Ollama Off · Enable saved setup/ });
  expect(enable).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Retry detection" }));
  await screen.findByText("Detection unavailable");
  expect(screen.getByRole("button", { name: /Custom endpoint/ })).toBeEnabled();
  fireEvent.click(enable);
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByRole("dialog");
  expect(mocks.previewAgentSettingsV2.mock.calls[0]?.[1].intent.edits).toEqual([
    { field: "providers", kind: "rows", rows: [{ handle: disabled.handle, cells: { enabled: true } }] },
  ]);
  expect(mocks.saveAgentSettingsV2).not.toHaveBeenCalled();
  store.selectedAgent = agent("birch");
  view.rerender(<AgentSettingsScreen section="providers" {...props} />);
  expect(await screen.findByText("Update the agent to add providers here.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Add provider" })).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
});
