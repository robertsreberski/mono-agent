import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { agent } from "../../test/fixtures";
import { discardSettingsDraft, setSettingsDraft } from "../../settings-drafts";
import { UsageAnalyticsView } from "../usage-analytics/UsageAnalyticsView";
import { usageAnalyticsFixture } from "../../test/usage-analytics-fixtures";
import type { AgentSummary, ProviderAuthSessionSnapshot } from "../../types";
import "../../styles.css";

declare module "@vitest/browser/context" {
  interface BrowserCommands { tapAboutAgentRow(): Promise<void>; }
}

const store = vi.hoisted(() => ({ bootstrap: { console: { build: { version: "1.2.3", commit: "a".repeat(40) } } }, selectedAgent: null as AgentSummary | null, agents: [] as AgentSummary[], activeThreads: null, catalogByProvider: {}, catalogBySource: {}, ensureProviderCatalog: vi.fn(), setAgentPinned: vi.fn(), setAgentRunDefaults: vi.fn(), clearAgentRunDefaults: vi.fn() }));
const mocks = vi.hoisted(() => ({ providerAuthStatus: vi.fn(), providerUsage: vi.fn(), latestAgentRestart: vi.fn(), beginProviderAuth: vi.fn(), providerAuthSession: vi.fn(), cancelProviderAuth: vi.fn() }));
vi.mock("../../console-store", () => ({ useConsoleStore: () => store }));
vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: mocks }));
import { AgentSettingsScreen } from "./AgentSettingsScreen";

afterEach(async () => { await commands.emulateReducedMotion(null); });
beforeEach(() => {
  vi.clearAllMocks();
  store.agents = [];
  store.selectedAgent = agent("atlas", { label: "Atlas", supportsProviderAuth: true, supportsProviderUsage: true, supportsProviderUsageRefresh: true, supportsProviderAuthChecks: true });
  mocks.latestAgentRestart.mockResolvedValue(null);
  mocks.providerAuthStatus.mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: new Date().toISOString(), providers: [
    { providerId: "anthropic", label: "Claude", state: "missing", verification: "not_verified", methods: [{ authType: "oauth", strategy: "paste_back", label: "Sign in", recommended: true }] },
    { providerId: "openai-codex", label: "Codex", state: "present", verification: "verified_by_live_request", methods: [{ authType: "oauth", strategy: "paste_back", label: "Sign in", recommended: true }] },
  ] });
  mocks.providerUsage.mockResolvedValue({ schema: "mono-agent.provider-usage.v1", providers: [{ providerId: "openai-codex", label: "Codex", fetchedAt: new Date(Date.now() - 7_200_000).toISOString(), stale: true, windows: [{ kind: "weekly", label: "Weekly", usedPercent: 50, periodMs: 604800000, resetsAt: new Date(Date.now() + 300000000).toISOString() }] }] });
});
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
  it("uses Dashboard chips on touch and 28px actions at a fine pointer and labels stale usage", async () => {
    const width = touch ? 390 : 1200;
    await page.viewport(width, 844);
    render(<AgentSettingsScreen section="providers" layout={touch ? "stacked" : "split"} onClose={() => undefined} onNotice={() => undefined} />);
    await screen.findByRole("progressbar", { name: /Codex Weekly used/ });
    expect(screen.getByText(/Last known ·/)).toBeVisible();
    expect(screen.getByText("Check access may use quota")).toBeVisible();
    const providerTitle = getComputedStyle(screen.getByText("Claude", { selector: ".settings-provider-name" }));
    expect(providerTitle.fontSize).toBe(touch ? "13px" : "12px");
    expect(providerTitle.fontWeight).toBe("650");
    const buttons = [screen.getByRole("button", { name: "Refresh usage" }), screen.getByRole("button", { name: "Check access" }), screen.getByRole("button", { name: "Authenticate Claude" })];
    for (const button of buttons) {
      expect(button.getBoundingClientRect().height).toBe(touch ? 26 : 28);
      expect(getComputedStyle(button).fontSize).toBe("10px");
      const slot = button.closest(".settings-hit")!;
      expect(slot.getBoundingClientRect().height).toBeGreaterThanOrEqual(touch ? 44 : 28);
    }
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
      expect(getComputedStyle(identifier).fontSize).toBe("10px");
      expect(getComputedStyle(identifier.parentElement!).fontSize).toBe("12px");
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
      expect(radio.closest("label")!.getBoundingClientRect().height).toBe(44);
      expectTouchTarget(radio);
    }
    preview.unmount();

    const onOpenConversation = vi.fn(), onOpenProject = vi.fn(), onRange = vi.fn();
    render(<section className="settings-page" style={{ height: "100dvh", overflowY: "auto" }}>
      <UsageAnalyticsView embedded {...usageAnalyticsFixture()} agentLabel="Atlas" range="24h" onClose={() => undefined}
        onRefresh={() => undefined} onRange={onRange} onOpenConversation={onOpenConversation} onOpenProject={onOpenProject} />
    </section>);
    for (const chip of document.querySelectorAll<HTMLElement>(".usage-actions button[aria-pressed]")) {
      expect(chip.getBoundingClientRect().height).toBe(26);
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
