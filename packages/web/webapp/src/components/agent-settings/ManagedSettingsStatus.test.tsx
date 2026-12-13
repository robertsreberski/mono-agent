import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ManagedSettingsStatus } from "../../../../src/managed-settings.js";
import { api } from "../../api";
import { eligibilityCopy, ManagedSettingsStatusGroup, useManagedSettingsOwner } from "./ManagedSettingsStatus";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });
const base: ManagedSettingsStatus = { id: "earlier", save: { kind: "committed", savedAt: new Date().toISOString(), changeCount: 1 },
  restart: "accepted", recovery: { status: "available" }, reconnect: "not_running" };

it("does not regress a source when an earlier status read completes last, and clears confirmed absence", async () => {
  let finishOld!: (status: ManagedSettingsStatus) => void;
  const old = new Promise<ManagedSettingsStatus>(resolve => { finishOld = resolve; });
  const newest = { ...base, id: "later" };
  const read = vi.spyOn(api, "managedSettingsStatus").mockReturnValueOnce(old).mockResolvedValue(newest);
  const { result } = renderHook(() => useManagedSettingsOwner("fixture"));
  await act(async () => { await result.current.refresh(); });
  expect(result.current.status?.id).toBe("later");
  await act(async () => { finishOld(base); });
  expect(result.current.status?.id).toBe("later");
  read.mockResolvedValue(null);
  await act(async () => { await result.current.refresh(); });
  expect(result.current.status).toBeUndefined();
});

it("uses only the restore reconnect for navigation once a restore exists", async () => {
  vi.spyOn(api, "managedSettingsStatus").mockResolvedValue({ ...base, reconnect: "waiting", waitingUntil: new Date(Date.now() + 60_000).toISOString(),
    restore: { id: "restore", kind: "restored", start: "not_requested" },
  });
  const { result } = renderHook(() => useManagedSettingsOwner("fixture"));
  await waitFor(() => expect(result.current.status?.restore?.id).toBe("restore"));
  expect(result.current.currentReconnect).toBeUndefined();
  expect(result.current.waiting).toBe(false);
});

it("keeps a failed Undo confirmation from leaking into another operation", async () => {
  const read = vi.spyOn(api, "managedSettingsStatus").mockResolvedValue(base);
  vi.spyOn(api, "previewRestoreSettings").mockResolvedValue({ status: "ready", receipt: "fixture", expiresAt: new Date(Date.now() + 60_000).toISOString(), savedAt: new Date().toISOString() });
  vi.spyOn(api, "restoreAndRestartSettings").mockImplementation(async () => {
    const operation = { ...base, recovery: { status: "unavailable", reason: "target_changed" } } as const;
    read.mockResolvedValue(operation);
    return { operation, result: { status: "unavailable", reason: "backup_changed" } };
  });
  function Harness() {
    const owner = useManagedSettingsOwner("fixture");
    return <><button onClick={() => void owner.refresh()}>Fixture refresh</button><ManagedSettingsStatusGroup owner={owner} label="Atlas" /></>;
  }
  render(<Harness />);
  fireEvent.click(await screen.findByRole("button", { name: "Undo & restart…" }));
  fireEvent.click(await screen.findByRole("button", { name: "Undo & restart" }));
  expect(await screen.findByText("The backup changed after the save.")).toBeVisible();
  read.mockResolvedValue({ ...base, id: "later", recovery: { status: "unavailable", reason: "backup_missing" } });
  fireEvent.click(screen.getByRole("button", { name: "Fixture refresh" }));
  expect(await screen.findByText("The one-level backup is missing.")).toBeVisible();
  expect(screen.queryByText("The backup changed after the save.")).toBeNull();
});


it("explains the token setup hold in a legacy Review without a v2 restart hint", () => {
  expect(eligibilityCopy("credential_setup_unfinished", "Atlas")).toMatch(/token setup is unfinished/u);
  expect(eligibilityCopy("credential_setup_unfinished", "Atlas")).not.toBe(eligibilityCopy("busy", "Atlas"));
});

it("offers one manual restore only after a recheck proves the worker down, and waits for its own verification", async () => {
  const read = vi.spyOn(api, "managedSettingsStatus").mockResolvedValue({ ...base, reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "down_unverified" } });
  const preview = vi.spyOn(api, "previewRestoreSettings").mockResolvedValue({ status: "ready", receipt: "fixture", expiresAt: new Date(Date.now() + 60_000).toISOString(), savedAt: new Date().toISOString() });
  const operation = { ...base, recovery: { status: "unavailable", reason: "already_used" }, restore: {
    id: "restore", kind: "restored", start: "accepted", reconnect: "waiting", waitingUntil: new Date(Date.now() + 60_000).toISOString(),
  } } as const;
  const restore = vi.spyOn(api, "restoreAndRestartSettings").mockImplementation(async () => {
    read.mockResolvedValue(operation);
    return { operation, result: { status: "available" } };
  });
  function Harness() {
    const owner = useManagedSettingsOwner("fixture");
    return <><button onClick={() => void owner.refresh()}>Poll status</button><ManagedSettingsStatusGroup owner={owner} label="Atlas" compact /></>;
  }
  render(<Harness />);
  const check = await screen.findByRole("button", { name: "Check again" });
  expect(screen.queryByRole("button", { name: /Undo|Check recovery/ })).toBeNull();
  read.mockResolvedValue(base);
  fireEvent.click(check);
  fireEvent.click(await screen.findByRole("button", { name: "Undo & restart…" }));
  const confirm = await screen.findByRole("button", { name: "Undo & restart" });
  expect(preview).toHaveBeenCalledOnce();
  expect(restore).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  const steps = await screen.findByRole("list", { name: "Settings progress" });
  expect(steps).toHaveTextContent(/Restore.*Start accepted.*Reconnect/);
  expect(screen.queryByText(/Running the (saved|restored) settings/)).toBeNull();
  read.mockResolvedValue({ ...operation, restore: { ...operation.restore, reconnect: "verified" } });
  fireEvent.click(screen.getByRole("button", { name: "Poll status" }));
  expect(await screen.findByRole("heading", { name: "Running the restored settings" })).toBeVisible();
  expect(restore).toHaveBeenCalledOnce();
});

it("advances the read fence on late verification and direct success, never on loss of history", async () => {
  const unconfirmed = { ...base, reconnect: "not_confirmed", recovery: { status: "unavailable", reason: "down_unverified" } } as const;
  const confirmed = { ...base, reconnect: "verified", recovery: { status: "unavailable", reason: "already_used" } } as const;
  const read = vi.spyOn(api, "managedSettingsStatus").mockResolvedValueOnce(unconfirmed).mockResolvedValueOnce(confirmed).mockResolvedValue(null);
  const write = vi.spyOn(api, "saveAndRestartSettings").mockResolvedValue({ ...confirmed, id: "direct" });
  const { result } = renderHook(() => useManagedSettingsOwner("fixture"));
  await waitFor(() => expect(result.current.currentReconnect).toBe("not_confirmed"));
  expect(result.current.verifiedId).toBeUndefined();
  await act(async () => result.current.refresh());
  expect(result.current.verifiedId).toBe(confirmed.id);
  await act(async () => result.current.refresh());
  expect(result.current.status).toBeUndefined();
  expect(result.current.verifiedId).toBe(confirmed.id);
  await act(async () => {
    await result.current.save({ version: 1, revision: "fixture", receipt: "review", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      process: { pid: 42, startedAt: new Date().toISOString() }, confirmed: true });
  });
  expect(result.current.verifiedId).toBe("direct");
  expect(write).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(3);
});

it.each(["deadline", "close", "unmount"])("keeps one non-overlapping restore poll across source switches and cancels at %s", async stop => {
  vi.useFakeTimers();
  const restoring = { ...base, restore: { id: "undo", kind: "restored", start: "accepted", reconnect: "waiting", waitingUntil: new Date(Date.now() + 5_000).toISOString() } } as const;
  let finish!: () => void;
  const late = new Promise<ManagedSettingsStatus>(resolve => { finish = () => resolve({ ...restoring, restore: { ...restoring.restore, reconnect: "verified" } }); });
  const read = vi.spyOn(api, "managedSettingsStatus").mockResolvedValueOnce(restoring).mockImplementation(async key => key === "atlas" ? late : null);
  const initialProps: { source?: string } = { source: "atlas" };
  const { result, rerender, unmount } = renderHook(({ source }) => useManagedSettingsOwner(source), { initialProps });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  rerender({ source: "grove" });
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  const signal = read.mock.calls[2]?.[1];
  expect(signal?.aborted).toBe(false);
  rerender({ source: "atlas" });
  rerender({ source: "grove" });
  await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
  expect(read.mock.calls.map(([key]) => key)).toEqual(["atlas", "grove", "atlas", "grove"]);
  expect(signal?.aborted).toBe(false);
  expect(result.current.isApplying("atlas")).toBe(true);
  if (stop === "close") rerender({});
  if (stop === "unmount") unmount();
  if (stop !== "deadline") expect(signal?.aborted).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(signal?.aborted).toBe(true);
  await act(async () => finish());
  expect(read).toHaveBeenCalledTimes(4);
  if (stop === "deadline") {
    expect(result.current.isApplying("atlas")).toBe(false);
    expect(result.current.status).toBeUndefined();
    read.mockResolvedValue(restoring);
    await act(async () => rerender({ source: "atlas" }));
    expect(result.current.currentReconnect).toBe("not_confirmed");
  }
});
