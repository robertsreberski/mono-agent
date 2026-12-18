import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../../api";
import type { CapabilityRestartState } from "./CapabilityActionControls";
import { capabilitySnapshot, capabilityActions, eligibleCronSnapshot, eligibleCronActions } from "../../test/capability-fixtures";
import { agent } from "../../test/fixtures";
import { createSettingsFixture } from "../../test/agent-settings-fixture";

import { capabilityGroup, capabilityNode, expandCapability } from "../../test/capability-tree-queries";
import { CapabilitiesSection } from "./CapabilitiesSection";
import { editableCapabilityGroups } from "./capability-tree-model";
import { AgentSettingsNotices } from "./AgentSettingsReview";
import type { SettingsCatalog } from "./AgentSettingsField";
import type { AgentSettingsEditor } from "./use-agent-settings-editor";

afterEach(() => vi.restoreAllMocks());

async function settleCapabilityActions(expectedCalls: number) {
  await waitFor(() => expect(api.capabilityActions).toHaveBeenCalledTimes(expectedCalls));
  await act(async () => {
    await vi.mocked(api.capabilityActions).mock.results[expectedCalls - 1]?.value;
  });
}
describe("Capabilities section", () => {
  it("opens Identity and groups needing attention by default, not their rows", async () => {
    vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
    render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true })} />);
    await screen.findByRole("heading", { name: "Identity & models", level: 2 });
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(6);
    expect(document.querySelectorAll(".cap-node")).toHaveLength(30);
    expect(capabilityGroup("identity-models").open).toBe(true);
    expect(capabilityGroup("memory-context").open).toBe(false);
    expect(capabilityGroup("tools-web").open).toBe(true);
    expect(within(capabilityGroup("tools-web")).getByText("1 needs attention")).toBeVisible();
    expect(document.querySelectorAll(".cap-node[open]")).toHaveLength(0);
    expect(capabilityNode("mcp").querySelector("summary")).toHaveTextContent("Next:");
    expect(capabilityNode("built-in-tools").querySelector("summary")).toHaveTextContent("Checks passed");
    expect(capabilityNode("web-search").querySelector("summary")).toHaveTextContent("Not reported");
    expect(api.capabilitySetup).toHaveBeenCalledTimes(1);
  });
  it("carries a core config error into every row backed by the tools report", async () => {
    vi.spyOn(api, "capabilitySetup").mockResolvedValue({ ...capabilitySnapshot, cards: capabilitySnapshot.cards.map(card => card.id === "tools"
      ? { ...card, status: "error", evidence: [{ id: "core", status: "error" }, { id: "tools", status: "ok" }, { id: "mcp", status: "waiting" }, { id: "computer-use", status: "waiting" }] }
      : card) });
    render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true })} />);
    await screen.findByRole("heading", { name: "Tools & web" });
    expect(capabilityGroup("tools-web").querySelector("summary")).toHaveTextContent("3 needs attention");
    for (const id of ["built-in-tools", "mcp", "desktop-control"]) {
      const row = await expandCapability(id);
      expect(row.querySelector("summary")).toHaveTextContent("Needs attention");
      fireEvent.click(within(row).getByText("Manual setup"));
      expect(within(row).getByText(/Checks: core: error/)).toBeVisible();
    }
    expect(capabilityNode("web-search").querySelector("summary")).toHaveTextContent("Not reported");
  });
  it("only shows reported field values, not config defaults or conversation overrides", async () => {
    vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
    render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, defaultModel: "atlas/standard", defaultEffort: "none",
      runSettings: { config: {}, override: { model: "grove/fast" }, effective: { model: "grove/fast", modelSource: "override", effortSource: "config" } } })} />);
    const routes = await expandCapability("model-routes");
    expect(within(routes).getByText("atlas/standard").closest(".settings-fact-value")).not.toBeNull();
    expect(within(routes).getByText("none")).toHaveClass("settings-fact-value");
    expect(routes.querySelector('[data-slot="fallbacks"]')).toHaveTextContent("Not reported");
    expect(routes).not.toHaveTextContent("grove/fast");
    const sessions = await expandCapability("sessions");
    expect(sessions.querySelector('[data-slot="rollover-notice"]')).toHaveTextContent("Not reported");
  });
  it("distinguishes a configured primary model from an active route, and does not infer effort", async () => {
    vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
    render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, defaultModel: "atlas/standard" })} />);
    const routes = await expandCapability("model-routes");
    expect(routes.querySelector("summary")).toHaveTextContent("Configured");
    expect(routes.querySelector("summary")).not.toHaveTextContent("Active now");
    expect(routes.querySelector('[data-slot="primary-effort"]')).toHaveTextContent("Not reported");
    expect(within(routes).queryByText("Provider default")).toBeNull();
  });
  it("bounds terminal instructions to three steps and one example, and keeps tier inspection read-only", async () => {
    vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
    render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true })} />);
    const telegram = await expandCapability("telegram");
    expect(within(telegram).getByText("Terminal")).toBeVisible();
    fireEvent.click(within(telegram).getByText("Manual setup"));
    const json = within(telegram).getByLabelText("JSON configuration example");
    expect(json.tagName).toBe("PRE");
    expect(JSON.parse(json.textContent!)).toHaveProperty("telegram.enabled", true);
    expect(telegram.querySelectorAll(".cap-manual ol > li")).toHaveLength(3);
    expect(telegram.querySelectorAll(".cap-manual pre")).toHaveLength(1);
    expect(within(telegram).getByRole("link", { name: "Telegram setup" })).toBeVisible();
    const memory = await expandCapability("memory");
    fireEvent.click(within(memory).getByText("Manual setup"));
    fireEvent.change(within(memory).getByRole("combobox", { name: "Inspect memory tier (read-only)" }), { target: { value: "memory:journal" } });
    expect(within(memory).getByText(/Embedding\/model liveness is not probed here/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /apply|enable|save/i })).toBeNull();
  });
  it("announces a pending read as progress so a multi-second check does not look hung", async () => {
    let resolve!: (value: typeof capabilitySnapshot) => void;
    vi.spyOn(api, "capabilitySetup").mockReturnValue(new Promise((done) => { resolve = done; }));
    render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true })} />);
    expect(screen.getByRole("status")).toHaveTextContent("Reading capability status… Checking this agent’s configuration; this can take a few seconds.");
    await act(async () => resolve(capabilitySnapshot));
    await screen.findByRole("heading", { name: "Identity & models" });
    expect(screen.queryByText(/this can take a few seconds/)).toBeNull();
  });
  it("does not request status from offline or older agents", () => {
    const read = vi.spyOn(api, "capabilitySetup");
    const view = render(<CapabilitiesSection agent={agent("old")} />);
    expect(screen.getByText(/doesn't report capabilities/)).toBeTruthy();
    view.rerender(<CapabilitiesSection agent={agent("old", { status: "offline", supportsCapabilitySetup: true })} />);
    expect(screen.getByText(/no readiness is assumed/)).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
  });
  it("shows a connection-specific degraded notice instead of claiming an update is needed", () => {
    const read = vi.spyOn(api, "capabilitySetup");
    render(<CapabilitiesSection agent={agent("atlas", { status: "degraded" })} />);
    expect(screen.getByText(/connection is degraded/)).toBeTruthy();
    expect(screen.queryByText(/Update the agent/)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
  it("retains the current report and expanded instructions during refresh and refresh failure", async () => {
    let reject!: (reason: Error) => void;
    vi.spyOn(api, "capabilitySetup").mockResolvedValueOnce(capabilitySnapshot)
      .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }))
      .mockImplementationOnce(() => new Promise(() => {}));
    const view = render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, generation: "one" })} />);
    await screen.findByRole("heading", { name: "Identity & models" });
    const article = await expandCapability("memory");
    const details = article.querySelector<HTMLDetailsElement>(".cap-manual")!;
    fireEvent.click(within(article).getByText("Manual setup"));
    expect(details.open).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
    expect(document.querySelectorAll(".cap-node")).toHaveLength(30);
    expect(capabilityNode("memory")).toBe(article);
    expect(details.open).toBe(true);
    await act(async () => reject(new Error("Synthetic failure")));
    expect(screen.getByText(/Showing the last report below, not a fresh check/)).toBeTruthy();
    expect(document.querySelectorAll(".cap-node")).toHaveLength(30);
    view.rerender(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, generation: "two" })} />);
    expect(document.querySelector(".cap-tree")).toBeNull();
  });
  it("discards old source and generation reads and exposes transport failures separately", async () => {
    let release!: (value: typeof capabilitySnapshot) => void;
    vi.spyOn(api, "capabilitySetup").mockImplementationOnce(() => new Promise((resolve) => { release = resolve; })).mockRejectedValue(new Error("private detail"));
    const view = render(<CapabilitiesSection agent={agent("one", { supportsCapabilitySetup: true, generation: "a" })} />);
    view.rerender(<CapabilitiesSection agent={agent("two", { supportsCapabilitySetup: true, generation: "b" })} />);
    await screen.findByRole("button", { name: "Retry capability status" });
    await act(async () => release(capabilitySnapshot));
    expect(document.querySelector(".cap-tree")).toBeNull();
    expect(screen.queryByText("private detail")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry capability status" }));
    await waitFor(() => expect(api.capabilitySetup).toHaveBeenCalledTimes(3));
  });
});

it("does not mistake a delayed pre-save restart baseline for a new restart", async () => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(eligibleCronSnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(eligibleCronActions);
  vi.spyOn(api, "previewCapabilityAction").mockResolvedValue({ action: "cron-controls", process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [], normalizesFormatting: true, exactBytes: false, noOp: false });
  vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligibleCronActions, actions: eligibleCronActions.actions.map((action) => action.id === "cron-controls" ? { ...action, reason: "already-configured" as const } : action) });
    return { action: "cron-controls", process: capabilityActions.process, version: "b".repeat(64), changed: true };
  });
  const selected = agent("atlas", { supportsCapabilitySetup: true, supportsCapabilityActions: true, restart: { supported: true } });
  const view = render(<CapabilitiesSection agent={selected} restart={{ readState: "loading" } as CapabilityRestartState} />);
  await expandCapability("cron");
  fireEvent.click(await screen.findByRole("button", { name: "Enable cron controls…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
  await settleCapabilityActions(2);
  await screen.findByText("Saved; applies on next start");
  expect(screen.getByRole("button", { name: "Restart to apply…" })).toBeDisabled();
  view.rerender(<CapabilitiesSection agent={selected} restart={{ readState: "ready", operationId: "older-operation", outcome: "success" } as CapabilityRestartState} />);
  expect(screen.getByRole("button", { name: "Restart to apply…" })).toBeEnabled();
  expect(screen.queryByText(/Back online\. Refresh capability status/)).toBeNull();
  expect(screen.getByText("Saved; applies on next start")).toBeVisible();
});

it("keeps the generated default actions consistent with the paired snapshot cards", () => {
  expect(capabilityActions.process).toEqual(capabilitySnapshot.process);
  expect(capabilitySnapshot.cards.find((card) => card.id === "memory")).toMatchObject({ status: "ok", selectedVariant: "memory:lite" });
  expect(capabilityActions.actions.find((action) => action.id === "memory-lite")).toMatchObject({ active: true, reason: "already-configured" });
  expect(capabilitySnapshot.cards.find((card) => card.id === "channel:cron")).toMatchObject({ status: "disabled" });
  expect(capabilityActions.actions.find((action) => action.id === "cron-controls")).toMatchObject({ active: false, available: false, reason: "no-valid-jobs" });
});
it("uses Enable-aware next steps without changing validation status", async () => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue({ ...eligibleCronSnapshot, cards: eligibleCronSnapshot.cards.map((card) => card.id === "channel:cron" ? { ...card, status: "disabled" } : card) });
  vi.spyOn(api, "capabilityActions").mockResolvedValue(eligibleCronActions);
  render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, supportsCapabilityActions: true })} />);
  const card = await expandCapability("cron");
  await within(card).findByRole("button", { name: "Enable cron controls…" });
  expect(card.querySelector(".cap-next")!.textContent).toContain("Review and Save below");
  expect(card.querySelector(".cap-next")!.textContent).not.toContain("Add the cron block");
  expect(within(card).getByText("Disabled")).toBeVisible();
});

it("shows loaded-at-start evidence once on an active Memory card", async () => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(capabilityActions);
  render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, supportsCapabilityActions: true })} />);
  const memory = await expandCapability("memory");
  await within(memory).findByText("Active");
  expect(within(memory).getAllByText(/Loaded at this start/)).toHaveLength(1);
  expect(memory.querySelector("summary")).toHaveTextContent("Checks passed");
});

it("removes stale Enable controls when refreshing availability fails", async () => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(eligibleCronSnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValueOnce(eligibleCronActions).mockRejectedValue(new Error("Fictional unavailable response"));
  render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, supportsCapabilityActions: true })} />);
  await expandCapability("cron");
  await screen.findByRole("button", { name: "Enable cron controls…" });
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await screen.findByText(/Enable availability could not be verified/);
  expect(screen.queryByRole("button", { name: "Enable cron controls…" })).toBeNull();
});
it.each(["env-shadowed", "no-valid-jobs", "eligible"] as const)("reconciles a confirmed Save with fresh %s eligibility", async (reason) => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(eligibleCronSnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(eligibleCronActions);
  vi.spyOn(api, "previewCapabilityAction").mockResolvedValue({ action: "cron-controls", process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [], normalizesFormatting: true, exactBytes: false, noOp: false });
  vi.spyOn(api, "saveCapabilityAction").mockImplementation(async () => {
    vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligibleCronActions, actions: eligibleCronActions.actions.map((action) => action.id === "cron-controls" ? { ...action, reason: "already-configured" as const } : action) });
    return { action: "cron-controls", process: capabilityActions.process, version: "b".repeat(64), changed: true };
  });
  render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, supportsCapabilityActions: true, restart: { supported: true } })} restart={{ readState: "ready" } as CapabilityRestartState} />);
  await expandCapability("cron");
  fireEvent.click(await screen.findByRole("button", { name: "Enable cron controls…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
  await settleCapabilityActions(2);
  await screen.findByRole("button", { name: "Restart to apply…" });
  vi.mocked(api.capabilityActions).mockResolvedValue({ ...eligibleCronActions, actions: eligibleCronActions.actions.map((action) => action.id === "cron-controls" ? { ...action, reason, available: reason === "eligible" } : action) });
  fireEvent.click(screen.getByRole("button", { name: "Refresh capability status" }));
  await settleCapabilityActions(3);
  expect(screen.queryByText("Saved; applies on next start")).toBeNull();
  expect(screen.queryByRole("button", { name: "Restart to apply…" })).toBeNull();
  if (reason === "eligible") await screen.findByRole("button", { name: "Enable cron controls…" });
  else await screen.findByText(reason === "env-shadowed" ? /Resolve it in the owner terminal/ : /Prepare valid cron jobs first/);
});
it.each(["resolved", "rejected"])("retains a %s stale Save even when generation remounts controls and availability fails", async (outcome) => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(eligibleCronSnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValueOnce(eligibleCronActions).mockRejectedValue(new Error("Fictional unavailable response"));
  vi.spyOn(api, "previewCapabilityAction").mockResolvedValue({ action: "cron-controls", process: capabilityActions.process, expectedVersion: "a".repeat(64), changes: [], normalizesFormatting: true, exactBytes: false, noOp: false });
  let finish!: () => void;
  vi.spyOn(api, "saveCapabilityAction").mockImplementation(() => new Promise((resolve, reject) => {
    finish = () => outcome === "resolved" ? resolve({ action: "cron-controls", process: capabilityActions.process, version: "b".repeat(64), changed: true }) : reject(new ApiError("Fictional stale response", 409, "capability_action_conflict"));
  }));
  const selected = agent("atlas", { generation: "old", supportsCapabilitySetup: true, supportsCapabilityActions: true });
  const view = render(<CapabilitiesSection agent={selected} />);
  await expandCapability("cron");
  fireEvent.click(await screen.findByRole("button", { name: "Enable cron controls…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Confirm Save" }));
  view.rerender(<CapabilitiesSection agent={{ ...selected, generation: "new" }} />);
  await screen.findByText(/Enable availability could not be verified/);
  await act(async () => finish());
  expect(await screen.findByRole("alert")).toHaveTextContent("A save may have completed; inspect the configuration before retrying");
  expect(screen.queryByRole("button", { name: "Enable cron controls…" })).toBeNull();
});
it("resets the inspected Memory tier for a new generation without resetting parent action state", async () => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  const selected = agent("atlas", { generation: "old", supportsCapabilitySetup: true });
  const view = render(<CapabilitiesSection agent={selected} />);
  const memory = await expandCapability("memory");
  fireEvent.click(within(memory).getByText("Manual setup"));
  fireEvent.change(await screen.findByLabelText("Inspect memory tier (read-only)"), { target: { value: "memory:journal" } });
  view.rerender(<CapabilitiesSection agent={{ ...selected, generation: "new" }} />);
  await expandCapability("memory");
  if (!capabilityNode("memory").querySelector<HTMLDetailsElement>(".cap-manual")!.open) fireEvent.click(within(capabilityNode("memory")).getByText("Manual setup"));
  expect(await screen.findByLabelText("Inspect memory tier (read-only)")).toHaveValue(capabilitySnapshot.cards[0]!.selectedVariant);
});

it("renders no recovery panel for a snapshot without the Undo action", async () => {
  const three = { ...eligibleCronActions, actions: eligibleCronActions.actions.filter((item) => item.id !== "config-undo") };
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(eligibleCronSnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(three);
  render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true, supportsCapabilityActions: true })} />);
  await expandCapability("cron");
  await screen.findByRole("button", { name: "Enable cron controls…" });
  expect(screen.queryByRole("article", { name: "Configuration recovery" })).toBeNull();
  expect(capabilityNode("subagents")).toBeInTheDocument();
});

it("never offers legacy Undo for a B1a claim with a failed read or after an unconfirmed B1a write", async () => {
  const older = agent("atlas", { supportsCapabilitySetup: true, supportsCapabilityActions: true });
  const legacy = { ...capabilityActions, actions: capabilityActions.actions.map((action) => action.id === "config-undo" ? { ...action, reason: "eligible" as const, available: true } : action) };
  expect(legacy.actions.some((action) => action.id === "config-undo")).toBe(true);
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "capabilityActions").mockResolvedValue(legacy);
  const backend = createSettingsFixture();
  const read = vi.spyOn(api, "agentSettings").mockRejectedValue(new Error("fixture read failed"));
  vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_source, input) => backend.preview(input));
  vi.spyOn(api, "saveAgentSettings").mockRejectedValue(new ApiError("Unconfirmed", 502, "agent_settings_outcome_unknown"));
  const view = render(<CapabilitiesSection agent={older} />);
  expect(await screen.findByText(/A console save is on record/)).toBeVisible();
  const upgraded = { ...older, agentSettingsVersion: 1 as const };
  view.rerender(<CapabilitiesSection agent={upgraded} />);
  await screen.findByText(/Saved settings are unavailable/);
  expect(screen.queryByText(/A console save is on record/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Undo…" })).toBeDisabled();
  read.mockImplementation(async () => backend.read());
  fireEvent.click(screen.getByRole("button", { name: "Refresh settings" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Undo…" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Undo…" }));
  const confirm = await screen.findByRole("button", { name: "Confirm Undo" });
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
  expect(await screen.findByText("Undo not confirmed.")).toBeVisible();
  view.rerender(<CapabilitiesSection agent={older} />);
  expect(screen.queryByText(/A console save is on record/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Undo…" })).toBeDisabled();
});

const editable = () => agent("atlas", { label: "Atlas", supportsCapabilitySetup: true, agentSettingsVersion: 1, providers: [{ id: "morgan", label: "Morgan Cloud", configured: true }] });

it("keeps the capability loading status while the v1 editor is already shown", async () => {
  vi.spyOn(api, "capabilitySetup").mockReturnValue(new Promise(() => undefined));
  vi.spyOn(api, "agentSettings").mockImplementation(async () => createSettingsFixture().read());
  render(<CapabilitiesSection agent={editable()} />);
  await waitFor(() => expect(document.querySelector(".cap-editor")).not.toBeNull());
  expect(screen.getByText(/^Reading capability status…/)).toBeVisible();
});

it("says an older agent version can't edit these settings, without claiming to show them", async () => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  render(<CapabilitiesSection agent={agent("atlas", { supportsCapabilitySetup: true })} />);
  expect(await screen.findByText("This agent version can’t edit these settings here. Update the agent to use the editor.")).toBeVisible();
});

it("disables Use default for a setting that does not apply, as its control is", async () => {
  vi.spyOn(api, "capabilitySetup").mockResolvedValue(capabilitySnapshot);
  vi.spyOn(api, "agentSettings").mockImplementation(async () => createSettingsFixture().read());
  render(<CapabilitiesSection agent={editable()} />);
  const compaction = await expandCapability("compaction");
  const useDefault = within(compaction).getByRole("button", { name: "Use default for Input ceiling" });
  expect(useDefault).toBeEnabled();
  const enabled = within(compaction).getByRole("checkbox", { name: "Compaction" });
  fireEvent.click(enabled);
  fireEvent.click(enabled);
  expect(enabled).not.toBeChecked();
  expect(within(compaction).getAllByText("Not used while Compaction is off. The saved value is kept.").length).toBeGreaterThan(0);
  expect(useDefault).toBeDisabled();
});

it("marks a branch restart-pending only when a saved field's running value is reported", () => {
  const snapshot = createSettingsFixture().read();
  const editor = { snapshot, issues: [], changes: {}, canSubmit: true, flight: undefined,
    complete: { kind: "saved", fields: ["agent.name", "runtime.maxTurns"] } } as unknown as AgentSettingsEditor;
  const nodes = editableCapabilityGroups([{ id: "identity-models", title: "Identity & models", nodes: [] }] as unknown as Parameters<typeof editableCapabilityGroups>[0], editor)[0]!.nodes;
  // Name reports its running value; Max turns does not (unknown), so the field shows no "Running" note.
  expect(snapshot.fields.find(({ id }) => id === "runtime.maxTurns")?.loaded.state).toBe("unknown");
  expect(nodes.find(({ id }) => id === "identity")?.pending).toBe(true);
  expect(nodes.find(({ id }) => id === "runtime-limits")?.pending).toBeUndefined();
});

it("names an empty fallback list in the drift notice instead of leaving it blank", () => {
  const snapshot = createSettingsFixture().read();
  const empty = { state: "value", value: [] } as const;
  const current = { ...snapshot, fields: snapshot.fields.map((field) => field.id === "runtime.fallbacks" ? { ...field, saved: empty } : field) };
  const editor = { flight: undefined, canSubmit: true, count: 1, drift: true, reconcilePossible: true, current, changes: { "runtime.fallbacks": empty } } as unknown as AgentSettingsEditor;
  const catalog: SettingsCatalog = { options: [], providers: [], status: "current", labels: new Map(), nonReasoning: new Set(), providerLabels: new Map() };
  render(<AgentSettingsNotices editor={editor} catalog={catalog} />);
  expect(screen.getByText(/^Fallbacks: File/)).toHaveTextContent("Fallbacks: File No fallbacks · Your edit No fallbacks");
});
