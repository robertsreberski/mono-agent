import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../../api";
import type { AgentSummary } from "../../types";
import { createSettingsFixture, fixtureSettings } from "../../test/agent-settings-fixture";
import { agent } from "../../test/fixtures";
import { exactDuration, parseDuration, parsePercent, percentText } from "./agent-settings-presentation";
import { reviewedChangesMatch, rows, settingsEdits, unset, useAgentSettingsEditor } from "./use-agent-settings-editor";

afterEach(() => vi.restoreAllMocks());
const atlas = agent("atlas", { label: "Atlas", agentSettingsVersion: 1, generation: "first" });
it("round-trips durations and percentages exactly and rejects sub-ms and overflow", () => {
  expect(parseDuration("1.001", "seconds")).toBe(1001);
  expect(parseDuration("0.0001", "seconds")).toBeUndefined();
  expect(parseDuration("99999999999999", "hours")).toBeUndefined();
  expect(exactDuration(60001, "minutes")).toEqual({ text: "60001", unit: "ms" });
  expect(exactDuration(4500, "seconds")).toEqual({ text: "4.5", unit: "seconds" });
  expect(parseDuration("0", "ms")).toBe(0);
  for (const ratio of [0.2, 0.88376, 0.6000000000000001, 0.95]) expect(parsePercent(percentText(ratio))).toBe(ratio);
});
it("compares omission and route order, but not revision-dependent row handles", () => {
  const snapshot = fixtureSettings();
  const old = snapshot.fields.find(({ id }) => id === "runtime.fallbacks")?.saved;
  const authored = rows(old);
  const after = { state: "value" as const, value: authored.map((row) => ({ ...row, handle: "fresh" })) };
  expect(reviewedChangesMatch(snapshot, [{ field: "runtime.fallbacks", before: unset, after }])).toBe(true);
  expect(reviewedChangesMatch(snapshot, [{ field: "runtime.fallbacks", before: unset, after: { ...after, value: [...authored].reverse() } }])).toBe(false);
  expect(reviewedChangesMatch(snapshot, [{ field: "runtime.session.rolloverNotice", before: unset, after: { state: "value", value: false } }])).toBe(false);
  expect(settingsEdits(snapshot, { "runtime.fallbacks": { state: "value", value: [...authored].reverse() } })).toEqual([
    { kind: "routes", field: "runtime.fallbacks", rows: [{ handle: authored[1]?.handle }, { handle: authored[0]?.handle }] },
  ]);
});
it("retains draft offscreen and offline, then requires explicit reconciliation on a new start", async () => {
  const read = vi.spyOn(api, "agentSettings").mockResolvedValue(fixtureSettings());
  const preview = vi.spyOn(api, "previewAgentSettings");
  const { result, rerender } = renderHook(({ owner, active }: { owner: AgentSummary; active: boolean }) => useAgentSettingsEditor(owner, active), { initialProps: { owner: atlas, active: true } });
  await waitFor(() => expect(result.current.current).toBeDefined());
  act(() => result.current.change("agent.name", { state: "value", value: "Atlas Research" }));
  rerender({ owner: atlas, active: false });
  expect(result.current.count).toBe(1);
  rerender({ owner: { ...atlas, status: "offline" }, active: true });
  expect(result.current.canSubmit).toBe(false);
  expect(result.current.count).toBe(1);
  act(() => result.current.change("runtime.maxTurns", { state: "value", value: 0 }));
  await act(() => result.current.reviewChanges());
  expect(preview).not.toHaveBeenCalled();
  const backend = createSettingsFixture(); backend.replace(fixtureSettings({ revision: "d".repeat(64) }));
  read.mockImplementation(async () => backend.read());
  preview.mockImplementation(async (_source, input) => backend.preview(input));
  rerender({ owner: { ...atlas, generation: "next" }, active: true });
  await waitFor(() => expect(result.current.drift).toBe(true));
  await act(() => result.current.reviewChanges());
  expect(preview).not.toHaveBeenCalled();
  act(() => result.current.acceptReconciliation());
  expect(result.current.drift).toBe(false);
  await act(() => result.current.reviewChanges());
  expect(preview).toHaveBeenCalledWith("atlas", expect.objectContaining({ revision: "d".repeat(64) }));
});
it.each([true, false])("after an uncertain write, refresh clears the draft only on an all-field match (all=%s)", async (matched) => {
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_source, input) => backend.preview(input));
  const save = vi.spyOn(api, "saveAgentSettings").mockImplementation(async () => {
    backend.save();
    if (!matched) backend.replace({ ...backend.read(), fields: backend.read().fields.map((f) => f.id === "runtime.maxTurns" ? { ...f, saved: unset } : f) });
    throw new ApiError("Unconfirmed", 502, "agent_settings_outcome_unknown");
  });
  const { result } = renderHook(() => useAgentSettingsEditor(atlas, true));
  await waitFor(() => expect(result.current.current).toBeDefined());
  act(() => { result.current.change("agent.name", { state: "value", value: "Grove Research" }); result.current.change("runtime.maxTurns", { state: "value", value: 0 }); });
  await act(() => result.current.reviewChanges());
  await act(() => result.current.save());
  expect(result.current.flight).toBeDefined();
  expect(result.current.count).toBe(2);
  act(() => result.current.refresh());
  if (matched) {
    await waitFor(() => expect(result.current.complete?.kind).toBe("match"));
    expect(result.current.flight).toBeUndefined();
    expect(result.current.count).toBe(0);
  } else {
    await waitFor(() => expect(result.current.flight?.refreshed).toBe(true));
    expect(result.current.count).toBe(2);
    act(() => result.current.acceptReconciliation());
    expect(result.current.count).toBe(2);
  }
  expect(save).toHaveBeenCalledTimes(1);
});

it("ignores a late matching Refresh after a newer mismatch was reconciled and edited", async () => {
  const backend = createSettingsFixture();
  const read = vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_source, input) => backend.preview(input));
  const save = vi.spyOn(api, "saveAgentSettings").mockRejectedValue(new ApiError("Unconfirmed", 502, "agent_settings_outcome_unknown"));
  const { result } = renderHook(() => useAgentSettingsEditor(atlas, true));
  await waitFor(() => expect(result.current.current).toBeDefined());
  act(() => result.current.change("agent.name", { state: "value", value: "Atlas Research" }));
  await act(() => result.current.reviewChanges());
  const matching = (backend.save(), backend.read());
  await act(() => result.current.save());
  let finishOlder!: (next: typeof matching) => void;
  const mismatch = fixtureSettings({ revision: "d".repeat(64) });
  read.mockImplementationOnce(() => new Promise((resolve) => { finishOlder = resolve; })).mockResolvedValueOnce(mismatch);
  act(() => result.current.refresh());
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.flight?.refreshed).toBe(true));
  act(() => result.current.acceptReconciliation());
  act(() => result.current.change("agent.name", { state: "value", value: "Grove Research" }));
  await act(async () => finishOlder(matching));
  expect(result.current.changes["agent.name"]).toEqual({ state: "value", value: "Grove Research" });
  expect(result.current.current).toBe(mismatch);
  expect(result.current.complete).toBeUndefined();
  expect(result.current.loading).toBe(false);
  expect(save).toHaveBeenCalledTimes(1);
});

it("keeps each agent's unsaved draft when another agent is edited", async () => {
  vi.spyOn(api, "agentSettings").mockImplementation(async () => fixtureSettings());
  const grove = agent("grove", { label: "Grove", agentSettingsVersion: 1, generation: "first" });
  const { result, rerender } = renderHook(({ owner }: { owner: AgentSummary }) => useAgentSettingsEditor(owner, true), { initialProps: { owner: atlas } });
  await waitFor(() => expect(result.current.current).toBeDefined());
  act(() => result.current.change("agent.name", { state: "value", value: "Atlas Research" }));
  rerender({ owner: grove });
  await waitFor(() => expect(result.current.current).toBeDefined());
  expect(result.current.count).toBe(0);
  act(() => result.current.change("agent.name", { state: "value", value: "Grove Research" }));
  expect(result.current.changes["agent.name"]).toEqual({ state: "value", value: "Grove Research" });
  rerender({ owner: atlas });
  await waitFor(() => expect(result.current.current).toBeDefined());
  expect(result.current.changes["agent.name"]).toEqual({ state: "value", value: "Atlas Research" });
  act(() => result.current.discard());
  expect(result.current.count).toBe(0);
  expect(result.current.reloadLossRisk).toBe(true);
  rerender({ owner: grove });
  expect(result.current.changes["agent.name"]).toEqual({ state: "value", value: "Grove Research" });
});

it("does not leave a saving sheet over another agent, before or after the write settles", async () => {
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_source, input) => backend.preview(input));
  let finish!: () => void;
  vi.spyOn(api, "saveAgentSettings").mockImplementation(() => new Promise((resolve) => { finish = () => resolve(backend.save()); }));
  const grove = agent("grove", { label: "Grove", agentSettingsVersion: 1, generation: "first" });
  const { result, rerender } = renderHook(({ owner }: { owner: AgentSummary }) => useAgentSettingsEditor(owner, true), { initialProps: { owner: atlas } });
  await waitFor(() => expect(result.current.current).toBeDefined());
  act(() => result.current.change("agent.name", { state: "value", value: "Atlas Research" }));
  await act(() => result.current.reviewChanges());
  let saving!: Promise<void>;
  act(() => { saving = result.current.save(); });
  expect(result.current.review?.mode).toBe("saving");
  rerender({ owner: grove });
  expect(result.current.review).toBeUndefined();
  await act(async () => { finish(); await saving; });
  rerender({ owner: atlas });
  expect(result.current.review).toBeUndefined();
  expect(result.current.saving).toBe(false);
});

it("uses a synthetic backend that rejects what the operator rejects", () => {
  const backend = createSettingsFixture();
  const { version, revision, process } = backend.read();
  const edit = (field: "runtime.session.idleTimeoutMs" | "runtime.compaction.maxInputTokens" | "runtime.retry.backoffMs", value: number) =>
    backend.preview({ version, revision, process, intent: { kind: "edit", edits: [{ kind: "set", field, value }] } }).kind;
  expect(edit("runtime.session.idleTimeoutMs", 500)).toBe("blocked");
  expect(edit("runtime.compaction.maxInputTokens", 1_000)).toBe("blocked");
  expect(edit("runtime.compaction.maxInputTokens", 0)).toBe("ready");
  expect(edit("runtime.retry.backoffMs", 90_000)).toBe("blocked");
  const ready = backend.preview({ version, revision, process, intent: { kind: "edit", edits: [{ kind: "set", field: "agent.name", value: "Atlas Research" }] } });
  if (ready.kind !== "ready") throw new Error("expected a ready review");
  expect(() => backend.save({ version, process, receipt: "f".repeat(64), confirmed: true })).toThrow(/does not match/);
  expect(() => backend.save({ version, process: { ...process, pid: 7 }, receipt: ready.receipt, confirmed: true })).toThrow(/does not match/);
  expect(backend.save({ version, process, receipt: ready.receipt, confirmed: true }).kind).toBe("saved");
});


it("isolates failed or mixed-revision group reads and still reviews and saves B1a settings", async () => {
  const backend = createSettingsFixture();
  vi.spyOn(api, "agentSettings").mockImplementation(async () => backend.read());
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => {
    if (group === "sandbox") throw new ApiError("Unavailable", 503, "agent_settings_unavailable");
    const { process, revision } = backend.read();
    return { version: 2, process, revision: group === "tools" ? "f".repeat(64) : revision, group, undo: "eligible",
      fields: [], knownTools: [], callableTools: [], toolEvidence: "policy", mcpServers: [], peers: [] };
  });
  const preview = vi.spyOn(api, "previewAgentSettings").mockImplementation(async (_source, input) => backend.preview(input));
  const save = vi.spyOn(api, "saveAgentSettings").mockImplementation(async (_source, input) => backend.save(input));
  const { result } = renderHook(() => useAgentSettingsEditor({ ...atlas, agentSettingsV2Groups: ["delegation", "tools", "sandbox"] }, true));
  await waitFor(() => expect(result.current.groupFailures).toEqual({ sandbox: "unavailable", tools: "changed" }));
  expect(result.current.error).toBe(false);
  expect(result.current.groups.map(({ group }) => group)).toEqual(["delegation"]);
  act(() => result.current.change("agent.name", { state: "value", value: "Grove Research" }));
  await act(() => result.current.reviewChanges());
  expect(preview).toHaveBeenCalledOnce();
  await act(() => result.current.save());
  expect(save).toHaveBeenCalledOnce();
  expect(backend.read().fields.find(({ id }) => id === "agent.name")?.saved).toEqual({ state: "value", value: "Grove Research" });
});


it("reads, edits and saves a V2-only group without consulting the legacy endpoint", async () => {
  const read = vi.spyOn(api, "agentSettings").mockRejectedValue(new ApiError("Unsupported", 501, "agent_settings_unsupported"));
  const base = fixtureSettings();
  vi.spyOn(api, "agentSettingsV2").mockResolvedValue({ version: 2, group: "tools", process: base.process, revision: base.revision, undo: "eligible",
    fields: [{ id: "tools.disallowedTools", saved: { state: "unset" } }], knownTools: [], callableTools: [], toolEvidence: "policy", mcpServers: [], peers: [] });
  const preview = vi.spyOn(api, "previewAgentSettingsV2").mockResolvedValue({ version: 2, process: base.process, revision: base.revision,
    intent: "edit", kind: "ready", receipt: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString(), effects: [], basicIssues: [], issues: [], warnings: [], basicChanges: [],
    changes: [{ field: "tools.disallowedTools", before: { state: "unset" }, after: { state: "value", value: ["Exec"] } }] });
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockResolvedValue({ version: 2, process: base.process, kind: "saved", revision: "d".repeat(64), apply: "next-start" });
  const { result } = renderHook(() => useAgentSettingsEditor({ ...atlas, agentSettingsVersion: undefined, agentSettingsV2Groups: ["tools"] }, true));
  await waitFor(() => expect(result.current.groups).toHaveLength(1));
  act(() => result.current.changeExpanded("tools.disallowedTools", { kind: "set", field: "tools.disallowedTools", value: ["Exec"] }));
  await act(() => result.current.reviewChanges());
  expect(preview).toHaveBeenCalledWith("atlas", { version: 2, process: base.process, revision: base.revision, groups: ["tools"],
    intent: { kind: "edit", basic: [], edits: [{ kind: "set", field: "tools.disallowedTools", value: ["Exec"] }] } });
  await act(() => result.current.save());
  expect(save).toHaveBeenCalledWith("atlas", { version: 2, process: base.process, receipt: "a".repeat(64), confirmed: true });
  expect(read).not.toHaveBeenCalled();
});


it("negotiates advertised channel groups even while the channel read is unavailable", async () => {
  const base = fixtureSettings();
  vi.spyOn(api, "agentSettings").mockResolvedValue(base);
  vi.spyOn(api, "agentSettingsV2").mockImplementation(async (_source, group) => {
    if (group !== "tools") throw new ApiError("Unavailable", 503, "agent_settings_unavailable");
    return { version: 2, group, process: base.process, revision: base.revision, undo: "eligible",
      fields: [{ id: "tools.disallowedTools", saved: { state: "unset" } }], knownTools: [], callableTools: [], toolEvidence: "policy", mcpServers: [], peers: [] };
  });
  const preview = vi.spyOn(api, "previewAgentSettingsV2").mockResolvedValue({ version: 2, process: base.process, revision: base.revision,
    intent: "edit", kind: "blocked", effects: [], basicIssues: [], issues: [{ code: "candidate-invalid" }], warnings: [], basicChanges: [], changes: [] });
  const { result } = renderHook(() => useAgentSettingsEditor({ ...atlas, agentSettingsV2Groups: ["tools", "telegram", "slack"] }, true));
  await waitFor(() => expect(result.current.groupFailures).toEqual({ telegram: "unavailable", slack: "unavailable" }));
  act(() => result.current.changeExpanded("tools.disallowedTools", { kind: "set", field: "tools.disallowedTools", value: ["Exec"] }));
  await act(() => result.current.reviewChanges());
  expect(preview).toHaveBeenCalledWith("atlas", expect.objectContaining({ groups: ["tools", "telegram", "slack"] }));
});

it("keeps console-only notes with the draft, never sends them, and drops them with the draft on discard or save", async () => {
  vi.spyOn(api, "agentSettings").mockRejectedValue(new ApiError("Unsupported", 501, "agent_settings_unsupported"));
  const base = fixtureSettings();
  vi.spyOn(api, "agentSettingsV2").mockResolvedValue({ version: 2, group: "tools", process: base.process, revision: base.revision, undo: "eligible",
    fields: [{ id: "tools.disallowedTools", saved: { state: "unset" } }], knownTools: [], callableTools: [], toolEvidence: "policy", mcpServers: [], peers: [] });
  const preview = vi.spyOn(api, "previewAgentSettingsV2").mockResolvedValue({ version: 2, process: base.process, revision: base.revision,
    intent: "edit", kind: "ready", receipt: "a".repeat(64), expiresAt: new Date(Date.now() + 60_000).toISOString(), effects: [], basicIssues: [], issues: [], warnings: [], basicChanges: [],
    changes: [{ field: "tools.disallowedTools", before: { state: "unset" }, after: { state: "value", value: ["Exec"] } }] });
  const save = vi.spyOn(api, "saveAgentSettingsV2").mockResolvedValue({ version: 2, process: base.process, kind: "saved", revision: "d".repeat(64), apply: "next-start" });
  const { result } = renderHook(() => useAgentSettingsEditor({ ...atlas, agentSettingsVersion: undefined, agentSettingsV2Groups: ["tools"] }, true));
  await waitFor(() => expect(result.current.groups).toHaveLength(1));
  const edit = { kind: "set", field: "tools.disallowedTools", value: ["Exec"] } as const;
  act(() => result.current.changeExpanded("tools.disallowedTools", edit, { aside: "fictional" }));
  expect(result.current.notes).toEqual({ aside: "fictional" });
  // A later edit without notes keeps them; discarding drops them with the draft.
  act(() => result.current.changeExpanded("tools.disallowedTools", { ...edit, value: ["Exec", "Bash"] }));
  expect(result.current.notes).toEqual({ aside: "fictional" });
  act(() => result.current.discard());
  expect(result.current.notes).toBeUndefined();
  act(() => result.current.changeExpanded("tools.disallowedTools", edit));
  expect(result.current.notes).toBeUndefined();
  act(() => result.current.changeExpanded("tools.disallowedTools", edit, { aside: "fictional-2" }));
  await act(() => result.current.reviewChanges());
  expect(JSON.stringify(preview.mock.calls)).not.toContain("fictional");
  await act(() => result.current.save());
  expect(JSON.stringify(save.mock.calls)).not.toContain("fictional");
  expect(result.current.notes).toBeUndefined();
});
