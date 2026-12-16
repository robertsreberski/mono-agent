import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { agent } from "../test/fixtures";
import type { ProviderAuthStatusSnapshot, ProviderUsageSnapshot } from "../types";
import "../styles.css";
const store = vi.hoisted(() => ({ selectedAgent: null as ReturnType<typeof agent> | null, catalogByProvider: {}, ensureProviderCatalog: vi.fn(), setAgentPinned: vi.fn(), setAgentRunDefaults: vi.fn(), clearAgentRunDefaults: vi.fn() }));
const mocks = vi.hoisted(() => ({ providerAuthStatus: vi.fn(), providerUsage: vi.fn(), refreshProviderUsage: vi.fn(), latestAgentRestart: vi.fn() }));
vi.mock("../console-store", () => ({ useConsoleStore: () => store }));
vi.mock("../api", async (importOriginal) => ({ ...await importOriginal<typeof import("../api")>(), api: mocks }));
import { AgentSettingsScreen } from "./agent-settings/AgentSettingsScreen";
function SettingsHarness({ open }: { readonly open: boolean; readonly onClose?: () => void; readonly dialogRef?: ReturnType<typeof createRef<HTMLElement>> }) {
  return open ? <div style={{ height: "100dvh" }}>
    <AgentSettingsScreen layout={window.matchMedia("(max-width: 900px)").matches ? "stacked" : "split"} section="providers" onClose={() => undefined} onNotice={() => undefined} />
  </div> : null;
}
declare module "vitest" {
  export interface ProvidedContext { providerUsageTouch: boolean }
}
const touch = inject("providerUsageTouch");
const viewport = touch ? { width: 390, height: 844 } : { width: 1280, height: 800 };
/**
 * Screenshot evidence is opt-in: `VITE_PROVIDER_USAGE_SHOTS=<absolute dir>`
 * captures the burn-pace meters, and CI runs the same assertions without it.
 */
const shotDirectory = import.meta.env.VITE_PROVIDER_USAGE_SHOTS as string | undefined;
const reset = new Date(Date.now() + 3_600_000).toISOString();
const copilotPercent = 42.07999999999999;
const snapshot: ProviderUsageSnapshot = { schema: "mono-agent.provider-usage.v1", providers: [
  { providerId: "anthropic", label: "Claude", fetchedAt: new Date().toISOString(), stale: false, windows: [
    { kind: "session", label: "Session", usedPercent: 38, periodMs: 18000000, resetsAt: reset },
    { kind: "weekly", label: "Weekly", usedPercent: 30, periodMs: 604800000, resetsAt: reset },
    { kind: "model", label: "Fable", usedPercent: 31, periodMs: 604800000, resetsAt: reset },
  ] },
  { providerId: "openai-codex", label: "Codex", plan: "Pro 20x", fetchedAt: new Date().toISOString(), stale: false, windows: [
    { kind: "weekly", label: "Weekly", usedPercent: 48, periodMs: 604800000, resetsAt: reset },
  ] },
  { providerId: "opencode-go", label: "OpenCode Go", plan: "Go", fetchedAt: new Date().toISOString(), stale: false, windows: [
    { kind: "session", label: "Session", usedPercent: 0, periodMs: 18000000, resetsAt: reset },
    { kind: "weekly", label: "Weekly", usedPercent: 1, periodMs: 604800000, resetsAt: reset },
    { kind: "monthly", label: "Monthly", usedPercent: 17, periodMs: 2592000000, resetsAt: reset },
  ] },
  { providerId: "github-copilot", label: "GitHub Copilot", plan: "Individual", fetchedAt: new Date().toISOString(), stale: false, windows: [
    { kind: "credits", label: "Credits", usedPercent: copilotPercent, periodMs: 2592000000, resetsAt: reset },
  ] },
] };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.latestAgentRestart.mockResolvedValue(null);
  store.selectedAgent = agent("fixture", { label: "Synthetic usage fixture", supportsProviderAuth: true, supportsProviderUsage: true, supportsProviderUsageRefresh: true, supportsProviderAuthChecks: true,
    defaultModel: "anthropic:claude-sonnet-4-6", models: ["anthropic:claude-sonnet-4-6"],
  });
  mocks.providerUsage.mockResolvedValue(snapshot);
  mocks.providerAuthStatus.mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: new Date().toISOString(), providers: snapshot.providers.map((p) => ({
    providerId: p.providerId, label: p.label, usages: [], state: "present", source: "stored", verification: p.providerId === "openai-codex" ? "verified_by_live_request" : "verified_by_account_request",
    methods: [{ authType: p.providerId === "opencode-go" ? "api_key" : "oauth", strategy: "paste_back", label: "Login", recommended: true }],
  })) });
});
afterEach(async () => { await commands.emulateColorScheme(null); });
/** A Settings type role resolves from the design system's tokens (settings-system.css). */
const settingsType = (element: Element, role: "page" | "title" | "body" | "help" | "meta" | "code") => getComputedStyle(element).getPropertyValue(`--settings-type-${role}`).trim();

describe("compact Agent settings subscription meters", () => {
  it.each(["light", "dark"] as const)(`renders compact controls with ${touch ? "coarse touch" : "fine desktop"} input in %s`, async (theme) => {
    await commands.emulateColorScheme(theme);
    expect(matchMedia(`(prefers-color-scheme: ${theme})`).matches).toBe(true);
    const { width, height } = viewport;
    await page.viewport(width, height);
    expect(matchMedia("(pointer: coarse)").matches).toBe(touch);
    expect(matchMedia("(pointer: fine)").matches).toBe(!touch);
    expect(navigator.maxTouchPoints > 0).toBe(touch);
    render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);
    await screen.findByRole("progressbar", { name: /Codex Weekly used/ });
    expect(screen.getAllByRole("progressbar")).toHaveLength(8);
    expect(screen.queryByRole("progressbar", { name: "Codex Session used" })).toBeNull();
    expect(screen.getByText("Pro 20x")).toBeVisible();
    expect(screen.getByText("0%")).toBeVisible();
    expect(screen.getAllByText("Credential OK")).toHaveLength(3);
    const accountBadge = screen.getAllByText("Credential OK")[0]!.closest(".provider-auth-state")!;
    const liveBadge = screen.getByText("OK", { exact: true }).closest(".provider-auth-state")!;
    expect(accountBadge).toHaveClass("is-ok-account");
    expect(liveBadge).toHaveClass("is-ok");
    expect(getComputedStyle(accountBadge).color).toBe(getComputedStyle(liveBadge).color);
    expect(getComputedStyle(accountBadge).fontSize).toBe(settingsType(accountBadge, "meta"));
    const codexHeading = screen.getByText("Pro 20x").closest(".settings-provider-head")!;
    expect([...codexHeading.querySelectorAll("b, .provider-usage-plan, .provider-auth-state")].map((child) => child.textContent?.trim())).toEqual(["Codex", "Pro 20x", "✓ OK"]);
    const headingItems = [...codexHeading.querySelectorAll("b, .provider-usage-plan, .provider-auth-state")];
    const centers = headingItems.map((item) => { const rect = item.getBoundingClientRect(); return rect.y + rect.height / 2; });
    if (touch) expect(Math.max(...centers) - Math.min(...centers)).toBeGreaterThan(1);
    else expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1);
    const actions = [
      ...screen.getAllByRole("button", { name: /^Re-authenticate/u }),
      screen.getByRole("button", { name: "Check access" }),
      screen.getByRole("button", { name: "Refresh usage" }),
    ];
    for (const button of actions) {
      // Compact actions: 28px fine, 32px on touch inside a 44px slot; labelled at the help step.
      expect(getComputedStyle(button).fontSize).toBe(settingsType(button, "help"));
      expect(button.getBoundingClientRect().height).toBe(touch ? 32 : 28);
    }
    const headerIcons = document.querySelectorAll(".settings-header-actions .icon-button");
    expect(headerIcons).toHaveLength(touch ? 0 : 1);
    if (touch) expect(screen.getByRole("button", { name: /settings/u }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    else expect(headerIcons[0]!.getBoundingClientRect().width).toBe(36);
    const copilot = screen.getByText("GitHub Copilot").closest("article")!;
    expect(screen.queryByText("Usage only")).toBeNull();
    expect(copilot.querySelector(".provider-auth-state")).not.toBeNull();
    expect([...document.querySelectorAll(".settings-provider b")].map((element) => element.textContent)).toEqual(["Claude", "Codex", "OpenCode Go", "GitHub Copilot"]);
    const scroller = copilot.closest(".settings-content")!;
    expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
    const percent = screen.getByText("42.1%");
    expect(copilot).toContainElement(percent);
    expect(percent.scrollWidth).toBeLessThanOrEqual(percent.clientWidth);
    expect(screen.getByRole("progressbar", { name: /GitHub Copilot Credits used, 42\.1 %,/ })).toHaveAttribute("value", String(copilotPercent));
    const refreshButton = screen.getByRole("button", { name: "Refresh usage" });
    expect(refreshButton).toHaveAttribute("title", "Refresh usage");
    const runButton = screen.getByRole("button", { name: "Check access" });
    expect(refreshButton.getBoundingClientRect().y).toBe(runButton.getBoundingClientRect().y);
    expect(refreshButton).toHaveTextContent("Refresh usage");
    expect(runButton).toHaveTextContent("Check access");
    expect(screen.queryByText(/Run again|Run check/)).toBeNull();
    expect(refreshButton).toHaveAccessibleDescription(/Refresh usage reads subscription limits without inference\. Check access sends one small model request/);
    expect(runButton).toHaveAccessibleDescription(/may use quota or refresh OAuth/);
    const actionsGroup = refreshButton.closest(".settings-section-actions-row")!;
    expect(actionsGroup.scrollWidth).toBeLessThanOrEqual(actionsGroup.clientWidth);
    expect(getComputedStyle(refreshButton).whiteSpace).toBe("nowrap");
    expect(getComputedStyle(runButton).whiteSpace).toBe("nowrap");
    expect(screen.queryByRole("button", { name: "Save for new conversations" })).toBeNull();
    expect(screen.queryByText(/Sonnet|Spark|credits/)).toBeNull();
    const settings = document.querySelector(".settings-screen")!;
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    expect(settings.scrollWidth).toBeLessThanOrEqual(settings.clientWidth);
    expect(settings.getBoundingClientRect().width).toBeLessThanOrEqual(width);
    await waitFor(() => expect(screen.getByRole("progressbar", { name: /OpenCode Go Monthly used/ })).toBeVisible());
    scroller.scrollTop = scroller.scrollHeight;
    expect(percent).toBeVisible();
    expect(percent.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    expect(percent.getBoundingClientRect().bottom).toBeLessThanOrEqual(height);
    expect(screen.getByRole("progressbar", { name: /GitHub Copilot Credits used/ })).toBeVisible();
    const directory = import.meta.env.VITE_PROVIDER_USAGE_SHOTS;
    if (directory) await page.screenshot({ path: `${directory}/synthetic-agent-settings-${width}x${height}-${touch ? "coarse-touch" : "fine-desktop"}-${theme}.png` });
  });
  it("shows a bounded pending refresh and retains meters on failure in dark mode", async () => {
    await commands.emulateColorScheme("dark");
    await page.viewport(viewport.width, viewport.height);
    let reject!: (error: Error) => void;
    mocks.refreshProviderUsage.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);
    await screen.findByRole("progressbar", { name: /Codex Weekly used/ });
    const button = screen.getByRole("button", { name: "Refresh usage" });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("Refreshing usage…")).toBeVisible();
    expect(getComputedStyle(button.querySelector("svg")!).animationName).toBe("spin");
    const directory = import.meta.env.VITE_PROVIDER_USAGE_SHOTS;
    const name = `${viewport.width}x${viewport.height}-${touch ? "coarse-touch" : "fine-desktop"}-dark`;
    if (directory) await page.screenshot({ path: `${directory}/synthetic-agent-settings-${name}-refresh-pending.png` });
    await act(async () => reject(new Error("PRIVATE_VENDOR_DETAIL")));
    await screen.findByText(/Usage refresh failed/);
    expect(button).toBeEnabled();
    expect(screen.getByRole("progressbar", { name: /Codex Weekly used/ })).toHaveAttribute("value", "48");
    expect(document.body.textContent).not.toContain("PRIVATE_VENDOR_DETAIL");
    expect(screen.getByRole("progressbar", { name: /GitHub Copilot Credits used/ })).toHaveAttribute("value", String(copilotPercent));
    expect(screen.queryByText("Usage only")).toBeNull();
    const failed = screen.getByText(/Usage refresh failed/);
    expect(failed.closest(".settings-section-actions")).not.toBeNull();
    expect(getComputedStyle(failed).fontSize).toBe(settingsType(failed, "help"));
    if (directory) await page.screenshot({ path: `${directory}/synthetic-agent-settings-${name}-refresh-error.png` });
    // Success is one quiet line under the actions, sized like the disclosure, not a paragraph.
    mocks.refreshProviderUsage.mockResolvedValueOnce(snapshot);
    fireEvent.click(button);
    const updated = await screen.findByText(/^Updated /);
    expect(updated.tagName).toBe("SPAN");
    expect(updated.closest(".settings-section-actions")).not.toBeNull();
    expect(getComputedStyle(updated).fontSize).toBe(settingsType(updated, "help"));
    expect(updated.getAttribute("title")).toMatch(/^Fetched /);
    if (directory) await page.screenshot({ path: `${directory}/synthetic-agent-settings-${name}-refresh-done.png` });
  });

  it("renders scoped meters without auth controls for an independent usage capability", async () => {
    await page.viewport(viewport.width, viewport.height);
    store.selectedAgent = agent("fixture", { supportsProviderUsage: true, supportsProviderUsageRefresh: true });
    render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);
    await screen.findByRole("progressbar", { name: /GitHub Copilot Credits used/ });
    expect(screen.getByRole("heading", { name: "Providers" })).toBeVisible();
    expect(screen.getAllByRole("progressbar")).toHaveLength(8);
    expect(document.querySelectorAll(".settings-provider")).toHaveLength(4);
    expect(document.querySelectorAll(".settings-provider button, .provider-auth-state, .provider-auth-check-result")).toHaveLength(0);
    expect(screen.queryByText("Usage only")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check access" })).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh usage" })).toBeVisible();
    expect(mocks.providerAuthStatus).not.toHaveBeenCalled();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport.width);
  });

  it("hides credential-only usage while retaining the active provider's meters", async () => {
    await commands.emulateColorScheme("light");
    await page.viewport(viewport.width, viewport.height);
    const auth: ProviderAuthStatusSnapshot = await mocks.providerAuthStatus();
    mocks.providerAuthStatus.mockResolvedValue({ ...auth, providers: auth.providers.filter((provider) => provider.providerId === "openai-codex") });
    render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);
    await screen.findByRole("progressbar", { name: /Codex Weekly used/ });
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
    expect([...document.querySelectorAll(".settings-provider b")].map((element) => element.textContent)).toEqual(["Codex"]);
    expect(screen.queryByText("GitHub Copilot")).toBeNull();
    expect(screen.queryByText("Usage only")).toBeNull();
    const directory = import.meta.env.VITE_PROVIDER_USAGE_SHOTS;
    if (directory) await page.screenshot({ path: `${directory}/synthetic-active-codex-only-${viewport.width}x${viewport.height}.png` });
  });

  it.each([false, true])("renders free Copilot configured=%s without duplicate or fabricated auth", async (configured) => {
    await page.viewport(viewport.width, viewport.height);
    const copilot = snapshot.providers.find((p) => p.providerId === "github-copilot")!;
    mocks.providerUsage.mockResolvedValue({ ...snapshot, providers: [{ ...copilot, plan: "Free", windows: [
      { kind: "chat", label: "Chat", usedPercent: 60, periodMs: 2592000000 },
      { kind: "completions", label: "Completions", usedPercent: 25, periodMs: 2592000000 },
    ] }] });
    mocks.providerAuthStatus.mockResolvedValue({ schema: "mono-agent.provider-auth.v1", generatedAt: new Date().toISOString(), providers: configured ? [{
      providerId: "github-copilot", label: "GitHub Copilot", usages: [], state: "present", source: "stored", verification: "not_verified",
      methods: [{ authType: "oauth", strategy: "paste_back", label: "Login", recommended: true }],
    }] : [] });
    render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);
    if (!configured) {
      await waitFor(() => expect(mocks.providerUsage).toHaveBeenCalled());
      expect(screen.queryByText("GitHub Copilot")).toBeNull();
      expect(screen.queryAllByRole("progressbar")).toHaveLength(0);
      expect(screen.queryByText("Usage only")).toBeNull();
      return;
    }
    await screen.findByRole("progressbar", { name: "GitHub Copilot Chat used" });
    expect(screen.getAllByText("GitHub Copilot")).toHaveLength(1);
    expect(screen.getByRole("progressbar", { name: "GitHub Copilot Completions used" })).toHaveAttribute("value", "25");
    expect(screen.queryByRole("progressbar", { name: /GitHub Copilot Credits used/ })).toBeNull();
    expect(document.querySelectorAll(".settings-provider")).toHaveLength(1);
    expect(document.querySelectorAll(".provider-auth-state")).toHaveLength(configured ? 1 : 0);
    expect(screen.queryAllByRole("button", { name: /^Re-authenticate/u })).toHaveLength(configured ? 1 : 0);
    expect(screen.queryAllByText("Usage only")).toHaveLength(0);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport.width);
  });

  it("warns with two tiers when windows burn ahead of pace, keeping healthy meters unchanged", async () => {
    await page.viewport(viewport.width, viewport.height);
    const fetchedAt = new Date().toISOString();
    const paceReset = new Date(Date.now() + 3.9 * 86_400_000).toISOString();
    const lowReset = new Date(Date.now() + 6.5 * 86_400_000).toISOString();
    mocks.providerUsage.mockResolvedValue({ schema: snapshot.schema, providers: [
      { providerId: "anthropic", label: "Claude", fetchedAt, stale: false, windows: [
        { kind: "session", label: "Session", usedPercent: 17, periodMs: 18000000, resetsAt: reset },
      ] },
      // Low confidence: half the quota burned 7 % into the week — tick only, no chip, no line.
      { providerId: "openai-codex", label: "Codex", plan: "Pro 20x", fetchedAt, stale: false, windows: [
        { kind: "weekly", label: "Weekly", usedPercent: 50, periodMs: 604800000, resetsAt: lowReset },
      ] },
      // Hard case: one unsustainable, one underutilized, one on-track window side by side.
      { providerId: "opencode-go", label: "OpenCode Go", plan: "Go", fetchedAt, stale: false, windows: [
        { kind: "session", label: "Session", usedPercent: 17, periodMs: 18000000, resetsAt: reset },
        { kind: "weekly", label: "Weekly", usedPercent: 96, periodMs: 604800000, resetsAt: paceReset },
        { kind: "monthly", label: "Monthly", usedPercent: 85, periodMs: 2592000000, resetsAt: paceReset },
      ] },
    ] });
    for (const theme of ["light", "dark"] as const) {
      await commands.emulateColorScheme(theme);
      const view = render(<SettingsHarness open onClose={() => undefined} dialogRef={createRef<HTMLElement>()} />);
      await screen.findByRole("progressbar", { name: /OpenCode Go Weekly used/ });
      const runouts = [...document.querySelectorAll(touch ? ".context-display-plan-detail .is-unsustainable[title^='Projected'], .context-display-plan-detail .is-ahead[title^='Projected']" : ".provider-usage-projection.is-unsustainable, .provider-usage-projection.is-ahead")];
      expect(runouts).toHaveLength(1);
      const goLine = runouts[0]!;
      expect(goLine).toHaveClass("is-unsustainable");
      if (!touch) expect(goLine).toHaveClass("provider-usage-projection");
      expect(goLine.textContent).toMatch(/empty .+ early/);
      expect(goLine.closest(touch ? ".context-display-plan-window" : ".provider-usage-window")).toContainElement(screen.getByRole("progressbar", { name: /OpenCode Go Weekly used/ }));
      expect(screen.getByRole("progressbar", { name: "OpenCode Go Weekly used, 96 %, 44 % of the window elapsed, pace 2.2x, projected to run out before reset (unsustainable)" })).toBeVisible();
      // Underutilized sessions note their unused share, neutrally.
      for (const label of ["Claude Session", "OpenCode Go Session"]) {
        const bar = screen.getByRole("progressbar", { name: new RegExp(`${label} used`) });
        expect(bar.closest(touch ? ".context-display-plan-window" : ".provider-usage-window")!.querySelector(touch ? ".context-display-plan-detail .is-unused" : ".provider-usage-projection.is-unused")).toHaveTextContent(/\d+% unused/);
      }
      // On-track monthly: a tail and a steady chip, but no line.
      const monthlyBar = screen.getByRole("progressbar", { name: /OpenCode Go Monthly used/ });
      const monthlyWindow = monthlyBar.closest(touch ? ".context-display-plan-window" : ".provider-usage-window")!;
      expect(monthlyWindow.querySelector(".provider-usage-projection")).toBeNull();
      expect(monthlyWindow.querySelector(touch ? ".context-display-plan-detail .is-steady" : ".provider-usage-pace")).toHaveClass("is-steady");
      expect(monthlyWindow.querySelector(".provider-usage-tick")).not.toBeNull();
      // Low confidence: the overshoot is a fact, the chip, lines and alarm colour are withheld.
      const codexWindow = screen.getByRole("progressbar", { name: /Codex Weekly used/ }).closest(touch ? ".context-display-plan-window" : ".provider-usage-window")!;
      expect(codexWindow.querySelector(".provider-usage-projection")).toBeNull();
      expect(codexWindow.querySelector(".provider-usage-pace")).toBeNull();
      const tick = codexWindow.querySelector(".provider-usage-tick")!;
      expect(parseFloat(tick.getAttribute("style")!.match(/left: ([\d.]+)%/)![1]!)).toBeCloseTo(7.14, 1);
      expect(tick).toHaveClass("is-passed");
      // The dot rides inside the bar, never above or below it.
      const barBox = codexWindow.querySelector("progress")!.getBoundingClientRect();
      const dotBox = tick.getBoundingClientRect();
      expect(dotBox.top).toBeGreaterThanOrEqual(barBox.top - 0.01);
      expect(dotBox.bottom).toBeLessThanOrEqual(barBox.bottom + 0.01);
      // The tail is part of the meter's own palette, never a foreign marker colour.
      expect(getComputedStyle(tick).backgroundColor).not.toBe(getComputedStyle(document.body).color);
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport.width);
      if (shotDirectory) await page.screenshot({ path: `${shotDirectory}/provider-usage-pace-${theme}-${viewport.width}x${viewport.height}-${touch ? "coarse-touch" : "fine-desktop"}.png` });
      view.unmount();
    }
  });

});
