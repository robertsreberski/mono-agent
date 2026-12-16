import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { commands, page, userEvent } from "@vitest/browser/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantRuntimeProvider, useLocalRuntime } from "@assistant-ui/react";
import { App } from "./App";
import { api, ApiError } from "./api";
import { NotificationsProvider } from "./notifications";
import { capabilitySnapshot, capabilityActions, eligibleCronSnapshot, eligibleCronActions, treeReviewSnapshot, treeReviewActions, credentialSnapshot } from "./test/capability-fixtures";
import { capabilityGroup, capabilityNode, expandCapability } from "./test/capability-tree-queries";
import { agent } from "./test/fixtures";
import { capabilityConsoleStore as storyStore } from "./test/capability-console-store";
import { createSettingsFixture, fixtureCatalog, fixtureProviders } from "./test/agent-settings-fixture";
import { expectFallbackActions } from "./test/agent-settings-geometry";
import { CapabilityBrowserPreview as Preview } from "./test/CapabilityBrowserPreview";
import "./styles.css";

vi.mock("./console-store", async () => import("./test/capability-console-store"));
declare module "@vitest/browser/context" {
  interface BrowserCommands { prepareCapabilityScreenshots(unscaled?: boolean): Promise<void>; }
}
const shots = import.meta.env.VITE_CAPABILITY_SHOTS as string | undefined;
const editorShots = import.meta.env.VITE_AGENT_SETTINGS_SHOTS as string | undefined;
const initialStore = { ...storyStore };
beforeEach(async () => {
  await commands.prepareCapabilityScreenshots();
  await commands.emulateColorScheme("light");
  await commands.emulateReducedMotion("reduce");
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  vi.spyOn(api, "latestAgentRestart").mockResolvedValue(null);
});
afterEach(async () => { cleanup(); Object.assign(storyStore, initialStore); vi.restoreAllMocks(); await commands.emulateColorScheme(null); await commands.emulateReducedMotion(null); });
async function settleAndReveal(width: number) {
  const surface = document.querySelector<HTMLElement>(".settings-region")!;
  await waitFor(() => {
    if (width === 390) {
      expect(surface.getBoundingClientRect().left).toBeCloseTo(0, 0);
      expect(surface.getBoundingClientRect().width).toBe(width);
    }
  });
  const scroller = surface.querySelector<HTMLElement>(".settings-content")!;
  scroller.scrollTop = 0;
  await waitFor(() => {
    const content = within(scroller);
    const target = capabilityGroup("identity-models")?.querySelector("summary")
      ?? content.getByText(/connection is degraded|doesn't report capabilities/);
    const viewport = scroller.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    expect(rect.top).toBeGreaterThanOrEqual(viewport.top);
    expect(rect.bottom).toBeLessThanOrEqual(viewport.bottom);
  });
}
for (const width of [390, 1440]) describe(`Capabilities in console settings at ${width}px`, () => {
  it("shows six groups and bounded manual guidance at console density", async () => {
    await page.viewport(width, 900);
    render(<Preview width={width} />);
    await settleAndReveal(width);
    expect(screen.getByRole("heading", { name: "Capabilities", level: 1 })).toBeVisible();
    expect(screen.getAllByText("What Atlas can do and how it is configured.")).toHaveLength(1);
    expect(width === 390 ? screen.getByRole("button", { name: "Settings agent: Atlas, online" }) : screen.getByText("Agent · Atlas")).toBeVisible();
    expect(screen.getByRole("button", { name: width === 390 ? "Back to settings" : "Close settings" })).toBeVisible();
    expect(document.querySelectorAll(".cap-group")).toHaveLength(6);
    expect(document.querySelectorAll(".cap-node")).toHaveLength(30);
    expect(document.querySelectorAll(".cap-node[open]")).toHaveLength(0);
    expect(capabilityGroup("identity-models").open).toBe(true);
    expect(capabilityGroup("tools-web").open).toBe(true);
    const summary = capabilityNode("model-routes").querySelector("summary")!;
    // Settings design system: disclosure rows follow the pointer, not the window (36px fine, 44px coarse).
    expect(summary.getBoundingClientRect().height).toBeGreaterThanOrEqual(52);
    expect(capabilityGroup("identity-models").querySelector("summary")!.getBoundingClientRect().height).toBe(matchMedia("(pointer: coarse)").matches ? 44 : 36);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    const telegram = await expandCapability("telegram");
    await userEvent.click(within(telegram).getByText("Manual setup"));
    expect(within(telegram).getByRole("link", { name: "Telegram setup" })).toBeVisible();
    expect(within(telegram).getByText(capabilitySnapshot.cards.find(card => card.id === "channel:telegram")!.requirements[0]!)).toBeVisible();
    expect(getComputedStyle(within(telegram).getByLabelText("JSON configuration example").querySelector("code")!).fontFamily).toContain("Mono");
    expect(telegram.querySelectorAll(".cap-manual ol > li")).toHaveLength(3);
    expect(telegram.querySelectorAll(".cap-manual pre")).toHaveLength(1);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (width === 390) {
      // The preview's Back follows the console: it leaves Capabilities for the directory.
      await userEvent.click(screen.getByRole("button", { name: "Back to settings" }));
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Capabilities", level: 1 })).toBeNull());
    }
  });
  it("distinguishes a degraded connection from a known older agent", async () => {
    await page.viewport(width, 600);
    render(<Preview width={width} degraded />);
    await settleAndReveal(width);
    expect(screen.getByText(/connection is degraded/)).toBeVisible();
    expect(screen.queryByText(/Update the agent/)).toBeNull();
    expect(api.capabilitySetup).not.toHaveBeenCalled();
  });
  it("shows the older-agent unsupported state inside the console layout", async () => {
    await page.viewport(width, 600);
    render(<Preview width={width} older />);
    await settleAndReveal(width);
    expect(screen.getByText(/doesn't report capabilities/)).toBeVisible();
    expect(screen.queryByRole("article")).toBeNull();
    expect(api.capabilitySetup).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Capabilities", level: 1 })).toBeVisible();
    expect(width === 390 ? screen.getByRole("button", { name: "Settings agent: Atlas, online" }) : screen.getByText("Agent · Atlas")).toBeVisible();
    if (shots) await page.screenshot({ path: `${shots}/capabilities-synthetic-${width}-older-agent.png` });
    if (editorShots && width === 1440 && !matchMedia("(pointer: coarse)").matches) await page.screenshot({ path: `${editorShots}/1440-older-agent.png` });
  });
});

for (const managed of [false, true]) it(`confirms/cancels typed saves and shows ${managed ? "managed restart" : "foreground pending"} truth`, async () => {
  await page.viewport(1440, 1100);
  vi.mocked(api.capabilitySetup).mockResolvedValue(eligibleCronSnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(eligibleCronActions);
  const preview = { action: "cron-controls" as const, process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [{ field: "cron.operatorActions.enabled" as const, value: "true" }], normalizesFormatting: true as const, exactBytes: false as const, noOp: false };
  vi.spyOn(api, "previewCapabilityAction").mockImplementation(async (sourceId, input) => { expect(sourceId).toBe("atlas"); expect(input).toEqual({ action: preview.action, process: preview.process }); return preview; });
  const save = vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligibleCronActions, actions: eligibleCronActions.actions.map((action) => action.id === "cron-controls" ? { ...action, reason: "already-configured" as const } : action) });
    return { action: preview.action, process: preview.process, version: "b".repeat(64), changed: true };
  });
  const operation = { id: "synthetic-restart", sourceId: "atlas", stage: "restarting" as const, requestedAt: "2026-08-01T10:00:00Z", deadline: "2026-08-01T10:02:00Z" };
  let resolveRequest!: (result: typeof operation) => void;
  const request = vi.spyOn(api, "requestAgentRestart").mockImplementation(() => new Promise(resolve => { resolveRequest = resolve; }));
  vi.spyOn(api, "restartStatus").mockResolvedValue(operation);
  render(<Preview width={1440} managed={managed} />);
  await expandCapability("cron");
  const enable = await screen.findByRole("button", { name: "Enable cron controls…" });
  await userEvent.click(enable);
  expect(screen.getByLabelText("Owned-field preview").textContent).toBe("true");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(save).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
  await userEvent.click(enable); await userEvent.click(screen.getByRole("button", { name: "Confirm Save" }));
  await screen.findByText("Saved; applies on next start");
  expect(save).toHaveBeenCalledWith("atlas", { action: "cron-controls", process: preview.process, expectedVersion: preview.expectedVersion, confirmed: true });
  expect(request).not.toHaveBeenCalled();
  if (managed) {
    await userEvent.click(screen.getByRole("button", { name: "Restart & status" }));
    await userEvent.click(await screen.findByRole("button", { name: "Restart Atlas" }));
    expect(await screen.findByText(/Restarting may interrupt active conversations/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await screen.findByRole("heading", { name: "Asking Atlas to restart…" });
    await userEvent.click(screen.getByRole("button", { name: /^Capabilities(?: Needs attention)?$/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Restart to apply…" }));
    expect(await screen.findByRole("heading", { name: "Asking Atlas to restart…" })).toBeVisible();
    const steps = screen.getByRole("list", { name: "Restart progress" });
    expect(steps.querySelector('[aria-current="step"]')).toHaveTextContent("Request, in progress");
    expect(steps).toHaveTextContent("Request, in progressRestart, pendingReconnect, pending");
    expect(screen.queryByRole("button", { name: "Confirm restart" })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    resolveRequest(operation);
    vi.mocked(api.restartStatus).mockResolvedValue({ ...operation, stage: "back_online", outcome: "success" });
    await screen.findByText(/Atlas is back online/, {}, { timeout: 5000 });
    await userEvent.click(screen.getByRole("button", { name: /^Capabilities(?: Needs attention)?$/ }));
    await screen.findByText(/Back online\. Refresh capability status/);
    // A fresh generation plus agent-owned loaded-state evidence, not a saved DTO, proves activation.
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...capabilityActions, process: { ...preview.process, startedAt: "2026-08-01T10:01:00Z" }, actions: eligibleCronActions.actions.map((action) => action.id === "cron-controls" ? { ...action, active: true, reason: "already-configured" as const } : action) });
    await userEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
    await waitFor(() => expect(screen.queryByText("Saved; restarting…")).toBeNull());
    const cron = capabilityNode("cron");
    expect(within(cron).getByText("Active")).toBeVisible();
  } else expect(screen.queryByRole("button", { name: "Restart to apply…" })).toBeNull();
});
it("refreshes on conflicts and requires another explicit preview instead of retrying a save", async () => {
  await page.viewport(390, 1000);
  vi.mocked(api.capabilitySetup).mockResolvedValue(eligibleCronSnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(eligibleCronActions);
  vi.spyOn(api, "previewCapabilityAction").mockResolvedValue({ action: "cron-controls", process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [], normalizesFormatting: true, exactBytes: false, noOp: false });
  const save = vi.spyOn(api, "saveCapabilityAction").mockRejectedValue(new ApiError("conflict", 409, "capability_action_conflict"));
  render(<Preview width={390} />);
  await expandCapability("cron");
  await userEvent.click(await screen.findByRole("button", { name: "Enable cron controls…" }));
  await userEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("alert").textContent).toContain("review a new preview");
  expect(save).toHaveBeenCalledTimes(1); expect(screen.queryByRole("button", { name: "Confirm Save" })).toBeNull();
});

it("leaves confirmed settings pending when Capabilities Enable encounters a managed settings reservation, with no automatic rollback", async () => {
  await page.viewport(1440, 1100);
  vi.mocked(api.capabilitySetup).mockResolvedValue(eligibleCronSnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(eligibleCronActions);
  const preview = { action: "cron-controls" as const, process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [], normalizesFormatting: true as const, exactBytes: false as const, noOp: false };
  vi.spyOn(api, "previewCapabilityAction").mockImplementation(async (sourceId, input) => { expect(sourceId).toBe("atlas"); expect(input).toEqual({ action: preview.action, process: preview.process }); return preview; });
  const save = vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligibleCronActions, actions: eligibleCronActions.actions.map((action) => action.id === "cron-controls" ? { ...action, reason: "already-configured" as const } : action) });
    return { action: preview.action, process: preview.process, version: "b".repeat(64), changed: true };
  });
  // Another client reserves the restart after our last status read.
  vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);
  const request = vi.spyOn(api, "requestAgentRestart").mockRejectedValue(new ApiError("A settings change already owns this restart.", 409, "restart_in_progress"));
  render(<Preview width={1440} managed />);
  await expandCapability("cron");
  await userEvent.click(await screen.findByRole("button", { name: "Enable cron controls…" }));
  await userEvent.click(screen.getByRole("button", { name: "Confirm Save" }));
  await userEvent.click(await screen.findByRole("button", { name: "Restart to apply…" }));
  await userEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
  await screen.findByText(/Restart failed:.*settings change already owns this restart/);
  await userEvent.click(screen.getByRole("button", { name: /^Capabilities(?: Needs attention)?$/ }));
  await screen.findByText("Restart failed or was not confirmed. Saved settings remain; no automatic rollback.");
  expect(request).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Saved; applies on next start")).toBeVisible();
});

// Synthetic Memory flow uses the existing catalog example and the same mocked
// preview/save/restart boundaries as the cron flow above; no product-only UI.
for (const width of [390, 1440]) for (const managed of [true, false]) it(`captures the synthetic Memory Enable flow at ${width}px (${managed ? "managed" : "foreground"})`, async () => {
  await page.viewport(width, width === 390 ? 1900 : 1600);
  const unconfigured = {
    ...capabilitySnapshot,
    cards: capabilitySnapshot.cards.map((card) => card.id === "memory" ? {
      ...card, status: "disabled" as const, selectedVariant: undefined,
      evidence: card.evidence.map((item) => ({ ...item, status: "disabled" as const })),
      variants: card.variants?.map((variant) => ({ ...variant, status: "disabled" as const })),
    } : card),
  };
  const eligible = {
    ...capabilityActions,
    actions: capabilityActions.actions.map((action) => action.id === "memory-lite" ? { ...action, available: true, active: false, reason: "eligible" as const } : action),
  };
  vi.mocked(api.capabilitySetup).mockResolvedValue(unconfigured);
  vi.mocked(api.capabilityActions).mockResolvedValue(eligible);
  const lite = capabilitySnapshot.cards.find((card) => card.id === "memory")!.variants!.find((variant) => variant.id === "memory:lite")!;
  const example = JSON.parse(lite.steps.find((step) => step.trimStart().startsWith("{"))!) as { memory: unknown };
  const preview = { action: "memory-lite" as const, process: eligible.process, expectedVersion: "a".repeat(64), changes: [{ field: "memory" as const, value: JSON.stringify(example.memory, null, 2) }], normalizesFormatting: true as const, exactBytes: false as const, noOp: false };
  vi.spyOn(api, "previewCapabilityAction").mockImplementation(async (sourceId, input) => { expect(sourceId).toBe("atlas"); expect(input).toEqual({ action: preview.action, process: preview.process }); return preview; });
  const save = vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligible, actions: eligible.actions.map((action) => action.id === "memory-lite" ? { ...action, reason: "already-configured" as const } : action) });
    return { action: preview.action, process: preview.process, version: "b".repeat(64), changed: true };
  });
  const restart = vi.spyOn(api, "requestAgentRestart");
  render(<Preview width={width} managed={managed} />);
  const memory = await expandCapability("memory");
  const capture = async (state: string) => {
    await settleAndReveal(width);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (shots) await page.screenshot({ path: `${shots}/capabilities-synthetic-enable-flow-${width}-${state}.png` });
  };
  const enable = await within(memory).findByRole("button", { name: "Enable Memory Lite…" });
  expect(enable).toBeVisible();
  expect(memory.querySelector("summary")).toHaveTextContent("Disabled");
  expect(within(memory).queryByText("Active")).toBeNull();
  if (managed) await capture("eligible");
  await userEvent.click(enable);
  expect(within(memory).getByLabelText("Owned-field preview").textContent).toBe(preview.changes[0]!.value);
  const confirm = within(memory).getByRole("button", { name: "Confirm Save" });
  expect(confirm).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  if (managed) await capture("preview");
  await userEvent.click(confirm);
  await within(memory).findByText("Saved; applies on next start");
  expect(save).toHaveBeenCalledWith("atlas", { action: "memory-lite", process: preview.process, expectedVersion: preview.expectedVersion, confirmed: true });
  expect(restart).not.toHaveBeenCalled();
  if (managed) await waitFor(() => expect(within(memory).getByRole("button", { name: "Restart to apply…" })).toBeEnabled());
  else expect(within(memory).queryByRole("button", { name: "Restart to apply…" })).toBeNull();
  await capture(managed ? "managed-saved" : "foreground-saved");
});

for (const width of [390, 1440]) for (const state of ["empty", "set-status", "config-pending", "saved-restart", "uncertain"] as const) it(`captures synthetic credential ${state} at ${width}px and clears write-only state`, async () => {
  await page.viewport(width, width === 390 ? 1900 : 1600);
  const view: import("./types").WebCredentialSnapshot = {
    version: 1, process: capabilityActions.process, fence: "12345678-1234-1234-1234-123456789012",
    cards: [
      { id: "telegram", available: true, reason: "ready", fields: [{ id: "bot", state: state === "set-status" ? "set" : "not-set" }], configReady: false, configPending: false },
      { id: "slack", available: true, reason: "ready", fields: [{ id: "bot", state: "not-set" }, { id: "app", state: "not-set" }], configReady: false, configPending: false },
      { id: "openai-api", available: true, reason: "ready", fields: [{ id: "bearer", state: "not-set" }], configReady: false, configPending: false },
    ],
  };
  vi.spyOn(api, "credentials").mockResolvedValue(view);
  const plantedValue = ["fictional", "browser", "literal"].join("-");
  const save = vi.spyOn(api, "saveCredentials").mockImplementation(async () => {
    expect(Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).every((field) => field.value === "")).toBe(true);
    if (state === "uncertain") throw new ApiError("Unconfirmed", 502, "credential_outcome_unknown");
    vi.mocked(api.credentials).mockResolvedValue({ ...view, cards: view.cards.map((item) => item.id === "telegram" ? { ...item, fields: [{ id: "bot", state: "set" }], configReady: state !== "config-pending", configPending: state === "config-pending" } : item) });
    return { card: "telegram", process: view.process, outcome: state === "config-pending" ? "saved-config-pending" : "saved" };
  });
  const retry = vi.spyOn(api, "retryCredentialConfig").mockImplementation(async () => {
    vi.mocked(api.credentials).mockResolvedValue({ ...view, cards: view.cards.map((item) => item.id === "telegram" ? { ...item, fields: [{ id: "bot", state: "set" }], configReady: true, configPending: false } : item) });
    return { card: "telegram", process: view.process, outcome: "saved" };
  });
  render(<Preview width={width} credentials managed={state === "saved-restart"} />);
  const telegram = await expandCapability("telegram");
  await within(telegram).findByRole("form", { name: "Save telegram credentials" });
  const password = within(telegram).getByLabelText("Bot credential") as HTMLInputElement;
  expect(password.type).toBe("password"); expect(password.value).toBe("");
  if (!["empty", "set-status"].includes(state)) {
    await userEvent.type(password, plantedValue);
    await userEvent.type(within(telegram).getByLabelText("Allowed chat IDs"), "123");
    await userEvent.click(within(telegram).getByRole("button", { name: "Confirm Save credentials" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    if (state === "uncertain") await within(telegram).findByRole("alert");
    else await within(telegram).findByText(state === "config-pending" ? "Saved; config pending." : "Saved; applies on next start.");
  }
  await settleAndReveal(width); telegram.scrollIntoView({ block: "start" });
  expect(telegram.textContent).not.toContain(plantedValue);
  expect(JSON.stringify(localStorage)).not.toContain(plantedValue); expect(JSON.stringify(sessionStorage)).not.toContain(plantedValue);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (shots) await page.screenshot({ path: `${shots}/credentials-synthetic-${width}-${state}.png` });
  if (state === "config-pending") {
    await userEvent.click(within(telegram).getByRole("button", { name: "Retry configuration only" }));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    expect(retry.mock.calls[0]?.[1]).not.toHaveProperty("fields"); expect(save).toHaveBeenCalledTimes(1);
  }
  if (state === "saved-restart") {
    await userEvent.click(within(telegram).getByRole("button", { name: "Restart to apply…" }));
    expect(await screen.findByText(/Restarting may interrupt active conversations/)).toBeVisible();
  }
  cleanup();
  render(<Preview width={width} credentials />);
  const fresh = await expandCapability("telegram");
  await waitFor(() => expect((within(fresh).getByLabelText("Bot credential") as HTMLInputElement).value).toBe(""));
  expect(save).toHaveBeenCalledTimes(["empty", "set-status"].includes(state) ? 0 : 1);
});

for (const width of [390, 1440]) for (const card of ["a2a", "embeddings", "parallel-search", "parallel-fetch", "ollama-search"] as const) for (const state of ["not-set", "set", "pending"] as const) it(`captures synthetic S2b ${card} ${state} at ${width}px`, async () => {
  vi.mocked(api.capabilitySetup).mockResolvedValue({ ...capabilitySnapshot, cards: capabilitySnapshot.cards.map((item) => {
    if (item.id !== "memory") return item;
    const journal = item.variants!.find((variant) => variant.id === "memory:journal")!;
    return { ...item, ...journal, id: "memory", status: "ok" as const, selectedVariant: "memory:journal" };
  }) });
  vi.mocked(api.capabilityActions).mockResolvedValue({ ...capabilityActions, actions: capabilityActions.actions.map((action) => action.id === "memory-lite" ? { ...action, active: false, available: false, reason: "already-configured" as const } : action) });
  await page.viewport(width, width === 390 ? 1900 : 1600);
  const fieldLabel = card === "a2a" ? "Provider bearer" : card === "embeddings" ? "Journal / BuJo embeddings key" : card === "parallel-search" ? "Parallel search key" : card === "parallel-fetch" ? "Parallel fetch key" : "Hosted Ollama search key";
  const view = { ...credentialSnapshot, cards: credentialSnapshot.cards.map((item) => item.id === card ? { ...item, fields: item.fields.map((field) => ({ ...field, state: state === "set" ? "set" as const : "not-set" as const })) } : item) };
  vi.spyOn(api, "credentials").mockResolvedValue(view);
  const plantedValue = ["fictional", "s2b", "literal"].join("-");
  const save = vi.spyOn(api, "saveCredentials").mockImplementation(async () => {
    expect(Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]')).every((field) => field.value === "")).toBe(true);
    vi.mocked(api.credentials).mockResolvedValue({ ...view, cards: view.cards.map((item) => item.id === card ? { ...item, fields: item.fields.map((field) => ({ ...field, state: "set" as const })), configPending: true } : item) });
    return { card, process: view.process, outcome: "saved-config-pending" };
  });
  render(<Preview width={width} credentials />);
  await expandCapability(({ a2a: "channel-plugins", embeddings: "memory", "parallel-search": "web-search", "parallel-fetch": "web-fetch", "ollama-search": "web-search" })[card]);
  const input = await screen.findByLabelText(fieldLabel) as HTMLInputElement;
  const section = input.closest(".capability-action") as HTMLElement;
  const controls = within(section);
  await waitFor(() => expect(controls.getByRole("button", { name: "Confirm Save credentials" })).toBeEnabled());
  if (state === "pending") {
    await userEvent.type(input, plantedValue);
    await userEvent.click(controls.getByRole("button", { name: "Confirm Save credentials" }));
    await controls.findByText("Saved; config pending."); await controls.findByText(`${fieldLabel}: set`);
    await waitFor(() => expect(controls.getByRole("button", { name: "Refresh credential status" })).toBeEnabled());
    expect(save).toHaveBeenCalledTimes(1); expect(save.mock.calls[0]![1]).toMatchObject({ card, fields: card === "a2a" ? { bearer: plantedValue } : { credential: plantedValue } });
  } else expect(save).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain(plantedValue); expect(JSON.stringify(localStorage)).not.toContain(plantedValue); expect(JSON.stringify(sessionStorage)).not.toContain(plantedValue);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  section.scrollIntoView({ block: "center" });
  if (shots) await page.screenshot({ path: `${shots}/credentials-synthetic-${width}-${card}-${state}.png` });
});

const undoableActions = {
  ...capabilityActions,
  actions: capabilityActions.actions.map((item) => item.id === "config-undo" ? { ...item, available: true, reason: "eligible" as const } : item.id === "subagents-enable" ? { ...item, available: true, reason: "eligible" as const } : item),
};
const staleUndoActions = {
  ...capabilityActions,
  actions: capabilityActions.actions.map((item) => item.id === "config-undo" ? { ...item, available: false, reason: "undo-stale" as const } : item.id === "subagents-enable" ? { ...item, available: true, reason: "eligible" as const } : item),
};
const undoPreview = { action: "config-undo" as const, process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [{ field: "config" as const, value: "Restore the exact prior file, including its formatting. The one-level slot is consumed; dotenv credentials and memory data are untouched." }], normalizesFormatting: false as const, exactBytes: true as const, noOp: false };
const subagentsPreview = { action: "subagents-enable" as const, process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [{ field: "subagents.enabled" as const, value: "true" }, { field: "tools.allowedTools" as const, value: "Append \"Agent\"; existing entries and deny rules are unchanged." }], normalizesFormatting: true as const, exactBytes: false as const, noOp: false };
function mockE2Previews() {
  vi.spyOn(api, "previewCapabilityAction").mockImplementation(async (_sourceId, input) => {
    if (input.action === "config-undo") return undoPreview;
    if (input.action === "subagents-enable") return subagentsPreview;
    throw new ApiError("Unsupported synthetic action", 400);
  });
}

for (const width of [390, 1440]) it(`offers one-level Undo and consumes the slot at ${width}px`, async () => {
  await page.viewport(width, width === 390 ? 1900 : 1600);
  vi.mocked(api.capabilitySetup).mockResolvedValue(capabilitySnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(undoableActions);
  mockE2Previews();
  const save = vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...undoableActions, actions: undoableActions.actions.map((item) => item.id === "config-undo" ? { ...item, available: false, reason: "undo-unavailable" as const } : item) });
    return { action: "config-undo", process: capabilityActions.process, version: "b".repeat(64), changed: true };
  });
  render(<Preview width={width} />);
  const recovery = await screen.findByRole("article", { name: "Configuration recovery" });
  expect(within(recovery).getByText(/A console save is on record and Undo is available/)).toBeVisible();
  if (shots) { recovery.scrollIntoView({ block: "start" }); await page.screenshot({ path: `${shots}/e2-undo-offered-${width}.png` }); }
  await userEvent.click(within(recovery).getByRole("button", { name: "Undo last console save…" }));
  expect(within(recovery).getByLabelText("Owned-field preview").textContent).toContain("exact prior file");
  if (shots) { recovery.scrollIntoView({ block: "start" }); await page.screenshot({ path: `${shots}/e2-undo-preview-${width}.png` }); }
  await userEvent.click(within(recovery).getByRole("button", { name: "Confirm Save" }));
  expect(save).toHaveBeenCalledWith("atlas", { action: "config-undo", process: undoPreview.process, expectedVersion: undoPreview.expectedVersion, confirmed: true });
  await within(recovery).findByText("Saved; applies on next start");
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
});

for (const width of [390, 1440]) it(`refuses Undo after a manual edit without offering a write at ${width}px`, async () => {
  await page.viewport(width, width === 390 ? 1900 : 1600);
  vi.mocked(api.capabilitySetup).mockResolvedValue(capabilitySnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(staleUndoActions);
  mockE2Previews();
  render(<Preview width={width} />);
  const recovery = await screen.findByRole("article", { name: "Configuration recovery" });
  expect(within(recovery).getByText(/changed since the last console save/)).toBeVisible();
  expect(within(recovery).queryByRole("button", { name: "Undo last console save…" })).toBeNull();
  expect(within(recovery).queryByRole("button", { name: "Confirm Save" })).toBeNull();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (shots) { recovery.scrollIntoView({ block: "start" }); await page.screenshot({ path: `${shots}/e2-undo-refused-${width}.png` }); }
});

for (const width of [390, 1440]) it(`previews subagents Enable without touching profiles or denies at ${width}px`, async () => {
  await page.viewport(width, width === 390 ? 1900 : 1600);
  vi.mocked(api.capabilitySetup).mockResolvedValue(capabilitySnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(undoableActions);
  mockE2Previews();
  vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...undoableActions, actions: undoableActions.actions.map((item) => item.id === "subagents-enable" ? { ...item, reason: "already-configured" as const } : item) });
    return { action: "subagents-enable", process: capabilityActions.process, version: "b".repeat(64), changed: true };
  });
  render(<Preview width={width} />);
  const subagents = await expandCapability("subagents");
  await userEvent.click(within(subagents).getByRole("button", { name: "Enable subagents…" }));
  const previews = within(subagents).getAllByLabelText("Owned-field preview");
  expect(previews.map((node) => node.textContent)).toEqual(["true", "Append \"Agent\"; existing entries and deny rules are unchanged."]);
  for (const preview of previews) expect(preview.scrollWidth).toBeLessThanOrEqual(preview.clientWidth + 1);
  expect(within(subagents).getByText("Only delegation is enabled. Profiles and deny rules are unchanged.")).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (shots) { subagents.scrollIntoView({ block: "start" }); await page.screenshot({ path: `${shots}/e2-subagents-preview-${width}.png` }); }
  await userEvent.click(within(subagents).getByRole("button", { name: "Confirm Save" }));
  await within(subagents).findByText("Saved; applies on next start");
});

for (const width of [390, 1440]) it(`reports saved-not-active after a new start without promising the next one at ${width}px`, async () => {
  await page.viewport(width, width === 390 ? 1900 : 1600);
  vi.mocked(api.capabilitySetup).mockResolvedValue(eligibleCronSnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(eligibleCronActions);
  const preview = { action: "cron-controls" as const, process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [], normalizesFormatting: true as const, exactBytes: false as const, noOp: false };
  vi.spyOn(api, "previewCapabilityAction").mockResolvedValue(preview);
  vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligibleCronActions, actions: eligibleCronActions.actions.map((item) => item.id === "cron-controls" ? { ...item, reason: "already-configured" as const } : item) });
    return { action: "cron-controls", process: capabilityActions.process, version: "b".repeat(64), changed: true };
  });
  render(<Preview width={width} />);
  await expandCapability("cron");
  await userEvent.click(await screen.findByRole("button", { name: "Enable cron controls…" }));
  await userEvent.click(screen.getByRole("button", { name: "Confirm Save" }));
  await screen.findByText("Saved; applies on next start");
  vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligibleCronActions, process: { ...capabilityActions.process, startedAt: "2026-08-01T10:01:00Z" }, actions: eligibleCronActions.actions.map((item) => item.id === "cron-controls" ? { ...item, active: false, reason: "already-configured" as const } : item) });
  await userEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  const cron = await expandCapability("cron");
  expect(within(cron).getByText("Saved, but not active at this start — check evidence")).toBeVisible();
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
  if (shots) { cron.scrollIntoView({ block: "start" }); await page.screenshot({ path: `${shots}/e2-saved-not-active-${width}.png` }); }
});

it("uses native keyboard disclosure and tab order for every group, row and retained action", async () => {
  vi.mocked(api.capabilitySetup).mockResolvedValue({ ...treeReviewSnapshot, hostPreflight: { schemaVersion: 1, operation: "host-preflight", checks: [{ id: "local-storage", status: "ok" }] } });
  vi.mocked(api.capabilityActions).mockResolvedValue({ ...undoableActions, actions: undoableActions.actions.map(action =>
    action.id === "memory-lite" || action.id === "cron-controls" ? { ...action, available: true, active: false, reason: "eligible" } : action) });
  vi.spyOn(api, "credentials").mockResolvedValue(credentialSnapshot);
  await page.viewport(1440, 900);
  render(<Preview width={1440} credentials />);
  await screen.findByRole("heading", { name: "Identity & models" });
  expect(document.querySelector(".cap-tree summary :is(h2,h3,div,p)")).toBeNull();
  expect(document.querySelector(".cap-tree [role=tree]")).toBeNull();
  for (const group of document.querySelectorAll<HTMLDetailsElement>(".cap-group")) {
    expect(group.previousElementSibling?.tagName).toBe("H2");
    const summary = group.querySelector("summary")!;
    summary.focus();
    if (group.open) await userEvent.keyboard("{Enter}");
    expect(group.open).toBe(false);
    await userEvent.keyboard(" ");
    expect(group.open).toBe(true);
    for (const row of group.querySelectorAll<HTMLDetailsElement>(".cap-node")) {
      expect(row.previousElementSibling?.tagName).toBe("H3");
      row.querySelector("summary")!.focus();
      await userEvent.keyboard("{Enter}");
      expect(row.open).toBe(true);
    }
  }
  const hostPreflight = document.querySelector<HTMLDetailsElement>(".cap-preflight")!;
  const preflightSummary = hostPreflight.querySelector("summary")!;
  expect(getComputedStyle(preflightSummary).listStyleType).toBe("none");
  expect(preflightSummary.querySelectorAll("svg")).toHaveLength(1);
  preflightSummary.focus();
  await userEvent.keyboard("{Enter}");
  expect(hostPreflight.open).toBe(true);
  expect(within(hostPreflight).getByText("local-storage: ok")).toBeVisible();
  const focusNext = async (id: string, label: string) => {
    const row = capabilityNode(id);
    row.querySelector("summary")!.focus();
    await userEvent.tab();
    expect(within(row).getByRole("button", { name: label })).toHaveFocus();
  };
  await focusNext("memory", "Enable Memory Lite…");
  await userEvent.tab();
  expect(within(capabilityNode("memory")).getByLabelText("Journal / BuJo embeddings key")).toHaveFocus();
  await focusNext("subagents", "Enable subagents…");
  await focusNext("cron", "Enable cron controls…");
  const recovery = screen.getByRole("article", { name: "Configuration recovery" });
  expect(recovery.closest("details")).toBeNull();
  expect(within(recovery).getByRole("button", { name: "Undo last console save…" })).toBeVisible();
});

it("rolls up configuration-only retry from a save and from the agent on the next visit", async () => {
  vi.mocked(api.capabilitySetup).mockResolvedValue({ ...capabilitySnapshot, cards: capabilitySnapshot.cards.filter(card => card.status !== "error") });
  const pendingReport = { ...credentialSnapshot, cards: credentialSnapshot.cards.map(card => card.id === "telegram" ? { ...card, configPending: true } : card) };
  const credentials = vi.spyOn(api, "credentials").mockResolvedValue(credentialSnapshot);
  const save = vi.spyOn(api, "saveCredentials").mockResolvedValue({ card: "telegram", process: pendingReport.process, outcome: "saved-config-pending" });
  const retry = vi.spyOn(api, "retryCredentialConfig").mockImplementation(async () => {
    credentials.mockResolvedValue(credentialSnapshot);
    return { card: "telegram", process: pendingReport.process, outcome: "saved" };
  });
  await page.viewport(1440, 900);
  render(<Preview width={1440} credentials />);
  const telegram = await expandCapability("telegram");
  expect(screen.getByRole("button", { name: "Capabilities" })).toBeVisible();
  await userEvent.type(await within(telegram).findByLabelText("Bot credential"), "fictional-atlas-key");
  await userEvent.click(within(telegram).getByRole("button", { name: "Confirm Save credentials" }));
  await within(telegram).findByText("Saved; config pending.");
  await userEvent.click(telegram.querySelector("summary")!);
  const expectPendingSummary = () => {
    const group = capabilityGroup("channels-automation");
    const row = capabilityNode("telegram");
    expect(group.open).toBe(true);
    expect(group.querySelector("summary")).toHaveTextContent("1 needs attention");
    expect(row.open).toBe(false);
    expect(row.querySelector("summary")).toHaveTextContent("Retry configuration only.");
    expect(row.querySelector("summary")).toHaveTextContent("Needs attention");
    expect(row.querySelector("summary")).not.toHaveTextContent("Restart pending");
  };
  expectPendingSummary();
  expect(await screen.findByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "New conversations" }));
  expect(screen.getByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
  cleanup();
  // There is no retained notice on this visit. Only the fresh agent report
  // can set the row, group and Settings workspace badge.
  credentials.mockResolvedValue(pendingReport);
  render(<Preview width={1440} credentials />);
  await screen.findByRole("heading", { name: "Channels & automation" });
  await waitFor(expectPendingSummary);
  expect(await screen.findByRole("button", { name: "Capabilities Needs attention" })).toBeVisible();
  const fresh = await expandCapability("telegram");
  await userEvent.click(await within(fresh).findByRole("button", { name: "Retry configuration only" }));
  await waitFor(() => expect(fresh.querySelector("summary")).toHaveTextContent("Restart pending"));
  expect(capabilityGroup("channels-automation").querySelector("summary")).not.toHaveTextContent("needs attention");
  expect(await screen.findByRole("button", { name: "Capabilities" })).toBeVisible();
  expect(retry).toHaveBeenCalledTimes(1);
  expect(retry.mock.calls[0]?.[1]).not.toHaveProperty("fields");
  expect(save).toHaveBeenCalledTimes(1);
});

it("keeps native expansion for the visit but not after closing Settings", async () => {
  await page.viewport(1440, 900);
  render(<Preview width={1440} />);
  const memory = await expandCapability("memory");
  await userEvent.click(within(memory).getByText("Manual setup"));
  await userEvent.click(screen.getByRole("button", { name: "Providers" }));
  await userEvent.click(screen.getByRole("button", { name: /^Capabilities(?: Needs attention)?$/ }));
  await screen.findByRole("heading", { name: "Memory", level: 3 });
  expect(capabilityNode("memory")).toHaveAttribute("open");
  expect(capabilityNode("memory").querySelector(".cap-manual")).toHaveAttribute("open");
  cleanup();
  render(<Preview width={1440} />);
  await screen.findByRole("heading", { name: "Identity & models" });
  expect(capabilityGroup("memory-context").open).toBe(false);
});

for (const width of [1440, 390, 901]) it(`captures tree review frames at ${width}px`, async () => {
  await page.viewport(width, width === 390 ? 844 : 960);
  vi.mocked(api.capabilitySetup).mockResolvedValue(treeReviewSnapshot);
  vi.mocked(api.capabilityActions).mockResolvedValue(treeReviewActions);
  vi.spyOn(api, "credentials").mockResolvedValue(credentialSnapshot);
  render(<Preview width={width} credentials />);
  await settleAndReveal(width);
  const content = document.querySelector<HTMLElement>(".settings-content")!;
  const capture = async (name: string) => {
    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
    if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
  };
  await capture(width === 1440 ? "01-desktop-overview" : width === 390 ? "06-phone-overview" : "08-split-901");
  if (width === 901) return;
  const closeGroup = async (id: string) => {
    const group = capabilityGroup(id);
    if (group.open) await userEvent.click(group.querySelector("summary")!);
  };
  await closeGroup("identity-models");
  const telegram = await expandCapability("telegram");
  await within(telegram).findByRole("form", { name: "Save telegram credentials" });
  expect(telegram.querySelector("summary")).toHaveTextContent("Needs attention");
  content.scrollTop = 0;
  await capture(width === 390 ? "07-phone-expanded" : "04-desktop-attention");
  if (width === 390) {
    // A secret field is the shared Settings field: one height per pointer, the same as its submit button.
    const control = matchMedia("(pointer: coarse)").matches ? 44 : 32;
    expect(within(telegram).getByLabelText("Bot credential").getBoundingClientRect().height).toBe(control);
    expect(within(telegram).getByRole("button", { name: "Confirm Save credentials" }).getBoundingClientRect().height).toBeGreaterThanOrEqual(control);
    return;
  }
  await closeGroup("channels-automation");
  const memory = await expandCapability("memory");
  await within(memory).findByLabelText("Journal / BuJo embeddings key");
  expect(within(memory).getByRole("button", { name: "Enable Memory Lite…" })).toBeVisible();
  content.scrollTop = 0;
  await capture("02-desktop-action-credential");
  await closeGroup("memory-context");
  const sandbox = await expandCapability("sandbox");
  await userEvent.click(within(sandbox).getByText("Manual setup"));
  content.scrollTop = 0;
  await capture("03-desktop-terminal");
  await closeGroup("tools-web");
  await expandCapability("model-routes");
  await commands.emulateColorScheme("dark");
  content.scrollTop = 0;
  await capture("05-desktop-dark");
});

for (const width of [1440, 390]) it(`edits and reviews Save-only settings at ${width}px`, async () => {
  await page.viewport(width, 900);
  const capture = editorShots && ((width === 390) === matchMedia("(pointer: coarse)").matches);
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  const preview = vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_id, input) => backend.preview(input));
  const save = vi.spyOn(api, "saveAgentSettings").mockImplementation(async (_id, input) => backend.save(input));
  const restart = vi.spyOn(api, "requestAgentRestart");
  render(<Preview width={width} editable />);
  await waitFor(() => expect(capabilityNode("runtime-limits")).toBeTruthy());
  const identity = await expandCapability("identity");
  const models = await expandCapability("model-routes");
  const name = within(identity).getByRole("textbox", { name: "Name" });
  name.focus();
  expect(within(models).getByText("Configured", { exact: true })).toBeVisible();
  expect(within(models).queryByText("Active now")).toBeNull();
  expectFallbackActions(models, matchMedia("(pointer: coarse)").matches);
  if (capture) await page.screenshot({ path: `${editorShots}/${width}-fields.png` });
  fireEvent.change(name, { target: { value: "Atlas Research" } });
  expect(await screen.findByRole("region", { name: "Unsaved changes" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Undo…" })).toBeDisabled();
  const bar = screen.getByRole("region", { name: "Unsaved changes" });
  expect(getComputedStyle(bar).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(getComputedStyle(bar.parentElement!, "::before").backgroundImage).toContain("linear-gradient");
  if (capture) await page.screenshot({ path: `${editorShots}/${width}-dirty.png` });
  await userEvent.click(within(models).getByRole("button", { name: "Fallback 1 model" }));
  const picker = await screen.findByRole("dialog", { name: "Fallback 1 model" });
  const used = within(picker).getByRole("option", { name: /Atlas Standard.*Already Primary/i });
  expect(used).toHaveAttribute("aria-disabled", "true");
  if (capture && width === 1440) await page.screenshot({ path: `${editorShots}/${width}-picker.png` });
  await userEvent.click(within(picker).getByRole("button", { name: "Close" }));
  await userEvent.click(within(models).getByRole("button", { name: "Move Atlas Fast down" }));
  if (width === 1440) {
    await userEvent.click(within(models).getByRole("button", { name: "Remove lab:legacy-large" }));
    expect(within(models).getByRole("button", { name: "Restore" })).toBeVisible();
    await userEvent.click(within(models).getByRole("button", { name: "Add fallback" }));
    const add = await screen.findByRole("dialog", { name: "Add fallback" });
    await userEvent.click(within(add).getByRole("option", { name: /Atlas Mini/ }));
    expect(within(models).getByRole("button", { name: "Fallback 2 model" })).toHaveTextContent("Atlas Mini");
  }
  if (capture && width === 1440) await page.screenshot({ path: `${editorShots}/${width}-fallbacks.png` });
  await userEvent.click(within(models).getByRole("button", { name: "Primary" }));
  const primary = await screen.findByRole("dialog", { name: "Primary" });
  await userEvent.click(within(primary).getByRole("option", { name: /Harbor Deep/ }));
  expect(within(primary).getByRole("radio", { name: "Default" })).toBeChecked();
  await userEvent.click(within(primary).getByRole("radio", { name: "1M" }));
  await userEvent.click(within(primary).getByRole("button", { name: "Close" }));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  expect(await screen.findByText("Requests go to Harbor Labs instead of Morgan Cloud.")).toBeVisible();
  const sheet = screen.getByRole("dialog", { name: /Review \d+ changes/ });
  const review = within(sheet);
  expect(review.getByText("Atlas Standard")).toBeVisible();
  expect(review.getByText("Harbor Deep")).toBeVisible();
  expect(review.getByText("lab:legacy-large").tagName).toBe("CODE");
  expect(sheet.textContent?.indexOf("Primary")).toBeLessThan(sheet.textContent?.indexOf("Fallbacks") ?? -1);
  expect(sheet).not.toHaveTextContent(/attempt\(s\)|attempt \(default\)|Extra high \(explicit\)/);
  if (capture) await page.screenshot({ path: `${editorShots}/${width}-review.png` });
  await userEvent.click(review.getByText("Config file, checks and Undo"));
  expect(review.getByText(/Undo restores the file exactly as it was before this save, until the next console save/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Back to edits" }));
  expect(save).not.toHaveBeenCalled();
  if (width === 1440) {
    const limit = await expandCapability("runtime-limits");
    fireEvent.change(within(limit).getByRole("combobox", { name: "Max turns mode" }), { target: { value: "limit" } });
    const turns = within(limit).getByRole("textbox", { name: "Max turns" });
    fireEvent.change(turns, { target: { value: "400" } });
    await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
    await screen.findByText("1 issue to fix. Nothing was saved.");
    expect(screen.queryByRole("button", { name: "Save only" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to edits" })).toHaveClass("is-primary");
    expect(screen.getByRole("button", { name: "Runtime limits · Max turns" })).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Enter 1 to 100, or choose No limit.");
    if (capture) await page.screenshot({ path: `${editorShots}/${width}-blocked.png` });
    await userEvent.click(screen.getByRole("button", { name: "Back to edits" }));
    await waitFor(() => expect(turns).toHaveFocus());
    fireEvent.change(turns, { target: { value: "40" } });
  }
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save only" })).toBeEnabled());
  await userEvent.click(screen.getByRole("button", { name: "Save only" }));
  const link = await screen.findByRole("link", { name: "Restart & status" });
  // The write carries exactly the last review's receipt, process and envelope.
  const reviewed = await preview.mock.results.at(-1)!.value;
  expect(reviewed.kind).toBe("ready");
  expect(preview).toHaveBeenLastCalledWith("atlas", expect.objectContaining({ version: 1, revision: "a".repeat(64), process: backend.read().process }));
  expect(save).toHaveBeenCalledExactlyOnceWith("atlas", { version: 1, process: backend.read().process, receipt: reviewed.kind === "ready" ? reviewed.receipt : "", confirmed: true });
  expect(await within(models).findByText(/Running: Atlas Standard until restart/)).toBeVisible();
  if (capture) await page.screenshot({ path: `${editorShots}/${width}-saved.png` });
  await userEvent.click(link);
  expect(screen.getByRole("heading", { level: 1, name: "Restart & status" })).toBeVisible();
  expect(restart).not.toHaveBeenCalled();
  if (width === 1440) {
    await userEvent.click(screen.getByRole("button", { name: /^Capabilities/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Undo…" }));
    expect(await screen.findByRole("dialog", { name: "Undo the last console save" })).toBeVisible();
    expect(await screen.findByText(/If the file has changed since that save, Undo is refused and nothing is written/)).toBeVisible();
    if (capture) await page.screenshot({ path: `${editorShots}/${width}-undo.png` });
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm Undo" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Confirm Undo" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Configuration recovery" })).toHaveFocus());
  }
});

for (const width of [1440, 1100, 390]) it(`shows Sessions, Compaction and Runtime limits with the registry's hints at ${width}px`, async () => {
  await page.viewport(width, 900);
  const capture = editorShots && ((width === 390) === matchMedia("(pointer: coarse)").matches);
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  render(<Preview width={width} editable />);
  await waitFor(() => expect(capabilityNode("runtime-limits")).toBeTruthy());
  const content = document.querySelector<HTMLElement>(".settings-content")!;
  const sessions = await expandCapability("sessions");
  const compaction = await expandCapability("compaction");
  const limits = await expandCapability("runtime-limits");
  // A saved 0 with the registry's zeroLabel is "No ceiling", not "Limit to… 0 tokens".
  const ceiling = within(compaction).getByRole<HTMLSelectElement>("combobox", { name: "Input ceiling mode" });
  expect(ceiling.value).toBe("zero");
  expect(ceiling.selectedOptions[0]).toHaveTextContent("No ceiling");
  expect(within(compaction).queryByRole("textbox", { name: "Input ceiling" })).toBeNull();
  // Without a number there is no unit: "No ceiling", not "No ceiling tokens".
  const unit = (select: HTMLElement) => select.closest(".cap-edit-line")!.querySelector(':scope > span[aria-hidden="true"]');
  expect(unit(ceiling)).toBeNull();
  expect(unit(within(limits).getByRole("combobox", { name: "Max turns mode" }))).toBeNull();
  expect(unit(within(limits).getByRole("combobox", { name: "Runs at once mode" }))).toHaveTextContent("runs");
  expect(within(compaction).getByText("No absolute ceiling; window-based compaction still applies.")).toBeVisible();
  // Not-set checkboxes are a neutral dash, not the accent used for an explicit On.
  const unsetBox = within(sessions).getAllByRole("checkbox").find((box) => (box as HTMLInputElement).indeterminate)!;
  const probe = unsetBox.closest(".cap-editor")!.appendChild(document.createElement("span"));
  probe.style.color = "var(--text-muted)";
  probe.style.backgroundColor = "var(--accent-strong)";
  // The box is drawn by the Settings system: a muted outline and dash, never the accent fill.
  expect(getComputedStyle(unsetBox).appearance).toBe("none");
  expect(getComputedStyle(unsetBox).borderTopColor).toBe(getComputedStyle(probe).color);
  expect(getComputedStyle(unsetBox, "::before").backgroundColor).toBe(getComputedStyle(probe).color);
  expect(getComputedStyle(unsetBox).backgroundColor).not.toBe(getComputedStyle(probe).backgroundColor);
  const setBox = within(sessions).getAllByRole("checkbox").find((box) => (box as HTMLInputElement).checked && !(box as HTMLInputElement).indeterminate);
  if (setBox) expect(getComputedStyle(setBox).backgroundColor).toBe(getComputedStyle(probe).backgroundColor);
  probe.remove();
  // Budget mode selects share one width, so the fields beside them start on one edge.
  const modes = Array.from(limits.querySelectorAll<HTMLSelectElement>("select.is-mode"));
  expect(modes.length).toBeGreaterThan(1);
  expect(new Set(modes.map((select) => select.getBoundingClientRect().width)).size).toBe(1);
  expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth + 1);
  if (!capture) return;
  for (const [name, node] of [["sessions", sessions], ["compaction", compaction], ["limits", limits]] as const) {
    content.scrollTop += node.getBoundingClientRect().top - content.getBoundingClientRect().top - 8;
    await page.screenshot({ path: `${editorShots}/${width}-${name}.png` });
  }
});

const captureDesktop = async (name: string) => {
  if (editorShots && !matchMedia("(pointer: coarse)").matches) await page.screenshot({ path: `${editorShots}/1440-${name}.png` });
};

for (const state of ["stale", "expired", "no-op", "refused", "uncertain"] as const) it(`shows a closed ${state} outcome without replaying Save`, async () => {
  await page.viewport(1440, 900);
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_id, input) => {
    const result = backend.preview(input);
    if (state === "no-op") return { ...result, kind: "no-op", changes: [], warnings: [], issues: [] };
    if (state === "expired" && result.kind === "ready") return { ...result, expiresAt: new Date(Date.now() - 1).toISOString() };
    return result;
  });
  const code = state === "stale" ? "agent_settings_conflict" : state === "refused" ? "agent_settings_blocked" : "agent_settings_outcome_unknown";
  const save = vi.spyOn(api, "saveAgentSettings").mockRejectedValue(new ApiError("Fixture result", state === "uncertain" ? 502 : 409, code));
  render(<Preview width={1440} editable />);
  const identity = await expandCapability("identity");
  fireEvent.change(within(identity).getByRole("textbox", { name: "Name" }), { target: { value: "Atlas Research" } });
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const writes = state === "stale" || state === "refused" || state === "uncertain";
  if (writes) {
    const submit = await screen.findByRole("button", { name: "Save only" });
    await waitFor(() => expect(submit).toBeEnabled());
    await userEvent.click(submit);
  }
  const title = { stale: "This review is out of date.", expired: "This review expired.", "no-op": "Nothing to save", refused: "Nothing was saved.", uncertain: "Save not confirmed." }[state];
  expect(await screen.findByText(title)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Save only" })).not.toBeInTheDocument();
  expect(save).toHaveBeenCalledTimes(writes ? 1 : 0);
  if (state === "no-op") {
    const sheet = screen.getByRole("dialog", { name: "Nothing to save" });
    expect(sheet.querySelector(".cap-review-head p")).toHaveTextContent(/^Atlas$/);
    expect(within(sheet).getByRole("button", { name: "Back to edits" })).toHaveClass("is-primary");
  }
  await captureDesktop(state);
});

it("keeps the draft in dark mode and on a disconnect", async () => {
  await page.viewport(1440, 900);
  await commands.emulateColorScheme("dark");
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  const view = render(<Preview width={1440} editable />);
  const identity = await expandCapability("identity");
  await expandCapability("model-routes");
  fireEvent.change(within(identity).getByRole("textbox", { name: "Name" }), { target: { value: "Atlas Research" } });
  expect(screen.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
  expect(matchMedia("(prefers-color-scheme: dark)").matches).toBe(true);
  await captureDesktop("dark-dirty");
  await commands.emulateColorScheme("light");
  view.rerender(<Preview width={1440} editable offline />);
  expect(await screen.findByText("Your 1 unsaved change is kept. Reconnect to review or save.")).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas Research");
  expect(screen.getByRole("button", { name: "Review changes" })).toBeDisabled();
  await captureDesktop("offline-draft");
});

it("asks before discarding actual workspace edits on leave", async () => {
  await page.viewport(1440, 900);
  const oldUrl = window.location.href;
  const oldState = window.history.state;
  const firstUrl = new URL(oldUrl); firstUrl.searchParams.set("settings", "capabilities");
  window.history.replaceState(null, "", firstUrl);
  try {
    const atlas = agent("atlas", { label: "Atlas", agentSettingsVersion: 1, supportsCapabilitySetup: true, supportsCapabilityActions: true, providers: fixtureProviders });
    Object.assign(storyStore, { selectedAgent: atlas, selectedAgentId: atlas.sourceId, agents: [atlas], visibleAgents: [atlas], selectedThread: null, selectedThreadId: null,
      catalogBySource: { atlas: fixtureCatalog }, setConversationVisible: () => undefined });
    const backend = createSettingsFixture();
    vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
    function Console() {
      const runtime = useLocalRuntime({ async *run() { yield { content: [{ type: "text" as const, text: "Synthetic preview only" }] }; } });
      return <AssistantRuntimeProvider runtime={runtime}><NotificationsProvider><App /></NotificationsProvider></AssistantRuntimeProvider>;
    }
    render(<Console />);
    const identity = await expandCapability("identity");
    fireEvent.change(within(identity).getByRole("textbox", { name: "Name" }), { target: { value: "Atlas Research" } });
    await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Discard 1 unsaved change?" });
    expect(dialog).toHaveTextContent("Leaving Capabilities discards your edits to Atlas’s settings. Nothing has been saved.");
    expect(within(dialog).getByRole("button", { name: "Keep editing" })).toHaveFocus();
    await captureDesktop("leave-confirm");
    await userEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas Research");
  } finally {
    cleanup();
    Reflect.deleteProperty(storyStore, "setConversationVisible");
    window.history.replaceState(oldState, "", oldUrl);
  }
});


it("clears the authored fallback list by removing every row", async () => {
  await page.viewport(1440, 900);
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  const preview = vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_id, input) => backend.preview(input));
  render(<Preview width={1440} editable />);
  const models = await expandCapability("model-routes");
  await userEvent.click(within(models).getByRole("button", { name: "Remove Atlas Fast" }));
  await userEvent.click(within(models).getByRole("button", { name: "Remove lab:legacy-large" }));
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const dialog = await screen.findByRole("dialog", { name: "Review 1 change" });
  expect(await within(dialog).findByText("Default · No fallbacks")).toBeVisible();
  expect(preview).toHaveBeenCalledWith("atlas", expect.objectContaining({ intent: { kind: "edit", edits: [{ kind: "unset", field: "runtime.fallbacks" }] } }));
});

for (const width of [390, 1440]) it(`follows a settings apply through a stale online report and disconnect at ${width}px`, async () => {
  const shots = import.meta.env.VITE_SETTINGS_APPLY_SHOTS as string | undefined;
  if (shots) await commands.prepareCapabilityScreenshots(true);
  await page.viewport(width, width === 390 ? 844 : 900);
  const capture = async (phase: string) => {
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (shots && ((width === 390) === matchMedia("(pointer: coarse)").matches)) await page.screenshot({ path: `${shots}/${width}-${phase}.png` });
  };
  const backend = createSettingsFixture();
  const saved = { id: "apply", save: { kind: "committed", savedAt: new Date().toISOString(), changeCount: 1 }, restart: "accepted" } as const;
  let status: Awaited<ReturnType<typeof api.managedSettingsStatus>> = null;
  const read = vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_, input) => backend.preview(input));
  vi.spyOn(api, "managedSettingsEligibility").mockResolvedValue({ available: true });
  vi.spyOn(api, "managedSettingsStatus").mockImplementation(async source => source === "atlas" ? status : null);
  let acknowledge!: () => void;
  const write = vi.spyOn(api, "saveAndRestartSettings").mockImplementation(async () => {
    await new Promise<void>(resolve => { acknowledge = resolve; });
    backend.save();
    return status = { ...saved, reconnect: "waiting", waitingUntil: new Date(Date.now() + 120_000).toISOString(), recovery: { status: "unavailable", reason: "down_unverified" } };
  });
  const view = render(<Preview width={width} editable managed />);
  const models = await expandCapability("model-routes");
  fireEvent.change(within(models).getByLabelText("Attempts for Atlas Fast"), { target: { value: "3" } });
  await userEvent.click(within(models).getByRole("button", { name: "Remove lab:legacy-large" }));
  await userEvent.click(within(models).getByRole("button", { name: "Add fallback" }));
  const add = await screen.findByRole("dialog", { name: "Add fallback" });
  await userEvent.click(within(add).getByRole("option", { name: /Atlas Mini/ }));
  // Discovery still says online. All three live reads fail; these are real
  // problems outside the apply, not extra prompts during it.
  const unavailable = new Error("Unavailable");
  const actions = vi.mocked(api.capabilityActions).mockRejectedValue(unavailable);
  const setup = vi.mocked(api.capabilitySetup).mockRejectedValue(unavailable);
  read.mockRejectedValue(unavailable);
  await userEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  expect(await screen.findByText(/Enable availability could not be verified/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry capability status" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Refresh settings" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const dialog = await screen.findByRole("dialog", { name: "Review 1 change" });
  const submit = await within(dialog).findByRole("button", { name: "Save & restart" });
  expect(within(dialog).getByRole("list", { name: "New fallback order" })).toHaveTextContent(/Fallback 1Changed.*3 attempts.*Was:.*2 attempts.*Fallback 2Added/);
  expect(within(dialog).getByRole("list", { name: "Removed fallbacks" })).toHaveTextContent(/Was fallback 2Removed.*legacy-large/);
  expect(within(dialog).getByText(/A retained custom reference/)).toBeVisible();
  expect(dialog.querySelector("details")).not.toHaveAttribute("open");
  const body = dialog.querySelector<HTMLElement>(".cap-review-body")!;
  expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
  await capture("review");
  for (const mock of [read, actions, setup]) mock.mockClear();
  await userEvent.click(submit);
  expect(await screen.findByRole("heading", { name: /Saving settings for Atlas/ })).toBeVisible();
  const steps = screen.getByRole("list", { name: "Settings progress" });
  expect(steps.querySelector('[aria-current="step"]')).toHaveTextContent("Save");
  acknowledge();
  const title = await screen.findByRole("heading", { name: "Restarting Atlas with the saved settings" });
  await waitFor(() => expect(title).toHaveFocus());
  const checkWaiting = () => {
    expect(steps.querySelector('[aria-current="step"]')).toHaveTextContent("Reconnect");
    const workspace = document.querySelector<HTMLElement>(".settings-workspace")!;
    expect(workspace).not.toHaveTextContent(/offline|Check recovery|Retry|Refresh settings|Enable availability|Configuration recovery|validation is unavailable|Unsaved/i);
    expect(workspace.querySelector(".cap-node, .is-offline")).toBeNull();
    for (const mock of [read, actions, setup]) expect(mock).not.toHaveBeenCalled();
  };
  checkWaiting();
  view.rerender(<Preview width={width} editable managed offline />);
  checkWaiting();
  await capture("waiting");
  await userEvent.click(screen.getByRole("button", { name: "Settings agent: Atlas, applying settings" }));
  await userEvent.click(await screen.findByRole("menuitemradio", { name: "Grove, online" }));
  expect(await screen.findByText(/doesn't report capabilities/)).toBeVisible();
  expect(screen.queryByRole("list", { name: "Settings progress" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Settings agent: Grove, online" }));
  await userEvent.click(await screen.findByRole("menuitemradio", { name: "Atlas, applying settings" }));
  expect(await screen.findByRole("list", { name: "Settings progress" })).toBeVisible();
  view.rerender(<Preview width={width} editable managed />);
  for (const mock of [read, actions, setup]) expect(mock).not.toHaveBeenCalled();
  // The replacement worker loaded the saved routes. A distinct status error
  // in the tools group must still be visible after this successful restart.
  const fresh = backend.read();
  backend.replace({ ...fresh, fields: fresh.fields.map(field => field.id === "runtime.fallbacks" ? { ...field, loaded: field.saved } : field) });
  read.mockImplementation(async () => backend.read());
  setup.mockResolvedValue({ ...capabilitySnapshot, observedAt: new Date().toISOString() });
  actions.mockResolvedValue(capabilityActions);
  status = { ...saved, reconnect: "verified", recovery: { status: "unavailable", reason: "already_used" } };
  expect(await screen.findByRole("heading", { name: "Running the saved settings" }, { timeout: 5000 })).toBeVisible();
  expect(await screen.findByLabelText("Attempts for Atlas Fast")).toHaveValue("3");
  for (const mock of [read, actions, setup, write]) expect(mock).toHaveBeenCalledOnce();
  expect(screen.queryByText(/validation is unavailable|Enable availability could not be verified|Saved settings are unavailable/)).toBeNull();
  expect(capabilityNode("model-routes")).not.toHaveTextContent("Restart pending");
  expect(capabilityGroup("tools-web")).toHaveTextContent(/needs attention/);
  await capture("success");
});

for (const [width, dark] of [[1440, false], [390, false], [1440, true]] as const) it(`renders the built managed-settings flow at ${width}px (${dark ? "dark" : "light"})`, async () => {
  await page.viewport(width, 900);
  await commands.emulateColorScheme(dark ? "dark" : "light");
  await commands.emulateReducedMotion("reduce");
  const shots = import.meta.env.VITE_B1B_BUILT_SHOTS as string | undefined;
  const onlyNewCopy = import.meta.env.VITE_B1B_FOLLOWUP_SHOTS === "1";
  if (shots) await commands.prepareCapabilityScreenshots(true);
  const capture = async (state: string) => {
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
    if (shots && (!onlyNewCopy || state === "08b-owner-terminal-restore" || state === "09b-restore-not-done") && (!dark || state === "01-review-eligible") && ((width === 390) === matchMedia("(pointer: coarse)").matches)) await page.screenshot({ path: `${shots}/${width}-${dark ? "dark" : "light"}-${state}.png` });
  };
  const checkPrimaryHover = async (control: HTMLElement) => {
    if (!matchMedia("(hover: hover)").matches) return;
    await userEvent.hover(control);
    await waitFor(() => expect(getComputedStyle(control).filter).toBe("brightness(1.06)"));
    await userEvent.unhover(control);
  };
  const backend = createSettingsFixture();
  const savedAt = new Date().toISOString();
  const waitingUntil = new Date(Date.now() + 120_000).toISOString();
  const base = { id: "fixture-save", save: { kind: "committed", savedAt, changeCount: 1 }, restart: "accepted", waitingUntil } as const;
  let status: Awaited<ReturnType<typeof api.managedSettingsStatus>> = null;
  let available = true;
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_id, input) => backend.preview(input));
  vi.spyOn(api, "managedSettingsEligibility").mockImplementation(async () => available ? { available: true } : { available: false, reason: "platform_unsupported" });
  vi.spyOn(api, "managedSettingsStatus").mockImplementation(async () => status);
  const submit = vi.spyOn(api, "saveAndRestartSettings").mockImplementation(async () => status = { ...base, reconnect: "waiting", recovery: { status: "unavailable", reason: "down_unverified" } });
  vi.spyOn(api, "previewRestoreSettings").mockResolvedValue({ status: "ready", receipt: `${Date.now() + 60_000}.${"a".repeat(64)}`, expiresAt: waitingUntil, savedAt });
  const restore = vi.spyOn(api, "restoreAndRestartSettings").mockImplementation(async () => ({ result: { status: "available" }, operation: status = {
    ...base, reconnect: "not_running", recovery: { status: "unavailable", reason: "already_used" },
    restore: { id: "fixture-restore", kind: "restored", restoredAt: savedAt, start: "accepted", reconnect: "not_running" },
  } }));
  const renderSheet = async () => {
    render(<Preview width={width} editable managed />);
    await waitFor(() => expect(capabilityNode("identity")).toBeTruthy());
    const identity = await expandCapability("identity");
    fireEvent.change(within(identity).getByRole("textbox", { name: "Name" }), { target: { value: "Grove Research" } });
    await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
    return await screen.findByRole("dialog", { name: /Review 1 change/ });
  };
  let sheet = await renderSheet();
  const button = await within(sheet).findByRole("button", { name: "Save & restart" });
  expect(button).toHaveClass("is-primary");
  expect(button).toHaveAccessibleDescription(/Restart stops running conversations, jobs and monitors.*No automatic Undo.*Save only.*next start/);
  expect(button).toHaveAccessibleDescription(/1 running conversation reported/);
  expect(within(sheet).getByRole("button", { name: "Save only" })).not.toHaveClass("is-primary");
  await capture("01-review-eligible");
  await userEvent.click(button);
  await screen.findByRole("heading", { name: "Restarting Atlas with the saved settings" });
  expect(submit).toHaveBeenCalledOnce();
  await capture("03-restarting");
  if (width === 1440) {
    await userEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-leaf="agent"]')!);
    expect(await screen.findByRole("heading", { name: "Restart & status" })).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Restarting Atlas with the saved settings" })).toBeVisible();
    await userEvent.click(document.querySelector<HTMLButtonElement>('[data-settings-leaf="capabilities"]')!);
    expect(await screen.findByRole("heading", { name: "Restarting Atlas with the saved settings" })).toBeVisible();
  }
  cleanup();
  status = { ...base, reconnect: "verified", recovery: { status: "unavailable", reason: "already_used" } };
  render(<Preview width={width} editable managed />);
  expect(await screen.findByText("Running the saved settings", { exact: true })).toBeVisible();
  await capture("03b-verified");
  cleanup(); available = false; status = null;
  sheet = await renderSheet();
  await within(sheet).findByText(/The console can restart agents only on macOS for now/);
  expect(within(sheet).queryByText(/the console offers Undo & restart/i)).toBeNull();
  expect(within(sheet).queryByRole("button", { name: "Save & restart" })).toBeNull();
  await checkPrimaryHover(within(sheet).getByRole("button", { name: "Save only" }));
  await capture("02-save-only");
  cleanup();
  status = { ...base, reconnect: "not_running", recovery: { status: "available" } };
  render(<Preview width={width} editable managed offline />);
  await userEvent.click(await screen.findByRole("button", { name: "Undo & restart…" }));
  const recovery = await screen.findByRole("dialog", { name: "Undo & restart Atlas" });
  expect(restore).not.toHaveBeenCalled();
  await checkPrimaryHover(within(recovery).getByRole("button", { name: "Undo & restart" }));
  await capture("04-recovery-review");
  await userEvent.click(within(recovery).getByRole("button", { name: "Undo & restart" }));
  await screen.findByRole("heading", { name: "Restored. Atlas still has not started" });
  expect(screen.queryByText("This recovery slot is no longer available.")).toBeNull();
  expect(restore).toHaveBeenCalledOnce();
  await capture("05-restored-not-running");
  if (dark) return;
  const additional = async (state: string, value: NonNullable<typeof status>, headline: string, offline = false, restartLeaf = false) => {
    cleanup(); status = value;
    render(<Preview width={width} offline={offline} editable managed initialLeaf={restartLeaf ? "agent" : "capabilities"} />);
    expect(await screen.findByRole("heading", { name: headline })).toBeVisible();
    await capture(state);
  };
  await additional("06-not-confirmed", { ...base, reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "down_unverified" } }, "Reconnect was not confirmed for Atlas");
  await additional("07-restart-refused", { ...base, restart: "refused", reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "restart_refused" } }, "Saved · Restart refused");
  await additional("08-recovery-unavailable", { ...base, reconnect: "not_running", recovery: { status: "unavailable", reason: "backup_changed" } }, "Atlas did not come back", true);
  expect(screen.getByText("The backup changed after the save.")).toBeVisible();
  await additional("09-restore-not-confirmed", { ...base, reconnect: "not_running", recovery: { status: "unavailable", reason: "already_used" },
    restore: { id: "fixture-restore", kind: "unknown", start: "not_requested" } }, "Restore not confirmed", true);
  await additional("08b-owner-terminal-restore", { ...base, reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "owner_restore_only" } }, "Reconnect was not confirmed for Atlas", true);
  expect(screen.getByText("mono-agent restore-settings --config <path>")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Undo & restart/ })).toBeNull();
  await additional("09b-restore-not-done", { ...base, reconnect: "not_running", recovery: { status: "available" },
    restore: { id: "fixture-restore", kind: "not_done", start: "not_requested" } }, "Nothing was restored", true);
  expect(screen.getByText("The config file was not replaced. Review again before restoring.")).toBeVisible();
  expect(screen.getByRole("button", { name: "Undo & restart…" })).toBeVisible();
  await additional("10-restart-status", { ...base, reconnect: "verified", recovery: { status: "unavailable", reason: "already_used" } }, "Atlas is running the saved settings", false, true);
  expect(screen.getByRole("heading", { name: "Restart & status" })).toBeVisible();
});


it("stops waiting at the retained deadline even if later status requests all fail", async () => {
  await page.viewport(1440, 900);
  const savedAt = new Date().toISOString();
  const reads = vi.spyOn(api, "managedSettingsStatus").mockImplementation(async () => { throw new Error("fixture offline"); });
  reads.mockImplementationOnce(async () => ({ id: "wait-expiry", save: { kind: "committed", savedAt, changeCount: 2 },
    restart: "accepted", reconnect: "waiting", waitingUntil: new Date(Date.now() + 2_000).toISOString(), recovery: { status: "unavailable", reason: "down_unverified" } }));
  render(<Preview width={1440} offline />);
  expect(await screen.findByRole("heading", { name: "Restarting Atlas with the saved settings" })).toBeVisible();
  expect(await screen.findByRole("heading", { name: "Reconnect was not confirmed for Atlas" }, { timeout: 5000 })).toBeVisible();
  expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /Undo|Check recovery/ })).toBeNull();
  expect(screen.getByText(/doesn’t mean the agent stopped/)).toBeVisible();
  expect(reads.mock.calls.length).toBeGreaterThan(1);
});

it("credential restart-to-apply uses the same restart conflict without replaying the credential save", async () => {
  await page.viewport(1440, 900);
  // Another client reserves the restart after our last status read.
  vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null);
  vi.spyOn(api, "credentials").mockResolvedValue(credentialSnapshot);
  const save = vi.spyOn(api, "saveCredentials").mockResolvedValue({ card: "telegram", process: credentialSnapshot.process, outcome: "saved" });
  const request = vi.spyOn(api, "requestAgentRestart").mockRejectedValue(new ApiError("A settings change already owns this restart.", 409, "restart_in_progress"));
  render(<Preview width={1440} credentials managed />);
  const telegram = await expandCapability("telegram");
  await userEvent.type(await within(telegram).findByLabelText("Bot credential"), "fictional-fixture");
  await userEvent.type(within(telegram).getByLabelText("Allowed chat IDs"), "123");
  await userEvent.click(within(telegram).getByRole("button", { name: "Confirm Save credentials" }));
  await userEvent.click(await within(telegram).findByRole("button", { name: "Restart to apply…" }));
  await userEvent.click(screen.getByRole("button", { name: "Confirm restart" }));
  await screen.findByText(/Restart failed:.*settings change already owns this restart/);
  expect(request).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledTimes(1);
});


it("keeps Review and live readers stable as verified history arrives and Save only supersedes it", async () => {
  await page.viewport(1440, 900);
  const backend = createSettingsFixture();
  const settings = vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  const review = vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_id, input) => backend.preview(input));
  let reveal!: () => void;
  const history = vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(null).mockImplementationOnce(() => new Promise(resolve => {
    reveal = () => resolve({ id: "previous", save: { kind: "committed", savedAt: new Date().toISOString(), changeCount: 1 },
      restart: "accepted", reconnect: "verified", recovery: { status: "unavailable", reason: "already_used" } });
  }));
  vi.spyOn(api, "managedSettingsEligibility").mockResolvedValue({ available: true });
  const save = vi.spyOn(api, "saveAgentSettings").mockImplementation(async (_id, input) => backend.save(input));
  const restart = vi.spyOn(api, "saveAndRestartSettings");
  render(<Preview width={1440} editable managed />);
  const identity = await expandCapability("identity");
  const name = within(identity).getByRole("textbox", { name: "Name" });
  fireEvent.change(name, { target: { value: "Grove Research" } });
  await userEvent.click(screen.getByRole("button", { name: "Review changes" }));
  const dialog = await screen.findByRole("dialog", { name: "Review 1 change" });
  await within(dialog).findByRole("button", { name: "Save & restart" });
  const submit = within(dialog).getByRole("button", { name: "Save only" });
  submit.focus();
  reveal();
  await screen.findByText("Running the saved settings", { exact: true });
  expect(dialog).toBeVisible();
  expect(submit).toHaveFocus();
  for (const mock of [settings, api.capabilitySetup, api.capabilityActions]) expect(mock).toHaveBeenCalledOnce();
  await userEvent.click(submit);
  await screen.findByText("Applies after restart");
  expect(screen.queryByText("Running the saved settings", { exact: true })).toBeNull();
  expect(history).toHaveBeenCalledTimes(2);
  for (const mock of [settings, api.capabilitySetup, api.capabilityActions]) expect(mock).toHaveBeenCalledTimes(2);
  expect(name).toBeVisible();
  expect(name).toHaveValue("Grove Research");
  expect(review).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
  expect(restart).not.toHaveBeenCalled();
});

it("settles a retained apply in the picker without disturbing the new settings agent", async () => {
  await page.viewport(390, 844);
  const saved = { id: "apply", save: { kind: "committed", savedAt: new Date().toISOString(), changeCount: 1 }, restart: "accepted" } as const;
  let settled = false;
  const history = vi.spyOn(api, "managedSettingsStatus").mockImplementation(async source => {
    if (source !== "atlas") return null;
    return settled ? { ...saved, reconnect: "not_running", recovery: { status: "available" } }
      : { ...saved, reconnect: "waiting", waitingUntil: new Date(Date.now() + 60_000).toISOString(), recovery: { status: "unavailable", reason: "down_unverified" } };
  });
  render(<Preview width={390} editable managed offline />);
  await screen.findByRole("list", { name: "Settings progress" });
  await userEvent.click(screen.getByRole("button", { name: "Settings agent: Atlas, applying settings" }));
  await userEvent.click(await screen.findByRole("menuitemradio", { name: "Grove, online" }));
  const content = await screen.findByText(/doesn't report capabilities/);
  const picker = screen.getByRole("button", { name: "Settings agent: Grove, online" });
  await userEvent.click(picker);
  await screen.findByRole("menuitemradio", { name: "Atlas, applying settings" });
  settled = true;
  expect(await screen.findByRole("menuitemradio", { name: "Atlas, offline" }, { timeout: 5000 })).toBeVisible();
  expect(picker).toHaveAccessibleName("Settings agent: Grove, online");
  expect(content).toBeVisible();
  expect(screen.queryByText(/did not come back|Undo & restart/)).toBeNull();
  expect(history.mock.calls.filter(([source]) => source === "grove")).toHaveLength(1);
  expect(api.capabilitySetup).not.toHaveBeenCalled();
  expect(api.capabilityActions).not.toHaveBeenCalled();
});
