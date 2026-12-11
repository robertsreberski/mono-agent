import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page } from "@vitest/browser/context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent } from "../../test/fixtures";
import type { ProviderUsageSnapshot } from "../../types";
import type { WebThreadUsage } from "../../../../src/contracts.js";
import "../../styles.css";

const apiMock = vi.hoisted(() => ({ providerUsage: vi.fn(), refreshProviderUsage: vi.fn(), compactThread: vi.fn(), threadUsage: vi.fn() }));
vi.mock("../../api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../../api")>()), api: apiMock }));
import { ContextDisplay } from "./ContextDisplay";
import { ApiError } from "../../api";

const snapshot: ProviderUsageSnapshot = { schema: "mono-agent.provider-usage.v1", providers: [{ providerId: "opencode-go",
  label: "OpenCode Go", plan: "Go", fetchedAt: new Date().toISOString(), stale: false, windows: [
    { kind: "session", label: "Session", usedPercent: 12, periodMs: 18_000_000, resetsAt: "2026-09-20T00:00:00Z" },
    { kind: "weekly", label: "Weekly", usedPercent: 34, periodMs: 604_800_000, resetsAt: "2026-09-22T00:00:00Z" },
    { kind: "monthly", label: "Monthly", usedPercent: 56, periodMs: 2_592_000_000, resetsAt: "2026-10-21T00:00:00Z" },
  ] }] };
const totals: WebThreadUsage = { total: { tokens: { input: 100_000, cacheRead: 62_000, cacheWrite: 3_000, output: 18_000 }, costUsd: 4.18 },
  subagents: { runs: 2, costUsd: 1.12, tokensPartial: true }, byModel: [
    { model: "atlas/standard", costUsd: 3.06 }, { model: "grove/fast", costUsd: 1.12 },
  ], computedAt: "2026-09-19T00:00:00Z" };
const context = { status: "current" as const, usage: { total: 132_000, contextWindow: 200_000, model: "atlas/standard" } };
const plan = { agent: agent("alpha", { supportsProviderUsage: true }), providerId: "opencode-go" };
const show = async (data = totals) => {
  apiMock.providerUsage.mockResolvedValue(snapshot);
  render(<div style={{ position: "fixed", bottom: 70, right: 16 }}>
    <ContextDisplay context={context} totals={data} compactThreadId="one" providerUsage={plan} />
  </div>);
  const trigger = screen.getByRole("button", { name: /^Context usage:/ });
  fireEvent.click(trigger);
  const region = await screen.findByRole("region", { name: "OpenCode Go plan" });
  return { trigger, dialog: screen.getByRole("dialog", { name: "Context usage" }), region };
};
afterEach(async () => { vi.clearAllMocks(); delete document.documentElement.dataset.consoleTheme; await commands.emulateColorScheme(null); await page.viewport(1440, 1000); });

describe("Context usage layout", () => {
  it.each([[1440, 1000, "desktop"], [390, 844, "phone"]])("shows the aggregate cache hit in the Tokens heading at %ipx", async (width, height, label) => {
    await page.viewport(width, height);
    const { dialog } = await show();
    const hit = within(dialog).getByLabelText("Cache hit 38 percent");
    expect(hit).toHaveTextContent("38% cache hit");
    expect(hit).toHaveAttribute("title", "Share of prompt tokens read from the provider's prompt cache across this conversation.");
    expect(getComputedStyle(hit).color).toBe(getComputedStyle(dialog.querySelector(".context-display-eyebrow")!).color);
    const shots = import.meta.env.VITE_CONTEXT_FOLLOWUP_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/cache-hit-${label}.png` });
  });
  it.each(["ocean", "evergreen"])("uses the model-selector dark scrim on %s dark phone sheets", async (theme) => {
    await page.viewport(390, 844);
    await commands.emulateColorScheme("dark");
    document.documentElement.dataset.consoleTheme = theme;
    await show();
    const backdrop = document.querySelector<HTMLElement>(".context-display-backdrop")!;
    expect(getComputedStyle(backdrop).backgroundColor).toBe("rgba(7, 10, 8, 0.48)");
    const shots = import.meta.env.VITE_CONTEXT_FOLLOWUP_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/context-sheet-${theme}-dark-phone.png` });
  });
  it("preserves the main-branch provider plan pill styling in the ContextDisplay popover (R7)", async () => {
    await page.viewport(1200, 800);
    const { region } = await show();
    const pill = within(region).getByText("Go", { selector: ".provider-usage-plan" });
    const before = document.createElement("style");
    // Exact unscoped selector and declarations from main's old dialog stylesheet.
    before.textContent = '.agent-settings-sheet .provider-auth-state, .provider-usage-plan { display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; font-size: 10px; font-weight: 600; line-height: 1.5; letter-spacing: 0; text-transform: none; border-radius: 10px; }';
    document.head.append(before);
    const read = () => { const s = getComputedStyle(pill); return [s.display, s.alignItems, s.gap, s.padding, s.fontSize, s.fontWeight, s.lineHeight, s.letterSpacing, s.textTransform, s.borderRadius]; };
    const main = read();
    const shots = import.meta.env.VITE_REVIEW6_SHOTS as string | undefined;
    if (shots) await page.screenshot({ path: `${shots}/context-plan-main-rule.png` });
    before.remove();
    const restored = read();
    if (shots) await page.screenshot({ path: `${shots}/context-plan-restored.png` });
    expect(restored).toEqual(main);
    expect(restored[9]).toBe("10px");
  });
  it("renders three bounded single-column provider rows and fits the 390 × 844 sheet", async () => {
    await page.viewport(390, 844);
    const { dialog, region } = await show();
    expect(within(region).getAllByRole("progressbar")).toHaveLength(3);
    expect(within(region).getByText("Go")).toBeVisible();
    expect(region.querySelectorAll(".context-display-plan-window")).toHaveLength(3);
    expect(dialog.getBoundingClientRect().width).toBeLessThanOrEqual(390);
    expect(dialog.getBoundingClientRect().height).toBeLessThanOrEqual(844 * .82);
    expect(dialog.scrollHeight).toBeLessThanOrEqual(dialog.clientHeight);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
    expect(within(dialog).getByRole("button", { name: "Close" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    expect(within(dialog).getByRole("button", { name: "Compact" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  });
  it("keeps the sticky footer visible in the shorter 390 × 667 sheet", async () => {
    await page.viewport(390, 667);
    const { dialog } = await show();
    dialog.scrollTop = dialog.scrollHeight;
    const footer = dialog.querySelector<HTMLElement>(".context-display-compact")!;
    await waitFor(() => expect(footer.getBoundingClientRect().bottom).toBeLessThanOrEqual(667));
    expect(footer.getBoundingClientRect().top).toBeGreaterThanOrEqual(dialog.getBoundingClientRect().top);
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  });
  it("dims the focusable blocked Compact action without disabling keyboard focus", async () => {
    await page.viewport(390, 844);
    render(<ContextDisplay context={context} totals={totals} compactThreadId="one" compactBlocked />);
    fireEvent.click(screen.getByRole("button", { name: /^Context usage:/ }));
    const button = within(await screen.findByRole("dialog", { name: "Context usage" })).getByRole("button", { name: "Compact" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    expect(Number(getComputedStyle(button).opacity)).toBeLessThan(1);
  });
  it("opens above its desktop toolbar trigger and fits 320 × 600", async () => {
    await page.viewport(1440, 1000);
    const { trigger, dialog } = await show();
    expect(dialog.getBoundingClientRect().width).toBeLessThanOrEqual(320);
    expect(dialog.getBoundingClientRect().height).toBeLessThanOrEqual(600);
    expect(dialog).toHaveAttribute("data-side", "top");
    await waitFor(() => expect(dialog.getBoundingClientRect().bottom).toBeLessThanOrEqual(trigger.getBoundingClientRect().top));
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  });
  it.each([[390, 667], [1440, 1000]])("keeps compaction feedback visible at %ipx", async (width, height) => {
    await page.viewport(width, height);
    const shots = import.meta.env.VITE_CONTEXT_COMPACT_SHOTS as string | undefined;
    const shot = async (state: string) => { if (shots) await page.screenshot({ path: `${shots}/context-compact-${state}-${width}x${height}.png` }); };
    let finish!: (result: unknown) => void;
    apiMock.compactThread.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ status: "skipped", trigger: "manual", operationId: "second" })
      .mockRejectedValueOnce(new ApiError("This conversation is busy.", 409))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { dialog } = await show();
    const button = within(dialog).getByRole("button", { name: "Compact" });
    fireEvent.click(button);
    expect(within(dialog).getByRole("button", { name: "Compacting…" })).toBeDisabled();
    const status = () => dialog.querySelector(".context-display-compact-status");
    expect(status()).toHaveTextContent("Summarizing earlier turns…");
    await shot("pending");
    finish({ status: "succeeded", trigger: "manual", operationId: "first", tokensBefore: 60_000, tokensAfter: 20_000 });
    await waitFor(() => expect(status()).toHaveTextContent("Compacted · 60k → ≈20k"));
    await shot("success");
    fireEvent.click(button);
    await waitFor(() => expect(status()).toHaveTextContent("Nothing to compact yet."));
    await shot("skipped");
    fireEvent.click(button);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("busy");
    await shot("busy");
    fireEvent.click(button);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("outcome is unknown");
    await shot("unknown-outcome");
    expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  });
});

it.each([[390, 844], [1280, 900]])("renders compaction-inclusive cost at %i × %i", async (width, height) => {
  await page.viewport(width, height);
  const fictional: WebThreadUsage = { total: { costUsd: 1.75, tokens: { input: 12000, output: 800, cacheRead: 2000, cacheWrite: 0 } },
    compaction: { requests: 1, requestsWithUsage: 1, costUsd: 1.25 }, byModel: [{ model: "faux:summary", costUsd: 1.75 }], computedAt: "2026-01-01T00:00:00Z" };
  render(<div style={{ position: "fixed", bottom: 24, right: 16 }}><ContextDisplay context={context} totals={fictional} /></div>);
  fireEvent.click(screen.getByRole("button", { name: /^Context usage:/ }));
  const dialog = await screen.findByRole("dialog", { name: "Context usage" });
  const inclusion = within(dialog).getByText("(included in total)");
  expect(inclusion).toHaveClass("sr-only");
  expect(inclusion.getBoundingClientRect().width).toBeLessThanOrEqual(1);
  expect(within(dialog).getByText("Compaction").parentElement).toHaveTextContent("$1.25");
  expect(dialog.querySelector(".context-display-cost-total")).toHaveTextContent("$1.75");
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  const shots = import.meta.env.VITE_COMPACTION_COST_SHOTS as string | undefined;
  if (shots) await page.screenshot({ path: `${shots}/compaction-cost-${width}.png` });
});

it.each([[390, 844], [1440, 1000]])("shows synthetic unknown totals and separately priced children at %i x %i", async (width, height) => {
  await page.viewport(width, height);
  const synthetic: WebThreadUsage = { total: { costUsd: null, knownCostUsd: 2 },
    subagents: { runs: 1, costUsd: 2 }, byModel: [{ model: "faux:unpriced", costUsd: null }, { model: "faux:helper", costUsd: 2 }], computedAt: "2026-01-01T00:00:00Z" };
  render(<><h1>Synthetic unknown parent, priced child</h1><ContextDisplay context={context} totals={synthetic} /></>);
  fireEvent.click(screen.getByRole("button", { name: /^Context usage:/ }));
  const dialog = await screen.findByRole("dialog", { name: "Context usage" });
  // The priced part of the unknown total is its floor, drawn "$2.00+" and spoken "at least".
  const totalCost = dialog.querySelector(".context-display-cost-total")!;
  expect(within(totalCost as HTMLElement).getByText("$2.00+")).toHaveAttribute("aria-hidden", "true");
  expect(within(totalCost as HTMLElement).getByText("at least $2.00, some cost unknown")).toHaveClass("sr-only");
  expect(within(dialog).queryByText(/Known cost/u)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Context usage:/ })).toHaveAccessibleName(expect.stringContaining("Estimated cost at least $2.00, some cost unknown."));
  expect(within(dialog).getByText("incl. subagents", { selector: "dt" }).parentElement).toHaveTextContent("$2.00");
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  const shots = import.meta.env.VITE_UNKNOWN_COST_SHOTS;
  if (typeof shots === "string") await page.screenshot({ path: `${shots}/synthetic-unknown-parent-priced-child-${width}x${height}.png` });
});

it("navigates View history without adding a usage fetch and closes the popover", async () => {
  const opened = vi.fn(); window.addEventListener("mono-agent:agent-settings", opened);
  try {
    const { region } = await show();
    await waitFor(() => expect(apiMock.providerUsage).toHaveBeenCalledTimes(1));
    const link = within(region).getByRole("link", { name: "View history" });
    expect(link).toHaveAttribute("href", "?agent=alpha&settings=usage");
    fireEvent.click(link);
    expect(opened).toHaveBeenCalledTimes(1);
    expect((opened.mock.calls[0]?.[0] as CustomEvent).detail).toEqual({ section: "usage", sourceId: "alpha" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Context usage" })).not.toBeInTheDocument());
    expect(apiMock.providerUsage).toHaveBeenCalledTimes(1); expect(apiMock.refreshProviderUsage).not.toHaveBeenCalled();
  } finally { window.removeEventListener("mono-agent:agent-settings", opened); }
});
