import { render, screen, within } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent } from "../../test/fixtures";
import type { AgentSummary, RestartOperation } from "../../types";
import "../../styles.css";

const store = vi.hoisted(() => ({ bootstrap: { console: { build: { version: "1.2.3", commit: "a".repeat(40) } } }, selectedAgent: null as AgentSummary | null, agents: [] as AgentSummary[], activeThreads: null, catalogByProvider: {}, catalogBySource: {}, ensureProviderCatalog: vi.fn(), setAgentPinned: vi.fn(), setAgentRunDefaults: vi.fn(), clearAgentRunDefaults: vi.fn() }));
const mocks = vi.hoisted(() => ({ agentSettings: vi.fn(), agentSettingsV2: vi.fn(), managedSettingsEligibility: vi.fn(), managedSettingsStatus: vi.fn(),
  providerAuthStatus: vi.fn(), providerUsage: vi.fn(), latestAgentRestart: vi.fn(), restartStatus: vi.fn(), requestAgentRestart: vi.fn() }));
vi.mock("../../console-store", () => ({ useConsoleStore: () => store }));
vi.mock("../../api", async (original) => ({ ...await original<typeof import("../../api")>(), api: mocks }));
import { AgentSettingsScreen } from "./AgentSettingsScreen";

const operation = (stage: RestartOperation["stage"], reason?: string): RestartOperation => ({
  id: "fixture-restart", sourceId: "atlas", stage, requestedAt: "2026-09-08T08:01:00Z", deadline: "2026-09-08T08:03:00Z",
  ...(reason === undefined ? {} : { reason }),
});

afterEach(async () => { await commands.emulateReducedMotion(null); });
beforeEach(() => {
  vi.clearAllMocks();
  store.selectedAgent = agent("atlas", { label: "Atlas", restart: { supported: true } });
  mocks.managedSettingsStatus.mockResolvedValue(null);
  mocks.latestAgentRestart.mockResolvedValue(operation("restarting"));
  mocks.restartStatus.mockResolvedValue(operation("restarting"));
});

describe("Restart & status progress", () => {
  it.each([
    { width: 1440, height: 1000, layout: "split" as const, label: "desktop" },
    { width: 390, height: 844, layout: "stacked" as const, label: "phone" },
  ])("shows one in-flight restart in the shared panel at $label size", async ({ width, height, layout, label }) => {
    await page.viewport(width, height);
    render(<div style={{ height: "100dvh", width: "100vw" }}><AgentSettingsScreen section="agent" layout={layout} onClose={() => undefined} onNotice={() => undefined} /></div>);
    const title = await screen.findByRole("heading", { name: "Restarting Atlas", level: 2 });
    const panel = title.closest<HTMLElement>("section")!;
    expect(panel).toHaveClass("host-update-progress", "lifecycle-progress");
    expect(panel).toHaveAttribute("data-result", "active");
    const steps = within(panel).getByRole("list", { name: "Restart progress" });
    expect(screen.getAllByRole("list", { name: "Restart progress" })).toEqual([steps]);
    expect(steps).toHaveTextContent("Request, doneRestart accepted, doneReconnect, in progress");
    expect(screen.queryByRole("button", { name: "Restart Atlas" })).toBeNull();
    // One row of segments, inside the pane, at either width.
    const items = [...steps.querySelectorAll("li")].map((item) => item.getBoundingClientRect());
    expect(new Set(items.map((item) => Math.round(item.top))).size).toBe(1);
    expect(getComputedStyle(steps.querySelector(".host-update-bar-segment")!).height).toBe("7px");
    expect(panel.getBoundingClientRect().right).toBeLessThanOrEqual(width);
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    const shots = import.meta.env.VITE_RESTART_PROGRESS_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/settings-restart-in-progress-${label}-${width}x${height}.png` });
  });

  it("stills the active segment under reduced motion and wraps an unconfirmed step at 320px", async () => {
    await page.viewport(320, 700);
    mocks.latestAgentRestart.mockResolvedValue(operation("requesting", "The restart request was sent, but acceptance was not confirmed."));
    mocks.restartStatus.mockReturnValue(new Promise(() => undefined));
    render(<div style={{ height: "100dvh", width: "100vw" }}><AgentSettingsScreen section="agent" layout="stacked" onClose={() => undefined} onNotice={() => undefined} /></div>);
    const title = await screen.findByRole("heading", { name: "Waiting for Atlas to reconnect" });
    const panel = title.closest<HTMLElement>("section")!;
    const steps = within(panel).getByRole("list", { name: "Restart progress" });
    expect(steps).toHaveTextContent("Request, doneRestart not confirmedReconnect, in progress");
    const active = steps.querySelector<HTMLElement>('[aria-current="step"] .host-update-bar-segment')!;
    expect(active).toHaveAttribute("data-indeterminate");
    expect(getComputedStyle(active, "::after").animationName).toBe("host-update-shimmer");
    await commands.emulateReducedMotion("reduce");
    expect(getComputedStyle(active, "::after").animationName).toBe("none");
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
  });
});
